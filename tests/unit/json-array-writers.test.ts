import { testDatabaseUrl } from "../support/test-database-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * A1: every paper-item writer states allowedFileTypes explicitly ([] unless configured), instead of
 * relying on PostgreSQL's DEFAULT '{}' — the MySQL JSON column has no database default. Writes are
 * captured from an in-memory transaction; the stored rows are otherwise unchanged.
 */

type Row = Record<string, unknown>;
const written = vi.hoisted(() => ({ paperQuestions: [] as Row[], sections: [] as Row[] }));

function makeTx() {
  let seq = 0;
  return {
    course: { count: async () => 1 },
    question: {
      create: async ({ data }: { data: Row & { options: { create: Row[] } } }) => ({
        ...data,
        id: `q-${++seq}`,
        version: 1,
        guidance: data.guidance ?? null,
        topic: data.topic ?? null,
        options: data.options.create.map((o, i) => ({ ...o, id: `o-${seq}-${i}` })),
      }),
      createMany: async ({ data }: { data: Row[] }) => ({ count: data.length }),
    },
    questionOption: { createMany: async ({ data }: { data: Row[] }) => ({ count: data.length }) },
    questionPaper: { findUnique: async () => ({ id: "paper-1", courseId: "course-1", status: "DRAFT", _count: { assessments: 0 } }), update: async () => ({}) },
    paperSection: {
      findMany: async () => written.sections,
      createMany: async ({ data }: { data: Row[] }) => (written.sections.push(...data), { count: data.length }),
    },
    paperQuestion: {
      aggregate: async () => ({ _max: { position: null } }),
      create: async ({ data }: { data: Row }) => (written.paperQuestions.push(data), { id: `pq-${++seq}`, questionId: data.questionId ?? null, position: data.position }),
      createMany: async ({ data }: { data: Row[] }) => (written.paperQuestions.push(...data), { count: data.length }),
      findMany: async () => [],
      groupBy: async () => [],
    },
    auditLog: { create: async () => ({}), createMany: async ({ data }: { data: Row[] }) => ({ count: data.length }) },
  };
}

vi.mock("@/server/db", () => ({ db: { $transaction: async (fn: (tx: unknown) => unknown) => fn(makeTx()) } }));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)

const { insertPaperQuestion, insertPaperGroup } = await import("@/server/services/question-papers");
const { parseQuestionImport, saveImportToPaper } = await import("@/server/services/question-import");
const { questionInputSchema } = await import("@/lib/validation/question");
const { TEMPLATE_COLUMNS } = await import("@/lib/papers/import-template");
type Tx = Parameters<typeof insertPaperGroup>[0];

const admin = { id: "admin", email: "a@example.com", name: "Admin", role: "ADMIN" as const };

beforeEach(() => {
  written.paperQuestions.length = 0;
  written.sections.length = 0;
});

describe("paper editor writers", () => {
  it("insertPaperQuestion (question-papers.ts) writes allowedFileTypes: []", async () => {
    const data = questionInputSchema.parse({
      type: "MCQ_SINGLE",
      text: "Which is right?",
      marks: 2,
      negativeMarks: 0,
      difficulty: "MEDIUM",
      options: [
        { text: "A", isCorrect: true },
        { text: "B", isCorrect: false },
      ],
    });
    await insertPaperQuestion(makeTx() as unknown as Tx, "admin", { id: "paper-1", courseId: "course-1" }, "section-1", null, data);
    expect(written.paperQuestions).toHaveLength(1);
    expect(written.paperQuestions[0]).toMatchObject({ paperId: "paper-1", sectionId: "section-1", allowedFileTypes: [] });
  });

  it("insertPaperGroup (question-papers.ts) writes allowedFileTypes: []", async () => {
    await insertPaperGroup(makeTx() as unknown as Tx, "paper-1", "section-1", { groupType: "CASE_STUDY", text: "A patient presents…", passage: null });
    expect(written.paperQuestions).toEqual([expect.objectContaining({ groupType: "CASE_STUDY", parentId: null, allowedFileTypes: [] })]);
  });
});

describe("bulk import writer (question-import.ts)", () => {
  it("writes allowedFileTypes: [] on every imported question and group row", async () => {
    const row = (r: Record<string, string>) => TEMPLATE_COLUMNS.map((c) => r[c] ?? "").join(",");
    const mcq = { type: "MCQ_SINGLE", option_a: "A", option_b: "B", correct: "A", marks: "1" };
    const csv = [
      TEMPLATE_COLUMNS.join(","),
      row({ section: "Section A", question: "Standalone question", ...mcq }),
      row({ section: "Section A", group: "g1", group_type: "CASE_STUDY", group_text: "Case prompt", question: "Sub-question 1", ...mcq }),
      row({ section: "Section A", group: "g1", question: "Sub-question 2", ...mcq }),
    ].join("\n");
    const parsed = parseQuestionImport(admin, { fileName: "paper.csv", content: csv });
    expect(parsed.issues).toEqual([]);

    await saveImportToPaper(admin, "paper-1", { ...parsed.payload, sourceFileName: "paper.csv" });

    const groups = written.paperQuestions.filter((r) => r.groupType);
    const questions = written.paperQuestions.filter((r) => r.questionId);
    expect(groups).toHaveLength(1);
    expect(questions).toHaveLength(3);
    for (const r of written.paperQuestions) expect(r.allowedFileTypes).toEqual([]);
  });
});
