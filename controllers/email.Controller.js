import { createTransport } from 'nodemailer';

/**
 * Contact form → an email to the shop's inbox.
 *
 * Render's free plan blocks outgoing SMTP (ports 25/465/587) since Sept 2025,
 * so on the live server mail goes through Resend's HTTPS API instead.
 * Settings (environment variables, never in code):
 *   RESEND_API_KEY      — Resend API key (live server). Preferred when set.
 *   CONTACT_TO          — inbox that receives contact messages.
 *   CONTACT_FROM        — optional sender; default "KŌRA Contact <onboarding@resend.dev>"
 *                         (Resend's test sender can only deliver to the account's own email).
 *   GMAIL_USER / GMAIL_APP_PASSWORD — optional SMTP fallback for local development.
 */

const LIMITS = { name: 60, email: 120, phone: 30, subject: 80, message: 4000 };
const SUBJECTS = ['An order or delivery', 'Sizing and fit', 'Fabric and care', 'Something else'];

// Basic per-visitor rate limit: contact forms attract spam bots.
const WINDOW_MS = 10 * 60_000, LIMIT = 5;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter(t => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v[v.length - 1] > WINDOW_MS) hits.delete(k);
  return recent.length > LIMIT;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max); // no header injection
const fail = (res, status, message, field) => res.status(status).json({ success: false, message, field });

function buildEmail(f) {
  const rows = [
    ['Name', `${f.firstName} ${f.lastName}`],
    ['Email', f.email],
    ['Phone', f.phone || 'Not given'],
    ['About', f.subject],
  ];
  const html = `<!doctype html><html><body style="margin:0;background:#f6f2ea;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#14110e">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px">
    <p style="margin:0;font-family:Georgia,serif;font-size:24px;letter-spacing:4px">KŌRA</p>
    <p style="margin:4px 0 24px;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#7c766b">New message from the contact form</p>
    <div style="background:#fff;border:1px solid #e4ddd0;border-radius:10px;padding:20px">
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        ${rows.map(([k, v]) => `<tr><td style="padding:6px 0;color:#7c766b;width:90px;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}
      </table>
      <div style="margin-top:16px;padding-top:16px;border-top:1px solid #e4ddd0;font-size:14px;line-height:1.6;white-space:pre-wrap">${esc(f.message)}</div>
    </div>
    <p style="margin:16px 0 0;font-size:12px;color:#7c766b">Reply to this email to answer ${esc(f.firstName)} directly.</p>
  </div></body></html>`;
  const text = `New message from the KŌRA contact form\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${f.message}\n`;
  return { subject: `Contact: ${f.subject} — ${f.firstName} ${f.lastName}`, html, text };
}

async function sendWithResend({ to, from, replyTo, subject, html, text }) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, html, text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function sendWithGmail({ to, replyTo, subject, html, text }) {
  const transporter = createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
  });
  await transporter.sendMail({ from: `KŌRA Contact <${process.env.GMAIL_USER}>`, to, replyTo, subject, html, text });
}

export async function sendEmail(req, res) {
  const visitor = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.ip;
  if (rateLimited(visitor)) return fail(res, 429, 'That’s a lot of messages in a short time. Please try again in a few minutes.');

  const f = {
    firstName: clean(req.body?.firstName, LIMITS.name),
    lastName: clean(req.body?.lastName, LIMITS.name),
    email: clean(req.body?.email, LIMITS.email).toLowerCase(),
    phone: clean(req.body?.phone, LIMITS.phone),
    subject: clean(req.body?.subject, LIMITS.subject),
    message: String(req.body?.message ?? '').trim().slice(0, LIMITS.message),
  };
  if (!f.firstName) return fail(res, 400, 'Enter your first name.', 'firstName');
  if (!f.lastName) return fail(res, 400, 'Enter your last name.', 'lastName');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return fail(res, 400, 'Enter an email address we can reply to.', 'email');
  if (!SUBJECTS.includes(f.subject)) f.subject = 'Something else';
  if (f.message.length < 10) return fail(res, 400, 'Write a little more so we can help (at least 10 characters).', 'message');

  const to = process.env.CONTACT_TO || process.env.GMAIL_USER;
  if (!to || (!process.env.RESEND_API_KEY && !(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD))) {
    console.error('Contact email is not configured (set RESEND_API_KEY and CONTACT_TO).');
    return fail(res, 503, 'Messages can’t be sent right now. Please try again later.');
  }

  const mail = { to, replyTo: f.email, from: process.env.CONTACT_FROM || 'KŌRA Contact <onboarding@resend.dev>', ...buildEmail(f) };
  try {
    if (process.env.RESEND_API_KEY) await sendWithResend(mail);
    else await sendWithGmail(mail);
    res.status(200).json({ success: true, message: 'Message sent.' });
  } catch (error) {
    console.error('Contact email failed:', String(error?.message ?? error).slice(0, 300));
    fail(res, 502, 'Your message didn’t send. Please try again in a moment.');
  }
}
