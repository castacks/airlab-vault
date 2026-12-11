// Backend client. `RemoteApi` talks to the Apps Script web app; `DemoApi` keeps
// everything in localStorage so the UI can be tried with no backend at all.
import { normalizeSerial, nextSerial } from './scanner.js';

// AirLab's deployed Apps Script. Safe to publish: writes are attributed to a device,
// and admin changes need the PIN.
export const DEFAULT_API_URL =
  'https://script.google.com/macros/s/AKfycbxgoHj10WySIb6gtNhki9JZRPXnDRQmMwiDG451y2DqzIXSoG5hD3csA9gfVHHTlaDjUw/exec';
export const STAFF_GROUP = 'staff';

export class RemoteApi {
  constructor(settings) {
    this.url = settings.apiUrl || DEFAULT_API_URL;
    this.token = settings.token;
    this.device = settings.deviceId;
    this.demo = false;
  }

  async call(action, body = {}) {
    // text/plain keeps this a "simple" CORS request (no preflight), which Apps Script requires.
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: this.token, device: this.device, ...body }),
    });
    if (!res.ok) throw new Error(`http_${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new ApiError(data.error || 'server_error');
    return data;
  }

  async catalog() {
    const u = new URL(this.url);
    u.searchParams.set('action', 'catalog');
    if (this.token) u.searchParams.set('token', this.token);
    u.searchParams.set('device', this.device);
    const res = await fetch(u);
    const data = await res.json();
    if (!data.ok) throw new ApiError(data.error);
    return data;
  }

  txn(txn) { return this.call('txn', { txn }); }
  log(limit = 50, serial) { return this.call('log', { limit, serial }).then(d => d.movements); }
  photo(serial) { return this.call('photo', { serial }).then(d => d.dataUrl); }
  verifyPin(pin) { return this.call('admin.verify', { pin }); }
  saveItem(pin, item, photo, thumb, create) {
    return this.call('admin.saveItem', { pin, item, photo, thumb, create }).then(d => d.item);
  }
  addItem(item, photo, thumb) { return this.call('addItem', { item, photo, thumb }).then(d => d.item); }
  deleteItem(pin, serial) { return this.call('admin.deleteItem', { pin, serial }); }
  addLocation(pin, label) { return this.call('admin.addLocation', { pin, label }).then(d => d.locations); }
  setGroupMember(pin, group, andrew_id, remove = false) {
    return this.call('admin.setGroupMember', { pin, group, andrew_id, remove }).then(d => d.groups);
  }
  leaderboard() { return this.call('leaderboard').then(d => d.scores); }
  submitScore(name, score) { return this.call('submitScore', { name, score }); }
}

// Drone minigame leaderboard: kept in step with BOARD_SIZE / BOARD_NAME_MAX in Code.gs.
export const BOARD_SIZE = 10;
export const BOARD_NAME_MAX = 12;

/** True if `score` would get onto `board` (best first). */
export function qualifies(board, score) {
  return score > 0 && (board.length < BOARD_SIZE || score > board[board.length - 1].score);
}

export function cleanBoardName(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, BOARD_NAME_MAX);
}

export class ApiError extends Error {}

// Rejections that retrying will never fix; anything else (offline, 5xx) is retried.
export function isPermanent(err) {
  return err instanceof ApiError && !/lock|timeout|service/i.test(err.message);
}

const DEMO_KEY = 'airlab.demo.db.v4';
const DEMO_PIN = '000000';

/** Mirrors the Apps Script behaviour closely enough to develop and test the UI offline. */
export class DemoApi {
  constructor() {
    this.demo = true;
    this.db = load(DEMO_KEY) || seed();
  }

  save() { localStorage.setItem(DEMO_KEY, JSON.stringify(this.db)); }

  async catalog() {
    return { ok: true, items: this.db.items, locations: this.db.locations, groups: this.groups(),
             kiosk: { id: 'demo', registered: true }, serverTime: new Date().toISOString() };
  }

  groups() {
    const out = {};
    for (const g of this.db.groups) (out[g.group] ??= []).push(g.andrew_id);
    return out;
  }

  async txn(t) {
    if (this.db.movements.some(m => m.txn_id === t.id)) return { duplicate: true, warnings: [] };
    const andrew = (t.andrew_id || '').toLowerCase();
    if (!andrew) throw new ApiError('andrew_id_required');
    const forId = (t.for_andrew_id || '').toLowerCase();
    const warnings = [];
    for (const raw of t.items) {
      const serial = normalizeSerial(raw) || String(raw).toUpperCase();
      const it = this.db.items.find(i => i.serial === serial);
      let note = '';
      if (!it) { warnings.push(`${serial}: unknown item (logged anyway)`); note = 'unknown_item'; }
      else if (it.status === 'retired') { warnings.push(`${serial}: item is retired`); note = 'retired'; }
      else {
        if (t.type === 'OUT' && it.status === 'out') note = `was_out_to:${it.holder}`;
        it.status = t.type === 'OUT' ? 'out' : 'in';
        it.holder = t.type === 'OUT' ? (forId || andrew) : '';
        it.location = t.location;
        it.updated_at = new Date().toISOString();
        it.last_action = t.type;
        it.last_by = andrew;
      }
      this.db.movements.unshift({
        timestamp: new Date().toISOString(), txn_id: t.id, kiosk_id: 'demo', kiosk_location: t.location,
        action: t.type, serial, andrew_id: andrew, for_andrew_id: forId, client_time: t.client_time,
        note, user_note: t.note || '',
      });
    }
    this.save();
    return { ok: true, duplicate: false, warnings, andrew_id: andrew };
  }

  async log(limit = 50, serial) {
    return this.db.movements.filter(m => !serial || m.serial === serial).slice(0, limit);
  }

  async photo(serial) { return this.db.photos[serial] || null; }

  async verifyPin(pin) {
    if (pin !== DEMO_PIN) throw new ApiError('bad_pin');
    return { ok: true };
  }

  async addItem(item, photo, thumb) {
    if (!item.added_by) throw new ApiError('added_by_required');
    return this.saveItem(null, { ...item, status: undefined }, photo, thumb, true, true);
  }

  async saveItem(pin, item, photo, thumb, create, skipPin = false) {
    if (!skipPin) await this.verifyPin(pin);
    const serial = item.serial ? normalizeSerial(item.serial) : nextSerial(this.db.items);
    if (!serial) throw new ApiError('bad_serial');
    let it = this.db.items.find(i => i.serial === serial);
    if (it && create) throw new ApiError(`serial_in_use:${serial}`);
    if (!it) {
      it = { serial, status: 'in', holder: '', location: item.home_location || '', added_by: item.added_by || '' };
      this.db.items.push(it);
    }
    for (const k of ['name', 'description', 'category', 'home_location', 'alt_code', 'groups']) {
      if (item[k] !== undefined) it[k] = item[k];
    }
    it.updated_at = new Date().toISOString();
    if (item.status === 'retired' || item.status === 'in') it.status = item.status;
    if (thumb) it.thumb = thumb;
    if (photo) { this.db.photos[it.serial] = photo; it.hasPhoto = true; }
    this.db.logs.push({ event: create ? 'item_created' : 'item_updated', serial });
    this.save();
    return it;
  }

  async deleteItem(pin, serial) {
    await this.verifyPin(pin);
    const it = this.db.items.find(i => i.serial === serial);
    if (!it) throw new ApiError('no_such_item');
    this.db.logs.push({ event: 'item_deleted', serial, details: { ...it, thumb: undefined } });
    this.db.items = this.db.items.filter(i => i !== it);
    this.save();
    return { ok: true };
  }

  async addLocation(pin, label) {
    await this.verifyPin(pin);
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!this.db.locations.some(l => l.location_id === id)) this.db.locations.push({ location_id: id, label });
    this.save();
    return this.db.locations;
  }

  async setGroupMember(pin, group, andrew_id, remove = false) {
    await this.verifyPin(pin);
    group = group.trim().toLowerCase();
    andrew_id = andrew_id.trim().toLowerCase();
    this.db.groups = this.db.groups.filter(g => !(g.group === group && g.andrew_id === andrew_id));
    if (!remove) this.db.groups.push({ group, andrew_id });
    this.save();
    return this.groups();
  }

  async leaderboard() {
    return [...(this.db.scores ??= [])]
      .sort((a, b) => b.score - a.score || a.timestamp.localeCompare(b.timestamp)).slice(0, BOARD_SIZE);
  }

  async submitScore(name, score) {
    name = cleanBoardName(name);
    if (!name) throw new ApiError('name_required');
    if (!qualifies(await this.leaderboard(), score)) return { added: false, scores: await this.leaderboard() };
    this.db.scores.push({ name, score, timestamp: new Date().toISOString() });
    this.save();
    return { added: true, scores: await this.leaderboard() };
  }
}

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function seed() {
  const loc = 'airlab-sqh';
  const mk = (n, name, category, description, groups = '') => ({
    serial: `AL-${n}`, name, category, description, groups,
    home_location: loc, alt_code: '', status: 'in', holder: '', location: loc, thumb: '', hasPhoto: false,
  });
  return {
    items: [
      mk(1, 'DJI M300 Battery TB60 #1', 'Batteries', 'Smart flight battery for the M300.'),
      mk(2, 'Ouster OS1-64 LiDAR', 'Sensors', '64-beam LiDAR with mounting plate and cable.'),
      mk(3, 'Jetson AGX Orin Dev Kit', 'Compute', 'Includes power brick and USB-C cable.'),
      mk(4, 'Fluke 117 Multimeter', 'Tools', 'Lives in the red tool drawer.'),
      mk(5, 'Holybro Pixhawk 6X', 'Avionics', 'Flight controller, boxed, with GPS puck.', 'pilots'),
    ],
    locations: [
      { location_id: 'ric', label: 'RIC' },
      { location_id: loc, label: 'AirLab Squirrel Hill' },
    ],
    groups: [{ group: 'pilots', andrew_id: 'pilot1' }, { group: STAFF_GROUP, andrew_id: 'boss' }],
    movements: [],
    photos: {},
    logs: [],
  };
}
