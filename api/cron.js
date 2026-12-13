// Daily job (vercel.json "crons", 08:00 India time). Vercel calls it with "Authorization: Bearer <CRON_SECRET>".
// 1. "You can give again" emails  2. Reminders for tomorrow's bookings  3. Closes requests past their date.
import { send } from './_lib/http.js';
import { q } from './_lib/db.js';
import { sendMail, esc, siteUrl } from './_lib/mail.js';

const fmtWhen = (ts) => new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return send(res, 401, { error: 'Not allowed.' });
  const out = { eligible: 0, booking_reminders: 0, closed_requests: 0, errors: 0 };
  const base = siteUrl(req);
  const started = Date.now();
  const timeLeft = () => Date.now() - started < 45_000; // stop sending before Vercel's 60 s limit; the rest go tomorrow
  try {
    const eligible = await q(`WITH last AS (SELECT donor_id, max(donated_on) AS last FROM donations GROUP BY donor_id)
      SELECT d.id, d.name, d.email, l.last::text AS last FROM donors d JOIN last l ON l.donor_id = d.id
      WHERE d.email_verified AND d.available
        AND l.last + CASE WHEN d.sex = 'male' THEN 90 ELSE 120 END <= (now() AT TIME ZONE 'Asia/Kolkata')::date
        AND (d.reminded_for IS NULL OR d.reminded_for < l.last)
      LIMIT 80`);
    for (const d of eligible) {
      if (!timeLeft()) break;
      try {
        await sendMail({ to: d.email, subject: 'You can give blood again', title: 'Your body is ready again',
          html: `<p>Hi ${esc(d.name)},</p><p>It has been long enough since your last donation on ${esc(d.last)}. You can give again whenever you are ready.</p>
                 <p style="margin:22px 0"><a href="${base}/book" style="background:#D7192A;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:bold">Book a slot</a></p>` });
        await q('UPDATE donors SET reminded_for = $2 WHERE id = $1', [d.id, d.last]);
        out.eligible++;
      } catch (e) { console.error(e); out.errors++; }
    }

    const soon = await q(`SELECT b.id, d.name, d.email, s.place, s.address, s.city, s.starts_at FROM bookings b
      JOIN donors d ON d.id = b.donor_id JOIN slots s ON s.id = b.slot_id
      WHERE b.status = 'booked' AND NOT b.reminded AND s.starts_at BETWEEN now() AND now() + interval '36 hours' LIMIT 150`);
    for (const b of soon) {
      if (!timeLeft()) break;
      try {
        await sendMail({ to: b.email, subject: `Reminder: your donation slot, ${fmtWhen(b.starts_at)}`, title: 'See you soon',
          html: `<p>Hi ${esc(b.name)}, a reminder that you are booked at <b>${esc(b.place)}</b> (${esc(b.address || b.city)}) on ${esc(fmtWhen(b.starts_at))}.</p>
                 <p>Eat a proper meal, drink water, bring a photo ID. Can't make it? <a href="${base}/book" style="color:#D7192A">Cancel here</a> so someone else can take the slot.</p>` });
        await q('UPDATE bookings SET reminded = TRUE WHERE id = $1', [b.id]);
        out.booking_reminders++;
      } catch (e) { console.error(e); out.errors++; }
    }

    const closed = await q(`UPDATE blood_requests SET status = 'closed'
      WHERE status IN ('open', 'pending') AND needed_by IS NOT NULL AND needed_by < (now() AT TIME ZONE 'Asia/Kolkata')::date - 1 RETURNING id`);
    out.closed_requests = closed.length;
    await q(`DELETE FROM login_codes WHERE expires_at < now() - interval '1 day'`);
    await q(`DELETE FROM rate_hits WHERE window_start < now() - interval '2 days'`);
    // Safety net: recount seats from the real bookings in case anything ever drifted.
    out.seats_fixed = (await q('SELECT sp_reconcile_seats() AS n'))[0].n;
    send(res, 200, out);
  } catch (e) {
    console.error(e);
    send(res, 500, { ...out, error: 'Cron failed.' });
  }
}
