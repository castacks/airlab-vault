import { RemoteApi, DemoApi, STAFF_GROUP } from './api.js';
import { Scanner, parseSerial, normalizeSerial, nextSerial, typedSerial, imageToDataUrl } from './scanner.js';
import { Outbox } from './queue.js';
import { mountMascot } from './mascot.js';
import { kv } from './store.js';
import { startGame } from './game.js';

// ------------------------------------------------------------------ settings / state

const SETTINGS_KEY = 'airlab.kiosk.settings';
// apiUrl: blank = the AirLab server, 'demo' = local-only demo data. token: optional, from the Kiosks tab.
// lastUser: the Andrew ID to offer on a personal device (never kept in kiosk mode).
const DEFAULTS = { apiUrl: '', token: '', deviceId: '', location: '', kioskMode: false, sound: true, lastUser: '' };
const ITEM_FIELDS = ['name', 'description', 'category', 'home_location', 'alt_code', 'groups'];
// inactivity before the "still there?" countdown (?idle=<seconds> shortens it for testing)
const IDLE_MS = (Number(new URLSearchParams(location.search).get('idle')) || 180) * 1000;
const IDLE_COUNTDOWN = 30;         // seconds shown in that countdown
const SLEEP_MS = 5 * 60_000;
const DONE_SECS = 10;
const CATALOG_REFRESH_MS = 5 * 60_000;
const ME = 'me';                   // session target meaning "checked out to the session's person"

let settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
// Installed to the home screen = probably a wall tablet: start in kiosk mode unless set otherwise.
if (!('kioskMode' in JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'))) {
  settings.kioskMode = matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
}
if (!settings.deviceId) {
  // Identifies this browser in the logs when it has no kiosk token.
  settings.deviceId = `dev-${Math.random().toString(36).slice(2, 8)}`;
  saveSettings();
}
let api = makeApi();
let catalog = { items: [], locations: [], groups: {} };
let session = null;     // { user, recipient, note, order: [serial], targets: Map(serial -> ME | location_id) }
let held = [];          // items scanned on the home screen before anyone identified
let adminPin = null;    // set while SYS is unlocked
let localOnlyUnlock = false;
let pendingPhoto = null;
let editing = null;     // serial open in the item page (admin edit), or null when adding
let itemReturn = 'inv'; // where the item page goes back to
let itemLabelled = false; // the item page was opened from a scanned label (so it already has one)

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanId = (s) => String(s || '').trim().toLowerCase().replace(/@.*/, '');

function makeApi() { return settings.apiUrl === 'demo' ? new DemoApi() : new RemoteApi(settings); }
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

const outbox = new Outbox(() => api, renderStatus);
const mascot = mountMascot($('#mascot'));
const mascotDone = mountMascot($('#mascot-done'), { idleTricks: false });
const scanner = new Scanner($('#video'), onScan);

// ------------------------------------------------------------------ sound

let audio;
function beep(freq = 880, ms = 90, type = 'square') {
  if (!settings.sound) return;
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.08, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + ms / 1000);
    o.connect(g).connect(audio.destination);
    o.start(); o.stop(audio.currentTime + ms / 1000);
  } catch { /* no audio */ }
}
const sfx = {
  ok: () => { beep(1046, 70); setTimeout(() => beep(1568, 90), 80); },
  bad: () => { beep(220, 180, 'sawtooth'); },
  click: () => beep(660, 25),
  done: () => [784, 988, 1318].forEach((f, i) => setTimeout(() => beep(f, 110), i * 110)),
  whee: () => [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => beep(f, 60, 'triangle'), i * 70)),
};

// ------------------------------------------------------------------ ui helpers

function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast'; }, 2600);
}

/** Minimal modal. Resolves with the clicked action's value and the form's field values. */
function modal(title, html, actions = [{ label: 'OK', value: 'ok', primary: true }]) {
  const dlg = $('#modal');
  if (dlg.open) dlg.close('replaced');
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal-actions').innerHTML = actions.map(a =>
    `<button value="${esc(a.value)}" class="small ${a.primary ? 'primary' : 'ghost'}">${esc(a.label)}</button>`).join('');
  dlg.showModal();
  $('#modal-body input')?.focus();
  return new Promise(resolve => {
    dlg.addEventListener('close', () => {
      const fields = Object.fromEntries($$('#modal-body [name]').map(i => [i.name, i.value.trim()]));
      resolve({ action: dlg.returnValue, fields });
    }, { once: true });
  });
}

function currentView() { return $('.view.active')?.id.replace('view-', ''); }

function showView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  // The camera block lives on the home screen and moves into the session screen.
  if (name === 'session') $('#session-cam-slot').append($('.home-scan'));
  if (name === 'home') $('.home').prepend($('.home-scan'));
  if (name === 'home' || name === 'session') startCamera(); else stopCamera();
  if (name === 'home') renderHome();
  if (name === 'inv') renderInventory();
  if (name === 'log') renderLog();
  hideIdle();
}

function locationLabel(id) {
  return catalog.locations.find(l => l.location_id === id)?.label || id || '—';
}

/** Short name for buttons: "AirLab Squirrel Hill" -> "SQUIRREL HILL". */
function shortLoc(id) {
  const l = catalog.locations.find(x => x.location_id === id);
  return String(l?.short || l?.label || id || '?').replace(/^airlab\s+/i, '').toUpperCase();
}

function itemBySerial(serial) {
  const s = normalizeSerial(serial) || serial;
  return catalog.items.find(i => (normalizeSerial(i.serial) || i.serial) === s);
}

const memberOf = (group, id) => !!id && (catalog.groups?.[group] || []).includes(id);
const isStaff = (id) => memberOf(STAFF_GROUP, id);

/** Items with a `groups` value are limited to members of those groups; staff may take anything. */
function mayTake(it, id) {
  const groups = String(it?.groups || '').split(',').map(g => g.trim().toLowerCase()).filter(Boolean);
  return !groups.length || isStaff(id) || groups.some(g => memberOf(g, id));
}

/** Resolve any scanned string to a serial (registered or not) plus its catalog item, if any. */
function lookup(raw) {
  const serial = parseSerial(raw);
  if (serial) return { serial, item: itemBySerial(serial) };
  const alt = catalog.items.find(i => i.alt_code && String(i.alt_code).trim() === String(raw).trim());
  return alt ? { serial: normalizeSerial(alt.serial), item: alt } : null;
}

function thumbHtml(item) {
  return item?.thumb ? `<img class="thumb" src="${esc(item.thumb)}" alt="">` : '<div class="thumb"></div>';
}

function statusTag(item) {
  if (!item) return '<span class="tag retired">UNKNOWN</span>';
  const s = item.status || 'in';
  return `<span class="tag ${s}">${s === 'in' ? esc(shortLoc(item.location)) : s.toUpperCase()}</span>`;
}

function fmtTime(t) {
  const d = new Date(t);
  return isNaN(d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ------------------------------------------------------------------ catalog / status

async function loadCatalog() {
  const cached = await kv.get('catalog');
  if (cached && !catalog.at) catalog = cached;
  try {
    const fresh = await api.catalog();
    catalog = { items: fresh.items || [], locations: fresh.locations || [], groups: fresh.groups || {}, at: Date.now() };
    kv.set('catalog', catalog);
  } catch (err) {
    console.warn('catalog refresh failed', err);
  }
  if (catalog.locations.length && !catalog.locations.some(l => l.location_id === settings.location)) {
    settings.location = catalog.locations[0].location_id;
    saveSettings();
  }
  renderStatus();
  fillLocationSelects();
  const v = currentView();
  if (v === 'inv') renderInventory();
  if (v === 'home') renderHome();
  if (v === 'session' && session) renderSession();
}

function renderStatus() {
  $('#demo-badge').hidden = !api.demo;
  $('#loc-label').textContent = settings.location ? `◉ ${shortLoc(settings.location)} VAULT` : '';
  const n = outbox.size;
  const b = $('#sync-badge');
  if (!navigator.onLine) { b.hidden = false; b.className = 'badge bad'; b.textContent = n ? `OFFLINE · ${n} QUEUED` : 'OFFLINE'; }
  else if (n) { b.hidden = false; b.className = 'badge warn'; b.textContent = `SYNC PENDING ${n}`; }
  else b.hidden = true;
  document.body.classList.toggle('kiosk', !!settings.kioskMode);
}

function fillLocationSelects() {
  const opts = catalog.locations.map(l => {
    const desc = l.description || l.Description;
    return `<option value="${esc(l.location_id)}">${esc(l.label)}${desc ? ` — ${esc(desc)}` : ''}</option>`;
  }).join('');
  $$('select[name="location"], select[name="home_location"]').forEach(s => {
    const v = s.value;
    s.innerHTML = opts;
    s.value = v || settings.location;
  });
  $('#form-settings [name="location"]').value = settings.location;
  $('#cat-list').innerHTML = [...new Set(catalog.items.map(i => i.category).filter(Boolean))]
    .map(c => `<option value="${esc(c)}">`).join('');
  $('#grp-list').innerHTML = [...new Set([STAFF_GROUP, ...Object.keys(catalog.groups || {})])]
    .map(n => `<option value="${esc(n)}">`).join('');
}

// ------------------------------------------------------------------ camera / scanning

async function startCamera() {
  try {
    await scanner.start();
    $('#cam-off').hidden = true;
  } catch (err) {
    $('#cam-off').hidden = false;
    $('#btn-cam-start').textContent = err.name === 'NotAllowedError' ? 'CAMERA BLOCKED · TAP TO RETRY' : 'TAP TO START CAMERA';
  }
}

function stopCamera() {
  scanner.stop();
  $('#cam-off').hidden = false;
  $('#btn-cam-start').textContent = 'TAP TO START CAMERA';
}

/** Every scan lands here; what it means depends on the screen. */
async function onScan(raw) {
  bumpActivity();
  if ($('#modal').open) return;
  const vp = $('.viewport');
  vp.classList.remove('hit'); void vp.offsetWidth; vp.classList.add('hit');
  const hit = lookup(raw);
  const view = currentView();

  // People sign in by typing their Andrew ID: the QR on the back of a CMU ID is the same on every
  // card, so a scanned code can only ever mean an item.
  if (!hit) {
    sfx.bad();
    toast(view === 'home' ? 'NOT AN ITEM LABEL · TYPE YOUR ANDREW ID TO START' : 'NOT AN AL- ITEM LABEL', 'bad');
    return;
  }
  if (view === 'home') holdItem(hit.serial);
  else if (view === 'session' && session) await sessionScan(hit.serial);
}

async function typeCode() {
  bumpActivity();
  const r = await modal('TYPE CODE', `<p class="dim">The number on an item's AL- label${currentView() === 'home' ? ' (your Andrew ID goes in the box on the right)' : ''}.</p>
    <input name="code" placeholder="12 or AL-12" inputmode="numeric" autocomplete="off">`,
    [{ label: 'CANCEL', value: 'cancel' }, { label: 'ADD', value: 'ok', primary: true }]);
  if (r.action !== 'ok' || !r.fields.code) return;
  const serial = normalizeSerial(typedSerial(r.fields.code));
  if (!serial) { sfx.bad(); toast('NOT A SERIAL NUMBER', 'bad'); return; }
  onScan(serial);
}

async function scanPhoto(file) {
  if (!file) return;
  bumpActivity();
  toast('READING PHOTO…');
  try {
    const codes = await Scanner.scanFile(file);
    if (!codes.length) { sfx.bad(); toast('NO CODE FOUND IN PHOTO', 'bad'); return; }
    for (const c of codes) await onScan(c.text);
  } catch (err) {
    toast(`PHOTO FAILED: ${err.message}`, 'bad');
  }
}

// ------------------------------------------------------------------ home / sign-in

function renderHome() {
  const counts = {};
  for (const it of catalog.items) if (it.status === 'in') counts[it.location] = (counts[it.location] || 0) + 1;
  $('#vaults').innerHTML = catalog.locations.map(l => `
    <div class="vault ${l.location_id === settings.location ? 'here' : ''}">
      <b>${esc(shortLoc(l.location_id))}</b><small>${counts[l.location_id] || 0} ITEMS${l.location_id === settings.location ? ' · YOU ARE HERE' : ''}</small>
    </div>`).join('');
  const who = !settings.kioskMode && settings.lastUser;
  $('#remembered').hidden = !who;
  if (who) $('#btn-continue').textContent = `CONTINUE AS ${who.toUpperCase()}`;
  $('#held').hidden = !held.length;
  $('#held').innerHTML = held.length ? `<b>${held.length} ITEM${held.length > 1 ? 'S' : ''} READY:</b> ${held.map(s => esc(itemBySerial(s)?.name || s)).join(', ')}
    <div class="dim">Now type your Andrew ID.</div>` : '';
}

function holdItem(serial) {
  if (!held.includes(serial)) held.push(serial);
  sfx.ok();
  toast(`${itemBySerial(serial)?.name || serial} · NOW TYPE YOUR ANDREW ID`);
  renderHome();
}

function startSession(user) {
  user = cleanId(user);
  if (!user) return;
  if (!/^[a-z][a-z0-9]{1,15}$/.test(user)) { sfx.bad(); toast('THAT DOESN\'T LOOK LIKE AN ANDREW ID', 'bad'); return; }
  session = { user, recipient: user, note: '', order: [], targets: new Map() };
  if (!settings.kioskMode && settings.lastUser !== user) { settings.lastUser = user; saveSettings(); }
  for (const it of catalog.items) {
    if (it.status === 'out' && String(it.holder || '').toLowerCase() === user) addRow(normalizeSerial(it.serial), ME);
  }
  const pending = held;
  held = [];
  $('#login-id').value = '';
  showView('session');
  for (const s of pending) sessionScan(s, true);
  renderSession();
  toast(`HELLO, ${user.toUpperCase()}`);
}

function endSession() {
  session = null;
  held = [];
  goHome();
}

// ------------------------------------------------------------------ session list

function addRow(serial, target) {
  if (!session.order.includes(serial)) session.order.unshift(serial);
  session.targets.set(serial, target);
}

/** Where the item is now: ME (with this person), 'other' (with someone else), a location id, or 'retired'. */
function currentOf(it) {
  if (!it) return 'unknown';
  if (it.status === 'retired') return 'retired';
  if (it.status === 'out') return String(it.holder || '').toLowerCase() === session.user ? ME : 'other';
  return it.location || '';
}

/** Rows whose target differs from where the item is now. */
function changes() {
  if (!session) return [];
  return session.order.filter(s => {
    const it = itemBySerial(s);
    const t = session.targets.get(s);
    const cur = currentOf(it);
    if (!it || cur === 'retired') return false;
    if (t === ME) return cur !== ME || session.recipient !== session.user;
    return t !== cur;
  });
}

async function sessionScan(serial, quiet = false) {
  const it = itemBySerial(serial);
  if (!it) {
    sfx.bad();
    const r = await modal(`${serial} IS NOT IN THE VAULT YET`,
      '<p>This label hasn\'t been registered. Add it now? It takes a name and, ideally, a photo.</p>',
      [{ label: 'NOT NOW', value: 'no' }, { label: 'REGISTER IT', value: 'yes', primary: true }]);
    if (r.action === 'yes') openItem(null, { serial, returnTo: 'session' });
    return;
  }
  if (it.status === 'retired') { sfx.bad(); toast(`${serial} IS RETIRED`, 'bad'); return; }
  const cur = currentOf(it);
  const has = session.order.includes(serial);
  let target;
  if (!has) target = cur === ME ? settings.location : ME;
  else target = session.targets.get(serial) === ME ? settings.location : ME;
  if (target === ME && !mayTake(it, session.recipient)) {
    sfx.bad();
    toast(`${serial} IS LIMITED TO ${String(it.groups).toUpperCase()}`, 'bad');
    target = cur === ME || cur === 'other' ? settings.location : cur;
  } else if (!quiet) {
    sfx.ok();
  }
  addRow(serial, target);
  renderSession(serial);
}

function setTarget(serial, target) {
  const it = itemBySerial(serial);
  if (target === ME && !mayTake(it, session.recipient)) {
    sfx.bad(); toast(`LIMITED TO ${String(it.groups).toUpperCase()}`, 'bad'); return;
  }
  sfx.click();
  session.targets.set(serial, target);
  renderSession();
}

function describe(it, cur, target) {
  const now = cur === ME ? `WITH ${session.user.toUpperCase()}` : cur === 'other' ? `OUT TO ${String(it.holder).toUpperCase()}`
    : cur === 'retired' ? 'RETIRED' : `IN ${shortLoc(cur)}`;
  const changing = target === ME ? (cur !== ME || session.recipient !== session.user) : target !== cur;
  if (!changing) return { text: now, change: '' };
  let change;
  if (target === ME) change = session.recipient !== session.user ? `CHECK OUT FOR ${session.recipient.toUpperCase()}` : 'CHECK OUT';
  else if (cur === ME || cur === 'other') change = `RETURN TO ${shortLoc(target)}`;
  else change = `MOVE TO ${shortLoc(target)}`;
  return { text: now, change };
}

function renderSession(flash) {
  if (!session) return;
  const s = session;
  $('#who').textContent = s.user.toUpperCase();
  const mine = s.order.filter(x => currentOf(itemBySerial(x)) === ME).length;
  $('#session-sub').textContent = `${mine} ITEM${mine === 1 ? '' : 'S'} CHECKED OUT · SCAN OR ADD MORE`;
  $('#btn-for').hidden = !isStaff(s.user);
  $('#btn-for').textContent = s.recipient !== s.user ? `FOR: ${s.recipient.toUpperCase()}` : 'FOR SOMEONE ELSE';
  $('#session-extra').textContent = s.note ? `NOTE: ${s.note}` : '';
  const meLabel = s.recipient !== s.user ? `WITH ${s.recipient.toUpperCase()}` : 'WITH ME';
  $('#list').innerHTML = s.order.map(serial => {
    const it = itemBySerial(serial);
    const cur = currentOf(it);
    const t = s.targets.get(serial);
    const d = describe(it, cur, t);
    const may = mayTake(it, s.recipient);
    const btn = (value, label, disabled = false) =>
      `<button data-target="${esc(value)}" class="${t === value ? 'on' : ''} ${cur === value ? 'cur' : ''}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
    return `<li class="${d.change ? 'changed' : ''} ${flash === serial ? 'flash' : ''}" data-serial="${esc(serial)}">
      ${thumbHtml(it)}
      <div class="info"><div class="name">${esc(it?.name || serial)}</div>
        <div class="sub">${esc(serial)} · ${esc(d.text)}${it?.groups ? ` · <span class="warn">${esc(String(it.groups).toUpperCase())} ONLY</span>` : ''}</div>
        ${d.change ? `<div class="change">→ ${esc(d.change)}</div>` : ''}</div>
      <div class="seg">${btn(ME, meLabel, !may)}${catalog.locations.map(l => btn(l.location_id, shortLoc(l.location_id))).join('')}</div>
    </li>`;
  }).join('') || '<li class="empty">NOTHING CHECKED OUT YET.<br>SCAN AN ITEM OR TAP ADD FROM LIST.</li>';
  const n = changes().length;
  $('#btn-confirm').disabled = !n;
  $('#btn-confirm').textContent = n ? `CONFIRM ${n} CHANGE${n > 1 ? 'S' : ''}` : 'NO CHANGES YET';
  if (flash) $(`#list [data-serial="${CSS.escape(flash)}"]`)?.scrollIntoView({ block: 'nearest' });
}

async function pickFromList() {
  bumpActivity();
  const p = modal('ADD FROM LIST', `
    <input id="pick-q" type="search" placeholder="SEARCH" autocomplete="off">
    <ul id="pick-list" class="pick-list"></ul>`, [{ label: 'DONE', value: 'ok', primary: true }]);
  const draw = () => {
    const q = $('#pick-q').value.trim().toLowerCase();
    $('#pick-list').innerHTML = catalog.items
      .filter(i => i.status !== 'retired')
      .filter(i => !q || [i.serial, i.name, i.category, i.holder, i.description].join(' ').toLowerCase().includes(q))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map(i => {
        const s = normalizeSerial(i.serial);
        const inList = session.order.includes(s);
        return `<li data-serial="${esc(s)}" class="${inList ? 'picked' : ''}">${thumbHtml(i)}
          <div><div>${esc(i.name)}</div><div class="dim">${statusTag(i)}${esc(s)}${i.status === 'out' ? ' · ' + esc(i.holder) : ''}</div></div>
          <span class="pick-mark">${inList ? '✓' : '+'}</span></li>`;
      }).join('') || '<li class="dim">NO MATCHES</li>';
  };
  draw();
  $('#pick-q').addEventListener('input', draw);
  $('#pick-list').addEventListener('click', (e) => {
    const s = e.target.closest('[data-serial]')?.dataset.serial;
    if (!s) return;
    if (!session.order.includes(s)) sessionScan(s);
    draw();
  });
  await p;
}

async function addNote() {
  bumpActivity();
  const r = await modal('NOTE', `<p class="dim">Saved with these changes, e.g. "sharing with the drone team".</p>
    <textarea name="note" rows="3" maxlength="500">${esc(session.note)}</textarea>`,
    [{ label: 'CANCEL', value: 'cancel' }, { label: 'SAVE', value: 'ok', primary: true }]);
  if (r.action === 'ok' && session) { session.note = r.fields.note; renderSession(); }
}

async function checkoutFor() {
  bumpActivity();
  const r = await modal('CHECK OUT FOR', `<p class="dim">Items set to WITH… go to this person; you are recorded as who did it.</p>
    <input name="andrew" placeholder="andrew id" autocapitalize="none" autocomplete="off" value="${esc(session.recipient === session.user ? '' : session.recipient)}">`,
    [{ label: 'JUST ME', value: 'clear' }, { label: 'OK', value: 'ok', primary: true }]);
  if (!session) return;
  if (r.action === 'clear') session.recipient = session.user;
  if (r.action === 'ok' && cleanId(r.fields.andrew)) session.recipient = cleanId(r.fields.andrew);
  renderSession();
}

/** Turn the list's changes into transactions: one OUT, plus one IN per destination vault. */
async function confirmSession() {
  const s = session;
  const rows = changes();
  if (!rows.length) return;
  $('#btn-confirm').disabled = true;
  $('#btn-confirm').textContent = 'SAVING…';
  const base = { andrew_id: s.user, note: s.note, client_time: new Date().toISOString() };
  const txns = [];
  const outs = rows.filter(r => s.targets.get(r) === ME);
  if (outs.length) {
    txns.push({ ...base, id: uuid(), type: 'OUT', location: settings.location, items: outs,
                for_andrew_id: s.recipient !== s.user ? s.recipient : '' });
  }
  for (const l of catalog.locations) {
    const ins = rows.filter(r => s.targets.get(r) === l.location_id);
    if (ins.length) txns.push({ ...base, id: uuid(), type: 'IN', location: l.location_id, items: ins });
  }
  const summary = rows.map(r => {
    const it = itemBySerial(r);
    return { serial: r, item: it, change: describe(it, currentOf(it), s.targets.get(r)).change };
  });
  for (const t of txns) { outbox.add(t); applyLocally(t, s.user); }
  let synced = false;
  try {
    await withTimeout(outbox.flush(), 12_000);
    synced = !outbox.size;
  } catch { /* stays queued */ }
  showDone(summary, synced, s.user);
}

/** Optimistic catalog update so this kiosk shows the new state immediately. */
function applyLocally(txn, who) {
  for (const serial of txn.items) {
    const it = itemBySerial(serial);
    if (!it || it.status === 'retired') continue;
    it.status = txn.type === 'OUT' ? 'out' : 'in';
    it.holder = txn.type === 'OUT' ? (txn.for_andrew_id || who) : '';
    it.location = txn.location;
    it.last_action = txn.type;
    it.last_by = who;
    it.updated_at = txn.client_time;
  }
  kv.set('catalog', catalog);
}

function showDone(summary, synced, user) {
  session = null;
  showView('done');
  $('#btn-again').textContent = `ANOTHER AS ${user.toUpperCase()}`;
  $('#btn-again').onclick = () => { clearInterval(showDone.timer); sfx.ok(); startSession(user); };
  const outs = summary.filter(r => r.change.startsWith('CHECK OUT')).length;
  const back = summary.length - outs;
  $('#done-title').textContent = [outs && `TOOK ${outs}`, back && `RETURNED/MOVED ${back}`].filter(Boolean).join(' · ')
    + ` · THANKS ${user.toUpperCase()}!`;
  $('#done-list').innerHTML = summary.map(r => `<li>${thumbHtml(r.item)}<div class="info"><div class="name">${esc(r.item?.name || r.serial)}</div>
    <div class="sub">${esc(r.serial)}</div></div><div class="change">${esc(r.change)}</div></li>`).join('');
  $('#done-warn').textContent = synced ? '' : '⚠ NO CONNECTION: SAVED ON THIS DEVICE, IT WILL SYNC AUTOMATICALLY.';
  if (synced) { sfx.done(); mascotDone.set('happy'); } else { sfx.bad(); mascotDone.set('error'); }
  let n = DONE_SECS;
  $('#done-count').textContent = n;
  clearInterval(showDone.timer);
  showDone.timer = setInterval(() => {
    $('#done-count').textContent = --n;
    if (n <= 0) goHome();
  }, 1000);
  loadCatalog();
}

function goHome() {
  clearInterval(showDone.timer);
  session = null;
  if ($('#modal').open) $('#modal').close('home');
  showView('home');
  mascot.set('idle');
}

// ------------------------------------------------------------------ inventory / log views

function renderInventory() {
  const q = $('#inv-search').value.trim().toLowerCase();
  const f = $('#inv-filter').value;
  const items = catalog.items
    .filter(i => !f || (i.status || 'in') === f)
    .filter(i => !q || [i.serial, i.name, i.description, i.holder, i.category, shortLoc(i.location)].join(' ').toLowerCase().includes(q))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  $('#inv-list').innerHTML = items.map(i => `
    <li data-serial="${esc(normalizeSerial(i.serial))}">${thumbHtml(i)}
      <div><div>${esc(i.name)}</div>
      <div class="dim">${statusTag(i)}${esc(normalizeSerial(i.serial))}${i.status === 'out' ? ' · ' + esc(i.holder) : ''}</div></div>
    </li>`).join('') || '<li class="dim">NO MATCHES</li>';
}

async function showItem(serial) {
  const it = itemBySerial(serial);
  if (!it) return;
  const body = `
    <div id="item-photo-slot">${it.thumb ? `<img class="photo" src="${esc(it.thumb)}" alt="">` : ''}</div>
    <p>${statusTag(it)}<b>${esc(normalizeSerial(it.serial))}</b> · ${esc(it.category || '')}</p>
    <p>${esc(it.description || '')}</p>
    ${it.groups ? `<p class="warn-text">LIMITED TO: ${esc(String(it.groups).toUpperCase())}</p>` : ''}
    <p class="dim">${it.status === 'out' ? `OUT TO ${esc(it.holder)} SINCE ${fmtTime(it.updated_at)}` : `IN ${esc(locationLabel(it.location))}`}</p>
    <div id="item-history" class="dim">LOADING HISTORY…</div>`;
  const actions = [{ label: 'CLOSE', value: 'close', primary: true }];
  if (adminPin) actions.unshift({ label: 'EDIT', value: 'edit' });
  const p = modal(it.name, body, actions);
  if (it.hasPhoto) api.photo(serial).then(url => { if (url && $('#item-photo-slot')) $('#item-photo-slot').innerHTML = `<img class="photo" src="${esc(url)}" alt="">`; }).catch(() => {});
  api.log(8, serial).then(rows => {
    if (!$('#item-history')) return;
    $('#item-history').innerHTML = rows.length
      ? '<table class="log">' + rows.map(m => `<tr><td>${fmtTime(m.timestamp)}</td><td>${esc(m.action)}</td><td>${esc(m.andrew_id)}</td><td>${esc(shortLoc(m.kiosk_location))}</td></tr>`).join('') + '</table>'
      : 'NO HISTORY';
  }).catch(() => { if ($('#item-history')) $('#item-history').textContent = 'HISTORY UNAVAILABLE OFFLINE'; });
  const r = await p;
  if (r.action === 'edit') openItem(serial, { returnTo: 'inv' });
}

async function renderLog() {
  const pend = outbox.items;
  $('#pending-list').innerHTML = pend.length
    ? `<p class="warn-text">${pend.length} TRANSACTION(S) WAITING TO SYNC: ${pend.map(t => `${t.type} ${t.items.join(', ')}`).map(esc).join(' · ')}</p>` : '';
  $('#log-body').innerHTML = '<tr><td colspan="5" class="dim">LOADING…</td></tr>';
  try {
    const rows = await api.log(60);
    $('#log-body').innerHTML = rows.map(m => {
      const it = itemBySerial(m.serial);
      const who = (m.andrew_id || '—') + (m.for_andrew_id ? ` → ${m.for_andrew_id}` : '');
      return `<tr><td>${fmtTime(m.timestamp)}</td><td>${esc(m.action)}</td>
        <td>${esc(it?.name || m.serial)}${m.user_note ? `<div class="dim">“${esc(m.user_note)}”</div>` : ''}</td>
        <td>${esc(who)}</td><td>${esc(shortLoc(m.kiosk_location))}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="dim">NO MOVEMENTS YET</td></tr>';
  } catch {
    $('#log-body').innerHTML = '<tr><td colspan="5" class="dim">LOG UNAVAILABLE OFFLINE</td></tr>';
  }
}

// ------------------------------------------------------------------ item page (add / edit)

/** Anyone can add a new item; editing, retiring and deleting need the admin PIN. */
function openItem(serial, { serial: prefill, returnTo } = {}) {
  const it = serial ? itemBySerial(serial) : null;
  editing = it ? normalizeSerial(it.serial) : null;
  itemReturn = returnTo || currentView() || 'inv';
  itemLabelled = !!prefill;
  const f = $('#form-item');
  f.reset();
  pendingPhoto = null;
  fillLocationSelects();
  $('#item-thumb').hidden = true;
  $('#item-title').textContent = it ? `EDIT ${editing}` : 'ADD ITEM';
  f.elements.serialNum.readOnly = !!it;
  f.elements.serialNum.value = (editing || prefill || nextSerial(catalog.items)).slice(3);
  if (it) {
    for (const k of ITEM_FIELDS) f.elements[k].value = it[k] || '';
    f.elements.retired.checked = it.status === 'retired';
    if (it.thumb) { $('#item-thumb').src = it.thumb; $('#item-thumb').hidden = false; }
  } else {
    f.elements.home_location.value = settings.location;
    if (session) f.elements.added_by.value = session.user;
  }
  $('#added-by-wrap').hidden = !!it;
  $$('.admin-only').forEach(el => { el.hidden = !(it && adminPin); });
  $('#item-msg').textContent = '';
  updateSerialPreview();
  showView('item');
}

function leaveItem() {
  if (itemReturn === 'session' && session) { showView('session'); renderSession(); }
  else showView(itemReturn === 'session' ? 'home' : itemReturn);
}

function updateSerialPreview() {
  const input = $('#form-item').elements.serialNum;
  input.value = input.value.replace(/\D/g, '');
  const serial = Number(input.value) >= 1 ? normalizeSerial(`AL${input.value}`) : null;
  const taken = !editing && serial && itemBySerial(serial);
  const el = $('#serial-preview');
  el.textContent = !serial ? '✱ NUMBER NEEDED' : taken ? `${serial} ✱ IN USE: ${taken.name}` : `= ${serial}`;
  el.classList.toggle('taken', !serial || !!taken);
  $('#btn-item-save').disabled = !serial || !!taken;
}

async function pickItemPhoto(file) {
  if (!file) return;
  pendingPhoto = {
    photo: await imageToDataUrl(file, 1024, 0.8),
    thumb: await imageToDataUrl(file, 160, 0.7),
  };
  $('#item-thumb').src = pendingPhoto.thumb;
  $('#item-thumb').hidden = false;
}

async function saveItem(e) {
  e.preventDefault();
  const f = e.target;
  const msg = $('#item-msg');
  const item = Object.fromEntries(ITEM_FIELDS.map(k => [k, f.elements[k].value.trim()]));
  item.serial = editing || normalizeSerial(`AL${f.elements.serialNum.value}`);
  if (!editing && itemBySerial(item.serial)) { msg.textContent = `${item.serial} IS ALREADY IN USE`; return; }
  item.groups = item.groups.toLowerCase();
  const addedBy = cleanId(f.elements.added_by.value);
  if (!editing && !adminPin && !addedBy) { msg.textContent = 'ENTER YOUR ANDREW ID'; f.elements.added_by.focus(); return; }
  msg.textContent = 'SAVING…';
  $('#btn-item-save').disabled = true;
  try {
    let saved;
    if (editing) {
      const was = itemBySerial(editing).status;
      if (f.elements.retired.checked) item.status = 'retired';
      else if (was === 'retired') item.status = 'in';
      saved = await api.saveItem(adminPin, item, pendingPhoto?.photo, pendingPhoto?.thumb, false);
    } else if (adminPin) {
      saved = await api.saveItem(adminPin, { ...item, added_by: addedBy || 'admin' }, pendingPhoto?.photo, pendingPhoto?.thumb, true);
    } else {
      saved = await api.addItem({ ...item, added_by: addedBy }, pendingPhoto?.photo, pendingPhoto?.thumb);
    }
    pendingPhoto = null;
    sfx.ok();
    await loadCatalog();
    const serial = normalizeSerial(saved.serial);
    if (itemReturn === 'session' && session) {
      // Registered mid-session: put it on the list, ready to check out.
      if (!itemLabelled) {
        const r = await modal(`${serial} REGISTERED`, `<p>${esc(saved.name)} needs a label with <b>${serial}</b> on it.</p>
          <p class="dim">Print one now, or write ${serial} on tape for now.</p>`,
          [{ label: 'PRINT LABEL', value: 'label' }, { label: 'OK', value: 'ok', primary: true }]);
        if (r.action === 'label') openLabels([serial], 'qr');
      }
      showView('session');
      await sessionScan(serial, true);
      toast(`${serial} REGISTERED`);
      return;
    }
    const r = await modal(`SAVED ${serial}`, `<p>${esc(saved.name)}</p><p class="dim">Stick its label on it so it can be scanned.</p>`,
      [{ label: 'PRINT LABEL', value: 'label' }, { label: editing ? 'DONE' : 'ADD ANOTHER', value: 'again' },
       { label: 'INVENTORY', value: 'inv', primary: true }]);
    if (r.action === 'label') { openLabels([serial], 'qr'); showView('inv'); }
    else if (r.action === 'again' && !editing) openItem(null, { returnTo: itemReturn });
    else showView('inv');
  } catch (err) {
    msg.textContent = `ERROR: ${err.message}`;
    sfx.bad();
    updateSerialPreview();
  }
}

async function deleteItem() {
  const it = itemBySerial(editing);
  if (!it || !adminPin) return;
  const r = await modal(`DELETE ${editing}?`,
    `<p>${esc(it.name)} will be removed from the inventory. A copy is kept in the Logs tab and the serial can be reused.</p>
     <p class="dim">To keep the serial reserved instead, tick RETIRED and save.</p>`,
    [{ label: 'CANCEL', value: 'no' }, { label: 'DELETE', value: 'yes', primary: true }]);
  if (r.action !== 'yes') return;
  try {
    await api.deleteItem(adminPin, editing);
    toast(`DELETED ${editing}`);
    await loadCatalog();
    showView('inv');
  } catch (err) { toast(err.message, 'bad'); }
}

/** One-off scan in a modal (used by the item page). */
async function scanOnce() {
  scanner.stop();
  const p = modal('SCAN CODE', `
    <div class="viewport" style="aspect-ratio:4/3"><video id="once-video" muted playsinline></video><div class="reticle"></div></div>
    <p class="row"><label class="small button">PHOTO<input id="once-file" type="file" accept="image/*" hidden></label></p>
    <input type="hidden" name="code" id="once-code">`, [{ label: 'CANCEL', value: 'cancel' }]);
  const once = new Scanner($('#once-video'), (text) => {
    $('#once-code').value = text;
    $('#modal').close('ok');
  });
  once.start().catch(() => {});
  $('#once-file').addEventListener('change', async (e) => {
    const codes = await Scanner.scanFile(e.target.files[0]).catch(() => []);
    if (codes.length) { $('#once-code').value = codes[0].text; $('#modal').close('ok'); } else toast('NO CODE FOUND', 'bad');
  });
  const r = await p;
  once.stop();
  return r.action === 'ok' ? r.fields.code : null;
}

async function scanForItemPage() {
  const code = await scanOnce();
  if (!code) return;
  const f = $('#form-item');
  const hit = lookup(code);
  if (hit?.item) {
    if (adminPin) openItem(hit.serial, { returnTo: itemReturn });
    else toast(`${hit.serial} IS ALREADY ${hit.item.name}`, 'warn');
  } else if (hit && !editing) {
    f.elements.serialNum.value = hit.serial.slice(3);
    updateSerialPreview();
  } else if (!hit) {
    f.elements.alt_code.value = code;
    toast('NOT AN AL- LABEL: SAVED AS ALT CODE');
  }
}

function openLabels(serials, kind) {
  const u = new URL('labels.html', location.href);
  if (serials.length) u.searchParams.set('s', serials.join(','));
  u.searchParams.set('kind', kind);
  window.open(u, '_blank');
}

// ------------------------------------------------------------------ SYS (admin)

async function unlock() {
  const pin = $('#pin').value.trim();
  $('#pin-msg').textContent = '';
  try {
    await api.verifyPin(pin);
    adminPin = pin;
    localOnlyUnlock = false;
  } catch (err) {
    if (/bad_pin|pin_locked/.test(err.message)) { sfx.bad(); $('#pin-msg').textContent = err.message.toUpperCase(); return; }
    // Backend unreachable or misconfigured: allow fixing kiosk settings only.
    const r = await modal('BACKEND UNREACHABLE', `<p>${esc(err.message)}</p><p>Open kiosk settings only (everything else needs the server)?</p>`,
      [{ label: 'CANCEL', value: 'no' }, { label: 'OPEN SETTINGS', value: 'yes', primary: true }]);
    if (r.action !== 'yes') return;
    adminPin = null;
    localOnlyUnlock = true;
  }
  $('#pin').value = '';
  $('#sys-locked').hidden = true;
  $('#sys-open').hidden = false;
  $$('.subtabs [data-sub="groups"], .subtabs [data-sub="labels"]').forEach(b => { b.disabled = localOnlyUnlock; });
  openSub('settings');
  fillSettingsForm();
  bumpActivity();
}

function lock() {
  adminPin = null;
  localOnlyUnlock = false;
  $('#sys-locked').hidden = false;
  $('#sys-open').hidden = true;
}

function openSub(name) {
  $$('.subtabs [data-sub]').forEach(b => b.classList.toggle('active', b.dataset.sub === name));
  $$('[data-sub-panel]').forEach(p => p.classList.toggle('active', p.dataset.subPanel === name));
  if (name === 'groups') renderGroups();
}

function renderGroups() {
  const groups = catalog.groups || {};
  $('#grp-table').innerHTML = Object.keys(groups).sort().map(name => `<div class="grp"><b>${esc(name.toUpperCase())}</b>
    ${groups[name].map(id => `<span class="chip">${esc(id)}<button data-grp="${esc(name)}" data-id="${esc(id)}" aria-label="Remove">&#x2715;&#xFE0E;</button></span>`).join('')}
    </div>`).join('') || '<p class="dim">NO GROUPS YET</p>';
}

async function setMember(group, andrewId, remove) {
  if (!group || !andrewId) { toast('GROUP AND ANDREW ID NEEDED', 'warn'); return; }
  try {
    catalog.groups = await api.setGroupMember(adminPin, group, andrewId, remove);
    kv.set('catalog', catalog);
    renderGroups();
  } catch (err) { toast(err.message, 'bad'); }
}

function fillSettingsForm() {
  const f = $('#form-settings');
  fillLocationSelects();
  for (const [k, v] of Object.entries(settings)) {
    const el = f.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
}

async function submitSettings(e) {
  e.preventDefault();
  const f = e.target;
  const next = { ...settings };
  for (const k of Object.keys(DEFAULTS)) {
    const el = f.elements[k];
    if (el) next[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
  }
  if (next.kioskMode) next.lastUser = '';
  const backendChanged = next.apiUrl !== settings.apiUrl || next.token !== settings.token;
  settings = next;
  saveSettings();
  if (backendChanged) { api = makeApi(); catalog = { items: [], locations: [], groups: {} }; await kv.set('catalog', null); lock(); }
  $('#settings-msg').textContent = `SAVED ${new Date().toLocaleTimeString()}`;
  renderStatus();
  await loadCatalog();
  outbox.flush();
}

async function addLocation() {
  const label = $('#new-loc').value.trim();
  if (!label || !adminPin) { toast(adminPin ? 'ENTER A NAME' : 'NEEDS SERVER + PIN', 'warn'); return; }
  try {
    catalog.locations = await api.addLocation(adminPin, label);
    $('#new-loc').value = '';
    fillLocationSelects();
    toast(`LOCATION ADDED: ${label}`);
  } catch (err) { toast(err.message, 'bad'); }
}

// ------------------------------------------------------------------ idle handling

let lastActivity = Date.now();
let idleTimer = null;

function bumpActivity() {
  lastActivity = Date.now();
  if (mascot.el.dataset.mood === 'sleep') mascot.set('idle');
}

function showIdle() {
  let n = IDLE_COUNTDOWN;
  $('#idle-count').textContent = n;
  $('#idle').hidden = false;
  sfx.bad();
  idleTimer = setInterval(() => {
    $('#idle-count').textContent = --n;
    if (n <= 0) { hideIdle(); lock(); endSession(); }
  }, 1000);
}

function hideIdle() {
  clearInterval(idleTimer);
  idleTimer = null;
  $('#idle').hidden = true;
}

setInterval(() => {
  const idle = Date.now() - lastActivity;
  const view = currentView();
  if (view === 'home') {
    if (idle > SLEEP_MS) mascot.set('sleep');
    if (held.length && idle > 2 * 60_000) { held = []; renderHome(); }
    if (adminPin && idle > IDLE_MS) lock();
    return;
  }
  if (view === 'done' || idleTimer) return;
  if (idle > IDLE_MS) showIdle();
}, 2000);

// ------------------------------------------------------------------ misc

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15);
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

async function keepAwake() {
  try { await navigator.wakeLock?.request('screen'); } catch { /* not allowed yet */ }
}

function tickClock() {
  $('#clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const TIPS = [
  'HI! TYPE YOUR ANDREW ID TO START.',
  'TAP ME FOR A BARREL ROLL!',
  'YOU CAN SCAN ITEMS FIRST, THEN TYPE YOUR ID.',
  'NO LABEL? REGISTER IT AFTER YOU SIGN IN.',
  'LEAVE A NOTE WHEN YOU SHARE GEAR.',
];
let tip = 0;
setInterval(() => {
  if (currentView() !== 'home') return;
  tip = (tip + 1) % TIPS.length;
  $('#greet').textContent = TIPS[tip];
}, 8000);

// ------------------------------------------------------------------ wiring

document.addEventListener('pointerdown', () => { bumpActivity(); if (idleTimer) hideIdle(); }, { capture: true });
document.addEventListener('keydown', bumpActivity, { capture: true });
$$('.tabs button').forEach(b => b.addEventListener('click', () => {
  sfx.click();
  if (session && b.dataset.view !== 'home') session = null;
  showView(b.dataset.view);
}));
$$('[data-view-go]').forEach(b => b.addEventListener('click', () => showView(b.dataset.viewGo)));
$('#form-login').addEventListener('submit', (e) => { e.preventDefault(); sfx.ok(); startSession($('#login-id').value); });
$('#btn-cam-start').addEventListener('click', startCamera);
$('#btn-continue').addEventListener('click', () => { sfx.ok(); startSession(settings.lastUser); });
$('#btn-forget').addEventListener('click', () => { settings.lastUser = ''; saveSettings(); renderHome(); });
$('#btn-type').addEventListener('click', typeCode);
$('#file-scan').addEventListener('change', (e) => { scanPhoto(e.target.files[0]); e.target.value = ''; });
$('#btn-home-add').addEventListener('click', () => openItem(null, { returnTo: 'home' }));

$('#list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-target]');
  const s = e.target.closest('[data-serial]')?.dataset.serial;
  if (b && s) setTarget(s, b.dataset.target);
});
$('#btn-pick').addEventListener('click', pickFromList);
$('#btn-new-item').addEventListener('click', () => openItem(null, { returnTo: 'session' }));
$('#btn-note').addEventListener('click', addNote);
$('#btn-for').addEventListener('click', checkoutFor);
$('#btn-confirm').addEventListener('click', confirmSession);
$('#btn-logout').addEventListener('click', async () => {
  if (changes().length) {
    const r = await modal('LEAVE WITHOUT SAVING?', '<p>Your changes haven\'t been confirmed.</p>',
      [{ label: 'STAY', value: 'no', primary: true }, { label: 'LEAVE', value: 'yes' }]);
    if (r.action !== 'yes') return;
  }
  endSession();
});
$('#btn-done').addEventListener('click', goHome);
$('#btn-idle-stay').addEventListener('click', () => { bumpActivity(); hideIdle(); });

$('#inv-search').addEventListener('input', renderInventory);
$('#inv-filter').addEventListener('change', renderInventory);
$('#inv-list').addEventListener('click', (e) => {
  const s = e.target.closest('[data-serial]')?.dataset.serial;
  if (s) showItem(s);
});
$('#btn-add-item').addEventListener('click', () => openItem(null, { returnTo: 'inv' }));
$('#form-item').addEventListener('submit', saveItem);
$('#form-item').elements.serialNum.addEventListener('input', updateSerialPreview);
$('#item-photo').addEventListener('change', (e) => { pickItemPhoto(e.target.files[0]); e.target.value = ''; });
$('#btn-item-scan').addEventListener('click', scanForItemPage);
$('#btn-item-delete').addEventListener('click', deleteItem);
$('#btn-item-back').addEventListener('click', leaveItem);
$('#btn-item-label').addEventListener('click', () => {
  const s = editing || normalizeSerial(`AL${$('#form-item').elements.serialNum.value}`);
  if (s) openLabels([s], 'qr');
});

$('#btn-unlock').addEventListener('click', unlock);
$('#pin').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
$('#btn-lock').addEventListener('click', lock);
$('#btn-sys-back').addEventListener('click', goHome);
$('#btn-sys-inv').addEventListener('click', () => showView('inv'));
$$('.subtabs [data-sub]').forEach(b => b.addEventListener('click', () => openSub(b.dataset.sub)));
$('#form-settings').addEventListener('submit', submitSettings);
$('#btn-add-loc').addEventListener('click', addLocation);
$('#btn-fullscreen').addEventListener('click', () => {
  const req = document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.();
  req?.catch(() => {});
});
document.addEventListener('fullscreenchange', () => {
  $('#btn-fullscreen').textContent = document.fullscreenElement ? 'EXIT FULLSCREEN' : 'FULLSCREEN';
});
$('#btn-sync').addEventListener('click', async () => { await outbox.flush(); await loadCatalog(); toast(outbox.size ? `${outbox.size} STILL QUEUED` : 'SYNCED'); });
$('#btn-grp-add').addEventListener('click', () => setMember($('#grp-name').value.trim().toLowerCase(), cleanId($('#grp-member').value), false));
$('#grp-table').addEventListener('click', (e) => {
  const b = e.target.closest('[data-grp]');
  if (b) setMember(b.dataset.grp, b.dataset.id, true);
});
$('#btn-labels').addEventListener('click', () => {
  const serials = $('#label-serials').value.split(/[\s,]+/).map(s => normalizeSerial(typedSerial(s))).filter(Boolean);
  openLabels(serials, $('#label-kind').value);
});
mascot.el.addEventListener('click', sfx.whee);

// Seven quick taps on the mascot open the hidden drone game.
let mascotTaps = [];
mascot.el.addEventListener('click', () => {
  const now = Date.now();
  mascotTaps = [...mascotTaps.filter(t => now - t < 3000), now];
  if (mascotTaps.length < 7 || $('.game')) return;
  mascotTaps = [];
  scanner.stop();
  startGame({
    items: catalog.items,
    beep: (f, ms, type) => beep(f, ms, type),
    onExit: () => { bumpActivity(); if (['home', 'session'].includes(currentView())) startCamera(); },
  });
});

// Kiosk mode hides the tab bar; hold the title for 1.5 s to reach SYS.
let pressTimer;
$('#brand').addEventListener('pointerdown', () => { pressTimer = setTimeout(() => { sfx.click(); showView('sys'); }, 1500); });
['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => $('#brand').addEventListener(ev, () => clearTimeout(pressTimer)));

window.addEventListener('online', () => { renderStatus(); outbox.flush().then(loadCatalog); });
window.addEventListener('offline', renderStatus);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    keepAwake();
    if (['home', 'session'].includes(currentView())) startCamera();
  } else {
    scanner.stop();
  }
});

setInterval(tickClock, 10_000);
setInterval(() => outbox.flush(), 30_000);
setInterval(loadCatalog, CATALOG_REFRESH_MS);

tickClock();
keepAwake();
mascot.set('idle');
renderStatus();
showView('home');
loadCatalog().then(() => outbox.flush());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
