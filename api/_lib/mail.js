// Email through Gmail SMTP (or any SMTP server). Needs SMTP_USER + SMTP_PASS (a Gmail app password).
// With no SMTP settings on your Mac, emails are printed to the terminal instead of sent.
import nodemailer from 'nodemailer';

let transport;

export const mailConfigured = () => !!(process.env.SMTP_USER && process.env.SMTP_PASS);
export const devMailMode = () => !mailConfigured() && !process.env.VERCEL;

function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      // Hard time limits: a slow or down mail server must never hang a page for minutes.
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 15000,
    });
  }
  return transport;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const host = req?.headers?.['x-forwarded-host'] || req?.headers?.host;
  if (host) return (process.env.VERCEL ? 'https://' : 'http://') + host;
  return 'https://savepulse-app.vercel.app';
}

/** Brand wrapper so every email looks like SavePulse. `html` is trusted markup built with esc(). */
function layout(title, html) {
  return `<!doctype html><html><body style="margin:0;background:#FFE4E6;font-family:Arial,Helvetica,sans-serif;color:#140306">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:18px;overflow:hidden">
<tr><td style="background:#D7192A;color:#fff;padding:20px 28px;font-size:20px;font-weight:bold;letter-spacing:-.5px">&#x1FA78; SavePulse</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.25">${esc(title)}</h1>
<div style="font-size:15px;line-height:1.6">${html}</div>
</td></tr>
<tr><td style="padding:16px 28px;background:#3A0711;color:#FF8A94;font-size:12px">SavePulse · Give blood. Pass it on.<br>You get this email because you used SavePulse. Reply to this email if you think it reached you by mistake.</td></tr>
</table></td></tr></table></body></html>`;
}

/**
 * Send one email. `to` can be a string; `bcc` an array (used for donor alerts so donors never see each other).
 * Returns { sent: true } or { dev: true } when printing to the terminal.
 */
export async function sendMail({ to, bcc, subject, title, html, text, replyTo }) {
  if (!mailConfigured()) {
    if (process.env.VERCEL) throw new Error('Email is not set up: add SMTP_USER and SMTP_PASS in Vercel.');
    console.log(`\n[mail:dev] to=${to || '(none)'} bcc=${(bcc || []).length} subject="${subject}"\n${text || ''}\n`);
    return { dev: true };
  }
  await getTransport().sendMail({
    from: `"SavePulse" <${process.env.SMTP_USER}>`,
    to: to || process.env.SMTP_USER,
    bcc, subject, replyTo,
    text: text || subject,
    html: layout(title || subject, html || esc(text || '')),
  });
  return { sent: true };
}

export const adminEmail = () => process.env.ADMIN_EMAIL || process.env.SMTP_USER || '';
