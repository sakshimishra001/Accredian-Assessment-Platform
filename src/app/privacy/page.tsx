import type { Metadata } from "next";
import Link from "next/link";
import { Logo } from "@/components/proto/app-shell";
import { ProctoringNoticeText } from "@/components/privacy/proctoring-notice";

export const metadata: Metadata = { title: "Privacy notice" };

/** Public page: the proctoring privacy notice learners agree to before a proctored exam (WP7). */
export default function PrivacyPage() {
  return (
    <div className="flex min-h-screen justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-2xl">
        <Link href="/" className="mb-8 inline-flex">
          <Logo />
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Privacy notice: proctored exams</h1>
        <div className="mt-6 rounded-lg border bg-card p-5">
          <ProctoringNoticeText />
        </div>
      </div>
    </div>
  );
}
