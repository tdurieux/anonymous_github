import config from "../config";
import { EmailHistoryRecord, sendTrackedEmail } from "./email-history";

// Transactional emails share one layout. It is built to stay out of spam
// folders: a plain-text part with the same words, no images, web fonts,
// tracking pixels or redirect links, every link on the sender's own domain,
// and a short, factual subject line.
export interface EmailItem { label: string; detail: string; }
export interface EmailContent {
  /** Short line that inbox previews show next to the subject. */
  preview: string;
  title: string;
  paragraphs: string[];
  items?: EmailItem[];
  action?: { label: string; url: string };
  /** Shown under the button, for readers whose client hides it. */
  closing?: string[];
  reason: string;
}

const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#171919", SOFT = "#444847", MUTED = "#656C6C", BORDER = "#DCE3E3", CANVAS = "#EEF2F2", ACCENT = "#1F6A64";

export function appUrl(path: string) {
  const base = /^https?:\/\//.test(config.APP_HOSTNAME) ? config.APP_HOSTNAME : `https://${config.APP_HOSTNAME}`;
  return new URL(path, base).href;
}

export function renderEmail(content: EmailContent): { html: string; text: string } {
  const p = (text: string, color = SOFT) => `<p style="margin:0 0 16px;font:15px/1.6 ${FONT};color:${color};">${escape(text)}</p>`;
  const items = content.items?.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;border-collapse:collapse;">${
    content.items.map(item => `<tr><td style="padding:10px 0;border-top:1px solid ${BORDER};font:600 14px/1.5 ${FONT};color:${INK};word-break:break-word;">${escape(item.label)}</td>` +
      `<td style="padding:10px 0 10px 16px;border-top:1px solid ${BORDER};font:14px/1.5 ${FONT};color:${SOFT};text-align:right;white-space:nowrap;">${escape(item.detail)}</td></tr>`).join("")
  }</table>` : "";
  const action = content.action ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;"><tr><td style="border-radius:8px;background:${INK};">` +
    `<a href="${escape(content.action.url)}" style="display:inline-block;padding:12px 22px;font:600 15px/1.2 ${FONT};color:#F7FAF9;text-decoration:none;border-radius:8px;">${escape(content.action.label)}</a>` +
    `</td></tr></table>` + p(`Or open this address: ${content.action.url}`, MUTED).replace(escape(content.action.url),
      `<a href="${escape(content.action.url)}" style="color:${ACCENT};word-break:break-all;">${escape(content.action.url)}</a>`) : "";
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escape(content.title)}</title></head>
<body style="margin:0;padding:0;background:${CANVAS};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escape(content.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${CANVAS};"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="padding:0 4px 16px;font:600 15px/1.2 ${FONT};color:${INK};">Anonymous GitHub</td></tr>
<tr><td style="background:#FFFFFF;border:1px solid ${BORDER};border-radius:12px;padding:32px 28px;">
<h1 style="margin:0 0 16px;font:600 22px/1.3 ${FONT};color:${INK};">${escape(content.title)}</h1>
${content.paragraphs.map(text => p(text)).join("\n")}
${items}${action}${(content.closing || []).map(text => p(text)).join("\n")}
</td></tr>
<tr><td style="padding:16px 4px 0;font:12px/1.6 ${FONT};color:${MUTED};">${escape(content.reason)}</td></tr>
</table></td></tr></table>
</body></html>`;
  const text = [content.title, "", ...content.paragraphs.flatMap(t => [t, ""]),
    ...(content.items?.length ? [...content.items.map(i => `- ${i.label}: ${i.detail}`), ""] : []),
    ...(content.action ? [`${content.action.label}: ${content.action.url}`, ""] : []),
    ...(content.closing || []).flatMap(t => [t, ""]), "--", content.reason, ""].join("\n");
  return { html, text };
}

// A display name reads as a known sender rather than a bare robot address.
export function senderAddress() { return config.EMAIL_FROM.includes("<") ? config.EMAIL_FROM : `Anonymous GitHub <${config.EMAIL_FROM}>`; }
export function emailEnabled() { return !!config.RESEND_API_KEY && !!config.EMAIL_FROM; }

/** Send through Resend with a matching HTML and plain-text body. */
export function sendEmail(metadata: Pick<EmailHistoryRecord, "kind" | "recipient" | "ownerId" | "resourceId" | "resourceKind">,
  subject: string, content: EmailContent, idempotencyKey: string) {
  const { html, text } = renderEmail(content);
  return sendTrackedEmail(metadata, "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ from: senderAddress(), to: [metadata.recipient], subject, html, text }),
  });
}
