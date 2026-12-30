/*
 * The proctoring privacy notice learners must agree to before a proctored exam (WP7), and the
 * public privacy page (/privacy). Shared by the server (which records the version agreed to) and the
 * exam page (which shows the text).
 *
 * DRAFT: written by the development team from what the platform actually collects. Legal must
 * approve or replace the wording before real learners use it. To publish new wording, edit the
 * sections below and change PROCTORING_NOTICE_VERSION: the server then accepts only consent to the new
 * version, and every consent row records which version the learner saw.
 */

export const PROCTORING_NOTICE_VERSION = "2026-12-28-draft";

/** Shown when the notice hasn't been approved by legal yet (remove once it has). */
export const PROCTORING_NOTICE_IS_DRAFT = true;

export interface NoticeSection {
  heading: string;
  paragraphs: string[];
}

export const PROCTORING_NOTICE: readonly NoticeSection[] = [
  {
    heading: "What is collected during a proctored exam",
    paragraphs: [
      "When an exam is proctored, the platform records how the exam is taken so that its integrity can be reviewed. Depending on the exam's settings this can include: still photos from your camera and of your shared screen, taken at random moments (at least a minute apart); whether a face is visible in the camera; when you leave the exam window, exit fullscreen, or copy, cut or paste (never what you copied); and notes or messages from the proctors.",
      "No video or audio is recorded. Your camera and screen are only used while the exam is open.",
    ],
  },
  {
    heading: "Why it is collected",
    paragraphs: ["To check that the exam was taken fairly and to review any concerns raised by proctors or examiners."],
  },
  {
    heading: "Who can see it",
    paragraphs: ["Administrators and the proctors assigned to your exam. Examiners marking your answers do not see the photos. It is never sold or shared for marketing."],
  },
  {
    heading: "How long it is kept",
    paragraphs: [
      "Camera and screen photos are deleted automatically 24 hours after your attempt ends. The record of events (for example, that you left the exam window) and proctor notes are kept with your exam record.",
      "Data is stored in India (Google Cloud, Mumbai).",
    ],
  },
  {
    heading: "Your choices and rights",
    paragraphs: [
      "You can decline. If you do, you cannot take this proctored exam; contact your exam coordinator to discuss alternatives.",
      "You can ask to see the personal data held about you, or ask for it to be corrected or deleted, by contacting your exam coordinator or the programme office. Some records must be kept as part of your academic record.",
    ],
  },
];
