import { RemoteApi, DemoApi, STAFF_GROUP } from './api.js';
import { Scanner, parseSerial, normalizeSerial, nextSerial, typedSerial, imageToDataUrl } from './scanner.js';
import { Outbox } from './queue.js';
import { mountMascot } from './mascot.js';
import { kv } from './store.js';

// ------------------------------------------------------------------ settings / state

const SETTINGS_KEY = 'airlab.kiosk.settings';
// apiUrl: blank = the AirLab server, 'demo' = local-only demo data. token: optional, from the Kiosks tab.
const DEFAULTS = { apiUrl: '', token: '', deviceId: '', location: '', requireIdForCheckin: false, sound: true };
const ITEM_FIELDS = ['name', 'description', 'category', 'home_location', 'alt_code', 'groups'];
const FLOW_IDLE_MS = 60_000;
const SLEEP_MS = 3 * 60_000;
const RECEIPT_SECS = 10;
const CATALOG_REFRESH_MS = 5 * 60_000;

let settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
if (!settings.deviceId) {
  // Identifies this browser in the logs when it has no kiosk token.
  settings.deviceId = `dev-${Math.random().toString(36).slice(2, 8)}`;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
let api = makeApi();
let catalog = { items: [], locations: [], groups: {} };
let flow = null;        // { type, step, card, andrewId, person, forId, note, cart: [serial] }
let editing = null;     // serial open in the item page (admin edit), or null when adding
let adminPin = null;    // set while SYS is unlocked
let localOnlyUnlock = false;
let pendingPhoto = null;

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function makeApi() { return settings.apiUrl === 'demo' ? new DemoApi() : new RemoteApi(settings); }

const outbox = new Outbox(() => api, renderStatus);
const mascot = mountMascot($('#mascot'));
const mascotReceipt = mountMascot($('#mascot-receipt'));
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

function showView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  if (name !== 'flow') scanner.stop();
  if (name === 'inv') renderInventory();
  if (name === 'log') renderLog();
}

function locationLabel(id) {
  return catalog.locations.find(l => l.location_id === id)?.label || id || '—';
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

/** Resolve any scanned string to a catalog item (serial, serial URL, or alt code). */
function lookup(raw) {
  const serial = parseSerial(raw);
  if (serial) return { serial, item: itemBySerial(serial) };
  const alt = catalog.items.find(i => i.alt_code && String(i.alt_code).trim() === String(raw).trim());
  return alt ? { serial: String(alt.serial).toUpperCase(), item: alt } : null;
}

function thumbHtml(item) {
  return item?.thumb ? `<img class="thumb" src="${esc(item.thumb)}" alt="">` : '<div class="thumb"></div>';
}

function statusTag(item) {
  if (!item) return '<span class="tag retired">UNKNOWN</span>';
  const s = item.status || 'in';
  return `<span class="tag ${s}">${s.toUpperCase()}</span>`;
}

function fmtTime(t) {
  const d = new Date(t);
  return isNaN(d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ------------------------------------------------------------------ catalog / status

async function loadCatalog() {
  const cached = await kv.get('catalog');
  if (cached) catalog = cached;
  try {
    const fresh = await api.catalog();
    catalog = { items: fresh.items || [], locations: fresh.locations || [], groups: fresh.groups || {}, at: Date.now() };
    kv.set('catalog', catalog);
  } catch (err) {
    console.warn('catalog refresh failed', err);
  }
  if (catalog.locations.length && !catalog.locations.some(l => l.location_id === settings.location)) {
    settings.location = catalog.locations[0].location_id;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }
  renderStatus();
  fillLocationSelects();
  if ($('#view-inv').classList.contains('active')) renderInventory();
}

function renderStatus() {
  $('#demo-badge').hidden = !api.demo;
  $('#loc-label').textContent = `◉ ${locationLabel(settings.location).toUpperCase()}`;
  const loc = catalog.locations.find(l => l.location_id === settings.location);
  $('#loc-label').title = loc?.description || loc?.Description || '';
  const n = outbox.size;
  const b = $('#sync-badge');
  if (!navigator.onLine) { b.hidden = false; b.className = 'badge bad'; b.textContent = n ? `OFFLINE · ${n} QUEUED` : 'OFFLINE'; }
  else if (n) { b.hidden = false; b.className = 'badge warn'; b.textContent = `SYNC PENDING ${n}`; }
  else b.hidden = true;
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
}

// ------------------------------------------------------------------ checkout / checkin flow

// Flow types: OUT / IN move items; MINE shows what someone has out; FIND looks items up by scanning.
const FLOW_TITLES = { OUT: 'CHECK OUT', IN: 'RETURN', MINE: 'MY ITEMS', FIND: 'FIND ITEM' };

function startFlow(type, preset = {}) {
  sfx.click();
  const needId = type === 'OUT' || type === 'MINE' || (type === 'IN' && settings.requireIdForCheckin);
  flow = { type, step: needId ? 'id' : 'items', card: '', andrewId: '', person: null, forId: '', note: '', cart: [], ...preset };
  showView('flow');
  renderFlow();
  startCamera();
  bumpActivity();
}

async function startCamera() {
  try {
    await scanner.start();
    $('#cam-off').hidden = true;
    $('#btn-cam').textContent = 'CAMERA OFF';
  } catch (err) {
    $('#cam-off').hidden = false;
    $('#cam-off').textContent = err.name === 'NotAllowedError' ? 'CAMERA BLOCKED — USE PHOTO' : 'NO CAMERA — USE PHOTO';
    $('#btn-cam').textContent = 'CAMERA';
  }
}

function stopCamera() {
  scanner.stop();
  $('#cam-off').hidden = false;
  $('#cam-off').textContent = 'CAMERA OFF';
  $('#btn-cam').textContent = 'CAMERA';
}

function renderFlow() {
  const f = flow;
  const moving = f.type === 'OUT' || f.type === 'IN';
  $('#flow-title').textContent = `${FLOW_TITLES[f.type]} @ ${locationLabel(settings.location).toUpperCase()}`;
  $('.steps').hidden = !moving;
  $('.extras').hidden = !moving || f.step !== 'items';
  $('#btn-confirm').hidden = !moving;
  $('#cart').hidden = f.type === 'MINE';
  const order = ['id', 'items', 'done'];
  $$('.steps span').forEach(s => {
    const i = order.indexOf(s.dataset.step), cur = order.indexOf(f.step);
    s.className = i === cur ? 'on' : i < cur ? 'done' : '';
  });
  $('#scan-prompt').textContent = f.step === 'id' ? '> SCAN YOUR CMU ID CARD BARCODE'
    : { OUT: '> SCAN ITEMS TO TAKE', IN: '> SCAN ITEMS TO RETURN', FIND: '> SCAN ANY AL- LABEL' }[f.type];
  $('#btn-type').textContent = f.step === 'id' ? 'TYPE ANDREW ID' : 'TYPE CODE';
  $('#btn-skip-id').hidden = !(f.step === 'id' && f.type === 'IN');
  const who = flowUser();
  $('#who').innerHTML = who ? `USER: <b>${esc(who)}</b>` : f.card ? 'USER: <b>CARD SCANNED</b>' : '';
  $('#btn-for').hidden = !(f.type === 'OUT' && isStaff(who));
  $('#btn-for').textContent = f.forId ? `FOR: ${f.forId}` : 'FOR SOMEONE ELSE';
  $('#flow-extra').textContent = f.note ? `NOTE: ${f.note}` : '';
  $('#cart').innerHTML = f.cart.map(serial => {
    const it = itemBySerial(serial);
    return `<li>${thumbHtml(it)}
      <div><div class="name">${esc(it?.name || 'UNKNOWN ITEM')}</div>
      <div class="sub">${esc(serial)}</div>${cartWarning(it)}</div>
      <button data-remove="${esc(serial)}" aria-label="Remove">✕</button></li>`;
  }).join('');
  $('#btn-confirm').disabled = !(f.step === 'items' && f.cart.length);
  $('#btn-confirm').textContent = f.cart.length ? `CONFIRM ${f.cart.length}` : 'CONFIRM';
}

function cartWarning(it) {
  if (!it) return '<div class="sub warn">NOT IN CATALOG — WILL BE LOGGED</div>';
  if (it.status === 'retired') return '<div class="sub warn">RETIRED ITEM</div>';
  if (flow.type === 'OUT' && !mayTake(it, flow.forId || flowUser())) return `<div class="sub warn">LIMITED TO ${esc(String(it.groups).toUpperCase())}</div>`;
  if (flow.type === 'OUT' && it.status === 'out') return `<div class="sub warn">LISTED AS OUT TO ${esc(it.holder || '?')}</div>`;
  if (flow.type === 'IN' && it.status !== 'out') return '<div class="sub warn">WAS NOT CHECKED OUT</div>';
  return '';
}

async function onScan(raw) {
  bumpActivity();
  const vp = $('.viewport');
  vp.classList.remove('hit'); void vp.offsetWidth; vp.classList.add('hit');

  if (!flow || $('#modal').open) return;
  const hit = lookup(raw);

  if (flow.type === 'FIND') {
    if (hit?.item) { sfx.ok(); showItem(hit.serial); }
    else { sfx.bad(); toast(hit ? `${hit.serial} IS NOT IN THE VAULT` : `NOT AN INVENTORY CODE: ${raw.slice(0, 24)}`, 'bad'); }
    return;
  }

  if (flow.step === 'id') {
    if (hit && flow.type !== 'MINE') {
      // Someone scanned an item first; keep it and still ask for the ID.
      addToCart(hit.serial);
      toast('ITEM ADDED — NOW SCAN YOUR ID', 'warn');
      return;
    }
    await identify(raw);
    return;
  }

  if (!hit) {
    if (raw === flow.card) return;
    sfx.bad(); mascot.set('error', 1500);
    toast(`NOT AN INVENTORY CODE: ${raw.slice(0, 24)}`, 'bad');
    return;
  }
  addToCart(hit.serial);
}

function flowUser() {
  return flow?.andrewId || flow?.person?.andrew_id || '';
}

function addToCart(serial) {
  if (flow.cart.includes(serial)) { toast(`${serial} ALREADY IN LIST`); return; }
  const it = itemBySerial(serial);
  const who = flow.forId || flowUser();
  if (flow.type === 'OUT' && who && it && !mayTake(it, who)) {
    sfx.bad(); mascot.set('error', 1500);
    toast(`${serial} IS LIMITED TO ${String(it.groups).toUpperCase()}`, 'bad');
    return;
  }
  flow.cart.push(serial);
  sfx.ok();
  toast(`+ ${it?.name || serial}`, it ? '' : 'warn');
  renderFlow();
}

async function identify(card) {
  sfx.ok();
  flow.card = card;
  scanner.stop();
  let person = null;
  try { person = await withTimeout(api.whois(card), 5000); } catch { /* offline: ask */ }
  if (person?.andrew_id) {
    flow.person = person;
    toast(`HELLO, ${person.andrew_id.toUpperCase()}`);
  } else {
    const r = await modal('NEW CARD',
      `<p>First time with this card at the kiosk. Enter your Andrew ID once and we'll remember it.</p>
       <input name="andrew" placeholder="andrew id" autocapitalize="none" autocomplete="off">`,
      [{ label: 'CANCEL', value: 'cancel' }, { label: 'OK', value: 'ok', primary: true }]);
    const id = (r.fields.andrew || '').toLowerCase().replace(/@.*/, '');
    if (!flow) return;
    if (r.action !== 'ok' || !id) { flow.card = ''; renderFlow(); startCamera(); return; }
    flow.andrewId = id;
  }
  identified();
}

function identified() {
  if (flow.type === 'MINE') { showMine(flowUser()); return; }
  flow.step = 'items';
  dropRestricted();
  renderFlow();
  startCamera();
}

/** Once we know who is checking out, remove items scanned earlier that they may not take. */
function dropRestricted() {
  if (flow.type !== 'OUT') return;
  const who = flow.forId || flowUser();
  const blocked = flow.cart.filter(s => itemBySerial(s) && !mayTake(itemBySerial(s), who));
  if (!blocked.length) return;
  flow.cart = flow.cart.filter(s => !blocked.includes(s));
  sfx.bad();
  toast(`REMOVED (GROUP ONLY): ${blocked.join(', ')}`, 'bad');
}

async function addNote() {
  bumpActivity();
  const r = await modal('NOTE', `<p class="dim">Saved with this checkout, e.g. "sharing with the drone team".</p>
    <textarea name="note" rows="3" maxlength="500">${esc(flow.note)}</textarea>`,
    [{ label: 'CANCEL', value: 'cancel' }, { label: 'SAVE', value: 'ok', primary: true }]);
  if (r.action === 'ok' && flow) { flow.note = r.fields.note; renderFlow(); }
}

async function checkoutFor() {
  bumpActivity();
  const r = await modal('CHECK OUT FOR', `<p class="dim">The items will be listed under this person; you are recorded as who did it.</p>
    <input name="andrew" placeholder="andrew id" autocapitalize="none" autocomplete="off" value="${esc(flow.forId)}">`,
    [{ label: 'CLEAR', value: 'clear' }, { label: 'OK', value: 'ok', primary: true }]);
  if (!flow) return;
  if (r.action === 'clear') flow.forId = '';
  if (r.action === 'ok') flow.forId = r.fields.andrew.toLowerCase().replace(/@.*/, '');
  renderFlow();
}

async function typeCode() {
  bumpActivity();
  if (!flow) return;
  if (flow.step === 'id') {
    const r = await modal('ANDREW ID', '<input name="andrew" placeholder="andrew id" autocapitalize="none" autocomplete="off">',
      [{ label: 'CANCEL', value: 'cancel' }, { label: 'OK', value: 'ok', primary: true }]);
    const id = (r.fields.andrew || '').toLowerCase().replace(/@.*/, '');
    if (r.action === 'ok' && id && flow?.step === 'id') { flow.andrewId = id; identified(); }
    return;
  }
  const r = await modal('TYPE CODE', '<input name="code" placeholder="12 or AL-12" inputmode="numeric" autocomplete="off">',
    [{ label: 'CANCEL', value: 'cancel' }, { label: 'ADD', value: 'ok', primary: true }]);
  if (r.action === 'ok' && r.fields.code && flow) onScan(typedSerial(r.fields.code));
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

async function confirmFlow() {
  const f = flow;
  if (!f || !f.cart.length) return;
  $('#btn-confirm').disabled = true;
  $('#btn-confirm').textContent = 'TRANSMITTING…';
  scanner.stop();
  const txn = {
    id: uuid(), type: f.type, location: settings.location, card: f.card, andrew_id: f.andrewId,
    for_andrew_id: f.forId, note: f.note, items: f.cart, client_time: new Date().toISOString(),
  };
  outbox.add(txn);
  applyLocally(txn, flowUser());
  let res = null;
  try { res = await withTimeout(outbox.flush(txn.id), 10_000); } catch { /* stays queued */ }
  showReceipt(f, res);
}

/** Optimistic catalog update so the next scan at this kiosk sees the new status. */
function applyLocally(txn, who) {
  for (const serial of txn.items) {
    const it = itemBySerial(serial);
    if (!it || it.status === 'retired') continue;
    it.status = txn.type === 'OUT' ? 'out' : 'in';
    it.holder = txn.type === 'OUT' ? (txn.for_andrew_id || who || 'card') : '';
    it.location = txn.location;
    it.last_action = txn.type;
    it.last_by = who || '';
    it.updated_at = txn.client_time;
  }
  kv.set('catalog', catalog);
}

function showReceipt(f, res) {
  flow = null;
  showView('receipt');
  const where = locationLabel(settings.location);
  $('#receipt-title').textContent = f.type === 'OUT'
    ? `CHECKED OUT ${f.cart.length} ITEM${f.cart.length > 1 ? 'S' : ''}`
    : `RETURNED ${f.cart.length} ITEM${f.cart.length > 1 ? 'S' : ''} TO ${where.toUpperCase()}`;
  $('#receipt-list').innerHTML = f.cart.map(s => {
    const it = itemBySerial(s);
    return `<li>${thumbHtml(it)}<div><div class="name">${esc(it?.name || s)}</div><div class="sub">${esc(s)}</div></div><span></span></li>`;
  }).join('');
  const lines = [];
  if (f.forId) lines.push(`FOR ${f.forId.toUpperCase()}`);
  if (f.note) lines.push(`NOTE: ${f.note}`);
  if (!res) lines.push('⚠ NO CONNECTION — SAVED ON THIS KIOSK, WILL SYNC AUTOMATICALLY.');
  else if (res.error) lines.push(`⚠ SERVER REJECTED: ${res.error}`);
  else lines.push(...(res.warnings || []));
  $('#receipt-warn').textContent = lines.join('\n');
  if (res && !res.error) { sfx.done(); mascotReceipt.set('happy'); } else { sfx.bad(); mascotReceipt.set('error'); }
  let n = RECEIPT_SECS;
  $('#receipt-count').textContent = n;
  clearInterval(showReceipt.timer);
  showReceipt.timer = setInterval(() => {
    $('#receipt-count').textContent = --n;
    if (n <= 0) goHome();
  }, 1000);
  loadCatalog();
}

/** Everything this person currently has checked out, plus their recent activity. */
async function showMine(andrewId) {
  flow = null;
  scanner.stop();
  showView('mine');
  const id = andrewId.toLowerCase();
  const mine = catalog.items.filter(i => i.status === 'out' && String(i.holder || '').toLowerCase() === id);
  $('#mine-title').textContent = mine.length
    ? `${id.toUpperCase()} HAS ${mine.length} ITEM${mine.length > 1 ? 'S' : ''} OUT`
    : `${id.toUpperCase()} HAS NOTHING CHECKED OUT`;
  $('#mine-list').innerHTML = mine.map(it => `<li>${thumbHtml(it)}<div><div class="name">${esc(it.name)}</div>
    <div class="sub">${esc(it.serial)} · SINCE ${fmtTime(it.updated_at)}</div></div><span></span></li>`).join('');
  $('#mine-list').hidden = !mine.length;
  $('#btn-mine-return').hidden = !mine.length;
  $('#btn-mine-return').onclick = () => startFlow('IN', { step: 'items', andrewId: id, cart: mine.map(i => i.serial) });
  mascot.set(mine.length ? 'idle' : 'happy', 1500);
  $('#mine-history').innerHTML = '<tr><td class="dim">LOADING…</td></tr>';
  try {
    const rows = (await api.log(200)).filter(m => m.andrew_id === id || m.for_andrew_id === id).slice(0, 15);
    $('#mine-history').innerHTML = rows.map(m => `<tr><td>${fmtTime(m.timestamp)}</td><td>${esc(m.action)}</td>
      <td>${esc(itemBySerial(m.serial)?.name || m.serial)}</td><td>${esc(locationLabel(m.kiosk_location))}</td></tr>`).join('')
      || '<tr><td class="dim">NO ACTIVITY YET</td></tr>';
  } catch {
    $('#mine-history').innerHTML = '<tr><td class="dim">HISTORY UNAVAILABLE OFFLINE</td></tr>';
  }
}

const TIPS = [
  'HI! TAKING SOMETHING OR BRINGING IT BACK?',
  'TAP ME FOR A BARREL ROLL!',
  'NOT SURE WHO HAS IT? TRY FIND ITEM.',
  'NO LABEL ON IT? ADD NEW ITEM.',
  'LEAVE A NOTE WHEN YOU SHARE GEAR.',
];
let tip = 0;
setInterval(() => {
  if (!$('#view-home').classList.contains('active')) return;
  tip = (tip + 1) % TIPS.length;
  $('#greet').textContent = TIPS[tip];
}, 8000);

function goHome() {
  clearInterval(showReceipt.timer);
  flow = null;
  scanner.stop();
  showView('home');
  mascot.set('idle');
}

// ------------------------------------------------------------------ inventory / log views

function renderInventory() {
  const q = $('#inv-search').value.trim().toLowerCase();
  const f = $('#inv-filter').value;
  const items = catalog.items
    .filter(i => !f || (i.status || 'in') === f)
    .filter(i => !q || [i.serial, i.name, i.description, i.holder, i.category].join(' ').toLowerCase().includes(q))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  $('#inv-list').innerHTML = items.map(i => `
    <li data-serial="${esc(i.serial)}">${thumbHtml(i)}
      <div><div>${esc(i.name)}</div>
      <div class="dim">${statusTag(i)}${esc(i.serial)}${i.status === 'out' ? ' · ' + esc(i.holder) : ' · ' + esc(locationLabel(i.location))}</div></div>
    </li>`).join('') || '<li class="dim">NO MATCHES</li>';
}

async function showItem(serial) {
  const it = itemBySerial(serial);
  if (!it) return;
  const body = `
    <div id="item-photo-slot">${it.thumb ? `<img class="photo" src="${esc(it.thumb)}" alt="">` : ''}</div>
    <p>${statusTag(it)}<b>${esc(it.serial)}</b> · ${esc(it.category || '')}</p>
    <p>${esc(it.description || '')}</p>
    ${it.groups ? `<p class="warn-text">LIMITED TO: ${esc(String(it.groups).toUpperCase())}</p>` : ''}
    <p class="dim">${it.status === 'out' ? `OUT TO ${esc(it.holder)} SINCE ${fmtTime(it.updated_at)}` : `AT ${esc(locationLabel(it.location))}`}
      · HOME ${esc(locationLabel(it.home_location))}</p>
    ${it.last_action ? `<p class="dim">LAST: ${it.last_action === 'OUT' ? 'CHECKED OUT' : 'CHECKED IN'} BY ${esc(it.last_by || '?')} · ${fmtTime(it.updated_at)}</p>` : ''}
    <div id="item-history" class="dim">LOADING HISTORY…</div>`;
  const actions = [{ label: 'CLOSE', value: 'close', primary: true }];
  if (adminPin) actions.unshift({ label: 'EDIT', value: 'edit' });
  const p = modal(it.name, body, actions);
  if (it.hasPhoto) api.photo(serial).then(url => { if (url) $('#item-photo-slot').innerHTML = `<img class="photo" src="${esc(url)}" alt="">`; }).catch(() => {});
  api.log(8, serial).then(rows => {
    $('#item-history').innerHTML = rows.length
      ? '<table class="log">' + rows.map(m => `<tr><td>${fmtTime(m.timestamp)}</td><td>${esc(m.action)}</td><td>${esc(m.andrew_id)}</td><td>${esc(locationLabel(m.kiosk_location))}</td></tr>`).join('') + '</table>'
      : 'NO HISTORY';
  }).catch(() => { $('#item-history').textContent = 'HISTORY UNAVAILABLE OFFLINE'; });
  const r = await p;
  if (r.action === 'edit') openItem(serial);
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
        <td>${esc(who)}</td><td>${esc(locationLabel(m.kiosk_location))}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="dim">NO MOVEMENTS YET</td></tr>';
  } catch {
    $('#log-body').innerHTML = '<tr><td colspan="5" class="dim">LOG UNAVAILABLE OFFLINE</td></tr>';
  }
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
    const r = await modal('BACKEND UNREACHABLE', `<p>${esc(err.message)}</p><p>Open kiosk settings only (item editing needs the server)?</p>`,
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
  $('#grp-list').innerHTML = [...new Set([STAFF_GROUP, ...Object.keys(groups)])].map(n => `<option value="${esc(n)}">`).join('');
  $('#grp-table').innerHTML = Object.keys(groups).sort().map(name => `<div class="grp"><b>${esc(name.toUpperCase())}</b>
    ${groups[name].map(id => `<span class="chip">${esc(id)}<button data-grp="${esc(name)}" data-id="${esc(id)}" aria-label="Remove">✕</button></span>`).join('')}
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

async function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  const next = { ...settings };
  for (const k of Object.keys(DEFAULTS)) {
    const el = f.elements[k];
    if (el) next[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
  }
  const backendChanged = next.apiUrl !== settings.apiUrl || next.token !== settings.token;
  settings = next;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  if (backendChanged) { api = makeApi(); await kv.set('catalog', null); lock(); }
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

/** Item page: anyone can add a new item; editing, retiring and deleting need the admin PIN. */
function openItem(serial) {
  const it = serial ? itemBySerial(serial) : null;
  editing = it ? it.serial : null;
  const f = $('#form-item');
  f.reset();
  pendingPhoto = null;
  fillLocationSelects();
  $('#item-thumb').hidden = true;
  $('#item-title').textContent = it ? `EDIT ${it.serial}` : 'ADD ITEM';
  f.elements.serialNum.readOnly = !!it;
  f.elements.serialNum.value = (it ? normalizeSerial(it.serial) : nextSerial(catalog.items)).slice(3);
  if (it) {
    for (const k of ITEM_FIELDS) f.elements[k].value = it[k] || '';
    f.elements.retired.checked = it.status === 'retired';
    if (it.thumb) { $('#item-thumb').src = it.thumb; $('#item-thumb').hidden = false; }
  } else {
    f.elements.home_location.value = settings.location;
  }
  $('#added-by-wrap').hidden = !!it;
  $$('.admin-only').forEach(el => { el.hidden = !(it && adminPin); });
  $('#item-msg').textContent = '';
  updateSerialPreview();
  showView('item');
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
  const addedBy = f.elements.added_by.value.trim().toLowerCase().replace(/@.*/, '');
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
    const r = await modal(`SAVED ${serial}`, `<p>${esc(saved.name)}</p><p class="dim">Stick its label on it so it can be scanned.</p>`,
      [{ label: 'PRINT LABEL', value: 'label' }, { label: editing ? 'DONE' : 'ADD ANOTHER', value: 'again' },
       { label: 'INVENTORY', value: 'inv', primary: true }]);
    if (r.action === 'label') { openLabels([serial], 'qr'); showView('inv'); }
    else if (r.action === 'again' && !editing) openItem(null);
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
  const r = await modal(`DELETE ${it.serial}?`,
    `<p>${esc(it.name)} will be removed from the inventory. A copy is kept in the Logs tab and the serial can be reused.</p>
     <p class="dim">To keep the serial reserved instead, tick RETIRED and save.</p>`,
    [{ label: 'CANCEL', value: 'no' }, { label: 'DELETE', value: 'yes', primary: true }]);
  if (r.action !== 'yes') return;
  try {
    await api.deleteItem(adminPin, it.serial);
    toast(`DELETED ${it.serial}`);
    await loadCatalog();
    showView('inv');
  } catch (err) { toast(err.message, 'bad'); }
}

async function scanForItemPage() {
  const code = await scanOnce();
  if (!code) return;
  const f = $('#form-item');
  const hit = lookup(code);
  if (hit?.item) {
    if (adminPin) openItem(hit.serial);
    else toast(`${hit.serial} IS ALREADY ${hit.item.name}`, 'warn');
  } else if (hit && !editing) {
    f.elements.serialNum.value = hit.serial.slice(3);
    updateSerialPreview();
  } else if (!hit) {
    f.elements.alt_code.value = code;
    toast('NOT AN AL- LABEL: SAVED AS ALT CODE');
  }
}

/** One-off scan in a modal (used by the item editor). */
async function scanOnce() {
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

function openLabels(serials, kind) {
  const u = new URL('labels.html', location.href);
  if (serials.length) u.searchParams.set('s', serials.join(','));
  u.searchParams.set('kind', kind);
  window.open(u, '_blank');
}

// ------------------------------------------------------------------ idle handling

let lastActivity = Date.now();
function bumpActivity() {
  lastActivity = Date.now();
  if ($('.rotor')?.dataset.mood === 'sleep') mascot.set('idle');
}
setInterval(() => {
  const idle = Date.now() - lastActivity;
  if (flow && idle > FLOW_IDLE_MS) { toast('TIMED OUT'); goHome(); }
  if (adminPin || localOnlyUnlock) { if (idle > 5 * 60_000) lock(); }
  if (!flow && $('#view-home').classList.contains('active') && idle > SLEEP_MS) mascot.set('sleep');
  const busy = $('#modal').open || ($('#view-item').classList.contains('active') && idle < 10 * FLOW_IDLE_MS);
  if (!flow && !$('#view-home').classList.contains('active') && !$('#view-receipt').classList.contains('active')
      && !busy && idle > 2 * FLOW_IDLE_MS) goHome();
}, 5000);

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

let wakeLock;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed yet */ }
}

function tickClock() {
  $('#clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ------------------------------------------------------------------ wiring

document.addEventListener('pointerdown', bumpActivity, { capture: true });
document.addEventListener('keydown', bumpActivity, { capture: true });
$$('[data-go]').forEach(b => b.addEventListener('click', () => startFlow(b.dataset.go)));
$$('.tabs button').forEach(b => b.addEventListener('click', () => { sfx.click(); if (flow) flow = null; showView(b.dataset.view); }));
$('#btn-cancel').addEventListener('click', goHome);
$('#btn-skip-id').addEventListener('click', () => { flow.step = 'items'; renderFlow(); });
$('#btn-confirm').addEventListener('click', confirmFlow);
$('#btn-cam').addEventListener('click', () => (scanner.running ? stopCamera() : startCamera()));
$('#btn-type').addEventListener('click', typeCode);
$('#file-scan').addEventListener('change', (e) => { scanPhoto(e.target.files[0]); e.target.value = ''; });
$('#cart').addEventListener('click', (e) => {
  const s = e.target.closest('[data-remove]')?.dataset.remove;
  if (s) { flow.cart = flow.cart.filter(x => x !== s); renderFlow(); }
});
$('#btn-done').addEventListener('click', goHome);

$('#inv-search').addEventListener('input', renderInventory);
$('#inv-filter').addEventListener('change', renderInventory);
$('#inv-list').addEventListener('click', (e) => {
  const s = e.target.closest('[data-serial]')?.dataset.serial;
  if (s) showItem(String(s).toUpperCase());
});

$('#btn-unlock').addEventListener('click', unlock);
$('#pin').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
$('#btn-lock').addEventListener('click', lock);
$$('.subtabs [data-sub]').forEach(b => b.addEventListener('click', () => openSub(b.dataset.sub)));
$('#form-settings').addEventListener('submit', saveSettings);
$('#btn-add-loc').addEventListener('click', addLocation);
$('#btn-fullscreen').addEventListener('click', () => document.documentElement.requestFullscreen?.().catch(() => {}));
$('#btn-sync').addEventListener('click', async () => { await outbox.flush(); await loadCatalog(); toast(outbox.size ? `${outbox.size} STILL QUEUED` : 'SYNCED'); });
$('#btn-note').addEventListener('click', addNote);
$('#btn-for').addEventListener('click', checkoutFor);
$('#btn-add-item').addEventListener('click', () => openItem(null));
$('#btn-home-add').addEventListener('click', () => openItem(null));
$('#btn-mine-done').addEventListener('click', goHome);
mascot.el.addEventListener('click', () => [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => beep(f, 60, 'triangle'), i * 70)));
$('#form-item').addEventListener('submit', saveItem);
$('#form-item').elements.serialNum.addEventListener('input', updateSerialPreview);
$('#item-photo').addEventListener('change', (e) => { pickItemPhoto(e.target.files[0]); e.target.value = ''; });
$('#btn-item-scan').addEventListener('click', scanForItemPage);
$('#btn-item-delete').addEventListener('click', deleteItem);
$('#btn-item-back').addEventListener('click', () => showView('inv'));
$('#btn-item-label').addEventListener('click', () => {
  const s = editing || normalizeSerial(`AL${$('#form-item').elements.serialNum.value}`);
  if (s) openLabels([s], 'qr');
});
$('#btn-grp-add').addEventListener('click', () => setMember($('#grp-name').value.trim().toLowerCase(), $('#grp-member').value.trim().toLowerCase(), false));
$('#grp-table').addEventListener('click', (e) => {
  const b = e.target.closest('[data-grp]');
  if (b) setMember(b.dataset.grp, b.dataset.id, true);
});
$('#btn-labels').addEventListener('click', () => {
  const serials = $('#label-serials').value.split(/[\s,]+/).map(s => normalizeSerial(typedSerial(s))).filter(Boolean);
  openLabels(serials, $('#label-kind').value);
});

window.addEventListener('online', () => { renderStatus(); outbox.flush().then(loadCatalog); });
window.addEventListener('offline', renderStatus);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); else scanner.stop(); });

setInterval(tickClock, 10_000);
setInterval(() => outbox.flush(), 30_000);
setInterval(loadCatalog, CATALOG_REFRESH_MS);

tickClock();
keepAwake();
mascot.set('idle');
renderStatus();
loadCatalog().then(() => outbox.flush());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
