// /api/public?action=stats | slots | requests (GET)  ·  request | camp (POST)
// Everything here works without logging in.
import { router, clientIp, send } from './_lib/http.js';
import { q, one, ping } from './_lib/db.js';
import { sendMail, adminEmail, esc, siteUrl, mailConfigured } from './_lib/mail.js';
import * as R from './_lib/rules.js';

const row = (label, value) => `<tr><td style="padding:4px 14px 4px 0;color:#7a4a52">${esc(label)}</td><td style="padding:4px 0"><b>${esc(value)}</b></td></tr>`;
export const table = (pairs) => `<table cellpadding="0" cellspacing="0" style="font-size:14px">${pairs.map(([a, b]) => row(a, b ?? '—')).join('')}</table>`;

/** A random key the browser makes once per form fill. The same key twice = the same request, saved once. */
const clientKey = (v) => (/^[\w-]{8,64}$/.test(String(v || '')) ? String(v) : null);

/** Short CDN cache: a crowd of visitors is served from Vercel's edge, the database sees about one read per 15 s. */
const edgeCache = (res, s = 15) => res.setHeader('Cache-Control', `public, s-maxage=${s}, stale-while-revalidate=120, stale-if-error=600`);

export default router({
  async 'GET health'({ res }) {
    // For uptime monitors: 200 when the database answers, 503 when it does not.
    const out = { ok: true, time: new Date().toISOString(), email: mailConfigured(), admin: !!process.env.ADMIN_PASSWORD, db_ms: null };
    try { out.db_ms = await ping(); }
    catch { out.ok = false; }
    send(res, out.ok ? 200 : 503, out);
  },

  async 'GET stats'({ res }) {
    const s = await one(`SELECT
      (SELECT count(*) FROM donors WHERE email_verified)::int AS donors,
      (SELECT count(*) FROM donations)::int AS donations,
      (SELECT coalesce(sum(units), 0) FROM donations)::float AS units,
      (SELECT count(*) FROM blood_requests WHERE status = 'open')::int AS open_requests,
      (SELECT count(*) FROM blood_requests WHERE status = 'fulfilled')::int AS fulfilled_requests,
      (SELECT count(*) FROM camps WHERE status IN ('scheduled', 'done'))::int AS camps,
      (SELECT count(*) FROM slots WHERE active AND starts_at > now() AND booked < capacity)::int AS open_slots`);
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300, stale-if-error=3600');
    send(res, 200, { ...s, lives: Math.round(s.units * 3) });
  },

  async 'GET slots'({ query, res }) {
    edgeCache(res);
    const city = R.cityKey(query.city);
    const rows = await q(`SELECT id, place, address, city, kind, starts_at, capacity, booked, (capacity - booked) AS spots_left
      FROM slots WHERE active AND starts_at > now() AND booked < capacity
      ORDER BY (lower(city) = $1) DESC, starts_at LIMIT 60`, [city]);
    return { slots: rows };
  },

  async 'GET requests'({ res }) {
    edgeCache(res);
    // Public list: no patient names or phone numbers. Donors see the contact after they say they can help.
    const rows = await q(`SELECT id, blood_group, units, hospital, city, urgency, needed_by::text AS needed_by, created_at,
        (SELECT count(*) FROM request_responses r WHERE r.request_id = b.id)::int AS responses
      FROM blood_requests b WHERE status = 'open'
      ORDER BY CASE urgency WHEN 'critical' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END, created_at DESC LIMIT 100`);
    return { requests: rows };
  },

  async 'POST request'({ req, body }) {
    R.honeypot(body);
    await R.rateLimit('form:ip:' + clientIp(req), 8, 3600);
    const r = {
      patient_name: R.text(body.patient_name, 'Patient name', { max: 80 }),
      blood_group: R.oneOf(body.blood_group, R.BLOOD_GROUPS, 'blood group'),
      units: R.int(body.units, 'Units', 1, 20),
      hospital: R.text(body.hospital, 'Hospital', { min: 2, max: 120 }),
      city: R.text(body.city, 'City', { min: 2, max: 60 }),
      contact_name: R.text(body.contact_name, 'Your name', { min: 2, max: 80 }),
      contact_phone: R.phone(body.contact_phone),
      contact_email: R.email(body.contact_email),
      urgency: R.oneOf(body.urgency, R.URGENCY, 'urgency'),
      needed_by: R.date(body.needed_by, 'Needed by', { optional: true }),
      notes: R.longText(body.notes, 'Notes', 600),
    };
    const key = clientKey(body.client_key);
    const created = await one(`INSERT INTO blood_requests (patient_name, blood_group, units, hospital, city, contact_name, contact_phone, contact_email, urgency, needed_by, notes, client_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (client_key) DO NOTHING RETURNING id`,
      [r.patient_name, r.blood_group, r.units, r.hospital, r.city, r.contact_name, r.contact_phone, r.contact_email, r.urgency, r.needed_by, r.notes, key]);
    if (!created) {
      // Sent twice (double tap or a retry after a dropped connection): answer with the first one, send no new emails.
      const first = await one('SELECT id FROM blood_requests WHERE client_key = $1', [key]);
      return { ok: true, id: first.id, ref: 'BR-' + String(first.id).padStart(5, '0'), duplicate: true };
    }
    const ref = 'BR-' + String(created.id).padStart(5, '0');
    const details = table([['Reference', ref], ['Blood group', r.blood_group], ['Units', r.units], ['Hospital', r.hospital], ['City', r.city], ['Urgency', r.urgency], ['Needed by', r.needed_by]]);

    await Promise.allSettled([
      sendMail({ to: r.contact_email, subject: `We got your blood request (${ref})`, title: 'Request received',
        text: `We got your request ${ref} for ${r.units} unit(s) of ${r.blood_group} at ${r.hospital}, ${r.city}. Our team checks it, then alerts matching donors nearby.`,
        html: `<p>Hi ${esc(r.contact_name)},</p><p>We got your request. Our team checks it with the hospital, then alerts matching donors near ${esc(r.city)}. Donors who can help will reach you on ${esc(r.contact_phone)}.</p>${details}
               <p style="margin-top:16px">If it is life-threatening right now, also call the hospital's blood bank directly.</p>` }),
      adminEmail() && sendMail({ to: adminEmail(), subject: `New ${r.urgency} request ${ref}: ${r.blood_group} in ${r.city}`, title: 'New blood request to review',
        html: `${details}<p>Contact: ${esc(r.contact_name)}, ${esc(r.contact_phone)}, ${esc(r.contact_email)}</p><p>${esc(r.notes)}</p>
               <p><a href="${siteUrl(req)}/admin" style="color:#D7192A">Open the admin page</a> to approve it and alert donors.</p>` }),
    ]);
    return { ok: true, id: created.id, ref };
  },

  async 'POST camp'({ req, body }) {
    R.honeypot(body);
    await R.rateLimit('form:ip:' + clientIp(req), 8, 3600);
    const c = {
      org_name: R.text(body.org_name, 'Organisation', { min: 2, max: 120 }),
      contact_name: R.text(body.contact_name, 'Your name', { min: 2, max: 80 }),
      email: R.email(body.email),
      phone: R.phone(body.phone),
      city: R.text(body.city, 'City', { min: 2, max: 60 }),
      address: R.text(body.address, 'Address', { max: 200, optional: true }),
      expected_donors: R.int(body.expected_donors, 'Expected donors', 10, 5000),
      preferred_date: R.date(body.preferred_date, 'Preferred date', { optional: true }),
      notes: R.longText(body.notes, 'Notes', 800),
    };
    const key = clientKey(body.client_key);
    const created = await one(`INSERT INTO camps (org_name, contact_name, email, phone, city, address, expected_donors, preferred_date, notes, client_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (client_key) DO NOTHING RETURNING id`,
      [c.org_name, c.contact_name, c.email, c.phone, c.city, c.address, c.expected_donors, c.preferred_date, c.notes, key]);
    if (!created) {
      const first = await one('SELECT id FROM camps WHERE client_key = $1', [key]);
      return { ok: true, id: first.id, ref: 'CP-' + String(first.id).padStart(5, '0'), duplicate: true };
    }
    const ref = 'CP-' + String(created.id).padStart(5, '0');
    const details = table([['Reference', ref], ['Organisation', c.org_name], ['City', c.city], ['Expected donors', c.expected_donors], ['Preferred date', c.preferred_date]]);
    await Promise.allSettled([
      sendMail({ to: c.email, subject: `Thanks for offering to host a camp (${ref})`, title: 'Camp request received',
        html: `<p>Hi ${esc(c.contact_name)},</p><p>Thank you for offering to host a blood donation camp. We will call you on ${esc(c.phone)} within two working days to plan the date, space and blood bank team.</p>${details}` }),
      adminEmail() && sendMail({ to: adminEmail(), subject: `New camp request ${ref}: ${c.org_name}, ${c.city}`, title: 'New camp request',
        html: `${details}<p>Contact: ${esc(c.contact_name)}, ${esc(c.phone)}, ${esc(c.email)}</p><p>${esc(c.address)}</p><p>${esc(c.notes)}</p>` }),
    ]);
    return { ok: true, id: created.id, ref };
  },
});
