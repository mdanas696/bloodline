// Shared helpers for the app pages (ES module).
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class ApiError extends Error { constructor(msg, status, data) { super(msg); this.status = status; this.data = data; } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set([0, 502, 503, 504]);
// Actions that are safe to send twice (the server treats a repeat as "already done").
const SAFE_POSTS = /action=(book|cancel|respond|update|logout|request_status|camp_status|booking_status|slot_toggle)\b/;

/**
 * Call the API. Every call has a 15 s time limit. Reads, and writes that are safe to repeat, are retried
 * up to 3 times when the connection drops or the server says it is busy (502/503/504), with growing waits.
 */
export async function api(path, body, method, { timeout = 15000, retries } = {}) {
  const m = method || (body ? 'POST' : 'GET');
  const canRetry = m === 'GET' || SAFE_POSTS.test(path) || !!(body && body.client_key);
  const tries = retries ?? (canRetry ? 3 : 0);
  for (let i = 0; ; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    const opts = { method: m, headers: {}, credentials: 'same-origin', signal: ctl.signal };
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let res, data, status = 0, err;
    try {
      res = await fetch('/api/' + path, opts);
      status = res.status;
      data = await res.json().catch(() => ({}));
    } catch (e) {
      err = e.name === 'AbortError' ? 'The server is taking too long. Please try again.' : (navigator.onLine === false ? 'You are offline. Check your internet and try again.' : 'No connection. Check your internet and try again.');
    } finally { clearTimeout(timer); }
    if (res && res.ok) return data;
    if (i < tries && (RETRYABLE.has(status) || (status === 0 && navigator.onLine !== false))) {
      const ra = Number(res?.headers.get('Retry-After')) || 0;
      if (i === 0) toast('Reconnecting…');
      await sleep(Math.min(6000, Math.max(ra * 1000, 600 * 2 ** i)) * (0.7 + Math.random() * 0.6));
      continue;
    }
    if (!res) throw new ApiError(err, 0);
    throw new ApiError(data.error || 'Something went wrong. Please try again.', status, data);
  }
}

/** Random key for one form fill, so a double tap or a retry saves the form once. */
export const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12));

// Offline bar + a toast for any error nobody caught, so a button never fails silently.
if (typeof window !== 'undefined' && !window.__spGuards) {
  window.__spGuards = true;
  const bar = () => {
    let b = document.getElementById('offlineBar');
    if (!b) { b = document.createElement('div'); b.id = 'offlineBar'; b.className = 'offline-bar'; b.setAttribute('role', 'status'); b.textContent = 'You are offline. We will carry on when your connection is back.'; document.body.append(b); }
    b.hidden = navigator.onLine !== false;
  };
  addEventListener('offline', bar); addEventListener('online', () => { bar(); toast('Back online.'); });
  addEventListener('unhandledrejection', (e) => { if (e.reason instanceof ApiError || e.reason?.message) { toast(e.reason.message, true); e.preventDefault(); } });
}

let toastT;
export function toast(msg, err) {
  let t = $('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.classList.toggle('is-err', !!err); t.classList.add('is-on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('is-on'), 3800);
}

export const fmtDate = (iso) => iso ? new Date(String(iso).length === 10 ? iso + 'T00:00:00' : iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
export const fmtWhen = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
export const daysUntil = (iso) => Math.ceil((new Date(iso + 'T00:00:00') - new Date(new Date().toDateString())) / 86400000);
export const ago = (iso) => {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 60) return m <= 1 ? 'just now' : m + ' min ago';
  const h = Math.round(m / 60); if (h < 24) return h + ' h ago';
  return Math.round(h / 24) + ' d ago';
};

export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
export const CITIES = ['Delhi', 'Mumbai', 'Bengaluru', 'Hyderabad', 'Chennai', 'Kolkata', 'Pune', 'Ahmedabad', 'Jaipur', 'Lucknow', 'Chandigarh', 'Noida', 'Gurugram', 'Ghaziabad', 'Faridabad', 'Indore', 'Bhopal', 'Kochi', 'Surat', 'Nagpur', 'Patna', 'Dehradun', 'Coimbatore', 'Visakhapatnam'];

/** Read a form into a plain object. Checkboxes become true/false. */
export function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value;
  }
  return out;
}

/** Shows a message inside the form (class form-msg). */
export function formMsg(form, text, ok) {
  let m = $('.form-msg', form);
  if (!m) { m = document.createElement('p'); m.className = 'form-msg'; m.setAttribute('role', 'alert'); const a = $('.form-actions', form); a ? a.before(m) : form.append(m); }
  m.textContent = text; m.className = 'form-msg ' + (ok ? 'is-ok' : 'is-err'); m.hidden = !text;
}

const FIELD_ALIAS = { Name: 'name', City: 'city', 'blood group': 'blood_group', sex: 'sex', 'Date of birth': 'dob', Weight: 'weight_kg', Units: 'units', 'Patient name': 'patient_name', Hospital: 'hospital', 'Your name': 'contact_name', urgency: 'urgency', Organisation: 'org_name', 'Expected donors': 'expected_donors' };

/** Submit handler with busy state + error display. fn gets the form data and returns a promise. */
export function bindForm(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (form.dataset.busy) return;          // a second tap while the first is still sending does nothing
    form.dataset.busy = '1';
    form._key ||= newKey();
    $$('.is-bad', form).forEach((f) => f.classList.remove('is-bad'));
    formMsg(form, '');
    const btn = $('button[type=submit]', form); const label = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Please wait…'; }
    try { await fn({ ...formData(form), client_key: form._key }, form); form._key = null; }
    catch (err) {
      formMsg(form, err.message);
      const f = err.data?.field; const name = FIELD_ALIAS[f] || f;
      if (name === 'phone') ($('[name=phone]', form) || $('[name=contact_phone]', form))?.closest('.field')?.classList.add('is-bad');
      else if (name === 'email') ($('[name=email]', form) || $('[name=contact_email]', form))?.closest('.field')?.classList.add('is-bad');
      else if (name) $(`[name="${name}"]`, form)?.closest('.field')?.classList.add('is-bad');
    } finally { form.removeAttribute('data-busy'); if (btn) { btn.disabled = false; btn.textContent = label; } }
  });
}

const LOGO = '<svg viewBox="0 0 120 120" aria-hidden="true"><ellipse cx="60" cy="60" rx="54" ry="20" fill="none" stroke="currentColor" stroke-width="7" transform="rotate(-24 60 60)"/><path d="M60 28C60 28 39 52 39 66a21 21 0 0 0 42 0C81 52 60 28 60 28Z" fill="currentColor"/></svg>';

/** Draws the top nav and footer. Returns the logged-in donor, null when logged out, undefined when the server could not be reached. */
export async function chrome() {
  const here = location.pathname.replace(/\.html$/, '').replace(/\/$/, '') || '/';
  const link = (href, text) => `<a href="${href}"${here === href ? ' aria-current="page"' : ''}>${text}</a>`;
  const nav = document.createElement('header');
  nav.className = 'anav';
  nav.innerHTML = `<a class="anav__logo" href="/">${LOGO}<span>SavePulse</span></a>
    <nav class="anav__links" aria-label="Main">${link('/request', 'Need blood')}${link('/camp', 'Host a camp')}${link('/#safety', 'Eligibility')}</nav>
    <div class="anav__right"><a class="anav__login" id="navLogin" href="/login"${here === '/login' ? ' aria-current="page"' : ''}>Log in</a><a class="btn anav__cta" id="navCta" href="/join">Become a donor</a></div>`;
  document.body.prepend(nav);
  const foot = document.createElement('footer');
  foot.className = 'afoot';
  foot.innerHTML = `<div class="wrap"><div><a href="/">Home</a><a href="/request">Need blood</a><a href="/camp">Host a camp</a><a href="/privacy">Privacy</a></div><div>© ${new Date().getFullYear()} SavePulse · Give blood. Pass it on.</div></div>`;
  document.body.append(foot);
  let donor;
  try { donor = (await api('auth?action=me')).donor || null; } catch { /* offline or busy: leave the default buttons */ }
  if (donor) { const c = $('#navCta'); c.href = '/account'; c.textContent = 'My account'; $('#navLogin').remove(); }
  return donor;
}

export function cityList(id = 'cities') {
  if (document.getElementById(id)) return;
  const dl = document.createElement('datalist'); dl.id = id;
  dl.innerHTML = CITIES.map((c) => `<option value="${c}">`).join('');
  document.body.append(dl);
}

/** Only allow a same-site path as a redirect target (?next=/book). */
export function safeNext(fallback = '/account') {
  const n = new URLSearchParams(location.search).get('next') || '';
  return /^\/(?!\/)[\w\-/]*$/.test(n) ? n : fallback;
}

/** The 6-digit code step shared by /join and /login. Returns toCode(res) to show the step. */
export function codeStep(codeForm, { onBack, next }) {
  let email = '';
  const note = $('#codeNote', codeForm);
  function toCode(res) {
    email = res.email;
    note.innerHTML = res.message && !res.devCode
      ? esc(res.message)
      : `We sent a 6-digit code to <b>${esc(email)}</b>. It works for 10 minutes. Check spam if you can't see it.`;
    if (res.devCode) note.innerHTML += `<br><span class="pill" style="margin-top:8px">Test mode, email not set up · code ${res.devCode}</span>`;
    codeForm.hidden = false; $('[name=code]', codeForm).value = ''; $('[name=code]', codeForm).focus();
  }
  bindForm(codeForm, async (data) => {
    await api('auth?action=verify', { email, code: data.code.trim() });
    location.href = next;
  });
  $('[data-resend]', codeForm).onclick = async () => {
    try { const r = await api('auth?action=login', { email }); toast('New code sent.'); if (r.devCode) toCode({ ...r, email }); }
    catch (e) { toast(e.message, true); }
  };
  $('[data-back]', codeForm).onclick = () => { codeForm.hidden = true; onBack(); };
  return toCode;
}
