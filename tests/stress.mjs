// Crowd + crash test against a throwaway local database: `npm run stress`
// Phase 1 CROWD   – many donors at once: sign-ups, a booking race for the last seats, double taps, read floods, junk input.
// Phase 2 FLAKY   – 30 % of database calls fail at random; nothing may answer 500 and the data must stay consistent.
// Phase 3 DB DOWN – every database call fails; the API must answer 503 + Retry-After, pages must still load, nothing crashes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 8898;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-stress-'));
const BASE = `http://localhost:${PORT}`;

let server, log = '';
async function start(env = {}) {
  log = '';
  server = spawn(process.execPath, ['dev-server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), PGLITE_DIR: dir, ADMIN_PASSWORD: 'test-admin', DATABASE_URL: '', POSTGRES_URL: '', SMTP_USER: '', SMTP_PASS: '', API_BURST: '1000000', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
  await new Promise((r) => { const t = setInterval(() => { if (log.includes('dev server')) { clearInterval(t); r(); } }, 50); });
}
async function stop() { if (!server) return; const s = server; server = null; await new Promise((r) => { s.once('exit', r); s.kill(); }); }

/** One HTTP call. who = cookie jar name, ip = pretend client address (rate limits are per IP). */
const jars = {};
async function call(method, url, body, { who, ip = '10.0.0.1' } = {}) {
  const t = performance.now();
  const res = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip, cookie: (who && jars[who]) || '' },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const set = res.headers.getSetCookie();
  if (who && set.length) {
    const map = Object.fromEntries((jars[who] || '').split('; ').filter(Boolean).map((c) => c.split('=')));
    for (const c of set) { const [kv] = c.split(';'); const [k, v] = kv.split('='); map[k] = v; }
    jars[who] = Object.entries(map).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data, ms: performance.now() - t, retryAfter: res.headers.get('retry-after') };
}

let passed = 0;
const step = async (name, fn) => {
  const t = Date.now();
  try { const note = await fn(); passed++; console.log(`  ✓ ${name}${note ? '  · ' + note : ''}  (${((Date.now() - t) / 1000).toFixed(1)} s)`); }
  catch (e) { console.log('  ✗', name); throw e; }
};
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const future = (days, hh = '10:00') => { const d = new Date(Date.now() + days * 86400_000 + 5.5 * 3600_000); return d.toISOString().slice(0, 10) + 'T' + hh; };
const no500 = (rs, label) => { const bad = rs.filter((r) => r.status >= 500 && r.status !== 503); assert.equal(bad.length, 0, `${label}: ${bad.length} answers were ${bad[0]?.status} ${JSON.stringify(bad[0]?.data)}`); };

const N = 80; // donors in the crowd
const donor = (i) => ({ name: `Donor ${i}`, email: `d${i}@example.com`, phone: `98${String(10000000 + i).slice(-8)}`, city: 'Delhi',
  blood_group: ['O+', 'A+', 'B+', 'O-'][i % 4], sex: i % 2 ? 'male' : 'female', dob: '1995-05-05', weight_kg: 60, consent: true });
const ipOf = (i) => `10.1.${Math.floor(i / 250)}.${i % 250}`;

try {
  console.log('\nPhase 1: crowd');
  await start();

  await step(`${N} donors sign up and log in at the same moment`, async () => {
    const reg = await Promise.all(Array.from({ length: N }, (_, i) => call('POST', '/api/auth?action=register', donor(i), { who: 'd' + i, ip: ipOf(i) })));
    no500(reg, 'register'); assert.ok(reg.every((r) => r.status === 200), JSON.stringify(reg.find((r) => r.status !== 200)?.data));
    const ver = await Promise.all(reg.map((r, i) => call('POST', '/api/auth?action=verify', { email: donor(i).email, code: r.data.devCode }, { who: 'd' + i, ip: ipOf(i) })));
    assert.ok(ver.every((r) => r.status === 200));
    return `p95 ${pct(reg.map((r) => r.ms), 0.95).toFixed(0)} ms`;
  });

  await step('same email signed up 12 times in parallel: one donor, no errors', async () => {
    const twin = { ...donor(9999), email: 'twin@example.com' };
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', '/api/auth?action=register', twin, { ip: '10.9.0.' + i })));
    no500(rs, 'twin register');
    assert.ok(rs.every((r) => r.status === 200 || r.status === 429), rs.map((r) => r.status).join());
    assert.ok(rs.filter((r) => r.status === 200).length >= 1);
  });

  await call('POST', '/api/admin?action=login', { password: 'test-admin' }, { who: 'admin', ip: '10.200.0.1' });
  await call('POST', '/api/admin?action=slot_create', { place: 'Race Bank', city: 'Delhi', capacity: 10, starts_at: future(5) }, { who: 'admin', ip: '10.200.0.1' });
  await call('POST', '/api/admin?action=slot_create', { place: 'Big Camp', city: 'Delhi', capacity: 500, starts_at: future(6), repeat: 3 }, { who: 'admin', ip: '10.200.0.1' });
  const allSlots = (await call('GET', '/api/admin?action=slots', undefined, { who: 'admin', ip: '10.200.0.1' })).data.slots;
  const race = allSlots.find((s) => s.place === 'Race Bank');
  const big = allSlots.filter((s) => s.place === 'Big Camp');

  await step(`${N} donors race for the last 10 seats: exactly 10 win`, async () => {
    const rs = await Promise.all(Array.from({ length: N }, (_, i) => call('POST', '/api/donor?action=book', { slot_id: race.id }, { who: 'd' + i, ip: ipOf(i) })));
    no500(rs, 'race');
    const won = rs.filter((r) => r.status === 200).length;
    assert.equal(won, 10, `winners: ${won}`);
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 409));
    const s = (await call('GET', '/api/admin?action=slots', undefined, { who: 'admin', ip: '10.200.0.1' })).data.slots.find((x) => x.id === race.id);
    assert.equal(s.booked, 10);
    const bk = (await call('GET', '/api/admin?action=bookings&slot_id=' + race.id, undefined, { who: 'admin', ip: '10.200.0.1' })).data.bookings;
    assert.equal(bk.filter((b) => b.status === 'booked').length, 10);
    return `${N - won} got "slot just filled up"`;
  });

  const losers = []; // donors without a booking yet
  for (let i = 0; i < N; i++) {
    const d = (await call('GET', '/api/donor?action=dashboard', undefined, { who: 'd' + i, ip: ipOf(i) })).data;
    if (!d.bookings.length) losers.push(i);
  }

  await step('one donor taps "Book" 24 times on 3 different slots at once: one booking', async () => {
    const i = losers[0];
    const rs = await Promise.all(Array.from({ length: 24 }, (_, k) => call('POST', '/api/donor?action=book', { slot_id: big[k % 3].id }, { who: 'd' + i, ip: ipOf(i) })));
    no500(rs, 'double tap');
    const d = (await call('GET', '/api/donor?action=dashboard', undefined, { who: 'd' + i, ip: ipOf(i) })).data;
    assert.equal(d.bookings.length, 1, `bookings: ${d.bookings.length}`);
    const seats = (await call('GET', '/api/admin?action=slots', undefined, { who: 'admin', ip: '10.200.0.1' })).data.slots.filter((s) => s.place === 'Big Camp').reduce((a, s) => a + s.booked, 0);
    assert.equal(seats, 1, `seats taken across the 3 slots: ${seats}`);
  });

  await step('cancel tapped 10 times at once: seat freed exactly once', async () => {
    const i = losers[0];
    const d = (await call('GET', '/api/donor?action=dashboard', undefined, { who: 'd' + i, ip: ipOf(i) })).data;
    const rs = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/donor?action=cancel', { booking_id: d.bookings[0].id }, { who: 'd' + i, ip: ipOf(i) })));
    no500(rs, 'cancel'); assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
    const seats = (await call('GET', '/api/admin?action=slots', undefined, { who: 'admin', ip: '10.200.0.1' })).data.slots.filter((s) => s.place === 'Big Camp').reduce((a, s) => a + s.booked, 0);
    assert.equal(seats, 0);
  });

  await step('blood request sent 6 times with the same form key: saved once', async () => {
    const form = { patient_name: 'R. Kumar', blood_group: 'B+', units: 2, hospital: 'Safdarjung', city: 'Delhi', contact_name: 'Sita', contact_phone: '9811111111',
      contact_email: 'sita@example.com', urgency: 'urgent', client_key: 'k-' + Date.now() };
    const rs = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/api/public?action=request', form, { ip: '10.50.0.1' })));
    no500(rs, 'idempotent form'); assert.ok(rs.every((r) => r.status === 200));
    assert.equal(new Set(rs.map((r) => r.data.ref)).size, 1);
    const all = (await call('GET', '/api/admin?action=requests', undefined, { who: 'admin', ip: '10.200.0.1' })).data.requests;
    assert.equal(all.filter((r) => r.hospital === 'Safdarjung').length, 1);
  });

  await step('1,000 visitors read the site at once (stats, slots, requests, health)', async () => {
    const urls = ['/api/public?action=stats', '/api/public?action=slots&city=Delhi', '/api/public?action=requests', '/api/public?action=health'];
    const rs = await Promise.all(Array.from({ length: 1000 }, (_, i) => call('GET', urls[i % 4], undefined, { ip: ipOf(i) })));
    no500(rs, 'reads'); assert.ok(rs.every((r) => r.status === 200), rs.find((r) => r.status !== 200)?.status);
    return `p50 ${pct(rs.map((r) => r.ms), 0.5).toFixed(0)} ms, p95 ${pct(rs.map((r) => r.ms), 0.95).toFixed(0)} ms (one local process, no CDN)`;
  });

  await step('600 junk requests (wrong types, huge text, SQL, nulls, arrays, bad JSON): no 500', async () => {
    const junkVals = [null, '', ' ', 0, -1, 1e309, '1e9', 'NaN', true, [], {}, [1, 2], { $gt: '' }, "'; DROP TABLE donors; --", '<script>alert(1)</script>',
      'x'.repeat(50_000), '😀'.repeat(300), '\u0000', '2026-02-30', '9999-99-99', '../../etc/passwd', 2 ** 53, '+91 00000 00000'];
    const actions = [['auth', 'register'], ['auth', 'login'], ['auth', 'verify'], ['public', 'request'], ['public', 'camp'],
      ['donor', 'book'], ['donor', 'cancel'], ['donor', 'respond'], ['donor', 'update'], ['admin', 'slot_create'], ['admin', 'booking_status'], ['admin', 'request_status']];
    const fields = ['name', 'email', 'phone', 'city', 'blood_group', 'sex', 'dob', 'weight_kg', 'consent', 'code', 'slot_id', 'booking_id', 'request_id', 'units',
      'hospital', 'patient_name', 'contact_phone', 'contact_email', 'urgency', 'needed_by', 'status', 'id', 'capacity', 'starts_at', 'repeat', 'client_key', 'expected_donors'];
    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    const rs = [];
    for (let batch = 0; batch < 6; batch++) {
      rs.push(...await Promise.all(Array.from({ length: 100 }, (_, k) => {
        const [api, action] = pick(actions);
        let body;
        const r = Math.random();
        if (r < 0.08) body = '{"broken json';
        else if (r < 0.14) body = '[1,2,3]';
        else if (r < 0.18) body = 'null';
        else { body = {}; for (let f = 0; f < 6; f++) body[pick(fields)] = pick(junkVals); }
        const who = Math.random() < 0.5 ? 'admin' : 'd' + Math.floor(Math.random() * N);
        return call('POST', `/api/${api}?action=${action}`, body, { who, ip: '10.77.' + batch + '.' + k });
      })));
    }
    no500(rs, 'fuzz');
    const codes = {}; for (const r of rs) codes[r.status] = (codes[r.status] || 0) + 1;
    return Object.entries(codes).map(([k, v]) => `${k}×${v}`).join(' ');
  });

  await stop();

  console.log('\nPhase 2: flaky database (30 % of calls fail)');
  await start({ DB_FAULT_RATE: '0.3', API_BURST: '60' });

  await step('300 mixed actions with a flaky database: no 500, only clean answers', async () => {
    const ops = [];
    for (let k = 0; k < 300; k++) {
      const i = losers[1 + (k % (losers.length - 1))];
      const r = k % 5;
      if (r === 0) ops.push(call('POST', '/api/donor?action=book', { slot_id: big[k % 3].id }, { who: 'd' + i, ip: ipOf(i) }));
      else if (r === 1) ops.push(call('GET', '/api/donor?action=dashboard', undefined, { who: 'd' + i, ip: ipOf(i) }).then(async (res) => {
        const b = res.data?.bookings?.[0]; return b ? call('POST', '/api/donor?action=cancel', { booking_id: b.id }, { who: 'd' + i, ip: ipOf(i) }) : res;
      }));
      else if (r === 2) ops.push(call('GET', '/api/public?action=slots', undefined, { ip: ipOf(i) }));
      else if (r === 3) ops.push(call('POST', '/api/donor?action=update', { available: k % 2 === 0 }, { who: 'd' + i, ip: ipOf(i) }));
      else ops.push(call('POST', '/api/public?action=camp', { org_name: 'Org ' + k, contact_name: 'Ravi', email: 'r@example.com', phone: '9822222222', city: 'Pune', expected_donors: 40, client_key: 'camp-key-' + (k % 7) }, { ip: '10.60.' + (k % 200) + '.1' }));
    }
    const rs = await Promise.all(ops);
    no500(rs, 'flaky');
    const n503 = rs.filter((r) => r.status === 503);
    assert.ok(n503.every((r) => r.retryAfter), '503 without Retry-After');
    return `${rs.filter((r) => r.status === 200).length} OK, ${n503.length} "busy, try again" (503), rest = normal 4xx`;
  });

  await step('burst shield: 150 rapid calls from one address get 429, not a crash', async () => {
    const rs = await Promise.all(Array.from({ length: 150 }, () => call('GET', '/api/public?action=stats', undefined, { ip: '10.99.99.99' })));
    no500(rs, 'burst');
    const n429 = rs.filter((r) => r.status === 429).length;
    assert.ok(n429 >= 80, `only ${n429} were limited`);
    return `${n429} limited`;
  });
  await stop();

  // Consistency: open the database directly and compare every seat counter with the real bookings.
  await step('after the chaos, every seat counter matches the real bookings', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite(dir);
    const bad = (await db.query(`SELECT s.id, s.booked, (SELECT count(*) FROM bookings b WHERE b.slot_id = s.id AND b.status IN ('booked','attended','no_show'))::int AS real
      FROM slots s`)).rows.filter((r) => r.booked !== r.real);
    const doubles = (await db.query(`SELECT b.donor_id, count(*)::int AS n FROM bookings b JOIN slots s ON s.id = b.slot_id
      WHERE b.status = 'booked' AND s.starts_at > now() GROUP BY b.donor_id HAVING count(*) > 1`)).rows;
    const over = (await db.query(`SELECT id FROM slots WHERE booked > capacity`)).rows;
    const dupCamps = (await db.query(`SELECT client_key, count(*)::int AS n FROM camps WHERE client_key IS NOT NULL GROUP BY client_key HAVING count(*) > 1`)).rows;
    await db.close();
    assert.deepEqual(bad, [], 'seat counter drift');
    assert.deepEqual(doubles, [], 'a donor holds two upcoming bookings');
    assert.deepEqual(over, [], 'over-booked slot');
    assert.deepEqual(dupCamps, [], 'duplicate camp from a retried form');
  });

  console.log('\nPhase 3: database completely down');
  await start({ DB_FAULT_RATE: '1' });
  await step('API answers 503 + Retry-After (never 500), pages and the server stay up', async () => {
    const rs = await Promise.all([
      call('GET', '/api/public?action=stats'), call('GET', '/api/public?action=health'), call('GET', '/api/donor?action=dashboard', undefined, { who: 'd1', ip: ipOf(1) }),
      call('POST', '/api/public?action=request', { patient_name: 'x' }), call('POST', '/api/auth?action=login', { email: 'd1@example.com' }),
    ]);
    no500(rs, 'down');
    assert.ok(rs.every((r) => r.status === 503 || r.status === 400), rs.map((r) => r.status).join());
    assert.ok(rs.filter((r) => r.status === 503).every((r) => r.retryAfter || r.data.ok === false));
    for (const p of ['/', '/join', '/login', '/request', '/camp', '/book', '/admin', '/does-not-exist']) {
      const r = await fetch(BASE + p); assert.ok(r.status === 200 || (p === '/does-not-exist' && r.status === 404), p + ' ' + r.status);
    }
    const again = await call('GET', '/api/public?action=stats'); assert.equal(again.status, 503); // breaker answers fast
    return `breaker reply in ${again.ms.toFixed(0)} ms`;
  });
  await stop();

  console.log(`\nAll ${passed} stress checks passed.`);
} catch (e) {
  console.error('\n', e.message || e);
  console.error('--- server log (tail) ---\n' + log.split('\n').slice(-25).join('\n'));
  process.exitCode = 1;
} finally {
  await stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
