// Outbox for transactions. Every checkout/check-in goes through here, so a
// kiosk that loses Wi-Fi keeps working and syncs later. The server dedupes on
// txn.id, so retrying after an ambiguous failure is safe.
import { isPermanent } from './api.js';

const KEY = 'airlab.outbox';

export class Outbox {
  constructor(getApi, onChange) {
    this.getApi = getApi;
    this.onChange = onChange;
    this.flushing = false;
    this.failed = load(KEY + '.failed');
  }

  get items() { return load(KEY); }
  get size() { return this.items.length; }

  add(txn) {
    save(KEY, [...this.items, txn]);
    this.onChange?.();
  }

  /** Send queued txns in order. Returns the result for `waitFor` (a txn id) if it was sent. */
  async flush(waitFor) {
    if (this.flushing) return null;
    this.flushing = true;
    let mine = null;
    try {
      for (const txn of this.items) {
        let res;
        try {
          res = await this.getApi().txn(txn);
        } catch (err) {
          if (!isPermanent(err)) break; // offline or server hiccup: keep it, stop for now
          this.failed.push({ txn, error: err.message, at: new Date().toISOString() });
          save(KEY + '.failed', this.failed);
          res = { error: err.message };
        }
        save(KEY, this.items.filter(t => t.id !== txn.id));
        if (txn.id === waitFor) mine = res;
      }
    } finally {
      this.flushing = false;
      this.onChange?.();
    }
    return mine;
  }
}

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; }
}
function save(key, v) { localStorage.setItem(key, JSON.stringify(v)); }
