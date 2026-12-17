import { testDatabaseUrl } from "../support/test-database-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/server/auth/session";

const fake = vi.hoisted(() => ({
  /** Simulate MySQL, whose collation makes startsWith case-insensitive (PostgreSQL's is case-sensitive). */
  mysql: false,
  existing: [] as string[],
  startsWithQueries: [] as unknown[],
  created: [] as { name: string; status: string }[],
}));

const source = {
  id: "t-1",
  name: "Welcome",
  type: "ASSESSMENT",
  trigger: "On assignment",
  subject: "Welcome to your assessment",
  body: "Hello and welcome.",
  status: "ACTIVE",
  fromName: "Accredian",
  fromEmail: "noreply@example.com",
  replyTo: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

vi.mock("@/server/db", () => {
  const tx = {
    communicationTemplate: {
      create: async ({ data }: { data: { name: string; status: string } }) => {
        fake.created.push(data);
        return { ...source, ...data, id: "t-new" };
      },
    },
    auditLog: { createMany: async () => ({ count: 1 }) },
  };
  return {
    db: {
      communicationTemplate: {
        findUnique: async () => source,
        findMany: async (args: { where: { name: { startsWith: string; mode?: string } } }) => {
          fake.startsWithQueries.push(args.where.name);
          const { startsWith, mode } = args.where.name;
          const ci = mode === "insensitive" || fake.mysql;
          return fake.existing.filter((n) => (ci ? n.toLowerCase().startsWith(startsWith.toLowerCase()) : n.startsWith(startsWith))).map((name) => ({ name }));
        },
      },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)

const { duplicateTemplate } = await import("@/server/services/communication");
const admin = { id: "admin-1", role: "ADMIN", name: "Admin", email: "admin@example.com" } as unknown as SessionUser;

describe("duplicateTemplate copy names", () => {
  beforeEach(() => {
    fake.mysql = false;
    fake.existing = ["Welcome"];
    fake.created.length = 0;
    fake.startsWithQueries.length = 0;
  });

  it('regression: the first copy is "Name (Copy)", as a DRAFT', async () => {
    await duplicateTemplate(admin, "t-1");
    expect(fake.created[0]).toMatchObject({ name: "Welcome (Copy)", status: "DRAFT" });
  });

  it("regression: numbers the next free copy", async () => {
    fake.existing = ["Welcome", "Welcome (Copy)", "Welcome (Copy 2)"];
    await duplicateTemplate(admin, "t-1");
    expect(fake.created[0].name).toBe("Welcome (Copy 3)");
  });

  it("regression (PostgreSQL): the lookup is unchanged — a case-sensitive startsWith, no mode", async () => {
    await duplicateTemplate(admin, "t-1");
    expect(fake.startsWithQueries).toEqual([{ startsWith: "Welcome (Copy" }]);
  });

  it('MySQL: existing "welcome (copy)" and "WELCOME (COPY 2)" take those names, so the copy is "Welcome (Copy 3)"', async () => {
    fake.mysql = true;
    fake.existing = ["Welcome", "welcome (copy)", "WELCOME (COPY 2)"];
    await duplicateTemplate(admin, "t-1");
    expect(fake.created[0].name).toBe("Welcome (Copy 3)");
  });
});
