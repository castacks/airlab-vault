# AirLab Vault — self-service inventory kiosk

A static web app (tablet or phone) plus a Google Apps Script backend writing to one Google Sheet.
Scan an item label (QR or barcode) and a CMU ID card (camera **or** a photo), then CHECK OUT / CHECK IN.
No login on the kiosk. Adding items needs the admin PIN.

```
web/           the app: plain ES modules, no build step (serve the folder as-is)
apps-script/   backend (Code.gs + appsscript.json), pasted into or pushed to a Sheet-bound Apps Script
```

## Try it now (demo mode)
```
cd web && python3 -m http.server 8799     # then open http://localhost:8799
```
With no API URL configured the app runs in **DEMO MODE**: data lives in that browser only.
Demo admin PIN: `000000`. Camera access needs `https://` or `localhost`.

## Serial numbers / labels
- Format **`AL-00000001`** (`AL-` + 8 digits). The prefix lets the kiosk tell our labels apart from
  manufacturer barcodes on the same object. Anything without it is rejected
  ("NOT AN INVENTORY CODE") unless it's registered as an item's **alt code**.
- The QR holds only the serial. It's alphanumeric mode, so it fits the smallest QR (21×21) for small label printers.
  URL labels also work (`https://theairlab.org/i/AL-00000001`): the kiosk pulls the serial out of the
  URL, so the backend can move without relabelling.
- Readers accept `AL-00000001`, `AL00000001` or `al1`. When typing by hand, a bare `12` also works.
- Print from SYS → LABELS (or `labels.html?s=1,2,3&kind=qr|code128`), setting width and height for your label stock.

## Google Sheet tables
| Tab | What it is |
|---|---|
| `Items` | **Full inventory, one row per item, always current**: status (in/out/retired), current_holder, current_location, updated_at, last_action, last_by, photo, thumbnail |
| `Movements` | **Append-only log, one row per item per checkout/check-in**: time, txn_id, kiosk, location, OUT/IN, serial, andrew_id, card hash, note |
| `People` | salted card hash → Andrew ID (learned the first time a card is used) |
| `Locations` | where kiosks and items can be |
| `Kiosks` | kiosk_id + token. Each tablet needs a token from here |

`Movements` is the source of truth; `Items` is updated in the same locked operation.

## Backend setup (one time, ~10 min)
1. Create a Google Sheet (e.g. "AirLab Vault") in the owning account.
2. Extensions → Apps Script. Paste `apps-script/Code.gs`. In Project Settings, enable "Show appsscript.json"
   and paste `apps-script/appsscript.json`.
3. Run `setup` once and approve permissions. The execution log prints the **admin PIN**, so write it down.
   Kiosk tokens are in the `Kiosks` tab.
4. Deploy → New deployment → Web app. Execute as **Me**, access **Anyone**. Copy the `/exec` URL.
5. On each tablet: SYS → PIN `000000` (demo) → paste the API URL and that kiosk's token → SAVE.
   Then unlock again with the real PIN and pick the location.

To change the PIN, edit `setAdminPin()` in the script, run it, then revert the edit.
After code changes: Deploy → Manage deployments → edit → new version (the URL stays the same).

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

## Still to verify on real hardware
- What the barcode on a **CMU ID card** encodes and whether it reads reliably. Any non-inventory code scanned at
  the ID step is treated as the card. The tablets use Chrome's native detector, and other browsers use a
  zxing-wasm polyfill loaded from jsDelivr.
- `Apps Script` end to end (the demo backend mirrors its API but isn't the real thing).
