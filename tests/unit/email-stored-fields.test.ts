import { testDatabaseUrl } from "../support/test-database-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { charCount, fitSubject, PROVIDER_MESSAGE_ID_MAX_CHARS, SUBJECT_MAX_CHARS, storableProviderMessageId } from "@/server/email/stored-fields";

describe("fitSubject (CommunicationLog.subject, VARCHAR(512))", () => {
  it("keeps any subject of up to 512 characters exactly", () => {
    expect(fitSubject("Your results are ready")).toEqual({ subject: "Your results are ready", truncated: false, originalChars: 22 });
    const max = "s".repeat(SUBJECT_MAX_CHARS);
    expect(fitSubject(max)).toEqual({ subject: max, truncated: false, originalChars: 512 });
  });

  it("shortens a longer subject to 512 characters: the first 511 plus an ellipsis", () => {
    const long = "a".repeat(600);
    const fitted = fitSubject(long);
    expect(fitted.truncated).toBe(true);
    expect(fitted.originalChars).toBe(600);
    expect(charCount(fitted.subject)).toBe(512);
    expect(fitted.subject).toBe("a".repeat(511) + "…");
  });

  it("counts characters as MySQL does (code points) and never splits an emoji", () => {
    const emoji = "🎓".repeat(512); // 1,024 UTF-16 units, 512 characters
    expect(fitSubject(emoji)).toMatchObject({ subject: emoji, truncated: false });
    const fitted = fitSubject("🎓".repeat(513));
    expect(fitted.subject).toBe("🎓".repeat(511) + "…");
    expect(fitted.subject).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone surrogate
  });
});

describe("storableProviderMessageId (CommunicationLog.providerMessageId, VARCHAR(191))", () => {
  it("stores an id of up to 191 characters exactly", () => {
    expect(storableProviderMessageId("<0102018f.abc@email.amazonses.com>")).toEqual({ value: "<0102018f.abc@email.amazonses.com>", dropped: false });
    const max = "m".repeat(PROVIDER_MESSAGE_ID_MAX_CHARS);
    expect(storableProviderMessageId(max)).toEqual({ value: max, dropped: false });
  });

  it("drops (never truncates) a longer id: a cut-down id would point at a different message", () => {
    expect(storableProviderMessageId("m".repeat(192))).toEqual({ value: null, dropped: true });
  });

  it("no id: null, not reported as dropped", () => {
    expect(storableProviderMessageId(null)).toEqual({ value: null, dropped: false });
    expect(storableProviderMessageId(undefined)).toEqual({ value: null, dropped: false });
  });
});

// ---------------------------------------------------------------------------------------------
// The outbox applies both limits before writing (database and provider mocked).
// ---------------------------------------------------------------------------------------------

const fake = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  updates: [] as { where: { id: string }; data: Record<string, unknown> }[],
  messageId: "",
}));

vi.mock("@/server/db", () => {
  const db = {
    communicationLog: {
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        fake.created.push(...data);
        return { count: data.length };
      },
      // The pass reads each claimed row's lease, then reads and writes it under that lease.
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, lockedUntil: new Date("2030-01-01T00:05:00Z") })),
      findFirst: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: "SENDING",
        lockedUntil: new Date("2030-01-01T00:05:00Z"),
        attempts: 1,
        recipientEmail: "learner@example.com",
        fromName: "Accredian",
        fromEmail: "noreply@example.com",
        replyTo: null,
        subject: "Results",
        textBody: "Body",
        htmlBody: "<p>Body</p>",
      }),
      updateMany: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        fake.updates.push(args);
        return { count: 1 };
      },
    },
    // Outbox claim: PostgreSQL runs one UPDATE … RETURNING; MySQL (DB_PROVIDER=mysql, test:unit:mysql)
    // locks with SELECT … FOR UPDATE SKIP LOCKED and updates inside a transaction.
    $queryRaw: async () => [{ id: "log-1" }],
    $executeRaw: async () => 1,
    $transaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  };
  return { db };
});
vi.mock("@/server/email/index", () => ({
  emailProvider: () => ({ name: "fake-provider", send: async () => ({ status: "SENT", messageId: fake.messageId }) }),
}));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)

const { enqueueEmails, deliverPendingEmails } = await import("@/server/email/outbox");

const email = (subject: string) => ({
  assessmentId: "assessment-1",
  event: "RESULT_PUBLISHED" as const,
  templateId: "template-1",
  recipientUserId: "user-1",
  recipientEmail: "learner@example.com",
  subject,
  fromName: "Accredian",
  fromEmail: "noreply@example.com",
  textBody: "The full body stays as written.",
  htmlBody: "<p>The full body stays as written.</p>",
  dedupeKey: "RESULT_PUBLISHED:attempt-1",
});

describe("outbox: subject and provider message id fit their columns", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fake.created.length = 0;
    fake.updates.length = 0;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("regression: a normal email is recorded exactly as given, without a warning", async () => {
    await enqueueEmails([email("Your results are ready")], new Date("2026-12-03T10:00:00Z"));
    expect(fake.created).toEqual([{ ...email("Your results are ready"), status: "PENDING", nextAttemptAt: new Date("2026-12-03T10:00:00Z") }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a long rendered subject is shortened and logged with ids and lengths only; the body is untouched", async () => {
    const subject = "Results for " + "Very Long Assessment Name ".repeat(30);
    await enqueueEmails([email(subject)]);
    const row = fake.created[0];
    expect(charCount(row.subject as string)).toBe(512);
    expect(row.subject).toBe(Array.from(subject).slice(0, 511).join("") + "…");
    expect(row.textBody).toBe("The full body stays as written.");
    expect(row.status).toBe("PENDING");
    expect(warn).toHaveBeenCalledOnce();
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain("assessment-1");
    expect(logged).toContain(String(charCount(subject)));
    expect(logged).not.toContain("learner@example.com");
    expect(logged).not.toContain("Very Long Assessment Name");
  });

  it("a failed (unsendable) email is fitted the same way", async () => {
    await enqueueEmails([{ ...email("x".repeat(700)), failure: "No valid address" }]);
    expect(fake.created[0]).toMatchObject({ status: "FAILED", error: "No valid address" });
    expect(charCount(fake.created[0].subject as string)).toBe(512);
  });

  it("regression: a normal provider message id is stored as SENT", async () => {
    fake.messageId = "msg-123";
    await deliverPendingEmails();
    expect(fake.updates[0].data).toMatchObject({ status: "SENT", providerMessageId: "msg-123", provider: "fake-provider" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("an over-long provider message id: the email is still SENT, the id stored as null and the condition logged", async () => {
    fake.messageId = "m".repeat(300);
    await deliverPendingEmails();
    expect(fake.updates[0].data).toMatchObject({ status: "SENT", providerMessageId: null });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][1]).toMatchObject({ communicationLogId: "log-1", provider: "fake-provider", length: 300, maxChars: 191 });
  });
});
