// Input checks and blood-donation rules (NBTC India: 18–65 years, at least 45 kg,
// 90 days between whole-blood donations for men, 120 for women).
import { bad, HttpError } from './http.js';
import { q } from './db.js';

export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
export const SEXES = ['male', 'female', 'other'];
export const URGENCY = ['critical', 'urgent', 'planned'];

/** Which donor groups a patient of this group can receive red cells from. */
const RECEIVES_FROM = {
  'O-': ['O-'],
  'O+': ['O+', 'O-'],
  'A-': ['A-', 'O-'],
  'A+': ['A+', 'A-', 'O+', 'O-'],
  'B-': ['B-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'],
  'AB-': ['AB-', 'A-', 'B-', 'O-'],
  'AB+': BLOOD_GROUPS,
};
export const donorGroupsFor = (patientGroup) => RECEIVES_FROM[patientGroup] || [];
export const canGiveTo = (donorGroup) => BLOOD_GROUPS.filter((g) => RECEIVES_FROM[g].includes(donorGroup));

export const gapDays = (sex) => (sex === 'male' ? 90 : 120);

export function ageOn(dob, on = new Date()) {
  const d = new Date(dob);
  let a = on.getFullYear() - d.getFullYear();
  if (on.getMonth() < d.getMonth() || (on.getMonth() === d.getMonth() && on.getDate() < d.getDate())) a--;
  return a;
}

/** Date (YYYY-MM-DD) from which this donor can give again, or null if they can give now. */
export function nextEligible(sex, lastDonation) {
  if (!lastDonation) return null;
  const d = new Date(lastDonation);
  d.setUTCDate(d.getUTCDate() + gapDays(sex));
  const iso = d.toISOString().slice(0, 10);
  return iso > todayIST() ? iso : null;
}

/** Today's date in India, as YYYY-MM-DD. */
export function todayIST() {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

export const isoDate = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

/* ---------- field checks ---------- */
export function text(v, label, { min = 1, max = 120, optional = false } = {}) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!s && optional) return '';
  if (s.length < min) throw bad(`${label} is required.`, { field: label });
  if (s.length > max) throw bad(`${label} is too long (max ${max} characters).`, { field: label });
  return s;
}

export function longText(v, label, max = 1000) {
  const s = String(v ?? '').trim();
  if (s.length > max) throw bad(`${label} is too long (max ${max} characters).`);
  return s;
}

export function email(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) || s.length > 200) throw bad('Enter a valid email address.', { field: 'email' });
  return s;
}

/** Indian mobile numbers: 10 digits starting 6–9, with or without +91 / 0. Stored as +91XXXXXXXXXX. */
export function phone(v) {
  let s = String(v ?? '').replace(/[\s()-]/g, '');
  if (s.startsWith('+91')) s = s.slice(3); else if (s.startsWith('91') && s.length === 12) s = s.slice(2); else if (s.startsWith('0')) s = s.slice(1);
  if (!/^[6-9]\d{9}$/.test(s)) throw bad('Enter a 10-digit Indian mobile number.', { field: 'phone' });
  return '+91' + s;
}

export function oneOf(v, list, label) {
  if (!list.includes(v)) throw bad(`Choose a ${label}.`, { field: label });
  return v;
}

export function int(v, label, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label} must be a whole number from ${min} to ${max}.`, { field: label });
  return n;
}

export function date(v, label, { optional = false } = {}) {
  if (!v && optional) return null;
  const s = String(v ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(new Date(s))) throw bad(`${label} must be a date.`, { field: label });
  return s;
}

export const cityKey = (c) => String(c || '').trim().toLowerCase();

/* ---------- abuse protection ---------- */
/** Allow at most `limit` hits per `windowSec` for this key (for example "otp:ip:1.2.3.4"). */
export async function rateLimit(key, limit, windowSec) {
  const start = new Date(Math.floor(Date.now() / 1000 / windowSec) * windowSec * 1000).toISOString();
  const rows = await q(`INSERT INTO rate_hits (key, window_start, hits) VALUES ($1, $2, 1)
                        ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_hits.hits + 1 RETURNING hits`, [key, start]);
  if (rows[0].hits > limit) throw new HttpError(429, 'Too many tries from your connection. Please wait a little and try again.');
}

/** Forms carry a hidden "website" field. People never fill it; spam bots usually do. */
export function honeypot(body) {
  if (body.website) throw bad('Could not submit the form.');
}
