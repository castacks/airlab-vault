# AirLab Vault — self-service inventory kiosk

A static web app (tablet or phone) plus a Google Apps Script backend writing to one Google Sheet.
Type your Andrew ID, scan item labels (QR or barcode, by camera **or** photo), then confirm where each item goes.
No login needed. Anyone can add items (their Andrew ID is recorded). Editing, retiring or deleting
items needs the admin PIN.

```
web/           the app: plain ES modules, no build step (serve the folder as-is)
apps-script/   backend (Code.gs + appsscript.json), pasted into or pushed to a Sheet-bound Apps Script
```

## Using it
1. **Start:** type your Andrew ID. (The QR on a CMU ID card is the same on every card, so cards aren't scanned.)
   You can scan items first; they wait for your ID.
2. **Your list:** everything you have checked out, plus whatever you scan. Each row has a button per
   place: **WITH ME** or a vault (**RIC**, **SQUIRREL HILL**). Scanning an item toggles it between you and this
   kiosk's vault. **ADD FROM LIST** browses everything. An unregistered `AL-` label offers to register it.
3. **CONFIRM** applies every change at once (one checkout, plus one return per vault). Add a note, or (staff)
   check out for someone else, before confirming.
4. After 3 minutes idle, a 30-second "still there?" countdown returns to the start screen.

**Kiosk mode** (SYS → KIOSK, on by default when installed to the home screen) hides the tab bar.
Hold the title for 1.5 s to reach SYS.

Open **https://theairlab.org/airlab-vault/** (or scan the wall poster, `poster.html`).
Any device works. Devices without a token from the `Kiosks` tab are logged as `unregistered:<device id>`.
To require tokens, run `requireRegisteredDevices()` in the script editor; `allowAnyDevice()` undoes it.

Local development: `cd web && python3 -m http.server 8799`. Set API URL to `demo` in SYS for offline demo
data (demo PIN `000000`).

## Serial numbers / labels
- Format **`AL-<n>`** (`AL-1`, `AL-23`). The prefix tells our labels apart from manufacturer barcodes on the
  same object. Anything else is rejected at checkout unless it's saved as an item's **alt code**.
  Padded forms (`AL-0012`, `AL12`) are read as the same serial.
- Codes hold only the serial, so the QR is the smallest size (21×21). URL labels
  (`https://theairlab.org/i/AL-1`) also scan: the serial is taken from the URL.
- **+ ADD ITEM** (INV tab) fills in the next free number; a number already in use is flagged and can't be saved.
- **Delete** (admin) removes the item and frees its serial; a copy goes to `Logs`.
  **Retired** keeps the item and its serial reserved.
- Print from SYS → LABELS, or `labels.html?s=1,2,3&kind=qr|code128&w=1.25&h=0.75` (inches).

## Groups
Put group names in an item's `groups` column (comma-separated) to limit who can check it out, and list members
in the `Groups` tab (or SYS → GROUPS). Members of `staff` can check out anything and check out *for* someone else;
the log records both people. Any checkout can carry a free-text note.

## Google Sheet tables
| Tab | What it is |
|---|---|
| `Items` | **Full inventory, one row per item, always current**: status (in/out/retired), current_holder, current_location, updated_at, last_action, last_by, groups, added_by, photo, thumbnail |
| `Movements` | **Append-only log, one row per item per checkout/check-in**: time, txn_id, device, location, OUT/IN, serial, andrew_id, for_andrew_id, user_note |
| `Locations` | where kiosks and items can be |
| `Groups` | group, andrew_id (one row per membership) |
| `Kiosks` | kiosk_id + token for registered devices (optional while any device is allowed) |
| `Logs` | admin audit trail: items created/edited/deleted (full copy), group changes. Not read by the app |
| `Leaderboard` | drone minigame high scores: timestamp, name, score, kiosk_id (only top-10 runs are written) |

`Movements` is the source of truth; `Items` is updated in the same locked operation.

## Backend setup (one time, ~10 min)
1. Create a Google Sheet (e.g. "AirLab Vault") in the owning account.
2. Extensions → Apps Script. Paste `apps-script/Code.gs`. In Project Settings, enable "Show appsscript.json"
   and paste `apps-script/appsscript.json`.
3. Run `setup` once and approve permissions. The execution log prints the **admin PIN**, so write it down.
   Kiosk tokens are in the `Kiosks` tab.
4. Deploy → New deployment → Web app. Execute as **Me**, access **Anyone**. Copy the `/exec` URL.
5. Put the `/exec` URL in `DEFAULT_API_URL` (`web/js/api.js`). On a kiosk tablet, optionally enter its
   token in SYS (admin PIN) and pick the location.

Item photos go to the Drive folder "AirLab Inventory Photos"; only a ~160px thumbnail is stored in `Items.thumb`.

To change the PIN, edit `setAdminPin()` in the script, run it, then revert the edit.
After code changes: `PATH=~/miniforge3/envs/gas/bin:$PATH clasp push` from `apps-script/`, then
`clasp deploy -i <deployment id>` (the URL stays the same). New tabs/columns are added on the next request.

## Tablet setup
1. Open the hosted URL in Chrome → ⋮ → *Add to Home screen / Install app*. Allow the camera once.
2. Settings → Security → **App pinning** on, then pin the Vault app.
3. Developer options → *Stay awake* while charging. The app also requests a screen wake lock.

## Hosting
GitHub Pages from `castacks/airlab-vault`: `.github/workflows/pages.yml` publishes `web/` on every push to `main`
(repo Settings → Pages → Source: **GitHub Actions**). URL: `https://castacks.github.io/airlab-vault/`.

Later, for `inventory.theairlab.org`: add DNS `CNAME inventory → castacks.github.io`, then set the custom domain in
Settings → Pages and tick *Enforce HTTPS*. The old URL redirects automatically. Device settings are stored per
web address, so each tablet re-enters its API URL and token once after the switch (and reinstalls the home-screen app).

## Scanning
Android Chrome uses its native barcode reader; other browsers (iPhone, desktop Linux) load a zxing-wasm
polyfill from jsDelivr. A code held in view counts once; it must leave the view to be read again.

## Easter egg
Tap the mascot 7 times quickly for a two-rotor drone game: hold the left/right half of the screen (or ←/→,
↑ for both) to power each rotor and fly to the items hanging in the air.
A crash that makes the shared **top 10** asks for a leaderboard name (up to 12 characters, remembered on the device);
scores go to the `Leaderboard` tab and the board is shown after every crash. Offline, the game keeps only the local best.
