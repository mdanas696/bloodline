// /api/certificate?id=<donation id> → a printable certificate page (Print → Save as PDF).
import { send, getQuery } from './_lib/http.js';
import { one } from './_lib/db.js';
import { currentDonor, isAdmin } from './_lib/auth.js';
import { esc } from './_lib/mail.js';

const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/css/app.css"></head><body class="cert-body">${inner}</body></html>`;

export default async function handler(req, res) {
  try {
    const id = Number(getQuery(req).id);
    const donor = await currentDonor(req);
    const admin = isAdmin(req);
    if (!donor && !admin) return send(res, 401, page('Log in', `<p class="cert-msg">Please <a href="/login?next=/history">log in</a> to see your certificate.</p>`), { 'Content-Type': 'text/html; charset=utf-8' });
    const row = Number.isInteger(id) && await one(`SELECT x.id, x.donated_on::text AS donated_on, x.place, x.units::float AS units, d.id AS donor_id, d.name, d.blood_group
      FROM donations x JOIN donors d ON d.id = x.donor_id WHERE x.id = $1`, [id]);
    if (!row || (!admin && row.donor_id !== donor.id)) return send(res, 404, page('Not found', `<p class="cert-msg">Certificate not found.</p>`), { 'Content-Type': 'text/html; charset=utf-8' });

    const when = new Date(row.donated_on + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const ref = `BL-${String(row.donor_id).padStart(6, '0')}-${String(row.id).padStart(5, '0')}`;
    const html = page(`Certificate · ${row.name}`, `
<div class="cert-bar no-print"><a class="btn btn--line" href="/history">Back to my donations</a><button class="btn btn--ink" onclick="print()">Print or save as PDF</button></div>
<article class="cert">
  <header class="cert__top"><svg viewBox="0 0 120 120" class="cert__mark"><ellipse cx="60" cy="60" rx="54" ry="20" fill="none" stroke="currentColor" stroke-width="7" transform="rotate(-24 60 60)"/><path d="M60 28C60 28 39 52 39 66a21 21 0 0 0 42 0C81 52 60 28 60 28Z" fill="currentColor"/></svg><span>SavePulse</span></header>
  <p class="label">Certificate of blood donation</p>
  <h1>${esc(row.name)}</h1>
  <p class="cert__lead">gave ${row.units === 1 ? 'one unit' : esc(row.units) + ' units'} of <b>${esc(row.blood_group)}</b> blood at ${esc(row.place)} on ${esc(when)}.</p>
  <p class="cert__thanks">One donation can help up to three patients. Thank you.</p>
  <footer class="cert__foot"><span>Ref ${esc(ref)}</span><span>Give blood. Pass it on.</span></footer>
</article>`);
    send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
  } catch (e) {
    console.error(e);
    send(res, 500, 'Could not load the certificate.', { 'Content-Type': 'text/plain' });
  }
}
