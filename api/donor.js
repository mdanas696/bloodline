// /api/donor?action=dashboard (GET) · update | book | cancel | respond | delete (POST). Needs a donor login.
import { router, bad, HttpError } from './_lib/http.js';
import { q, one } from './_lib/db.js';
import { requireDonor, endDonorSession } from './_lib/auth.js';
import { sendMail, esc, siteUrl } from './_lib/mail.js';
import { table } from './public.js';
import { publicDonor } from './auth.js';
import * as R from './_lib/rules.js';

const fmtWhen = (ts) => new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

async function lastDonation(donorId) {
  const r = await one('SELECT max(donated_on)::text AS last FROM donations WHERE donor_id = $1', [donorId]);
  return r?.last || null;
}

export default router({
  async 'GET dashboard'({ req }) {
    const d = await requireDonor(req);
    const last = await lastDonation(d.id);
    const next = R.nextEligible(d.sex, last);
    const giveTo = R.canGiveTo(d.blood_group);

    const [donations, bookings, slots, requests] = await Promise.all([
      q(`SELECT id, donated_on::text AS donated_on, place, units::float AS units FROM donations WHERE donor_id = $1 ORDER BY donated_on DESC`, [d.id]),
      q(`SELECT b.id, b.status, s.place, s.address, s.city, s.kind, s.starts_at FROM bookings b JOIN slots s ON s.id = b.slot_id
         WHERE b.donor_id = $1 AND b.status = 'booked' AND s.starts_at > now() - interval '6 hours' ORDER BY s.starts_at`, [d.id]),
      q(`SELECT id, place, address, city, kind, starts_at, (capacity - booked) AS spots_left FROM slots
         WHERE active AND starts_at > now() AND booked < capacity
           AND id NOT IN (SELECT slot_id FROM bookings WHERE donor_id = $1 AND status = 'booked')
         ORDER BY (lower(city) = lower($2)) DESC, starts_at LIMIT 30`, [d.id, d.city]),
      q(`SELECT b.id, b.blood_group, b.units, b.hospital, b.city, b.urgency, b.needed_by::text AS needed_by, b.created_at,
           (r.id IS NOT NULL) AS responded,
           CASE WHEN r.id IS NOT NULL THEN b.contact_name END AS contact_name,
           CASE WHEN r.id IS NOT NULL THEN b.contact_phone END AS contact_phone
         FROM blood_requests b LEFT JOIN request_responses r ON r.request_id = b.id AND r.donor_id = $1
         WHERE b.status = 'open' AND b.blood_group = ANY($2::text[])
         ORDER BY (lower(b.city) = lower($3)) DESC, CASE b.urgency WHEN 'critical' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END, b.created_at DESC
         LIMIT 30`, [d.id, giveTo, d.city]),
    ]);

    return {
      donor: { ...publicDonor(d), code: 'BL-' + String(d.id).padStart(6, '0') },
      eligibility: { last_donation: last, next_date: next, can_give: !next, gap_days: R.gapDays(d.sex), age: R.ageOn(d.dob) },
      can_give_to: giveTo,
      donations, bookings, slots, requests,
      totals: { donations: donations.length, units: donations.reduce((a, x) => a + x.units, 0), lives: Math.round(donations.reduce((a, x) => a + x.units, 0) * 3) },
    };
  },

  async 'POST update'({ req, body }) {
    const d = await requireDonor(req);
    const phone = body.phone !== undefined ? R.phone(body.phone) : d.phone;
    const city = body.city !== undefined ? R.text(body.city, 'City', { min: 2, max: 60 }) : d.city;
    const weight = body.weight_kg !== undefined ? R.int(body.weight_kg, 'Weight', 20, 250) : d.weight_kg;
    const available = body.available !== undefined ? !!body.available : d.available;
    const name = body.name !== undefined ? R.text(body.name, 'Name', { min: 2, max: 80 }) : d.name;
    const row = await one('UPDATE donors SET phone=$2, city=$3, weight_kg=$4, available=$5, name=$6 WHERE id=$1 RETURNING *', [d.id, phone, city, weight, available, name]);
    return { ok: true, donor: publicDonor(row) };
  },

  async 'POST book'({ req, body }) {
    const d = await requireDonor(req);
    const slotId = R.int(body.slot_id, 'Slot', 1, 2 ** 31 - 1);
    const slot = await one('SELECT * FROM slots WHERE id = $1 AND active AND starts_at > now()', [slotId]);
    if (!slot) throw bad('That slot is no longer available.');
    if (d.weight_kg < 45) throw bad('Donors need to weigh at least 45 kg. Update your weight in your profile if it has changed.');

    const slotDay = new Date(new Date(slot.starts_at).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const next = R.nextEligible(d.sex, await lastDonation(d.id));
    if (next && next > slotDay) throw bad(`You can give again from ${next}. Pick a slot on or after that day.`);
    const age = R.ageOn(d.dob, new Date(slotDay));
    if (age < 18 || age > 65) throw bad('Donors need to be between 18 and 65 on the day.');

    // One transaction in Postgres (sp_book in schema.js): no double booking, no over-filled slot, safe to retry.
    const r = await one('SELECT result, bid FROM sp_book($1, $2)', [slotId, d.id]);
    if (r.result === 'already') return { ok: true, booking_id: r.bid, already: true };
    if (r.result === 'has_other') throw new HttpError(409, 'You already have an upcoming booking. Cancel it first to pick another slot.');
    if (r.result === 'full') throw new HttpError(409, 'That slot just filled up. Pick another one.');
    if (r.result !== 'ok') throw new HttpError(401, 'Please log in again.');
    const booking = { id: r.bid };

    await sendMail({
      to: d.email, subject: `Booked: ${slot.place}, ${fmtWhen(slot.starts_at)}`, title: 'Your slot is booked',
      html: `<p>Hi ${esc(d.name)}, thank you. Your slot is booked.</p>${table([['Where', slot.place], ['Address', slot.address || slot.city], ['When', fmtWhen(slot.starts_at)], ['Booking', 'BK-' + String(booking.id).padStart(5, '0')]])}
        <p style="margin-top:14px"><b>Before you come:</b> eat a proper meal, drink plenty of water, sleep well the night before and bring a photo ID. Skip alcohol for 24 hours before.</p>
        <p>Can't make it? <a href="${siteUrl(req)}/book" style="color:#D7192A">Cancel from your account</a> so someone else can take the slot.</p>`,
    }).catch((e) => console.error('booking mail', e));
    return { ok: true, booking_id: booking.id };
  },

  async 'POST cancel'({ req, body }) {
    const d = await requireDonor(req);
    const id = R.int(body.booking_id, 'Booking', 1, 2 ** 31 - 1);
    // One statement: the booking is cancelled and its seat freed together, or neither happens.
    const b = await one(`WITH c AS (
        UPDATE bookings b SET status = 'cancelled' FROM slots s
        WHERE b.id = $1 AND b.donor_id = $2 AND b.status = 'booked' AND s.id = b.slot_id AND s.starts_at > now() RETURNING b.slot_id)
      UPDATE slots SET booked = greatest(booked - 1, 0) WHERE id IN (SELECT slot_id FROM c) RETURNING id`, [id, d.id]);
    if (!b) {
      // Already cancelled (double tap / retry) counts as done.
      const prev = await one(`SELECT status FROM bookings WHERE id = $1 AND donor_id = $2`, [id, d.id]);
      if (prev?.status === 'cancelled') return { ok: true, already: true };
      throw bad('That booking cannot be cancelled.');
    }
    return { ok: true };
  },

  async 'POST respond'({ req, body }) {
    const d = await requireDonor(req);
    const id = R.int(body.request_id, 'Request', 1, 2 ** 31 - 1);
    const r = await one(`SELECT * FROM blood_requests WHERE id = $1 AND status = 'open'`, [id]);
    if (!r) throw bad('This request is closed.');
    if (!R.donorGroupsFor(r.blood_group).includes(d.blood_group)) throw bad(`${d.blood_group} blood cannot go to a ${r.blood_group} patient.`);
    const next = R.nextEligible(d.sex, await lastDonation(d.id));
    if (next) throw bad(`Thank you, but you can give again only from ${next}.`);
    const ins = await one(`INSERT INTO request_responses (request_id, donor_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id`, [id, d.id]);
    if (ins) {
      await sendMail({
        to: r.contact_email, replyTo: d.email,
        subject: `A ${d.blood_group} donor can help (BR-${String(r.id).padStart(5, '0')})`, title: 'A donor wants to help',
        html: `<p>Hi ${esc(r.contact_name)},</p><p>A SavePulse donor saw your request for ${esc(r.blood_group)} at ${esc(r.hospital)} and can help. Please call them to plan the visit to the blood bank.</p>
          ${table([['Donor', d.name], ['Blood group', d.blood_group], ['Phone', d.phone], ['City', d.city]])}
          <p style="margin-top:14px">When you have enough units, reply to this email or tell us, and we will close the request.</p>`,
      }).catch((e) => console.error('respond mail', e));
    }
    return { ok: true, contact_name: r.contact_name, contact_phone: r.contact_phone, hospital: r.hospital };
  },

  async 'POST delete'({ req, res, body }) {
    const d = await requireDonor(req);
    if (body.confirm !== 'DELETE') throw bad('Type DELETE to confirm.');
    // One statement: seats freed, donor (with bookings, donations, responses) and codes deleted together.
    await q(`WITH freed AS (
        UPDATE slots s SET booked = greatest(booked - 1, 0) FROM bookings b
        WHERE b.slot_id = s.id AND b.donor_id = $1 AND b.status = 'booked' AND s.starts_at > now() RETURNING s.id),
      gone AS (DELETE FROM donors WHERE id = $1 RETURNING email)
      DELETE FROM login_codes WHERE email IN (SELECT email FROM gone)`, [d.id]);
    endDonorSession(res);
    return { ok: true };
  },
});
