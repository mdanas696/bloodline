// /api/admin?action=... Everything except login needs the admin cookie (password = ADMIN_PASSWORD in Vercel).
import { router, bad, clientIp, send, HttpError } from './_lib/http.js';
import { q, one } from './_lib/db.js';
import { checkAdminPassword, startAdminSession, endAdminSession, isAdmin, requireAdmin } from './_lib/auth.js';
import { sendMail, esc, siteUrl, mailConfigured } from './_lib/mail.js';
import { table } from './public.js';
import * as R from './_lib/rules.js';

const id = (v) => R.int(v, 'id', 1, 2 ** 31 - 1);
const REQUEST_STATUS = ['pending', 'open', 'fulfilled', 'closed', 'rejected'];
const CAMP_STATUS = ['new', 'contacted', 'scheduled', 'done', 'declined'];
const BOOKING_STATUS = ['booked', 'attended', 'no_show', 'cancelled'];
const MAX_ALERTS = 60;  // donors emailed per request per send; Gmail allows a few hundred recipients a day

/** Email eligible, available donors in the same city whose group can give to this patient. */
async function alertDonors(req, r) {
  const groups = R.donorGroupsFor(r.blood_group);
  const donors = await q(`SELECT d.email FROM donors d
    WHERE d.email_verified AND d.available AND d.blood_group = ANY($1::text[]) AND lower(d.city) = lower($2)
      AND NOT EXISTS (SELECT 1 FROM request_responses x WHERE x.request_id = $3 AND x.donor_id = d.id)
      AND coalesce((SELECT max(donated_on) FROM donations WHERE donor_id = d.id)
                   + CASE WHEN d.sex = 'male' THEN 90 ELSE 120 END, DATE '1900-01-01') <= (now() AT TIME ZONE 'Asia/Kolkata')::date
    ORDER BY d.id LIMIT $4`, [groups, r.city, r.id, MAX_ALERTS]);
  if (!donors.length) return 0;
  const link = `${siteUrl(req)}/help-requests`;
  const urgent = r.urgency === 'critical' ? 'URGENT: ' : '';
  // BCC in batches so donors never see each other's addresses.
  let sent = 0;
  for (let i = 0; i < donors.length; i += 30) {
    // One failed batch (mail server hiccup) does not stop the others.
    try { await sendMail({
      bcc: donors.slice(i, i + 30).map((x) => x.email),
      subject: `${urgent}${r.blood_group} blood needed at ${r.hospital}, ${r.city}`,
      title: `${r.blood_group} needed near you`,
      html: `<p>A patient at <b>${esc(r.hospital)}</b> in ${esc(r.city)} needs ${esc(r.units)} unit(s) of <b>${esc(r.blood_group)}</b> blood, and your group can help.</p>
        ${table([['Urgency', r.urgency], ['Needed by', R.isoDate(r.needed_by) || 'As soon as possible']])}
        <p style="margin:22px 0"><a href="${link}" style="background:#D7192A;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:bold">I can help</a></p>
        <p style="font-size:13px;color:#7a4a52">Only tap if you can reach the hospital. You will see the family's phone number after you tap. Don't want these alerts? Turn off "Available for alerts" in your account.</p>`,
    }); sent += Math.min(30, donors.length - i); } catch (e) { console.error('alert batch', e?.message || e); }
  }
  if (!sent) throw new HttpError(503, 'The donor alerts could not be emailed. Check the email settings and press "Alert more donors".');
  await q('UPDATE blood_requests SET notified_count = notified_count + $2 WHERE id = $1', [r.id, sent]);
  return sent;
}

function csv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v) => {
    let s = v instanceof Date ? v.toISOString() : String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formulas
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
}

const EXPORTS = {
  donors: `SELECT d.id, d.name, d.email, d.phone, d.city, d.blood_group, d.sex, d.dob::text AS dob, d.weight_kg, d.available, d.email_verified, d.created_at,
             (SELECT count(*) FROM donations x WHERE x.donor_id = d.id)::int AS donations,
             (SELECT max(donated_on)::text FROM donations x WHERE x.donor_id = d.id) AS last_donation
           FROM donors d ORDER BY d.id`,
  donations: `SELECT x.id, x.donated_on::text AS donated_on, x.place, x.units::float AS units, d.name, d.email, d.blood_group, d.city
              FROM donations x JOIN donors d ON d.id = x.donor_id ORDER BY x.donated_on DESC`,
  requests: `SELECT id, status, urgency, blood_group, units, hospital, city, patient_name, contact_name, contact_phone, contact_email, needed_by::text AS needed_by, notified_count,
              (SELECT count(*) FROM request_responses r WHERE r.request_id = b.id)::int AS responses, created_at FROM blood_requests b ORDER BY id DESC`,
  camps: `SELECT id, status, org_name, contact_name, email, phone, city, address, expected_donors, preferred_date::text AS preferred_date, notes, created_at FROM camps ORDER BY id DESC`,
  bookings: `SELECT b.id, b.status, s.place, s.city, s.starts_at, d.name, d.phone, d.email, d.blood_group FROM bookings b
             JOIN slots s ON s.id = b.slot_id JOIN donors d ON d.id = b.donor_id ORDER BY s.starts_at DESC`,
};

export default router({
  async 'POST login'({ req, res, body }) {
    await R.rateLimit('admin:ip:' + clientIp(req), 10, 900);
    if (!checkAdminPassword(body.password)) throw bad('Wrong password.');
    startAdminSession(res);
    return { ok: true };
  },
  async 'POST logout'({ res }) { endAdminSession(res); return { ok: true }; },
  async 'GET me'({ req }) { return { admin: isAdmin(req), email_ready: mailConfigured() }; },

  async 'GET overview'({ req }) {
    requireAdmin(req);
    const s = await one(`SELECT
      (SELECT count(*) FROM donors WHERE email_verified)::int AS donors,
      (SELECT count(*) FROM donors WHERE email_verified AND created_at > now() - interval '7 days')::int AS donors_week,
      (SELECT count(*) FROM donations)::int AS donations,
      (SELECT count(*) FROM blood_requests WHERE status = 'pending')::int AS pending_requests,
      (SELECT count(*) FROM blood_requests WHERE status = 'open')::int AS open_requests,
      (SELECT count(*) FROM camps WHERE status = 'new')::int AS new_camps,
      (SELECT count(*) FROM bookings b JOIN slots s ON s.id = b.slot_id WHERE b.status = 'booked' AND s.starts_at > now())::int AS upcoming_bookings`);
    const groups = await q(`SELECT blood_group, count(*)::int AS n FROM donors WHERE email_verified GROUP BY blood_group ORDER BY blood_group`);
    const cities = await q(`SELECT initcap(lower(city)) AS city, count(*)::int AS n FROM donors WHERE email_verified GROUP BY lower(city) ORDER BY n DESC LIMIT 8`);
    return { ...s, groups, cities, email_ready: mailConfigured() };
  },

  /* ---------- donors ---------- */
  async 'GET donors'({ req, query }) {
    requireAdmin(req);
    const s = '%' + String(query.search || '').trim().toLowerCase().slice(0, 80).replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const donors = await q(`SELECT d.id, d.name, d.email, d.phone, d.city, d.blood_group, d.sex, d.weight_kg, d.available, d.email_verified, d.created_at,
        (SELECT count(*) FROM donations x WHERE x.donor_id = d.id)::int AS donations,
        (SELECT max(donated_on)::text FROM donations x WHERE x.donor_id = d.id) AS last_donation
      FROM donors d
      WHERE lower(d.name) LIKE $1 OR lower(d.email) LIKE $1 OR d.phone LIKE $1 OR lower(d.city) LIKE $1 OR lower(d.blood_group) LIKE $1
      ORDER BY d.created_at DESC LIMIT 300`, [s]);
    return { donors };
  },

  async 'GET donor'({ req, query }) {
    requireAdmin(req);
    const d = await one('SELECT *, dob::text AS dob FROM donors WHERE id = $1', [id(query.id)]);
    if (!d) throw bad('No such donor.');
    const donations = await q('SELECT id, donated_on::text AS donated_on, place, units::float AS units FROM donations WHERE donor_id = $1 ORDER BY donated_on DESC', [d.id]);
    return { donor: d, donations };
  },

  async 'POST donation'({ req, body }) {
    requireAdmin(req);
    const donorId = id(body.donor_id);
    const on = R.date(body.donated_on, 'Date');
    if (on > R.todayIST()) throw bad('The donation date cannot be in the future.');
    const place = R.text(body.place, 'Place', { min: 2, max: 120 });
    const units = Number(body.units || 1);
    if (!(units > 0 && units <= 3)) throw bad('Units must be between 0.5 and 3.');
    const row = await one('INSERT INTO donations (donor_id, donated_on, place, units) VALUES ($1,$2,$3,$4) RETURNING id', [donorId, on, place, units]);
    return { ok: true, id: row.id };
  },

  async 'POST donation_delete'({ req, body }) {
    requireAdmin(req);
    await q('DELETE FROM donations WHERE id = $1', [id(body.id)]);
    return { ok: true };
  },

  /* ---------- blood requests ---------- */
  async 'GET requests'({ req, query }) {
    requireAdmin(req);
    const status = REQUEST_STATUS.includes(query.status) ? query.status : null;
    const requests = await q(`SELECT b.*, b.needed_by::text AS needed_by,
        (SELECT count(*) FROM request_responses r WHERE r.request_id = b.id)::int AS responses
      FROM blood_requests b WHERE ($1::text IS NULL OR status = $1)
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, created_at DESC LIMIT 300`, [status]);
    return { requests };
  },

  async 'GET responders'({ req, query }) {
    requireAdmin(req);
    const rows = await q(`SELECT d.name, d.phone, d.email, d.blood_group, d.city, r.created_at FROM request_responses r
      JOIN donors d ON d.id = r.donor_id WHERE r.request_id = $1 ORDER BY r.created_at`, [id(query.id)]);
    return { responders: rows };
  },

  async 'POST request_status'({ req, body }) {
    requireAdmin(req);
    const status = R.oneOf(body.status, REQUEST_STATUS, 'status');
    // Locks the row while changing it, so two admins clicking "open" at once send the donor alerts only once.
    const r = await one(`WITH prev AS (SELECT id, status FROM blood_requests WHERE id = $1 FOR UPDATE)
      UPDATE blood_requests b SET status = $2 FROM prev WHERE b.id = prev.id RETURNING b.*, prev.status AS prev_status`, [id(body.id), status]);
    if (!r) throw bad('No such request.');
    let alerted = 0;
    if (status === 'open' && r.prev_status === 'pending') alerted = await alertDonors(req, r);
    return { ok: true, alerted };
  },

  async 'POST request_alert'({ req, body }) {
    requireAdmin(req);
    const r = await one(`SELECT * FROM blood_requests WHERE id = $1 AND status = 'open'`, [id(body.id)]);
    if (!r) throw bad('Only open requests can send alerts.');
    return { ok: true, alerted: await alertDonors(req, r) };
  },

  /* ---------- slots and bookings ---------- */
  async 'GET slots'({ req }) {
    requireAdmin(req);
    const slots = await q(`SELECT s.*, (SELECT count(*) FROM bookings b WHERE b.slot_id = s.id AND b.status = 'attended')::int AS attended
      FROM slots s WHERE s.starts_at > now() - interval '30 days' ORDER BY s.starts_at LIMIT 300`);
    return { slots };
  },

  async 'POST slot_create'({ req, body }) {
    requireAdmin(req);
    const place = R.text(body.place, 'Place', { min: 2, max: 120 });
    const city = R.text(body.city, 'City', { min: 2, max: 60 });
    const address = R.text(body.address, 'Address', { max: 200, optional: true });
    const kind = R.text(body.kind || 'Blood bank', 'Type', { max: 40 });
    const capacity = R.int(body.capacity, 'Capacity', 1, 500);
    const repeat = R.int(body.repeat || 1, 'Repeat', 1, 30); // same time on N days in a row
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(body.starts_at || ''))) throw bad('Pick a date and time.');
    const first = new Date(body.starts_at + ':00+05:30'); // the form time is India time
    if (first < new Date()) throw bad('The slot must be in the future.');
    // All days in one statement: either every slot is created or none is.
    await q(`INSERT INTO slots (place, address, city, kind, starts_at, capacity)
             SELECT $1, $2, $3, $4, $5::timestamptz + (g * interval '1 day'), $6 FROM generate_series(0, $7 - 1) AS g`,
      [place, address, city, kind, first.toISOString(), capacity, repeat]);
    return { ok: true, created: repeat };
  },

  async 'POST slot_toggle'({ req, body }) {
    requireAdmin(req);
    await q('UPDATE slots SET active = $2 WHERE id = $1', [id(body.id), !!body.active]);
    return { ok: true };
  },

  async 'GET bookings'({ req, query }) {
    requireAdmin(req);
    const rows = await q(`SELECT b.id, b.status, d.id AS donor_id, d.name, d.phone, d.email, d.blood_group FROM bookings b
      JOIN donors d ON d.id = b.donor_id WHERE b.slot_id = $1 ORDER BY b.status, d.name`, [id(query.slot_id)]);
    return { bookings: rows };
  },

  async 'POST booking_status'({ req, body }) {
    requireAdmin(req);
    const status = R.oneOf(body.status, BOOKING_STATUS, 'status');
    // One transaction in Postgres (sp_booking_status in schema.js): status, seat count and donation record move together.
    const r = await one('SELECT sp_booking_status($1, $2) AS result', [id(body.id), status]);
    if (r.result === 'missing') throw bad('No such booking.');
    if (r.result === 'too_early') throw bad('You can mark attendance on the day of the slot or later.');
    return { ok: true };
  },

  /* ---------- camps ---------- */
  async 'GET camps'({ req }) {
    requireAdmin(req);
    return { camps: await q(`SELECT *, preferred_date::text AS preferred_date FROM camps
      ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'contacted' THEN 1 WHEN 'scheduled' THEN 2 ELSE 3 END, created_at DESC LIMIT 300`) };
  },

  async 'POST camp_status'({ req, body }) {
    requireAdmin(req);
    await q('UPDATE camps SET status = $2 WHERE id = $1', [id(body.id), R.oneOf(body.status, CAMP_STATUS, 'status')]);
    return { ok: true };
  },

  /* ---------- exports ---------- */
  async 'GET export'({ req, res, query }) {
    requireAdmin(req);
    const sql = EXPORTS[query.type];
    if (!sql) throw bad('Unknown export.');
    const day = R.todayIST();
    send(res, 200, '﻿' + csv(await q(sql)), {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="savepulse-${query.type}-${day}.csv"`,
    });
  },
});
