// Backend client. `RemoteApi` talks to the Apps Script web app; `DemoApi` keeps
// everything in localStorage so the UI can be tried with no backend at all.

import { normalizeSerial } from './scanner.js';

export class RemoteApi {
  constructor(settings) {
    this.url = settings.apiUrl;
    this.token = settings.token;
    this.demo = false;
  }

  async call(action, body = {}) {
    // text/plain keeps this a "simple" CORS request (no preflight), which Apps Script requires.
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: this.token, ...body }),
    });
    if (!res.ok) throw new Error(`http_${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new ApiError(data.error || 'server_error');
    return data;
  }

  async catalog() {
    const u = new URL(this.url);
    u.searchParams.set('action', 'catalog');
    u.searchParams.set('token', this.token);
    const res = await fetch(u);
    const data = await res.json();
    if (!data.ok) throw new ApiError(data.error);
    return data;
  }

  whois(card) { return this.call('whois', { card }).then(d => d.person); }
  txn(txn) { return this.call('txn', { txn }); }
  log(limit = 50, serial) { return this.call('log', { limit, serial }).then(d => d.movements); }
  photo(serial) { return this.call('photo', { serial }).then(d => d.dataUrl); }
  verifyPin(pin) { return this.call('admin.verify', { pin }); }
  saveItem(pin, item, photo, thumb) { return this.call('admin.saveItem', { pin, item, photo, thumb }).then(d => d.item); }
  addLocation(pin, label) { return this.call('admin.addLocation', { pin, label }).then(d => d.locations); }
}

export class ApiError extends Error {}

// Rejections that retrying will never fix; anything else (offline, 5xx) is retried.
export function isPermanent(err) {
  return err instanceof ApiError && !/lock|timeout|service/i.test(err.message);
}

const DEMO_KEY = 'airlab.demo.db.v2';
const DEMO_PIN = '000000';

export class DemoApi {
  constructor() {
    this.demo = true;
    this.db = load(DEMO_KEY) || seed();
  }

  save() { localStorage.setItem(DEMO_KEY, JSON.stringify(this.db)); }

  async catalog() {
    return { ok: true, items: this.db.items, locations: this.db.locations, serverTime: new Date().toISOString() };
  }

  async whois(card) {
    return this.db.people[card] || null;
  }

  async txn(t) {
    if (this.db.movements.some(m => m.txn_id === t.id)) return { duplicate: true, warnings: [] };
    let andrew = (t.andrew_id || '').toLowerCase();
    if (t.card && andrew) this.db.people[t.card] = { andrew_id: andrew };
    if (t.card && !andrew) andrew = this.db.people[t.card]?.andrew_id || '';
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
        it.holder = t.type === 'OUT' ? (andrew || 'card') : '';
        it.location = t.location;
        it.updated_at = new Date().toISOString();
        it.last_action = t.type;
        it.last_by = andrew;
      }
      this.db.movements.unshift({
        timestamp: new Date().toISOString(), txn_id: t.id, kiosk_id: 'demo', kiosk_location: t.location,
        action: t.type, serial, andrew_id: andrew, client_time: t.client_time, note,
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

  async saveItem(pin, item, photo, thumb) {
    await this.verifyPin(pin);
    const serial = item.serial ? normalizeSerial(item.serial) : null;
    if (item.serial && !serial) throw new ApiError('bad_serial');
    let it = serial && this.db.items.find(i => i.serial === serial);
    if (!it) {
      const max = Math.max(0, ...this.db.items.map(i => Number(i.serial.replace(/\D/g, '')) || 0));
      it = { serial: serial || normalizeSerial(`AL${max + 1}`),
             status: 'in', holder: '', location: item.home_location || '' };
      this.db.items.push(it);
    }
    Object.assign(it, {
      name: item.name, description: item.description, category: item.category,
      home_location: item.home_location, alt_code: item.alt_code, updated_at: new Date().toISOString(),
    });
    if (item.status === 'retired' || item.status === 'in') it.status = item.status;
    if (thumb) it.thumb = thumb;
    if (photo) { this.db.photos[it.serial] = photo; it.hasPhoto = true; }
    this.save();
    return it;
  }

  async addLocation(pin, label) {
    await this.verifyPin(pin);
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!this.db.locations.some(l => l.location_id === id)) this.db.locations.push({ location_id: id, label });
    this.save();
    return this.db.locations;
  }
}

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function seed() {
  const loc = 'airlab-main';
  const mk = (n, name, category, description) => ({
    serial: normalizeSerial(`AL${n}`), name, category, description,
    home_location: loc, alt_code: '', status: 'in', holder: '', location: loc, thumb: '', hasPhoto: false,
  });
  return {
    items: [
      mk(1, 'DJI M300 Battery TB60 #1', 'Batteries', 'Smart flight battery for the M300.'),
      mk(2, 'Ouster OS1-64 LiDAR', 'Sensors', '64-beam LiDAR with mounting plate and cable.'),
      mk(3, 'Jetson AGX Orin Dev Kit', 'Compute', 'Includes power brick and USB-C cable.'),
      mk(4, 'Fluke 117 Multimeter', 'Tools', 'Lives in the red tool drawer.'),
      mk(5, 'Holybro Pixhawk 6X', 'Avionics', 'Flight controller, boxed, with GPS puck.'),
    ],
    locations: [
      { location_id: loc, label: 'AirLab Main' },
      { location_id: 'flight-cage', label: 'Flight Cage' },
      { location_id: 'field-kit', label: 'Field Kit Room' },
    ],
    people: {},
    movements: [],
    photos: {},
  };
}
