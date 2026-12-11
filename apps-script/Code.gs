/**
 * AirLab Vault — Apps Script backend.
 *
 * Deploy: Deploy → New deployment → Web app
 *   Execute as: Me        Who has access: Anyone
 * Devices listed in the `Kiosks` tab send their token. Other devices are accepted as
 * "unregistered" while the ALLOW_ANY_DEVICE script property isn't "false".
 * Anyone may add new items (attributed to their Andrew ID); editing or removing existing items
 * needs the admin PIN (hash in Script Properties). Run `setup()` once from the editor; after that,
 * new tabs/columns are added automatically on the first request when SCHEMA_VERSION changes.
 *
 * Requests: GET  ?action=catalog&token=…
 *           POST body = JSON text (Content-Type text/plain, avoids CORS preflight)
 *
 * Columns are found by header name, so extra columns added by hand in the sheet are fine.
 */

const SHEETS = {
  Items: ['serial', 'name', 'description', 'category', 'home_location', 'alt_code', 'groups',
          'status', 'current_holder', 'current_location', 'updated_at', 'last_action', 'last_by',
          'photo_file_id', 'thumb', 'added_by'],
  Movements: ['timestamp', 'txn_id', 'kiosk_id', 'kiosk_location', 'action', 'serial',
              'andrew_id', 'client_time', 'note', 'for_andrew_id', 'user_note'],
  Groups: ['group', 'andrew_id', 'note'],
  Locations: ['location_id', 'label'],
  Kiosks: ['kiosk_id', 'token', 'default_location', 'last_seen'],
  // Audit trail for admin changes (item edits, deletions, group changes). Never read by the app.
  Logs: ['timestamp', 'event', 'serial', 'kiosk_id', 'details'],
  // Drone minigame high scores. Only runs that make the current top 10 are written.
  Leaderboard: ['timestamp', 'name', 'score', 'kiosk_id'],
};
// Serials are "AL-<n>"; the prefix distinguishes our labels from other barcodes on an item.
const SERIAL_PREFIX = 'AL-';
// Members of this group may check out on behalf of someone else and ignore item group limits.
const STAFF_GROUP = 'staff';
// Bump when SHEETS changes so deployed copies add the new tabs/columns on their next request.
const SCHEMA_VERSION = '3';
// Drone minigame leaderboard size and name length.
const BOARD_SIZE = 10;
const BOARD_NAME_MAX = 12;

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
    ensureSchema_();
    const kiosk = auth_(req);
    const fn = ACTIONS[req.action];
    if (!fn) return json_({ ok: false, error: 'unknown_action' });
    return json_(Object.assign({ ok: true }, fn(req, kiosk)));
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

const ACTIONS = {
  catalog: (req, kiosk) => ({
    items: catalog_(), locations: rows_('Locations'), groups: groups_(),
    kiosk: { id: kiosk.id, registered: kiosk.registered, default_location: kiosk.defaultLocation },
    serverTime: new Date().toISOString(),
  }),
  txn: (req, kiosk) => txn_(req.txn, kiosk),
  log: (req) => ({ movements: recent_(Number(req.limit) || 50, req.serial) }),
  photo: (req) => ({ dataUrl: photo_(req.serial) }),
  addItem: (req, kiosk) => {
    const by = cleanId_(req.item && req.item.added_by);
    if (!by) throw new Error('added_by_required');
    const item = Object.assign({}, req.item, { status: undefined, added_by: by });
    return { item: saveItem_(item, req.photo, req.thumb, true, kiosk) };
  },
  leaderboard: () => ({ scores: leaderboard_() }),
  submitScore: (req, kiosk) => submitScore_(req.name, req.score, kiosk),
  'admin.verify': (req) => { checkPin_(req.pin); return {}; },
  'admin.saveItem': (req, kiosk) => {
    checkPin_(req.pin);
    return { item: saveItem_(req.item, req.photo, req.thumb, req.create, kiosk) };
  },
  'admin.deleteItem': (req, kiosk) => { checkPin_(req.pin); deleteItem_(req.serial, kiosk); return {}; },
  'admin.addLocation': (req) => { checkPin_(req.pin); return { locations: addLocation_(req.label) }; },
  'admin.setGroupMember': (req, kiosk) => {
    checkPin_(req.pin);
    return { groups: setGroupMember_(req.group, req.andrew_id, req.remove, kiosk) };
  },
};

// ---------------------------------------------------------------- auth

function auth_(req) {
  const token = String(req.token || '');
  if (token) {
    const t = table_('Kiosks');
    for (let r = 1; r < t.data.length; r++) {
      if (t.data[r][t.col.token] && String(t.data[r][t.col.token]) === token) {
        t.sh.getRange(r + 1, t.col.last_seen + 1).setValue(new Date());
        return { id: String(t.data[r][t.col.kiosk_id]), defaultLocation: String(t.data[r][t.col.default_location] || ''),
                 registered: true };
      }
    }
  }
  if (PropertiesService.getScriptProperties().getProperty('ALLOW_ANY_DEVICE') === 'false') {
    throw new Error(token ? 'bad_token' : 'missing_token');
  }
  const device = String(req.device || '').replace(/[^\w-]/g, '').slice(0, 24) || 'unknown';
  return { id: 'unregistered:' + device, defaultLocation: '', registered: false };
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

// ---------------------------------------------------------------- catalog / people / groups

function catalog_() {
  return rows_('Items').map(it => ({
    serial: normalizeSerial_(it.serial) || it.serial, name: it.name, description: it.description,
    category: it.category, home_location: it.home_location, alt_code: it.alt_code, groups: it.groups,
    status: it.status || 'in', holder: it.current_holder, location: it.current_location,
    updated_at: it.updated_at, last_action: it.last_action, last_by: it.last_by,
    thumb: it.thumb, hasPhoto: !!it.photo_file_id,
  }));
}

/** { groupName: [andrew_id, …] } */
function groups_() {
  const out = {};
  rows_('Groups').forEach(g => {
    const name = String(g.group).trim().toLowerCase();
    const id = cleanId_(g.andrew_id);
    if (name && id) (out[name] = out[name] || []).push(id);
  });
  return out;
}

function inGroup_(groups, group, andrewId) {
  return !!andrewId && (groups[group] || []).indexOf(andrewId) >= 0;
}

/** Items with a non-empty `groups` cell are limited to members of those groups (and staff). */
function mayTake_(groups, itemGroups, andrewId) {
  const list = String(itemGroups || '').split(',').map(s => s.trim().toLowerCase()).filter(String);
  if (!list.length || inGroup_(groups, STAFF_GROUP, andrewId)) return true;
  return list.some(g => inGroup_(groups, g, andrewId));
}

// ---------------------------------------------------------------- transactions

/**
 * txn = { id, type: 'OUT'|'IN', location, andrew_id, for_andrew_id, note, items: [serial], client_time }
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
        mv.getRange(2, colIndex_('Movements', 'txn_id') + 1, mv.getLastRow() - 1, 1)
          .createTextFinder(txn.id).matchEntireCell(true).findNext()) {
      return { duplicate: true, warnings: [] };
    }

    const andrewId = cleanId_(txn.andrew_id);
    if (!andrewId) throw new Error('andrew_id_required');

    const groups = groups_();
    const forId = cleanId_(txn.for_andrew_id);
    const warnings = [];
    if (forId && !inGroup_(groups, STAFF_GROUP, andrewId)) {
      warnings.push(andrewId + ' is not in "' + STAFF_GROUP + '"; logged as on behalf of ' + forId + ' anyway');
    }
    const holder = forId || andrewId;

    const t = table_('Items');
    const c = t.col;
    const now = new Date();
    const location = String(txn.location || kiosk.defaultLocation || '');
    const rows = [];

    txn.items.forEach(raw => {
      const serial = normalizeSerial_(raw) || String(raw).toUpperCase();
      const r = t.data.findIndex((row, i) => i > 0 && normalizeSerial_(row[c.serial]) === serial);
      const notes = [];
      if (r < 0) {
        warnings.push(serial + ': unknown item (logged anyway)');
        notes.push('unknown_item');
      } else {
        const row = t.data[r];
        if (row[c.status] === 'retired') {
          warnings.push(serial + ': item is retired');
          notes.push('retired');
        } else if (type === 'OUT' && row[c.status] === 'out') {
          notes.push('was_out_to:' + row[c.current_holder]);
        } else if (type === 'IN' && row[c.status] !== 'out') {
          notes.push('was_not_out');
        }
        if (type === 'OUT' && !mayTake_(groups, row[c.groups], forId || andrewId)) {
          warnings.push(serial + ': limited to ' + row[c.groups]);
          notes.push('not_in_group');
        }
        if (row[c.status] !== 'retired') {
          setCells_(t, r, {
            status: type === 'OUT' ? 'out' : 'in',
            current_holder: type === 'OUT' ? holder : '',
            current_location: location,
            updated_at: now,
            last_action: type,
            last_by: andrewId,
          });
        }
      }
      rows.push({
        timestamp: now, txn_id: txn.id, kiosk_id: kiosk.id, kiosk_location: location, action: type,
        serial: serial, andrew_id: andrewId, client_time: txn.client_time || '',
        note: notes.join(' '), for_andrew_id: forId, user_note: String(txn.note || '').slice(0, 500),
      });
    });

    appendMany_('Movements', rows);
    return { duplicate: false, warnings: warnings, andrew_id: andrewId };
  } finally {
    lock.releaseLock();
  }
}

function recent_(limit, serial) {
  const sh = sheet_('Movements');
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const take = serial ? n : Math.min(n, limit);
  const vals = sh.getRange(sh.getLastRow() - take + 1, 1, take, header.length).getValues();
  let out = vals.reverse().map(v => {
    const o = {};
    header.forEach((k, i) => { if (k && k !== 'card_hash') o[k] = v[i] instanceof Date ? v[i].toISOString() : v[i]; });
    return o;
  });
  if (serial) out = out.filter(m => normalizeSerial_(m.serial) === normalizeSerial_(serial));
  return out.slice(0, limit);
}

// ---------------------------------------------------------------- minigame leaderboard

/** Top BOARD_SIZE scores, best first; ties keep the earlier run ahead. */
function leaderboard_() {
  return rows_('Leaderboard')
    .map(r => ({ name: String(r.name), score: Number(r.score) || 0, timestamp: r.timestamp }))
    .sort((a, b) => b.score - a.score || String(a.timestamp).localeCompare(String(b.timestamp)))
    .slice(0, BOARD_SIZE);
}

/** True if `score` would get onto the board (beats the last place, or the board isn't full). */
function qualifies_(board, score) {
  return score > 0 && (board.length < BOARD_SIZE || score > board[board.length - 1].score);
}

function submitScore_(name, score, kiosk) {
  name = cleanBoardName_(name);
  score = Math.floor(Number(score));
  if (!name) throw new Error('name_required');
  if (!isFinite(score) || score < 1 || score > 9999) throw new Error('bad_score');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const board = leaderboard_();
    if (!qualifies_(board, score)) return { added: false, scores: board };
    append_('Leaderboard', { timestamp: new Date(), name: name, score: score, kiosk_id: kiosk.id });
    return { added: true, scores: leaderboard_() };
  } finally {
    lock.releaseLock();
  }
}

/** Uppercase letters, digits, space and a little punctuation; trimmed to BOARD_NAME_MAX. */
function cleanBoardName_(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, BOARD_NAME_MAX);
}

// ---------------------------------------------------------------- admin

const EDITABLE = ['name', 'description', 'category', 'home_location', 'alt_code', 'groups'];

function saveItem_(item, photoDataUrl, thumbDataUrl, create, kiosk) {
  if (!item || !item.name) throw new Error('item_needs_name');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const t = table_('Items');
    const c = t.col;
    let serial = item.serial ? normalizeSerial_(item.serial) : '';
    if (item.serial && !serial) throw new Error('bad_serial');
    const r = serial ? t.data.findIndex((row, i) => i > 0 && normalizeSerial_(row[c.serial]) === serial) : -1;
    if (create && r > 0) throw new Error('serial_in_use:' + serial);
    if (!serial) serial = nextSerial_(t);

    const vals = { serial: serial, updated_at: new Date() };
    EDITABLE.forEach(k => { if (item[k] !== undefined) vals[k] = String(item[k]); });
    if (r < 0) {
      vals.status = 'in';
      vals.current_location = item.home_location || '';
      if (item.added_by) vals.added_by = cleanId_(item.added_by);
    }
    if (item.status === 'retired' || (item.status === 'in' && r > 0 && t.data[r][c.status] === 'retired')) {
      vals.status = item.status;
    }
    if (photoDataUrl) {
      const old = r > 0 ? t.data[r][c.photo_file_id] : '';
      vals.photo_file_id = savePhoto_(serial, photoDataUrl).getId();
      if (old) { try { DriveApp.getFileById(old).setTrashed(true); } catch (e) {} }
    }
    if (thumbDataUrl) vals.thumb = thumbDataUrl;

    let rowIdx = r;
    if (r > 0) {
      setCells_(t, r, vals);
    } else {
      append_('Items', vals);
      rowIdx = t.data.length;
      t.data.push(t.header.map(h => (h in vals ? vals[h] : '')));
    }
    const summary = {};
    EDITABLE.concat(['status']).forEach(k => { if (k in vals) summary[k] = vals[k]; });
    if (vals.photo_file_id) summary.photo = 'updated';
    if (vals.added_by) summary.added_by = vals.added_by;
    log_(r > 0 ? 'item_updated' : 'item_created', serial, kiosk, summary);

    const out = {};
    t.header.forEach((h, i) => { if (h) out[h] = t.data[rowIdx][i]; });
    return out;
  } finally {
    lock.releaseLock();
  }
}

/** Removes the row from Items (its serial becomes free again) and keeps a copy in Logs. */
function deleteItem_(serial, kiosk) {
  serial = normalizeSerial_(serial);
  if (!serial) throw new Error('bad_serial');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const t = table_('Items');
    const r = t.data.findIndex((row, i) => i > 0 && normalizeSerial_(row[t.col.serial]) === serial);
    if (r < 0) throw new Error('no_such_item');
    const copy = {};
    t.header.forEach((h, i) => { if (h && h !== 'thumb') copy[h] = t.data[r][i]; });
    log_('item_deleted', serial, kiosk, copy);
    t.sh.deleteRow(r + 1);
  } finally {
    lock.releaseLock();
  }
}

function nextSerial_(t) {
  let max = 0;
  for (let i = 1; i < t.data.length; i++) {
    const s = normalizeSerial_(t.data[i][t.col.serial]);
    if (s) max = Math.max(max, Number(s.slice(SERIAL_PREFIX.length)));
  }
  return SERIAL_PREFIX + (max + 1);
}

/** "al12", "AL0012", "AL-12" -> "AL-12"; anything else -> null. */
function normalizeSerial_(raw) {
  const m = String(raw || '').trim().toUpperCase().match(/^AL-?0*(\d{1,8})$/);
  return m ? SERIAL_PREFIX + Number(m[1]) : null;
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
  if (!rows_('Locations').some(l => l.location_id === id)) append_('Locations', { location_id: id, label: label });
  return rows_('Locations');
}

function setGroupMember_(group, andrewId, remove, kiosk) {
  group = String(group || '').trim().toLowerCase();
  andrewId = cleanId_(andrewId);
  if (!group || !andrewId) throw new Error('group_and_andrew_id_required');
  const t = table_('Groups');
  const r = t.data.findIndex((row, i) => i > 0 && String(row[t.col.group]).trim().toLowerCase() === group &&
                                          cleanId_(row[t.col.andrew_id]) === andrewId);
  if (remove && r > 0) t.sh.deleteRow(r + 1);
  if (!remove && r < 0) append_('Groups', { group: group, andrew_id: andrewId });
  log_(remove ? 'group_member_removed' : 'group_member_added', '', kiosk, { group: group, andrew_id: andrewId });
  return groups_();
}

function log_(event, serial, kiosk, details) {
  append_('Logs', { timestamp: new Date(), event: event, serial: serial || '', kiosk_id: kiosk ? kiosk.id : '',
                    details: JSON.stringify(details || {}) });
}

// ---------------------------------------------------------------- sheet helpers

function ss_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('missing_sheet:' + name + ' (run setup)');
  return sh;
}

/** Whole tab plus a header-name → column-index map. */
function table_(name) {
  const sh = sheet_(name);
  const data = sh.getDataRange().getValues();
  const header = data[0].map(h => String(h).trim());
  const col = {};
  header.forEach((h, i) => { if (h && !(h in col)) col[h] = i; });
  SHEETS[name].forEach(k => { if (!(k in col)) throw new Error('missing_column:' + name + '.' + k + ' (run setup)'); });
  return { sh: sh, data: data, header: header, col: col };
}

function colIndex_(name, key) {
  return table_(name).col[key];
}

function rows_(name) {
  const data = sheet_(name).getDataRange().getValues();
  const keys = data[0].map(h => String(h).trim());
  return data.slice(1).filter(r => r[0] !== '').map(r => {
    const o = {};
    keys.forEach((k, i) => { if (k) o[k] = r[i] instanceof Date ? r[i].toISOString() : r[i]; });
    return o;
  });
}

function setCells_(t, r, vals) {
  Object.keys(vals).forEach(k => {
    if (!(k in t.col)) return;
    t.data[r][t.col[k]] = vals[k];
    t.sh.getRange(r + 1, t.col[k] + 1).setValue(vals[k]);
  });
}

function append_(name, obj) {
  appendMany_(name, [obj]);
}

function appendMany_(name, objs) {
  if (!objs.length) return;
  const sh = sheet_(name);
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const rows = objs.map(o => header.map(h => (h && h in o ? o[h] : '')));
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, header.length).setValues(rows);
}

function cleanId_(s) {
  return String(s || '').trim().toLowerCase().replace(/@.*/, '');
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

// ---------------------------------------------------------------- setup (run from editor)

/** Runs migrate_() once per SCHEMA_VERSION. */
function ensureSchema_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('SCHEMA_VERSION') === SCHEMA_VERSION) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (props.getProperty('SCHEMA_VERSION') !== SCHEMA_VERSION) {
      migrate_();
      props.setProperty('SCHEMA_VERSION', SCHEMA_VERSION);
    }
  } finally {
    lock.releaseLock();
  }
}

/** Creates missing tabs and appends missing columns. Never removes or reorders anything. */
function migrate_() {
  const ss = ss_();
  const props = PropertiesService.getScriptProperties();
  Object.keys(SHEETS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.appendRow(SHEETS[name]);
    } else {
      const have = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
      const missing = SHEETS[name].filter(k => have.indexOf(k) < 0);
      if (missing.length) sh.getRange(1, have.length + 1, 1, missing.length).setValues([missing]);
    }
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, sh.getLastColumn()).setFontWeight('bold');
  });
  if (!props.getProperty('ALLOW_ANY_DEVICE')) props.setProperty('ALLOW_ANY_DEVICE', 'true');
}

/** First-time setup: tabs and columns, salt, PIN and first kiosks. Safe to re-run. */
function setup() {
  const ss = ss_();
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SHEET_ID')) props.setProperty('SHEET_ID', ss.getId());
  migrate_();
  props.setProperty('SCHEMA_VERSION', SCHEMA_VERSION);
  if (!props.getProperty('SALT')) props.setProperty('SALT', Utilities.getUuid());
  if (sheet_('Locations').getLastRow() < 2) addLocation_('AirLab Main');
  if (sheet_('Kiosks').getLastRow() < 2) {
    ['kiosk-1', 'kiosk-2'].forEach(k => append_('Kiosks', {
      kiosk_id: k, token: Utilities.getUuid().slice(0, 8), default_location: rows_('Locations')[0].location_id,
    }));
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

/** Only registered kiosks (tokens in the Kiosks tab) may use the app after running this. */
function requireRegisteredDevices() {
  PropertiesService.getScriptProperties().setProperty('ALLOW_ANY_DEVICE', 'false');
}

/** Undo requireRegisteredDevices(). */
function allowAnyDevice() {
  PropertiesService.getScriptProperties().setProperty('ALLOW_ANY_DEVICE', 'true');
}
