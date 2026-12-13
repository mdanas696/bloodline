// Shared shell for the logged-in pages: /account, /book, /help-requests, /history, /profile.
// Draws the header (greeting + donor card) and the tab bar, checks the login, loads the dashboard.
import { $, api, chrome, esc, toast } from '/js/app.js';

export const PAGES = [
  ['/account', 'Overview'],
  ['/book', 'Book a slot'],
  ['/help-requests', 'Requests near you'],
  ['/history', 'History'],
  ['/profile', 'Profile'],
];

const head = (label) => `
  <section class="phead">
    <div class="wrap ahead">
      <div>
        <p class="label">${esc(label)}</p>
        <h1 id="hello">Hello.</h1>
        <p class="lead" id="helloSub"></p>
      </div>
      <div class="dcard" id="dcard" aria-label="Donor card" hidden>
        <div class="dcard__top"><span>SavePulse</span><span class="label" id="dcCode"></span></div>
        <div class="dcard__group" id="dcGroup"></div>
        <div class="dcard__bottom"><div><p class="label">Donor</p><p class="dcard__name" id="dcName"></p></div><div style="text-align:right"><p class="label">Member since</p><p id="dcSince"></p></div></div>
      </div>
    </div>
  </section>
  <section class="pbody">
    <div class="wrap">
      <nav class="subnav" aria-label="My account">${PAGES.map(([h, t]) => `<a href="${h}"${location.pathname.replace(/\.html$/, '') === h ? ' aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
      <div id="app"><div class="spinner"></div></div>
    </div>
  </section>`;

/** Sets up an account page. render(D) draws the page body into #app; returns reload(). */
export async function accountPage({ label, title, sub, tpl, render }) {
  $('main').innerHTML = head(label);
  const me = await chrome();
  // null = really logged out. undefined = server unreachable: stay here and show a retry instead of logging them out.
  if (me === null) { location.replace('/login?next=' + encodeURIComponent(location.pathname.replace(/\.html$/, ''))); return new Promise(() => {}); }
  let D;
  async function reload() {
    D = await api('donor?action=dashboard');
    const d = D.donor;
    if (!$('#app').dataset.ready) { $('#app').replaceChildren($(tpl).content.cloneNode(true)); $('#app').dataset.ready = 1; }
    $('#hello').textContent = title ? title(D) : 'Hello, ' + d.name.split(' ')[0] + '.';
    $('#helloSub').textContent = sub ? sub(D) : `${d.blood_group} donor in ${d.city}. Your blood can go to ${D.can_give_to.join(', ')} patients.`;
    $('#dcard').hidden = false; $('#dcCode').textContent = d.code; $('#dcGroup').textContent = d.blood_group;
    $('#dcName').textContent = d.name; $('#dcSince').textContent = new Date(d.member_since).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
    render(D);
    return D;
  }
  async function load() {
    try { await reload(); }
    catch (e) {
      if (e.status === 401) { location.replace('/login?next=' + encodeURIComponent(location.pathname.replace(/\.html$/, ''))); return; }
      $('#app').innerHTML = `<div class="card"><p>${esc(e.message)}</p><button class="btn btn--red" id="retryLoad" style="margin-top:14px">Try again</button></div>`;
      $('#retryLoad').onclick = () => { $('#app').innerHTML = '<div class="spinner"></div>'; load(); };
    }
  }
  await load();
  // After an action, a failed refresh should not look like the action failed.
  return async () => { try { return await reload(); } catch (e) { toast('Saved. Refresh the page to see the latest.'); } };
}
