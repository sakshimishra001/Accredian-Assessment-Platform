/**
 * MySQL schema foundation (Task 2.1): keeps prisma/mysql/schema.prisma in step with the active
 * PostgreSQL schema (prisma/schema.prisma), and its migrations on the approved collation.
 *
 * The two schemas must have the same models, fields, relations (incl. referential actions), enums,
 * unique constraints and indexes. Only the documented MySQL type mappings below may differ; anything
 * else (a missing field, a changed default, a dropped index) fails with the exact model and field.
 * See docs/implementation/mysql/SCHEMA_MAPPING.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const PG_SCHEMA = path.join(root, "prisma/schema.prisma");
const MYSQL_DIR = path.join(root, "prisma/mysql");
const MYSQL_SCHEMA = path.join(MYSQL_DIR, "schema.prisma");
const MYSQL_MIGRATIONS = path.join(MYSQL_DIR, "migrations");

const COLLATION = "utf8mb4_0900_as_ci";

/**
 * The only columns whose collation differs from the table's approved one. Prisma's schema language
 * can't state a column collation, so each is set in exactly one MySQL migration (Prisma's generated
 * column line with a COLLATE clause added) and listed here; any other COLLATE clause fails.
 * - jobs.dedupeKey: matched case-sensitively, as on PostgreSQL (Task 3.3B). utf8mb4_0900_bin
 *   compares exact code points with NO PAD. communication_logs.dedupeKey is deliberately not listed.
 */
const COLUMN_COLLATIONS: Record<string, { collation: string; generated: string }> = {
  "jobs.dedupeKey": { collation: "utf8mb4_0900_bin", generated: "`dedupeKey` VARCHAR(191) NULL," },
};

/** Prisma's generated column line with the collation added after the type. */
function withColumnCollation(generated: string, collation: string): string {
  const m = generated.match(/^(`\w+` \S+)( .*)$/);
  if (!m) throw new Error(`Unexpected column line: ${generated}`);
  return `${m[1]} COLLATE ${collation}${m[2]}`;
}
const DEFAULT_STRING = "VarChar(191)";

/** String columns that are not VARCHAR(191), with the limit that sized them. */
const STRING_TYPES: Record<string, string> = {
  "User.email": "VarChar(254)", // RFC 5321 max, validated .max(254)
  "User.name": "VarChar(255)", // 120
  "Session.userAgent": "VarChar(512)", // truncated to 500 on write
  "Course.name": "VarChar(255)", // 120
  "Course.description": "Text", // 2,000
  "Batch.name": "VarChar(255)", // 120
  "Question.text": "Text", // 5,000
  "Question.guidance": "Text", // 5,000
  "QuestionOption.text": "Text", // 1,000
  "Assessment.name": "VarChar(255)", // 200
  "Assessment.description": "Text", // 5,000
  "Assessment.instructions": "Text", // 10,000
  "QuestionPaper.name": "VarChar(255)", // 200
  "QuestionPaper.description": "Text", // 5,000
  "QuestionPaper.instructions": "Text", // 10,000
  "QuestionPaper.sourceFileName": "VarChar(255)", // 255
  "QuestionPaper.reviewNote": "Text", // no validated limit
  "PaperSection.title": "VarChar(255)", // 200
  "PaperSection.instructions": "Text", // 5,000
  "AssessmentAttempt.terminationReason": "Text", // 500
  "AttemptTimeExtension.reason": "Text", // 500
  "AttemptResponse.textAnswer": "MediumText", // 20,000
  "AttemptResponse.examinerComment": "Text", // 5,000
  "StoredFile.storageKey": "VarChar(255)", // server-generated key
  "StoredFile.fileName": "VarChar(255)", // sanitised original name
  "PaperQuestionMaterial.description": "Text", // 500
  "CommunicationTemplate.name": "VarChar(255)", // 120
  "CommunicationTemplate.trigger": "VarChar(255)", // 200
  "CommunicationTemplate.subject": "VarChar(255)", // 200
  "CommunicationTemplate.body": "MediumText", // 20,000
  "CommunicationTemplate.fromName": "VarChar(255)", // 120
  "CommunicationTemplate.fromEmail": "VarChar(254)",
  "CommunicationTemplate.replyTo": "VarChar(254)",
  "AssessmentCommunicationSetting.overrideSubject": "VarChar(255)", // 200
  "AssessmentCommunicationSetting.overrideBody": "MediumText", // 20,000
  "CommunicationLog.recipientEmail": "VarChar(254)",
  "CommunicationLog.subject": "VarChar(512)", // rendered subject (template + variables)
  "CommunicationLog.error": "Text", // truncated to 1,000 on write
  "CommunicationLog.fromName": "VarChar(255)",
  "CommunicationLog.fromEmail": "VarChar(254)",
  "CommunicationLog.replyTo": "VarChar(254)",
  "CommunicationLog.textBody": "MediumText", // rendered from a 20,000-character body
  "CommunicationLog.htmlBody": "MediumText",
  "ProctoringEvidence.storagePath": "VarChar(255)", // server-generated key
  "ProctorNotification.message": "Text", // 300
  "Job.lastError": "Text", // shortened by the application before writing
};

/** PostgreSQL String[] columns stored as MySQL JSON arrays, with no database default. */
const ARRAY_TO_JSON = ["PaperQuestion.allowedFileTypes", "AttemptResponse.selectedOptionIds"];

const EMAIL_FIELDS = [
  "User.email",
  "CommunicationTemplate.fromEmail",
  "CommunicationTemplate.replyTo",
  "CommunicationLog.recipientEmail",
  "CommunicationLog.fromEmail",
  "CommunicationLog.replyTo",
];

// ---------------------------------------------------------------------------------------------
// A small parser for the parts of the Prisma schema language this repository uses.
// ---------------------------------------------------------------------------------------------

type Field = { name: string; type: string; modifier: "" | "?" | "[]"; attrs: string[] };
type Model = { fields: Map<string, Field>; blockAttrs: string[] };
type Schema = { models: Map<string, Model>; enums: Map<string, string[]>; provider: string };

/** Splits `@id @default(cuid()) @db.VarChar(191)` into attributes, respecting parentheses and strings. */
function splitAttributes(text: string): string[] {
  const attrs: string[] = [];
  let depth = 0;
  let inString = false;
  let current = "";
  for (const ch of text) {
    if (ch === '"') inString = !inString;
    if (!inString) {
      if (ch === "(" || ch === "[") depth++;
      if (ch === ")" || ch === "]") depth--;
      if (ch === "@" && depth === 0 && current.trim() !== "") {
        attrs.push(current);
        current = "";
      }
    }
    current += ch;
  }
  if (current.trim() !== "") attrs.push(current);
  return attrs.map((a) => a.replace(/\s+/g, ""));
}

function parseSchema(file: string): Schema {
  const lines = readFileSync(file, "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s*\/\/.*$/, "")); // drop comments (/// and //)
  const models = new Map<string, Model>();
  const enums = new Map<string, string[]>();
  let provider = "";
  let block: { kind: "model" | "enum" | "datasource" | "other"; name: string } | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const open = line.match(/^(model|enum|datasource|generator)\s+(\w+)\s*\{$/);
    if (open) {
      const kind = open[1] === "model" || open[1] === "enum" || open[1] === "datasource" ? open[1] : "other";
      block = { kind, name: open[2] };
      if (kind === "model") models.set(open[2], { fields: new Map(), blockAttrs: [] });
      if (kind === "enum") enums.set(open[2], []);
      continue;
    }
    if (line === "}") {
      block = null;
      continue;
    }
    if (!block) continue;
    if (block.kind === "datasource") {
      const p = line.match(/^provider\s*=\s*"(\w+)"$/);
      if (p) provider = p[1];
    } else if (block.kind === "enum") {
      enums.get(block.name)!.push(line);
    } else if (block.kind === "model") {
      const model = models.get(block.name)!;
      if (line.startsWith("@@")) {
        model.blockAttrs.push(line.replace(/\s+/g, ""));
        continue;
      }
      const f = line.match(/^(\w+)\s+(\w+)(\[\]|\?)?\s*(.*)$/);
      if (!f) throw new Error(`Unparsed line in model ${block.name}: ${line}`);
      model.fields.set(f[1], {
        name: f[1],
        type: f[2],
        modifier: (f[3] ?? "") as Field["modifier"],
        attrs: splitAttributes(f[4]),
      });
    }
  }
  return { models, enums, provider };
}

const nativeType = (field: Field) => field.attrs.find((a) => a.startsWith("@db."))?.slice(4) ?? null;
const withoutNative = (field: Field) => field.attrs.filter((a) => !a.startsWith("@db."));

const pg = parseSchema(PG_SCHEMA);
const my = parseSchema(MYSQL_SCHEMA);
const allFields = (s: Schema) =>
  [...s.models].flatMap(([model, m]) => [...m.fields.values()].map((f) => ({ key: `${model}.${f.name}`, model, f })));

/** The MySQL native type the mapping requires for a PostgreSQL field (null = none). */
function expectedNative(key: string, pgField: Field, models: Set<string>, enums: Set<string>): string | null {
  if (pgField.type === "String" && pgField.modifier !== "[]") return STRING_TYPES[key] ?? DEFAULT_STRING;
  if (pgField.type === "DateTime") return "DateTime(3)";
  if (pgField.type === "Decimal") return nativeType(pgField); // Decimal(7, 2) carries over unchanged
  if (["Int", "Boolean", "Json"].includes(pgField.type) || models.has(pgField.type) || enums.has(pgField.type)) return null;
  if (pgField.type === "String" && pgField.modifier === "[]") return null; // becomes Json
  throw new Error(`${key}: no documented MySQL mapping for type ${pgField.type}${pgField.modifier}`);
}

// ---------------------------------------------------------------------------------------------

describe("MySQL schema parity with the PostgreSQL schema", () => {
  const modelNames = new Set(pg.models.keys());
  const enumNames = new Set(pg.enums.keys());

  it("targets the right providers", () => {
    expect(pg.provider).toBe("postgresql");
    expect(my.provider).toBe("mysql");
  });

  it("has exactly the same models", () => {
    expect([...my.models.keys()].sort()).toEqual([...pg.models.keys()].sort());
  });

  it("has exactly the same enums and enum values", () => {
    expect([...my.enums.keys()].sort()).toEqual([...pg.enums.keys()].sort());
    for (const [name, values] of pg.enums) expect(my.enums.get(name), `enum ${name}`).toEqual(values);
  });

  it("has exactly the same fields in every model (none missing, none added)", () => {
    for (const [name, model] of pg.models) {
      const mine = my.models.get(name)!;
      expect([...mine.fields.keys()].sort(), `fields of ${name}`).toEqual([...model.fields.keys()].sort());
    }
  });

  it("keeps every field's type, optionality and attributes apart from the documented mappings", () => {
    for (const { key, model, f: p } of allFields(pg)) {
      const m = my.models.get(model)?.fields.get(p.name);
      expect(m, `${key} missing from the MySQL schema`).toBeDefined();
      if (!m) continue;

      if (ARRAY_TO_JSON.includes(key)) {
        expect(`${p.type}${p.modifier}`, `${key} (PostgreSQL)`).toBe("String[]");
        expect(`${m.type}${m.modifier}`, `${key} (MySQL)`).toBe("Json");
        expect(withoutNative(m), `${key}: only @default([]) may be dropped`).toEqual(
          withoutNative(p).filter((a) => a !== "@default([])"),
        );
        continue;
      }
      expect(`${m.type}${m.modifier}`, `${key} type/optionality`).toBe(`${p.type}${p.modifier}`);
      // @id, @unique, @default, @updatedAt and @relation (fields, references, onDelete, onUpdate, name).
      expect(withoutNative(m), `${key} attributes`).toEqual(withoutNative(p));
      expect(nativeType(m), `${key} native type`).toBe(expectedNative(key, p, modelNames, enumNames));
    }
  });

  it("converts exactly the approved String[] columns to JSON, without database defaults", () => {
    const arrays = allFields(pg).filter(({ f }) => f.modifier === "[]" && f.type === "String").map(({ key }) => key);
    expect(arrays.sort()).toEqual([...ARRAY_TO_JSON].sort());
    for (const key of ARRAY_TO_JSON) {
      const [model, field] = key.split(".");
      const attrs = my.models.get(model)!.fields.get(field)!.attrs;
      expect(attrs.some((a) => a.startsWith("@default")), `${key} must have no default`).toBe(false);
    }
    // No JSON column anywhere carries a database default.
    for (const { key, f } of allFields(my)) {
      if (f.type === "Json") expect(f.attrs.some((a) => a.startsWith("@default")), `${key}`).toBe(false);
    }
  });

  it("has the same unique constraints, indexes and table names (@@unique, @@index, @@map)", () => {
    for (const [name, model] of pg.models) {
      expect([...my.models.get(name)!.blockAttrs].sort(), `block attributes of ${name}`).toEqual([...model.blockAttrs].sort());
    }
  });

  it("keeps the mapping table free of stale entries", () => {
    for (const key of [...Object.keys(STRING_TYPES), ...ARRAY_TO_JSON]) {
      const [model, field] = key.split(".");
      expect(pg.models.get(model)?.fields.get(field), `${key} is documented but not in the schema`).toBeDefined();
    }
    for (const key of Object.keys(STRING_TYPES)) {
      const [model, field] = key.split(".");
      expect(pg.models.get(model)!.fields.get(field)!.type, key).toBe("String");
    }
  });

  it("applies the approved column sizes", () => {
    const type = (key: string) => {
      const [model, field] = key.split(".");
      return nativeType(my.models.get(model)!.fields.get(field)!);
    };
    for (const key of EMAIL_FIELDS) expect(type(key), key).toBe("VarChar(254)");
    expect(type("CommunicationLog.subject")).toBe("VarChar(512)");
    expect(type("CommunicationTemplate.trigger")).toBe("VarChar(255)");
    for (const { key, f } of allFields(my)) {
      if (f.type === "DateTime") expect(nativeType(f), key).toBe("DateTime(3)");
      if (f.attrs.some((a) => a.startsWith("@id"))) expect(nativeType(f), `${key} (id)`).toBe("VarChar(191)");
    }
    // Every foreign-key column and the column it references are VARCHAR(191).
    for (const [, model] of my.models) {
      for (const f of model.fields.values()) {
        const rel = f.attrs.find((a) => a.startsWith("@relation(") && a.includes("fields:"));
        if (!rel) continue;
        const cols = rel.match(/fields:\[([^\]]+)\]/)![1].split(",");
        const refs = rel.match(/references:\[([^\]]+)\]/)![1].split(",");
        for (const c of cols) expect(nativeType(model.fields.get(c)!), `FK column ${c}`).toBe("VarChar(191)");
        for (const r of refs) expect(nativeType(my.models.get(f.type)!.fields.get(r)!), `${f.type}.${r}`).toBe("VarChar(191)");
      }
    }
  });

  it("never indexes a TEXT column, and keeps every index within InnoDB's 3,072-byte key limit", () => {
    const bytes = (f: Field) => {
      const t = nativeType(f);
      if (t === "Text" || t === "MediumText") return Infinity; // not indexable without a prefix length
      const v = t?.match(/^VarChar\((\d+)\)$/);
      return v ? Number(v[1]) * 4 : 8; // utf8mb4: 4 bytes per character; other columns are small
    };
    for (const [name, model] of my.models) {
      const keys: string[][] = [];
      for (const f of model.fields.values()) if (f.attrs.some((a) => a === "@id" || a.startsWith("@id(") || a.startsWith("@unique"))) keys.push([f.name]);
      for (const a of model.blockAttrs) {
        const cols = a.match(/^@@(?:unique|index|id)\(\[([^\]]+)\]/);
        if (cols) keys.push(cols[1].split(",").map((c) => c.replace(/\(.*$/, "")));
      }
      for (const cols of keys) {
        const total = cols.reduce((sum, c) => sum + bytes(model.fields.get(c)!), 0);
        expect(total, `${name}(${cols.join(", ")})`).toBeLessThanOrEqual(3072);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------

const migrationDirs = readdirSync(MYSQL_MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
/** Migration SQL without `--` comment lines (comments may mention other collations). */
const sqlOf = (dir: string) =>
  readFileSync(path.join(MYSQL_MIGRATIONS, dir, "migration.sql"), "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");

describe("MySQL migrations", () => {
  it("are a separate, MySQL-only history starting with the baseline", () => {
    const lock = readFileSync(path.join(MYSQL_MIGRATIONS, "migration_lock.toml"), "utf8");
    expect(lock).toMatch(/^provider = "mysql"$/m);
    expect(migrationDirs.length).toBeGreaterThan(0);
    expect(migrationDirs[0]).toMatch(/^\d{14}_baseline$/);
    for (const dir of migrationDirs) expect(existsSync(path.join(MYSQL_MIGRATIONS, dir, "migration.sql")), dir).toBe(true);
  });

  it(`use only utf8mb4 / ${COLLATION} — every CREATE TABLE states it; other collations only on the listed columns`, () => {
    const seen = new Map<string, number>();
    for (const dir of migrationDirs) {
      const sql = sqlOf(dir);
      let table = "";
      for (const line of sql.split("\n")) {
        const created = line.match(/CREATE\s+TABLE\s+`(\w+)`/i);
        if (created) table = created[1];
        for (const m of line.matchAll(/\bCOLLATE\s*=?\s*['"`]?(\w+)/gi)) {
          if (/^\s*\)\s*DEFAULT CHARACTER SET/i.test(line)) {
            expect(m[1], `${dir}: table collation`).toBe(COLLATION);
            continue;
          }
          // A column collation: only as listed, inside that table's CREATE TABLE, on Prisma's own line.
          const key = `${table}.${line.match(/^\s*`(\w+)`/)?.[1]}`;
          const allowed = COLUMN_COLLATIONS[key];
          expect(allowed?.collation, `${dir}: unexpected collation ${m[1]} on ${key}`).toBe(m[1]);
          expect(line.trim(), `${dir}: ${key}`).toBe(withColumnCollation(allowed.generated, allowed.collation));
          seen.set(key, (seen.get(key) ?? 0) + 1);
        }
      }
      for (const m of sql.matchAll(/\b(?:CHARACTER\s+SET|CHARSET)\s*=?\s*['"`]?(\w+)/gi)) expect(m[1], `${dir}: charset`).toBe("utf8mb4");
      for (const stmt of sql.split(";").filter((s) => /^\s*CREATE\s+TABLE/i.test(s))) {
        const name = stmt.match(/CREATE\s+TABLE\s+`?(\w+)/i)![1];
        expect(stmt.trimEnd(), `${dir}: table ${name}`).toMatch(new RegExp(`\\)\\s*DEFAULT CHARACTER SET utf8mb4 COLLATE ${COLLATION}$`));
      }
    }
    // Each listed column collation is applied exactly once in the whole history.
    for (const key of Object.keys(COLUMN_COLLATIONS)) expect(seen.get(key), `${key}: column collation`).toBe(1);
  });

  it("together create exactly the schema's tables, each once, with no JSON defaults", () => {
    const all = migrationDirs.map(sqlOf).join("\n");
    const tables = [...all.matchAll(/CREATE TABLE `(\w+)`/g)].map((m) => m[1]).sort();
    const mapped = [...my.models.values()].map((m) => m.blockAttrs.find((a) => a.startsWith("@@map("))!.match(/"(\w+)"/)![1]).sort();
    expect(tables).toEqual(mapped);
    expect(all).not.toMatch(/\bJSON\b[^,\n]*\bDEFAULT\b/i);
    const baseline = sqlOf(migrationDirs[0]);
    expect(baseline).toMatch(/`allowedFileTypes` JSON NOT NULL,/);
    expect(baseline).toMatch(/`selectedOptionIds` JSON NOT NULL,/);
  });

  it("after the baseline, only add new tables (never alter, drop or rename an earlier one)", () => {
    // Later migrations are generated against the previous schema. While they only create new tables
    // (with their indexes and foreign keys), their statements and the baseline's together equal the
    // full schema, which the next test checks without a database. A migration that changes an
    // existing table needs a different drift check, so it fails here first.
    for (const dir of migrationDirs.slice(1)) {
      const sql = sqlOf(dir);
      expect(sql, dir).not.toMatch(/\b(DROP|RENAME)\b/i);
      const created = new Set([...sql.matchAll(/CREATE TABLE `(\w+)`/g)].map((m) => m[1]));
      for (const m of sql.matchAll(/ALTER TABLE `(\w+)`/g)) expect(created.has(m[1]), `${dir}: alters earlier table ${m[1]}`).toBe(true);
      for (const m of sql.matchAll(/CREATE (?:UNIQUE )?INDEX `\w+` ON `(\w+)`/g)) expect(created.has(m[1]), `${dir}: indexes earlier table ${m[1]}`).toBe(true);
    }
  });

  it(
    "baseline plus later migrations match a fresh offline generation from the MySQL schema (apart from the documented collations)",
    () => {
      // `prisma migrate diff --from-empty --to-schema` reads only the schema file; it never connects.
      const fresh = execFileSync(
        process.execPath,
        [
          path.join(root, "node_modules/prisma/build/index.js"),
          "migrate",
          "diff",
          "--config",
          path.join(MYSQL_DIR, "prisma.config.ts"),
          "--from-empty",
          "--to-schema",
          MYSQL_SCHEMA,
          "--script",
        ],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      let expected = fresh
        .replace(/COLLATE utf8mb4_unicode_ci/g, `COLLATE ${COLLATION}`)
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n")
        .trim();
      // The documented column collations: Prisma's generated line must appear exactly once in its
      // table's CREATE TABLE, or this fails rather than comparing loosely.
      for (const [key, { collation, generated }] of Object.entries(COLUMN_COLLATIONS)) {
        const table = key.split(".")[0];
        const stmt = expected.split(";").find((st) => st.includes(`CREATE TABLE \`${table}\``));
        expect(stmt, `${key}: table in fresh output`).toBeDefined();
        const matches = stmt!.split("\n").filter((l) => l.trim() === generated);
        expect(matches.length, `${key}: generated column line`).toBe(1);
        expected = expected.replace(stmt!, stmt!.replace(generated, withColumnCollation(generated, collation)));
      }
      if (migrationDirs.length === 1) {
        expect(sqlOf(migrationDirs[0]).trim()).toBe(expected);
        return;
      }
      // Statement by statement: the fresh output lists all tables first and all foreign keys last,
      // so the history's statements are compared as a sorted list (each must appear exactly once).
      const statements = (sql: string) =>
        sql
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .sort();
      expect(statements(migrationDirs.map(sqlOf).join(";\n"))).toEqual(statements(expected));
    },
    120_000,
  );
});
