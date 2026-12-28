import { PROCTORING_NOTICE, PROCTORING_NOTICE_IS_DRAFT, PROCTORING_NOTICE_VERSION } from "@/lib/proctoring/privacy-notice";

/** The proctoring privacy notice text (WP7), shown before a proctored exam and on /privacy. */
export function ProctoringNoticeText() {
  return (
    <div className="grid gap-3 text-sm">
      {PROCTORING_NOTICE.map((section) => (
        <section key={section.heading}>
          <h3 className="font-medium">{section.heading}</h3>
          {section.paragraphs.map((p, i) => (
            <p key={i} className="mt-1 text-muted-foreground">
              {p}
            </p>
          ))}
        </section>
      ))}
      <p className="text-xs text-muted-foreground">
        Notice version {PROCTORING_NOTICE_VERSION}
        {PROCTORING_NOTICE_IS_DRAFT ? " (draft, pending legal review)" : ""}
      </p>
    </div>
  );
}
