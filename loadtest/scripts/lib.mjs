/*
 * HTTP helpers for the Node parts of the load-test harness (prepare, SSE soak, verify probes).
 *
 * Server Actions are called exactly the way the browser calls them: POST to the page that uses
 * the action, with the `Next-Action` header carrying the deployed build's action id and the
 * arguments encoded by React's reply encoder —
 *  - plain arguments: a JSON array (strings starting with "$" escaped as "$$"), text/plain;
 *  - a FormData argument (the login forms, via useActionState): multipart, the form's fields
 *    prefixed "_1_", and part "0" = the root array with "$K1" in the FormData's place.
 * The response is the RSC stream; the action's return value is the row the root row points at.
 */

export const SESSION_COOKIES = ["__Host-aap_session", "aap_session"];

/** React's reply encoding for plain values: escape strings that start with "$". */
export function encodeArgs(args) {
  const esc = (v) => {
    if (typeof v === "string") return v.startsWith("$") ? `$${v}` : v;
    if (Array.isArray(v)) return v.map(esc);
    if (v === undefined) return "$undefined";
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, esc(x)]));
    return v;
  };
  return JSON.stringify(esc(args));
}

/** The return value of a Server Action from its RSC response body (null if none is found). */
export function parseActionResult(text) {
  const rows = {};
  for (const line of String(text).split("\n")) {
    const m = /^([0-9a-f]+):(.*)$/.exec(line);
    if (m) rows[m[1]] = m[2];
  }
  const parse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const root = rows["0"] !== undefined ? parse(rows["0"]) : undefined;
  if (root && typeof root === "object") {
    const ref = typeof root.a === "string" && root.a.startsWith("$@") ? root.a.slice(2) : null;
    if (ref && rows[ref] !== undefined) {
      const v = parse(rows[ref]);
      if (v !== undefined) return v;
    }
    if ("ok" in root) return root;
  }
  for (const v of Object.values(rows)) {
    const o = parse(v);
    if (o && typeof o === "object" && "ok" in o) return o;
  }
  return null;
}

/** A tiny cookie jar (name → value) fed from Set-Cookie headers. */
export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  absorb(res) {
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const [pair] = c.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  hasSession() {
    return SESSION_COOKIES.some((n) => this.cookies.has(n));
  }
}

export class Client {
  constructor(baseUrl) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.jar = new CookieJar();
  }
  async request(path, init = {}) {
    const headers = new Headers(init.headers ?? {});
    const cookie = this.jar.header();
    if (cookie) headers.set("cookie", cookie);
    if (init.method && init.method !== "GET") headers.set("origin", this.base);
    const res = await fetch(this.base + path, { redirect: "manual", ...init, headers });
    this.jar.absorb(res);
    return res;
  }
  async page(path) {
    const res = await this.request(path, { headers: { accept: "text/html" } });
    return { status: res.status, html: await res.text() };
  }
  /** Call a Server Action with plain arguments. Returns { status, result } (result: the ActionResult). */
  async action(path, actionId, args) {
    const res = await this.request(path, {
      method: "POST",
      headers: { "next-action": actionId, "content-type": "text/plain;charset=UTF-8", accept: "text/x-component" },
      body: encodeArgs(args),
    });
    const text = await res.text();
    return { status: res.status, result: parseActionResult(text), text };
  }
  /** A login form action (useActionState: [prevState=null, FormData]). Succeeds when a session cookie is set. */
  async login(path, actionId, fields) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(`_1_${k}`, v);
    form.append("0", JSON.stringify([null, "$K1"]));
    const res = await this.request(path, { method: "POST", headers: { "next-action": actionId, accept: "text/x-component" }, body: form });
    const text = await res.text();
    return { status: res.status, ok: this.jar.hasSession(), result: parseActionResult(text) };
  }
}

/** Every JavaScript chunk a page references: <script src> tags and the chunk lists in its RSC payload. */
export function chunkPaths(html) {
  const found = new Set();
  for (const m of html.matchAll(/\/_next\/static\/[A-Za-z0-9_\-./~]+?\.js/g)) found.add(m[0]);
  for (const m of html.matchAll(/static\/chunks\/[A-Za-z0-9_\-./~]+?\.js/g)) found.add(`/_next/${m[0]}`);
  return [...found];
}

/** Server-action ids in a JavaScript chunk: createServerReference("<id>", …, "<exportName>"). */
export function actionRefs(js) {
  const out = {};
  for (const m of js.matchAll(/createServerReference\)?\(\s*"([0-9a-f]{40,})"[^)]*?"([A-Za-z_$][\w$]*)"\s*\)/g)) out[m[2]] = m[1];
  return out;
}

/**
 * Server actions a server page passes to a client component as a prop (e.g. the learner login form)
 * aren't in any chunk: their ids are in the page's RSC payload as {"id":"…","bound":…}
 * (JSON-escaped inside the HTML). Returns those ids, in order.
 */
export function propActionIds(html) {
  const ids = [];
  // Unescape the inline RSC chunks (\" → ") so one pattern covers both forms.
  const text = html.replace(/\\"/g, '"');
  for (const m of text.matchAll(/"id":"([0-9a-f]{40,})","bound":/g)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/** Discover action ids referenced by a page (fetches its chunks; cached per chunk across calls). */
const chunkCache = new Map();
export async function discoverActions(client, html) {
  const found = {};
  for (const p of chunkPaths(html)) {
    if (!chunkCache.has(p)) {
      const res = await fetch(client.base + p);
      chunkCache.set(p, res.ok ? await res.text() : "");
    }
    Object.assign(found, actionRefs(chunkCache.get(p)));
  }
  return found;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
