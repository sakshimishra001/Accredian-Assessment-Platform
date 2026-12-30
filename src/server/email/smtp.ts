import nodemailer from "nodemailer";
import type { DeliveryOutcome, EmailMessage, EmailProvider } from "./index";

/*
 * Email through an SMTP relay — Google Workspace's SMTP relay service (smtp-relay.gmail.com) in
 * production — with nodemailer.
 *
 * Sender: every email goes out From the configured SMTP_FROM address (the relay only accepts senders
 * of the Workspace domain, and SPF/DKIM/DMARC align on it). The template's display name is kept; its
 * own address, when different, becomes Reply-To so replies still reach it.
 *
 * Outcomes, for the outbox's retry logic (outbox.ts):
 *   accepted by the relay                     → SENT (with the relay's message id)
 *   4xx reply, network or TLS failure, timeout → FAILED, retried with backoff
 *   authentication failure                    → FAILED, retried (a settings problem fixed by ops
 *                                               shouldn't permanently lose the email)
 *   other 5xx reply (recipient or message refused), invalid message → FAILED permanently, no retry
 *
 * One connection per email (no pool): nothing stays open between outbox passes, and a stuck
 * connection can't outlive SMTP_TIMEOUT_MS, which is far below the outbox lease.
 */

export type SmtpTls = "starttls" | "implicit" | "none";

export interface SmtpOptions {
  host: string;
  port: number;
  /** starttls: plain connect, then STARTTLS is required. implicit: TLS from the start (port 465). none: local mail catchers only. */
  tls: SmtpTls;
  user?: string;
  password?: string;
  /** The envelope and header From address (e.g. noreply@your-domain). */
  from: string;
  /** Connection, greeting and socket inactivity limit. */
  timeoutMs: number;
}

/** What the transport needs to do; nodemailer's transporter, or a fake in tests. */
export interface MailTransport {
  sendMail(mail: Record<string, unknown>): Promise<{ messageId?: string; rejected?: unknown[] }>;
}

/** Most of an error text kept on the log row (the outbox stores up to 1000 characters). */
const ERROR_MAX = 500;

/** Network, DNS, TLS and timeout failures nodemailer reports: transient. */
const TRANSIENT_CODES = new Set(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "ECONNRESET", "ECONNREFUSED", "EPIPE", "EAUTH", "EPROTOCOL"]);
/** Problems with the message itself: sending it again gives the same answer. */
const PERMANENT_CODES = new Set(["EENVELOPE", "EMESSAGE"]);

/** The outbox outcome for a failed send. */
export function smtpFailure(err: unknown): Extract<DeliveryOutcome, { status: "FAILED" }> {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : undefined;
  const responseCode = typeof e.responseCode === "number" ? e.responseCode : undefined;
  const text = (typeof e.message === "string" ? e.message : "SMTP error").replace(/\s+/g, " ").trim();
  const error = `SMTP ${[responseCode, code].filter(Boolean).join(" ") || "error"}: ${text}`.slice(0, ERROR_MAX);
  if (code === "EAUTH") return { status: "FAILED", error };
  if (responseCode !== undefined && responseCode >= 500 && responseCode < 600) return { status: "FAILED", error, permanent: true };
  if (responseCode !== undefined && responseCode >= 400 && responseCode < 500) return { status: "FAILED", error };
  if (code && PERMANENT_CODES.has(code)) return { status: "FAILED", error, permanent: true };
  if (code && TRANSIENT_CODES.has(code)) return { status: "FAILED", error };
  return { status: "FAILED", error };
}

export function createSmtpTransport(o: SmtpOptions): MailTransport {
  return nodemailer.createTransport({
    host: o.host,
    port: o.port,
    secure: o.tls === "implicit",
    requireTLS: o.tls === "starttls",
    ignoreTLS: o.tls === "none",
    auth: o.user ? { user: o.user, pass: o.password ?? "" } : undefined,
    connectionTimeout: o.timeoutMs,
    greetingTimeout: o.timeoutMs,
    socketTimeout: o.timeoutMs,
    tls: { minVersion: "TLSv1.2" },
  });
}

export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";

  constructor(
    private readonly options: SmtpOptions,
    private readonly transport: MailTransport = createSmtpTransport(options),
  ) {}

  async send(message: EmailMessage): Promise<DeliveryOutcome> {
    const from = this.options.from;
    const templateAddress = message.from.email.trim();
    const replyTo = message.replyTo?.trim() || (templateAddress && templateAddress.toLowerCase() !== from.toLowerCase() ? templateAddress : undefined);
    try {
      const info = await this.transport.sendMail({
        from: { name: message.from.name, address: from },
        to: message.to,
        replyTo,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      if (info.rejected && info.rejected.length > 0) return { status: "FAILED", error: "SMTP: the relay refused the recipient.", permanent: true };
      return { status: "SENT", messageId: info.messageId ?? "" };
    } catch (err) {
      return smtpFailure(err);
    }
  }
}
