/**
 * AirLab Inventory — Apps Script backend.
 *
 * Deploy: Deploy → New deployment → Web app
 *   Execute as: Me        Who has access: Anyone
 * The kiosks call this URL without signing in; every request must carry a
 * kiosk token listed in the `Kiosks` tab. Admin actions additionally need the
 * admin PIN (hash in Script Properties). Run `setup()` once from the editor.
 *
 * Requests: GET  ?action=catalog&token=…            (cheap, cacheable)
 *           POST body = JSON text (Content-Type text/plain, avoids CORS preflight)
 */

const SHEETS = {
  Items: ['serial', 'name', 'description', 'category', 'home_location', 'alt_code',
          'status', 'current_holder', 'current_location', 'updated_at', 'last_action', 'last_by',
          'photo_file_id', 'thumb'],
  Movements: ['timestamp', 'txn_id', 'kiosk_id', 'kiosk_location', 'action', 'serial',
              'andrew_id', 'card_hash', 'client_time', 'note'],
  People: ['card_hash', 'andrew_id', 'display_name', 'first_seen'],
  Locations: ['location_id', 'label'],
  Kiosks: ['kiosk_id', 'token', 'default_location', 'last_seen'],
};
// Serials are "AL-" + 8 digits; the prefix distinguishes our labels from other barcodes on an item.
const SERIAL_PREFIX = 'AL-';
const SERIAL_DIGITS = 8;

// ---------------------------------------------------------------- entry points

function doGet(e) {
  return handle_(Object.assign({}, e.parameter));
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  return handle_(req);
}

function handle_(req) {
  try {
    const kiosk = auth_(req);
    const fn = ACTIONS[req.action];
    if (!fn) return json_({ ok: false, error: 'unknown_action' });
    return json_(Object.assign({ ok: true }, fn(req, kiosk)));
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

const ACTIONS = {
  catalog: () => ({ items: catalog_(), locations: rows_('Locations'), serverTime: new Date().toISOString() }),
  whois: (req) => ({ person: whois_(req.card) }),
  txn: (req, kiosk) => txn_(req.txn, kiosk),
  log: (req) => ({ movements: recent_(Number(req.limit) || 50, req.serial) }),
  photo: (req) => ({ dataUrl: photo_(req.serial) }),
  'admin.verify': (req) => { checkPin_(req.pin); return {}; },
  'admin.saveItem': (req) => { checkPin_(req.pin); return { item: saveItem_(req.item, req.photo, req.thumb) }; },
  'admin.addLocation': (req) => { checkPin_(req.pin); return { locations: addLocation_(req.label) }; },
};

// ---------------------------------------------------------------- auth

function auth_(req) {
  const token = String(req.token || '');
  if (!token) throw new Error('missing_token');
  const sh = sheet_('Kiosks');
  const data = sh.getDataRange().getValues();
  for (let r = 1; r < data.length; r++) {
    if (data[r][1] && String(data[r][1]) === token) {
      sh.getRange(r + 1, 4).setValue(new Date());
      return { id: String(data[r][0]), defaultLocation: String(data[r][2] || '') };
    }
  }
  throw new Error('bad_token');
}

function checkPin_(pin) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('pin_fails') || 0);
  if (fails >= 10) throw new Error('pin_locked_try_later');
  const props = PropertiesService.getScriptProperties();
  if (sha256_(props.getProperty('SALT') + ':pin:' + pin) !== props.getProperty('ADMIN_PIN_HASH')) {
    cache.put('pin_fails', String(fails + 1), 600);
    throw new Error('bad_pin');
  }
}

// ---------------------------------------------------------------- catalog / people

function catalog_() {
  return rows_('Items').map(it => ({
    serial: it.serial, name: it.name, description: it.description, category: it.category,
    home_location: it.home_location, alt_code: it.alt_code, status: it.status || 'in',
    holder: it.current_holder, location: it.current_location,
    updated_at: it.updated_at, last_action: it.last_action, last_by: it.last_by,
    thumb: it.thumb, hasPhoto: !!it.photo_file_id,
  }));
}

function whois_(card) {
  if (!card) return null;
  const h = cardHash_(card);
  const p = rows_('People').find(x => x.card_hash === h);
  return p ? { andrew_id: p.andrew_id, display_name: p.display_name } : null;
}

function registerCard_(card, andrewId) {
  const h = cardHash_(card);
  const sh = sheet_('People');
  const people = rows_('People');
  const idx = people.findIndex(x => x.card_hash === h);
  if (idx >= 0) {
    sh.getRange(idx + 2, 2).setValue(andrewId);
  } else {
    sh.appendRow([h, andrewId, '', new Date()]);
  }
  return h;
}

function cardHash_(card) {
  const salt = PropertiesService.getScriptProperties().getProperty('SALT');
  return sha256_(salt + ':card:' + String(card).trim()).slice(0, 24);
}

// ---------------------------------------------------------------- transactions

/**
 * txn = { id, type: 'OUT'|'IN', location, card, andrew_id, items: [serial], client_time }
 * Idempotent on txn.id so the kiosk's offline queue can safely retry.
 */
function txn_(txn, kiosk) {
  if (!txn || !txn.id || !Array.isArray(txn.items) || !txn.items.length) throw new Error('bad_txn');
  const type = txn.type === 'IN' ? 'IN' : 'OUT';
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const mv = sheet_('Movements');
    if (mv.getLastRow() > 1 &&
        mv.getRange(2, 2, mv.getLastRow() - 1, 1).createTextFinder(txn.id).matchEntireCell(true).findNext()) {
      return { duplicate: true, warnings: [] };
    }

    let andrewId = String(txn.andrew_id || '').trim().toLowerCase();
    let cardHash = '';
    if (txn.card) {
      if (andrewId) {
        cardHash = registerCard_(txn.card, andrewId);
      } else {
        cardHash = cardHash_(txn.card);
        const p = whois_(txn.card);
        if (p) andrewId = p.andrew_id;
      }
    }
    if (type === 'OUT' && !andrewId && !cardHash) throw new Error('checkout_needs_person');

    const itemsSh = sheet_('Items');
    const items = itemsSh.getDataRange().getValues();
    const col = indexOf_(SHEETS.Items);
    const now = new Date();
    const location = String(txn.location || kiosk.defaultLocation || '');
    const warnings = [];
    const rows = [];

    txn.items.forEach(serial => {
      serial = normalizeSerial_(serial) || String(serial).toUpperCase();
      const r = items.findIndex((row, i) => i > 0 && normalizeSerial_(row[col.serial]) === serial);
      let note = '';
      if (r < 0) {
        warnings.push(serial + ': unknown item (logged anyway)');
        note = 'unknown_item';
      } else {
        const row = items[r];
        if (row[col.status] === 'retired') {
          warnings.push(serial + ': item is retired');
          note = 'retired';
        } else if (type === 'OUT' && row[col.status] === 'out') {
          note = 'was_out_to:' + row[col.current_holder];
        } else if (type === 'IN' && row[col.status] !== 'out') {
          note = 'was_not_out';
        }
        if (row[col.status] !== 'retired') {
          row[col.status] = type === 'OUT' ? 'out' : 'in';
          row[col.current_holder] = type === 'OUT' ? (andrewId || 'card:' + cardHash) : '';
          row[col.current_location] = location;
          row[col.updated_at] = now;
          row[col.last_action] = type;
          row[col.last_by] = andrewId || (cardHash ? 'card:' + cardHash : '');
          // status .. last_by are contiguous columns, so one write keeps the summary row current.
          itemsSh.getRange(r + 1, col.status + 1, 1, 6).setValues([[row[col.status], row[col.current_holder],
            row[col.current_location], now, row[col.last_action], row[col.last_by]]]);
        }
      }
      rows.push([now, txn.id, kiosk.id, location, type, serial, andrewId, cardHash,
                 txn.client_time || '', note]);
    });

    mv.getRange(mv.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    return { duplicate: false, warnings: warnings, andrew_id: andrewId };
  } finally {
    lock.releaseLock();
  }
}

function recent_(limit, serial) {
  const sh = sheet_('Movements');
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const keys = SHEETS.Movements;
  const take = serial ? n : Math.min(n, limit);
  const vals = sh.getRange(sh.getLastRow() - take + 1, 1, take, keys.length).getValues();
  let out = vals.reverse().map(v => {
    const o = {};
    keys.forEach((k, i) => { if (k !== 'card_hash') o[k] = v[i]; });
    return o;
  });
  if (serial) out = out.filter(m => normalizeSerial_(m.serial) === normalizeSerial_(serial));
  return out.slice(0, limit);
}

// ---------------------------------------------------------------- admin

function saveItem_(item, photoDataUrl, thumbDataUrl) {
  if (!item || !item.name) throw new Error('item_needs_name');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet_('Items');
    const data = sh.getDataRange().getValues();
    const col = indexOf_(SHEETS.Items);
    let serial = item.serial ? normalizeSerial_(item.serial) : '';
    if (item.serial && !serial) throw new Error('bad_serial');
    let r = serial ? data.findIndex((row, i) => i > 0 && normalizeSerial_(row[col.serial]) === serial) : -1;
    if (!serial) serial = nextSerial_(data, col);

    const row = r > 0 ? data[r].slice() : SHEETS.Items.map(() => '');
    row[col.serial] = serial;
    ['name', 'description', 'category', 'home_location', 'alt_code'].forEach(k => {
      if (item[k] !== undefined) row[col[k]] = String(item[k]);
    });
    if (r < 0) {
      row[col.status] = 'in';
      row[col.current_location] = item.home_location || '';
    }
    if (item.status === 'retired' || item.status === 'in') row[col.status] = item.status;
    row[col.updated_at] = new Date();
    if (photoDataUrl) {
      const file = savePhoto_(serial, photoDataUrl);
      if (row[col.photo_file_id]) {
        try { DriveApp.getFileById(row[col.photo_file_id]).setTrashed(true); } catch (e) {}
      }
      row[col.photo_file_id] = file.getId();
    }
    if (thumbDataUrl) row[col.thumb] = thumbDataUrl;

    if (r > 0) sh.getRange(r + 1, 1, 1, row.length).setValues([row]);
    else sh.appendRow(row);
    const out = {};
    SHEETS.Items.forEach((k, i) => { out[k] = row[i]; });
    return out;
  } finally {
    lock.releaseLock();
  }
}

function nextSerial_(data, col) {
  let max = 0;
  for (let i = 1; i < data.length; i++) {
    const s = normalizeSerial_(data[i][col.serial]);
    if (s) max = Math.max(max, Number(s.slice(SERIAL_PREFIX.length)));
  }
  return normalizeSerial_('AL' + (max + 1));
}

/** "al12", "AL00000012", "AL-00000012" -> "AL-00000012"; anything else -> null. */
function normalizeSerial_(raw) {
  const m = String(raw || '').trim().toUpperCase().match(/^AL-?(\d{1,8})$/);
  return m ? SERIAL_PREFIX + m[1].padStart(SERIAL_DIGITS, '0') : null;
}

function savePhoto_(serial, dataUrl) {
  const m = String(dataUrl).match(/^data:(image\/\w+);base64,(.*)$/);
  if (!m) throw new Error('bad_photo');
  const blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], serial + '.jpg');
  return photoFolder_().createFile(blob);
}

function photo_(serial) {
  const it = rows_('Items').find(x => normalizeSerial_(x.serial) === normalizeSerial_(serial));
  if (!it || !it.photo_file_id) return null;
  const blob = DriveApp.getFileById(it.photo_file_id).getBlob();
  return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
}

function addLocation_(label) {
  label = String(label || '').trim();
  if (!label) throw new Error('location_needs_label');
  const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!rows_('Locations').some(l => l.location_id === id)) sheet_('Locations').appendRow([id, label]);
  return rows_('Locations');
}

// ---------------------------------------------------------------- helpers

function ss_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('missing_sheet:' + name + ' (run setup)');
  return sh;
}

function rows_(name) {
  const data = sheet_(name).getDataRange().getValues();
  const keys = data[0];
  return data.slice(1).filter(r => r[0] !== '').map(r => {
    const o = {};
    keys.forEach((k, i) => { o[k] = r[i] instanceof Date ? r[i].toISOString() : r[i]; });
    return o;
  });
}

function indexOf_(keys) {
  const o = {};
  keys.forEach((k, i) => { o[k] = i; });
  return o;
}

function photoFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('PHOTO_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder('AirLab Inventory Photos');
  props.setProperty('PHOTO_FOLDER_ID', folder.getId());
  return folder;
}

function sha256_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- one-time setup (run from editor)

/** Creates tabs, a salt, a first kiosk token and an admin PIN. Safe to re-run. */
function setup() {
  const ss = ss_();
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SHEET_ID')) props.setProperty('SHEET_ID', ss.getId());
  Object.keys(SHEETS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.appendRow(SHEETS[name]);
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, SHEETS[name].length).setFontWeight('bold');
    }
  });
  if (!props.getProperty('SALT')) props.setProperty('SALT', Utilities.getUuid());
  if (sheet_('Locations').getLastRow() < 2) addLocation_('AirLab Main');
  if (sheet_('Kiosks').getLastRow() < 2) {
    ['kiosk-1', 'kiosk-2'].forEach(k => sheet_('Kiosks').appendRow([k, Utilities.getUuid().slice(0, 8), 'airlab-main', '']));
  }
  if (!props.getProperty('ADMIN_PIN_HASH')) {
    const pin = String(Math.floor(100000 + Math.random() * 900000));
    props.setProperty('ADMIN_PIN_HASH', sha256_(props.getProperty('SALT') + ':pin:' + pin));
    Logger.log('ADMIN PIN (write this down, it is not stored in clear): ' + pin);
  }
  photoFolder_();
  Logger.log('Setup done. Kiosk tokens are in the Kiosks tab.');
}

/** Change the admin PIN: edit the value below, run, then revert the edit. */
function setAdminPin() {
  const pin = 'CHANGE_ME';
  const props = PropertiesService.getScriptProperties();
  props.setProperty('ADMIN_PIN_HASH', sha256_(props.getProperty('SALT') + ':pin:' + pin));
}
