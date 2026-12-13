// Signed cookie sessions (no session table) + email one-time codes + admin password check.
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { HttpError, parseCookies, setCookie } from './http.js';

const DONOR_COOKIE = 'bl_s';
const ADMIN_COOKIE = 'bl_a';
const DONOR_TTL = 60 * 60 * 24 * 30; // 30 days
const ADMIN_TTL = 60 * 60 * 12;      // 12 hours

function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Fallback: derived from the database URL, which is already a secret only Vercel knows.
  const base = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!base && process.env.VERCEL) throw new Error('Set SESSION_SECRET or DATABASE_URL.');
  return crypto.createHash('sha256').update('bloodline-session:' + (base || 'local-dev')).digest('hex');
}

const b64 = (s) => Buffer.from(s).toString('base64url');
const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('base64url');

function sign(payload, ttl) {
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttl }));
  return body + '.' + hmac(body);
}

function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const good = hmac(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() / 1000 ? p : null;
  } catch { return null; }
}

/* ---------- donor sessions ---------- */
export function startDonorSession(res, donorId) { setCookie(res, DONOR_COOKIE, sign({ d: donorId }, DONOR_TTL), DONOR_TTL); }
export function endDonorSession(res) { setCookie(res, DONOR_COOKIE, '', 0); }

export async function currentDonor(req) {
  const p = verify(parseCookies(req)[DONOR_COOKIE]);
  if (!p || !p.d) return null;
  return one('SELECT * FROM donors WHERE id = $1', [p.d]);
}

export async function requireDonor(req) {
  const d = await currentDonor(req);
  if (!d) throw new HttpError(401, 'Please log in first.');
  return d;
}

/* ---------- admin ---------- */
const pwFingerprint = () => crypto.createHash('sha256').update('pw:' + (process.env.ADMIN_PASSWORD || '')).digest('hex').slice(0, 16);

export function checkAdminPassword(pw) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real) throw new HttpError(503, 'ADMIN_PASSWORD is not set on the server.');
  const a = crypto.createHash('sha256').update(String(pw || '')).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}
export function startAdminSession(res) { setCookie(res, ADMIN_COOKIE, sign({ a: 1, f: pwFingerprint() }, ADMIN_TTL), ADMIN_TTL); }
export function endAdminSession(res) { setCookie(res, ADMIN_COOKIE, '', 0); }
export function isAdmin(req) {
  const p = verify(parseCookies(req)[ADMIN_COOKIE]);
  return !!(p && p.a && process.env.ADMIN_PASSWORD && p.f === pwFingerprint());
}
export function requireAdmin(req) { if (!isAdmin(req)) throw new HttpError(401, 'Admin login needed.'); }

/* ---------- one-time email codes ---------- */
const codeHash = (email, code) => hmac('otp:' + email + ':' + code);

/** Create a 6-digit code for this email. Returns the code, or throws if one was sent under a minute ago.
 *  One statement: parallel requests cannot both send a code. */
export async function issueCode(email) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const row = await one(`INSERT INTO login_codes (email, code_hash, expires_at, attempts, sent_at)
           VALUES ($1, $2, now() + interval '10 minutes', 0, now())
           ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, sent_at = now()
           WHERE login_codes.sent_at < now() - interval '60 seconds'
           RETURNING email`, [email, codeHash(email, code)]);
  if (!row) throw new HttpError(429, 'A code was just sent. Wait a minute before asking for another.', { retry_after: 60 });
  return code;
}

/** True if the code is right. Five wrong tries burn the code. The try is counted before checking, so parallel guesses still count. */
export async function checkCode(email, code) {
  const row = await one(`UPDATE login_codes SET attempts = attempts + 1 WHERE email = $1 AND expires_at > now() RETURNING *`, [email]);
  if (!row) throw new HttpError(400, 'That code has expired. Ask for a new one.');
  if (row.attempts > 5) throw new HttpError(429, 'Too many wrong tries. Ask for a new code.');
  const want = row.code_hash, got = codeHash(email, String(code || '').trim());
  if (!(want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)))) return false;
  // Only one parallel request can delete the row, so a code logs in once.
  const used = await one('DELETE FROM login_codes WHERE email = $1 AND code_hash = $2 RETURNING email', [email, want]);
  return !!used;
}
