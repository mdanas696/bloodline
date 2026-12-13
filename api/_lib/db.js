// Database access. On Vercel: Neon Postgres over HTTP (DATABASE_URL / POSTGRES_URL, set by the Neon integration).
// Every query is one HTTPS request, so a crowd never runs out of database connections.
// On your Mac with no DATABASE_URL: PGlite, a real Postgres that runs in-process and keeps its files in .data/.
//
// Hardening:
//  - every query has a time limit (QUERY_TIMEOUT_MS), so a stuck database never hangs a request;
//  - short blips (Neon waking up, dropped connection, deadlock, serialization failure) are retried with backoff;
//  - a circuit breaker: after repeated failures this instance answers "busy, try again" for a few seconds
//    instead of piling more work on a database that is already down;
//  - schema migration is retried if two cold starts race each other.
import { SCHEMA, SCHEMA_VERSION } from './schema.js';

const QUERY_TIMEOUT_MS = Number(process.env.DB_TIMEOUT_MS || 9000);
const RETRIES = 3;
const BREAKER_THRESHOLD = 3;   // requests in a row that found the database down open the breaker
const BREAKER_COOLDOWN_MS = 5000;

/** Thrown when the database cannot be reached. The router turns it into 503 + Retry-After. */
export class DbUnavailable extends Error {
  constructor(message = 'The database is busy right now.', cause) { super(message); this.name = 'DbUnavailable'; this.cause = cause; }
}

let ready, conn;
const breaker = { fails: 0, openUntil: 0 };

// Postgres error classes that are safe to retry: connection exceptions, resource limits,
// serialization failures, deadlocks, admin shutdown/crash recovery.
const RETRY_SQLSTATE = /^(08|53|57P0|40001|40P01|55P03)/;
function isTransient(e) {
  if (!e) return false;
  if (e instanceof DbUnavailable || e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  const code = String(e.code || e.sourceError?.code || '');
  if (RETRY_SQLSTATE.test(code)) return true;
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return true;
  const msg = String(e.message || '') + ' ' + String(e.sourceError?.message || '');
  return /fetch failed|socket hang up|network|timed? ?out|Couldn't connect|compute node|endpoint is (disabled|starting)|too many connections|terminating connection|server closed the connection|HTTP status 5\d\d/i.test(msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (i) => Math.min(1500, 120 * 3 ** i) * (0.6 + Math.random() * 0.8);

// Dev-only fault injection for the crash tests (tests/stress.mjs). Never active on Vercel.
function injectFault() {
  if (process.env.VERCEL) return;
  const rate = Number(process.env.DB_FAULT_RATE || 0);
  if (rate && Math.random() < rate) { const e = new Error('injected: connection reset'); e.code = 'ECONNRESET'; throw e; }
}

async function connect() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (url) {
    const { neon } = await import('@neondatabase/serverless');
    const sql = neon(url);
    return {
      query(text, params = []) {
        const signal = AbortSignal.timeout(QUERY_TIMEOUT_MS);
        return sql.query(text, params, { fetchOptions: { signal } });
      },
    };
  }
  if (process.env.VERCEL) throw new Error('DATABASE_URL is not set. Connect a Neon database to the Vercel project.');
  // Dev only. The module name is held in a variable so Vercel's bundler does not try to package it.
  const devModule = process.env.PGLITE_MODULE || '@electric-sql/pglite';
  const { PGlite } = await import(devModule);
  const db = new PGlite(process.env.PGLITE_DIR || '.data/pglite');
  return { query: async (text, params = []) => { injectFault(); return (await db.query(text, params)).rows; } };
}

async function migrate(db) {
  try {
    const rows = await db.query('SELECT version FROM bl_meta LIMIT 1');
    if (rows[0] && rows[0].version >= SCHEMA_VERSION) return;
  } catch { /* first run: bl_meta does not exist yet */ }
  for (const stmt of SCHEMA) {
    // Two cold starts can migrate at the same moment; "already exists" style races are harmless, try again.
    for (let i = 0; ; i++) {
      try { await db.query(stmt); break; }
      catch (e) {
        const code = String(e.code || '');
        // Only retry the "another cold start is doing the same thing" races here. A database that is down
        // fails fast, and q() decides whether to try again.
        if (i < 4 && (code === '23505' || code === '42P07' || code === '42710' || code === 'XX000' || code === '40P01')) { await sleep(backoff(i)); continue; }
        throw e;
      }
    }
  }
  await db.query(`WITH d AS (DELETE FROM bl_meta) INSERT INTO bl_meta (version) VALUES ($1)`, [SCHEMA_VERSION]);
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new DbUnavailable('The database took too long to answer.')), ms); })])
    .finally(() => clearTimeout(t));
}

export function db() {
  if (!ready) {
    // The connection is made once per instance and kept; only the migration step is retried after a failure.
    conn ||= connect();
    conn.catch(() => { conn = undefined; });
    ready = (async () => { const d = await conn; await withTimeout(migrate(d), 25_000); return d; })();
    ready.catch(() => { ready = undefined; });
  }
  return ready;
}

/** Run one statement and return all rows. Retries short blips; throws DbUnavailable if the database is down. */
export async function q(text, params) {
  if (Date.now() < breaker.openUntil) throw new DbUnavailable();
  let last;
  for (let i = 0; i <= RETRIES; i++) {
    try {
      const d = await db();
      const rows = await withTimeout(d.query(text, params), QUERY_TIMEOUT_MS + 500);
      breaker.fails = 0;
      return rows;
    } catch (e) {
      last = e;
      if (!isTransient(e)) throw e;               // a real error (bad input, constraint): never retry
      if (i < RETRIES) await sleep(backoff(i));
    }
  }
  if (++breaker.fails >= BREAKER_THRESHOLD) { breaker.openUntil = Date.now() + BREAKER_COOLDOWN_MS; breaker.fails = 0; }
  console.error('db unavailable:', last?.message || last);
  throw new DbUnavailable(undefined, last);
}

/** Run one statement and return the first row (or null). */
export async function one(text, params) { const r = await q(text, params); return r[0] || null; }

/** Quick database check for /api/public?action=health. */
export async function ping() {
  const t = Date.now();
  await q('SELECT 1');
  return Date.now() - t;
}
