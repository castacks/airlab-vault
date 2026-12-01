// Camera + still-photo code reader. Uses Chrome's native BarcodeDetector where it
// exists (Android Chrome) and falls back to the zxing-wasm based polyfill (desktop
// Linux Chrome, iOS Safari, Firefox). Reads QR and the common 1-D barcodes.

const FORMATS = ['qr_code', 'code_128', 'code_39', 'code_93', 'codabar', 'ean_13', 'ean_8',
                 'upc_a', 'upc_e', 'itf', 'pdf417', 'data_matrix', 'aztec'];
const POLYFILL = 'https://cdn.jsdelivr.net/npm/barcode-detector@2.3.1/dist/es/pure.min.js';

let detectorPromise;
let usingPolyfill = false;

export function getDetector() {
  detectorPromise ??= (async () => {
    let Impl = globalThis.BarcodeDetector;
    let formats = [];
    if (Impl) {
      try { formats = await Impl.getSupportedFormats(); } catch { formats = []; }
    }
    if (!Impl || !formats.includes('qr_code')) {
      ({ BarcodeDetector: Impl } = await import(POLYFILL));
      usingPolyfill = true;
      formats = await Impl.getSupportedFormats();
    }
    return new Impl({ formats: FORMATS.filter(f => formats.includes(f)) });
  })();
  return detectorPromise;
}

export class Scanner {
  /**
   * onCode(text, format) fires when a code comes into view. A code held in front of the camera
   * fires once; it fires again only after being out of view for `goneMs`.
   */
  constructor(video, onCode, { goneMs = 1500 } = {}) {
    this.video = video;
    this.onCode = onCode;
    this.goneMs = goneMs;
    this.stream = null;
    this.timer = null;
    this.seen = new Map(); // code -> last time it was in view
  }

  get running() { return !!this.stream; }

  async start() {
    if (this.stream) return;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera_unavailable');
    const detector = await getDetector();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    this.video.srcObject = this.stream;
    this.video.setAttribute('playsinline', '');
    await this.video.play();
    const tick = async () => {
      if (!this.stream) return;
      try {
        if (this.video.readyState >= 2) {
          const codes = await detector.detect(this.frame());
          if (codes.length) this.emit(codes[0]);
        }
      } catch { /* transient decode errors are normal */ }
      this.timer = setTimeout(tick, 200); // ~5 reads/s is plenty and leaves the CPU for the UI
    };
    tick();
  }

  /** Native detectors take the <video> directly; the wasm polyfill misses 1-D codes that way, so give it a canvas. */
  frame() {
    if (globalThis.BarcodeDetector && !usingPolyfill) return this.video;
    const v = this.video;
    this.canvas ??= document.createElement('canvas');
    if (this.canvas.width !== v.videoWidth) { this.canvas.width = v.videoWidth; this.canvas.height = v.videoHeight; }
    this.canvas.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0);
    return this.canvas;
  }

  stop() {
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  emit(code) {
    const now = Date.now();
    const prev = this.seen.get(code.rawValue);
    this.seen.set(code.rawValue, now);
    if (prev && now - prev < this.goneMs) return;
    this.onCode(code.rawValue, code.format);
  }

  /** Decode codes from a photo the user took or picked (file input). Returns all found. */
  static async scanFile(file) {
    const detector = await getDetector();
    const bitmap = await createImageBitmap(file);
    try {
      let codes = await detector.detect(bitmap);
      if (!codes.length) {
        // Large phone photos sometimes decode better downscaled.
        const scaled = await downscale(bitmap, 1600);
        codes = await detector.detect(scaled);
      }
      return codes.map(c => ({ text: c.rawValue, format: c.format }));
    } finally {
      bitmap.close?.();
    }
  }
}

async function downscale(bitmap, max) {
  const s = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bitmap.width * s);
  c.height = Math.round(bitmap.height * s);
  c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
  return c;
}

/** Resize an image file to a JPEG data URL no larger than `max` px on its long edge. */
export async function imageToDataUrl(file, max, quality = 0.82) {
  const bitmap = await createImageBitmap(file);
  const c = await downscale(bitmap, max);
  bitmap.close?.();
  return c.toDataURL('image/jpeg', quality);
}

// Inventory serials are "AL-<n>" (AL-1, AL-23). The prefix is what tells our labels apart
// from manufacturer barcodes and serial stickers on the same object.
const SERIAL_RE = /^AL-?0*(\d{1,8})$/;

/** Typed-input helper: a bare number means that serial ("12" -> "AL12"). Scans never get this. */
export const typedSerial = (s) => (/^\s*\d{1,8}\s*$/.test(s) ? `AL${s.trim()}` : s);

/** Canonical form ("al12", "AL-0012" -> "AL-12"), or null if not a serial. */
export function normalizeSerial(raw) {
  const m = String(raw || '').trim().toUpperCase().match(SERIAL_RE);
  return m ? `AL-${Number(m[1])}` : null;
}

/** Next free serial after the highest one in `items`. */
export function nextSerial(items) {
  const nums = items.map(i => normalizeSerial(i.serial)).filter(Boolean).map(s => Number(s.slice(3)));
  return `AL-${Math.max(0, ...nums) + 1}`;
}

/**
 * Normalise a scanned string to an inventory serial, or null if it isn't one.
 * Accepts bare serials and URLs whose last path segment or ?id= is a serial,
 * so URL labels keep working if we print them later.
 */
export function parseSerial(raw) {
  const s = String(raw || '').trim();
  const direct = normalizeSerial(s);
  if (direct) return direct;
  try {
    const u = new URL(s);
    const cand = [u.searchParams.get('id'), u.pathname.split('/').filter(Boolean).pop(), u.hash.slice(1)];
    for (const c of cand) if (normalizeSerial(c)) return normalizeSerial(c);
  } catch { /* not a URL */ }
  return null;
}
