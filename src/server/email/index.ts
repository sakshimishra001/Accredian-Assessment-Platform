import "server-only";
import { env } from "../env";
import { SmtpEmailProvider } from "./smtp";

/*
 * Email provider abstraction: the communication service hands an EmailMessage to whichever
 * provider is configured and records the outcome the provider reports.
 *
 *   smtp             — sends through an SMTP relay (Google Workspace SMTP relay; smtp.ts).
 *   outbox (default) — sends nothing; each email is recorded as NOT_DELIVERED.
 *   test             — the same, and keeps the messages in memory for tests to inspect.
 */

export interface EmailMessage {
  to: string;
  from: { name: string; email: string };
  replyTo?: string | null;
  subject: string;
  text: string;
  html: string;
}

export type DeliveryOutcome =
  | { status: "SENT"; messageId: string }
  /** permanent: sending again would get the same refusal (e.g. recipient rejected), so it isn't retried. */
  | { status: "FAILED"; error: string; permanent?: boolean }
  | { status: "NOT_DELIVERED"; reason: string };

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<DeliveryOutcome>;
}

const NO_SERVICE = "No email service is configured; the email was recorded but not sent.";

/** Records nothing externally and sends nothing. */
export class OutboxEmailProvider implements EmailProvider {
  readonly name = "outbox";
  async send(): Promise<DeliveryOutcome> {
    return { status: "NOT_DELIVERED", reason: NO_SERVICE };
  }
}

/** For tests: never sends; keeps every message so tests can assert on content and count. */
export class TestEmailProvider implements EmailProvider {
  readonly name = "test";
  readonly messages: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<DeliveryOutcome> {
    this.messages.push(message);
    return { status: "NOT_DELIVERED", reason: NO_SERVICE };
  }
}

let provider: EmailProvider | undefined;

/** The configured email provider (EMAIL_PROVIDER), created once per process. */
export function emailProvider(): EmailProvider {
  provider ??= createProvider();
  return provider;
}

function createProvider(): EmailProvider {
  const e = env();
  if (e.EMAIL_PROVIDER === "test") return new TestEmailProvider();
  if (e.EMAIL_PROVIDER === "smtp") {
    // env.ts guarantees SMTP_HOST and SMTP_FROM are set when EMAIL_PROVIDER is "smtp".
    return new SmtpEmailProvider({
      host: e.SMTP_HOST!,
      port: e.SMTP_PORT,
      tls: e.SMTP_TLS,
      user: e.SMTP_USER,
      password: e.SMTP_PASSWORD,
      from: e.SMTP_FROM!,
      timeoutMs: e.SMTP_TIMEOUT_MS,
    });
  }
  return new OutboxEmailProvider();
}
