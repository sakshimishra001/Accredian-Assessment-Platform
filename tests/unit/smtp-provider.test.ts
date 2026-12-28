/**
 * WP3: the SMTP provider (Google Workspace relay) with the real nodemailer client against a fake SMTP
 * server on 127.0.0.1 (no network, no real relay), plus the outcome mapping the outbox relies on:
 * 4xx / network → retried; 5xx → permanent; authentication failures → retried.
 */
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SmtpEmailProvider, smtpFailure, type MailTransport, type SmtpOptions } from "@/server/email/smtp";
import type { EmailMessage } from "@/server/email/index";

type Script = { rcpt?: string; data?: string; ehlo?: string[]; silent?: boolean };

/** A minimal SMTP server: records each message's envelope and data; replies follow `script`. */
async function fakeSmtp(script: Script = {}) {
  const received: { from: string; to: string[]; data: string }[] = [];
  const server = createServer((socket: Socket) => {
    socket.on("error", () => {});
    if (script.silent) return; // never greets: the client must time out
    let buffer = "";
    let inData = false;
    let current = { from: "", to: [] as string[], data: "" };
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply("220 fake.smtp ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            received.push(current);
            reply(script.data ?? "250 2.0.0 OK queued as FAKE123");
            current = { from: "", to: [], data: "" };
          } else current.data += `${line}\n`;
          continue;
        }
        const cmd = line.toUpperCase();
        if (cmd.startsWith("EHLO")) reply((script.ehlo ?? ["250-fake.smtp", "250 8BITMIME"]).join("\r\n"));
        else if (cmd.startsWith("HELO")) reply("250 fake.smtp");
        else if (cmd.startsWith("MAIL FROM")) {
          current.from = line.slice(10);
          reply("250 2.1.0 OK");
        } else if (cmd.startsWith("RCPT TO")) {
          current.to.push(line.slice(8));
          reply(script.rcpt ?? "250 2.1.5 OK");
        } else if (cmd === "DATA") {
          inData = true;
          reply("354 Go ahead");
        } else if (cmd === "QUIT") {
          reply("221 Bye");
          socket.end();
        } else if (cmd === "RSET" || cmd === "NOOP") reply("250 OK");
        else reply("502 Command not implemented");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { port: (server.address() as { port: number }).port, received, server };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const options = (port: number, extra: Partial<SmtpOptions> = {}): SmtpOptions => ({ host: "127.0.0.1", port, tls: "none", from: "noreply@example.org", timeoutMs: 2000, ...extra });

const message = (extra: Partial<EmailMessage> = {}): EmailMessage => ({
  to: "learner@example.com",
  from: { name: "Accredian Exams", email: "exams@example.org" },
  subject: "Your exam credentials",
  text: "Hello",
  html: "<p>Hello</p>",
  ...extra,
});

describe("SmtpEmailProvider with nodemailer against a fake relay", () => {
  it("accepted → SENT with the relay's message id; sent From SMTP_FROM with the template's name; template address as Reply-To", async () => {
    const s = await fakeSmtp();
    const outcome = await new SmtpEmailProvider(options(s.port)).send(message());
    expect(outcome).toMatchObject({ status: "SENT" });
    expect((outcome as { messageId: string }).messageId).toMatch(/@/);
    expect(s.received).toHaveLength(1);
    expect(s.received[0].from).toContain("noreply@example.org");
    expect(s.received[0].to[0]).toContain("learner@example.com");
    expect(s.received[0].data).toMatch(/^From: Accredian Exams <noreply@example.org>$/m);
    expect(s.received[0].data).toMatch(/^Reply-To: exams@example.org$/m);
    expect(s.received[0].data).toMatch(/^Subject: Your exam credentials$/m);
  });

  it("an explicit reply-to wins; no Reply-To when the template already uses SMTP_FROM", async () => {
    const s = await fakeSmtp();
    await new SmtpEmailProvider(options(s.port)).send(message({ replyTo: "support@example.org" }));
    await new SmtpEmailProvider(options(s.port)).send(message({ from: { name: "X", email: "NOREPLY@example.org" } }));
    expect(s.received[0].data).toMatch(/^Reply-To: support@example.org$/m);
    expect(s.received[1].data).not.toMatch(/^Reply-To:/m);
  });

  it("recipient refused with 550 → FAILED permanently (not retried)", async () => {
    const s = await fakeSmtp({ rcpt: "550 5.1.1 The email account that you tried to reach does not exist" });
    const outcome = await new SmtpEmailProvider(options(s.port)).send(message());
    expect(outcome).toMatchObject({ status: "FAILED", permanent: true });
    expect((outcome as { error: string }).error).toMatch(/^SMTP 550/);
  });

  it("temporarily refused with 451 → FAILED, retried by the outbox", async () => {
    const s = await fakeSmtp({ data: "451 4.3.0 Temporary server error, try again later" });
    const outcome = await new SmtpEmailProvider(options(s.port)).send(message());
    expect(outcome).toMatchObject({ status: "FAILED" });
    expect((outcome as { permanent?: boolean }).permanent).toBeFalsy();
  });

  it("relay down (connection refused) → FAILED, retried", async () => {
    const s = await fakeSmtp();
    await new Promise((resolve) => s.server.close(resolve));
    servers.length = 0;
    const outcome = await new SmtpEmailProvider(options(s.port)).send(message());
    expect(outcome).toMatchObject({ status: "FAILED" });
    expect((outcome as { permanent?: boolean }).permanent).toBeFalsy();
  });

  it("relay never answers → FAILED within SMTP_TIMEOUT_MS, retried", async () => {
    const s = await fakeSmtp({ silent: true });
    const t0 = Date.now();
    const outcome = await new SmtpEmailProvider(options(s.port, { timeoutMs: 300 })).send(message());
    expect(outcome).toMatchObject({ status: "FAILED" });
    expect((outcome as { permanent?: boolean }).permanent).toBeFalsy();
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("security: with SMTP_TLS=starttls a relay that doesn't offer STARTTLS gets nothing (no plaintext fallback)", async () => {
    const s = await fakeSmtp();
    const outcome = await new SmtpEmailProvider(options(s.port, { tls: "starttls" })).send(message());
    expect(outcome).toMatchObject({ status: "FAILED" });
    expect(s.received).toHaveLength(0);
  });
});

describe("SmtpEmailProvider with a fake transport", () => {
  it("a recipient listed as rejected → FAILED permanently", async () => {
    const transport: MailTransport = { sendMail: async () => ({ messageId: "<x@y>", rejected: ["learner@example.com"] }) };
    expect(await new SmtpEmailProvider(options(1), transport).send(message())).toMatchObject({ status: "FAILED", permanent: true });
  });

  it("the password never appears in a stored error", async () => {
    const transport: MailTransport = {
      sendMail: async () => {
        throw Object.assign(new Error("Invalid login: 535-5.7.8 Username and Password not accepted"), { code: "EAUTH", responseCode: 535 });
      },
    };
    const outcome = await new SmtpEmailProvider(options(1, { user: "relay@example.org", password: "s3cret-app-password" }), transport).send(message());
    expect(JSON.stringify(outcome)).not.toContain("s3cret-app-password");
  });
});

describe("smtpFailure", () => {
  const err = (code?: string, responseCode?: number) => Object.assign(new Error("boom"), { code, responseCode });
  it.each([
    ["4xx reply", err("EENVELOPE", 452), false],
    ["421 service not available", err(undefined, 421), false],
    ["network: ECONNECTION", err("ECONNECTION"), false],
    ["timeout: ETIMEDOUT", err("ETIMEDOUT"), false],
    ["TLS failure", err("ETLS"), false],
    ["authentication (535) is retried: a settings problem shouldn't lose emails", err("EAUTH", 535), false],
    ["5xx recipient refused", err("EENVELOPE", 550), true],
    ["5xx message refused", err("EMESSAGE", 552), true],
    ["invalid envelope without a reply", err("EENVELOPE"), true],
    ["unknown error", err(), false],
  ])("%s → permanent: %s", (_label, e, permanent) => {
    const r = smtpFailure(e);
    expect(r.status).toBe("FAILED");
    expect(!!r.permanent).toBe(permanent);
  });

  it("the stored error is short, single-line text", () => {
    const r = smtpFailure(Object.assign(new Error(`line1\nline2 ${"x".repeat(2000)}`), { responseCode: 550 }));
    expect(r.error.length).toBeLessThanOrEqual(500);
    expect(r.error).not.toContain("\n");
  });
});
