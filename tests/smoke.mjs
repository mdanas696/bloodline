// End-to-end API check against a throwaway local database: `npm test`
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 8899;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-test-'));
const server = spawn(process.execPath, ['dev-server.mjs'], {
  cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
  env: { ...process.env, PORT: String(PORT), PGLITE_DIR: dir, ADMIN_PASSWORD: 'test-admin', DATABASE_URL: '', POSTGRES_URL: '', SMTP_USER: '', SMTP_PASS: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
await new Promise((r) => { const t = setInterval(() => { if (log.includes('dev server')) { clearInterval(t); r(); } }, 50); });

const jars = {};
async function api(who, method, url, body) {
  const res = await fetch(`http://localhost:${PORT}${url}`, {
    method, headers: { 'Content-Type': 'application/json', cookie: jars[who] || '' }, body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.getSetCookie();
  if (set.length) {
    const map = Object.fromEntries((jars[who] || '').split('; ').filter(Boolean).map((c) => c.split('=')));
    for (const c of set) { const [kv] = c.split(';'); const [k, v] = kv.split('='); map[k] = v; }
    jars[who] = Object.entries(map).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}
let passed = 0;
const step = async (name, fn) => { try { await fn(); passed++; console.log('  ✓', name); } catch (e) { console.log('  ✗', name); throw e; } };

const future = (days, hh = '10:00') => { const d = new Date(Date.now() + days * 86400_000 + 5.5 * 3600_000); return d.toISOString().slice(0, 10) + 'T' + hh; };
const asha = { name: 'Asha Verma', email: 'asha@example.com', phone: '98765 43210', city: 'Delhi', blood_group: 'O-', sex: 'female', dob: '1996-04-12', weight_kg: 58, consent: true };

try {
  await step('rejects under-18 and light donors', async () => {
    let r = await api('x', 'POST', '/api/auth?action=register', { ...asha, dob: '2012-01-01' }); assert.equal(r.status, 400);
    r = await api('x', 'POST', '/api/auth?action=register', { ...asha, weight_kg: 40 }); assert.equal(r.status, 400);
    r = await api('x', 'POST', '/api/auth?action=register', { ...asha, consent: false }); assert.equal(r.status, 400);
  });
  await step('register sends a code, verify logs in', async () => {
    const r = await api('asha', 'POST', '/api/auth?action=register', asha); assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.devCode, /^\d{6}$/);
    const bad = await api('asha', 'POST', '/api/auth?action=verify', { email: asha.email, code: '000000' === r.data.devCode ? '111111' : '000000' }); assert.equal(bad.status, 400);
    const ok = await api('asha', 'POST', '/api/auth?action=verify', { email: asha.email, code: r.data.devCode }); assert.equal(ok.status, 200);
    const me = await api('asha', 'GET', '/api/auth?action=me'); assert.equal(me.data.donor.phone, '+919876543210');
  });
  await step('same email cannot register twice', async () => {
    const r = await api('y', 'POST', '/api/auth?action=register', asha); assert.equal(r.status, 409);
  });
  await step('forms refuse non-JSON posts', async () => {
    const res = await fetch(`http://localhost:${PORT}/api/donor?action=delete`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: jars.asha }, body: 'confirm=DELETE' });
    assert.equal(res.status, 415);
  });
  await step('admin pages need the password', async () => {
    assert.equal((await api('admin', 'GET', '/api/admin?action=overview')).status, 401);
    assert.equal((await api('admin', 'POST', '/api/admin?action=login', { password: 'nope' })).status, 400);
    assert.equal((await api('admin', 'POST', '/api/admin?action=login', { password: 'test-admin' })).status, 200);
    assert.equal((await api('admin', 'GET', '/api/admin?action=overview')).data.donors, 1);
  });
  let slotId, bookingId;
  await step('admin creates slots, donor books one', async () => {
    const c = await api('admin', 'POST', '/api/admin?action=slot_create', { place: 'AIIMS Blood Bank', city: 'Delhi', address: 'Ansari Nagar', capacity: 1, starts_at: future(3), repeat: 2 });
    assert.equal(c.data.created, 2);
    const pub = await api('x', 'GET', '/api/public?action=slots&city=delhi'); assert.equal(pub.data.slots.length, 2);
    slotId = pub.data.slots[0].id;
    const b = await api('asha', 'POST', '/api/donor?action=book', { slot_id: slotId }); assert.equal(b.status, 200, JSON.stringify(b.data));
    bookingId = b.data.booking_id;
    const again = await api('asha', 'POST', '/api/donor?action=book', { slot_id: pub.data.slots[1].id }); assert.equal(again.status, 409);
  });
  await step('full slot cannot be over-booked', async () => {
    const r = await api('rahul', 'POST', '/api/auth?action=register', { ...asha, name: 'Rahul Singh', email: 'rahul@example.com', sex: 'male', blood_group: 'B+', dob: '1990-01-01', weight_kg: 72 });
    await api('rahul', 'POST', '/api/auth?action=verify', { email: 'rahul@example.com', code: r.data.devCode });
    const b = await api('rahul', 'POST', '/api/donor?action=book', { slot_id: slotId }); assert.equal(b.status, 409);
  });
  await step('cancel frees the seat, rebook works', async () => {
    assert.equal((await api('asha', 'POST', '/api/donor?action=cancel', { booking_id: bookingId })).status, 200);
    const b = await api('asha', 'POST', '/api/donor?action=book', { slot_id: slotId }); assert.equal(b.status, 200, JSON.stringify(b.data));
    bookingId = b.data.booking_id;
  });
  let donationId;
  await step('future slot cannot be marked attended; walk-in donation sets the 120-day gap', async () => {
    assert.equal((await api('admin', 'POST', '/api/admin?action=booking_status', { id: bookingId, status: 'attended' })).status, 400);
    const asha_id = (await api('asha', 'GET', '/api/auth?action=me')).data.donor.id;
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    assert.equal((await api('admin', 'POST', '/api/admin?action=donation', { donor_id: asha_id, donated_on: today, place: 'AIIMS Blood Bank', units: 1 })).status, 200);
    const d = await api('asha', 'GET', '/api/donor?action=dashboard');
    assert.equal(d.data.donations.length, 1); donationId = d.data.donations[0].id;
    assert.equal(d.data.eligibility.can_give, false);
    const gap = (new Date(d.data.eligibility.next_date) - new Date(d.data.eligibility.last_donation)) / 86400_000;
    assert.equal(gap, 120);
  });
  await step('certificate: owner yes, other donor no', async () => {
    const mine = await api('asha', 'GET', `/api/certificate?id=${donationId}`); assert.equal(mine.status, 200); assert.match(mine.data, /Asha Verma/);
    const theirs = await api('rahul', 'GET', `/api/certificate?id=${donationId}`); assert.equal(theirs.status, 404);
  });
  let reqId;
  await step('public blood request stays hidden until admin approves', async () => {
    const r = await api('fam', 'POST', '/api/public?action=request', { patient_name: 'Meera', blood_group: 'AB+', units: 2, hospital: 'Safdarjung Hospital', city: 'delhi', contact_name: 'Karan', contact_phone: '9811122233', contact_email: 'karan@example.com', urgency: 'critical' });
    assert.equal(r.status, 200, JSON.stringify(r.data)); reqId = r.data.id;
    assert.equal((await api('x', 'GET', '/api/public?action=requests')).data.requests.length, 0);
    const a = await api('admin', 'POST', '/api/admin?action=request_status', { id: reqId, status: 'open' });
    assert.equal(a.data.alerted, 1); // Rahul (B+ → AB+, Delhi, eligible). Asha just donated.
    const list = (await api('x', 'GET', '/api/public?action=requests')).data.requests;
    assert.equal(list.length, 1); assert.equal(list[0].contact_phone, undefined);
  });
  await step('donor who just gave is stopped; eligible donor sees the contact', async () => {
    assert.equal((await api('asha', 'POST', '/api/donor?action=respond', { request_id: reqId })).status, 400);
    const r = await api('rahul', 'POST', '/api/donor?action=respond', { request_id: reqId });
    assert.equal(r.status, 200); assert.equal(r.data.contact_phone, '+919811122233');
    assert.equal((await api('admin', 'GET', `/api/admin?action=responders&id=${reqId}`)).data.responders.length, 1);
  });
  await step('camp request + CSV export', async () => {
    const c = await api('x', 'POST', '/api/public?action=camp', { org_name: 'Hansraj College', contact_name: 'Priya', email: 'priya@example.com', phone: '9876500000', city: 'Delhi', expected_donors: 120 });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    const csv = await api('admin', 'GET', '/api/admin?action=export&type=donors');
    assert.match(csv.data, /Asha Verma/); assert.match(csv.data, /Rahul Singh/);
  });
  await step('spam honeypot and stats', async () => {
    assert.equal((await api('x', 'POST', '/api/public?action=camp', { website: 'spam' })).status, 400);
    const s = (await api('x', 'GET', '/api/public?action=stats')).data;
    assert.equal(s.donors, 2); assert.equal(s.donations, 1); assert.equal(s.lives, 3); assert.equal(s.open_requests, 1);
  });
  await step('cron needs its secret', async () => {
    assert.equal((await api('x', 'GET', '/api/cron')).status, 401);
  });
  await step('donor can delete their account', async () => {
    assert.equal((await api('rahul', 'POST', '/api/donor?action=delete', { confirm: 'DELETE' })).status, 200);
    assert.equal((await api('rahul', 'GET', '/api/donor?action=dashboard')).status, 401);
    assert.equal((await api('x', 'GET', '/api/public?action=stats')).data.donors, 1);
  });
  console.log(`\nAll ${passed} checks passed.`);
} catch (e) {
  console.error(e.message, '\n--- server log ---\n', log.slice(-3000));
  process.exitCode = 1;
} finally {
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
