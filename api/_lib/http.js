// Small request/response helpers that work the same on Vercel and in dev-server.mjs.
import { DbUnavailable } from './db.js';

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

export const bad = (msg, extra) => new HttpError(400, msg, extra);

export function send(res, status, body, headers = {}) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
  if (typeof body === 'string' || Buffer.isBuffer(body)) { res.end(body); return; }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    try { return JSON.parse(String(req.body)); } catch { throw bad('Request body is not valid JSON.'); }
  }
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 100_000) throw new HttpError(413, 'Request too large.'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Request body is not valid JSON.'); }
}

export function getQuery(req) {
  return Object.fromEntries(new URL(req.url, 'http://local').searchParams);
}

export function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (Array.isArray(xf) ? xf[0] : (xf || '')).split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookie(res, name, value, maxAgeSec) {
  const secure = process.env.VERCEL ? '; Secure' : '';
  const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}

/**
 * In-memory burst shield, per server instance: at most BURST requests per IP per 10 s.
 * It costs no database call, so a flood of requests is turned away before it reaches Postgres.
 * (The stricter per-action limits in rules.js rateLimit() are stored in the database and shared by all instances.)
 */
const BURST = Number(process.env.API_BURST || 60);
const hits = new Map();
export function burstGuard(ip) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.t > 10_000) { hits.set(ip, { t: now, n: 1 }); }
  else if (++h.n > BURST) throw new HttpError(429, 'Too many requests from your connection. Wait a few seconds and try again.', { retry_after: 10 });
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.t > 10_000) hits.delete(k);
}

/** Turns any error into a safe JSON answer. Never leaks a stack trace or SQL. */
function sendError(res, err) {
  if (err instanceof HttpError) {
    if (err.status === 429) res.setHeader('Retry-After', String(err.extra?.retry_after || 30));
    return send(res, err.status, { error: err.message, ...(err.extra || {}) });
  }
  if (err instanceof DbUnavailable) {
    res.setHeader('Retry-After', '5');
    return send(res, 503, { error: 'We are very busy right now. Please try again in a few seconds.', retry: true });
  }
  const code = String(err?.code || '');
  if (code === '23505') return send(res, 409, { error: 'That was already saved.' });          // unique violation
  if (code === '23503') return send(res, 409, { error: 'That item no longer exists. Refresh the page.' });
  if (code.startsWith('22') || code === '23514') return send(res, 400, { error: 'Some of the details are not valid.' });
  console.error(err);
  send(res, 500, { error: 'Something went wrong on our side. Please try again.', retry: true });
}

/**
 * Wrap a handler table: { 'GET stats': fn, 'POST register': fn }. The action comes from ?action=.
 * JSON-only for writes, so another website cannot post a plain HTML form at the API with a donor's cookie.
 */
export function router(routes) {
  return async function handler(req, res) {
    try {
      const query = getQuery(req);
      const key = `${req.method} ${query.action || ''}`.trim();
      if (req.method === 'OPTIONS') { res.setHeader('Allow', 'GET, POST'); return send(res, 204, ''); }
      burstGuard(clientIp(req));
      const fn = routes[key];
      if (!fn) throw new HttpError(404, 'Unknown API action.');
      let body = {};
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const ct = String(req.headers['content-type'] || '');
        if (!ct.includes('application/json')) throw new HttpError(415, 'Send JSON.');
        body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Request body must be a JSON object.');
      }
      const out = await fn({ req, res, query, body });
      if (!res.writableEnded) send(res, 200, out ?? { ok: true });
    } catch (err) {
      if (res.headersSent) { console.error(err); return res.end(); }
      sendError(res, err);
    }
  };
}
