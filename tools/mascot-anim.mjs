// Generates the mascot's trick keyframes in web/css/ui.css by simulating a planar two-rotor drone:
// left/right thrust along the body's up axis (with motor lag), gravity, and rotational inertia.
// A cascaded controller (position -> tilt -> differential thrust) flies the dart and hop; the flip is
// flown open-loop like a real flip (punch up, torque pulse, coast, counter-torque, recover).
//
//   node tools/mascot-anim.mjs        (rewrites the block between the GENERATED markers in ui.css)

import { readFileSync, writeFileSync } from 'node:fs';

const G = 320;           // gravity, SVG units/s² (cartoon-scaled so moves take ~1-3 s)
const T_MAX = 0.9 * G;   // acceleration from one rotor at full thrust (both: 1.8 g)
const ALPHA = 60;        // rad/s² from full one-sided thrust (small drones are very agile in roll)
const TAU = 0.05;        // motor time constant, s
const GROUND = 14;       // body y offset where the feet touch the ground
const FPS = 30;
const DT = 1 / 1200;

function simulate(duration, command) {
  const s = { t: 0, x: 0, y: 0, vx: 0, vy: 0, th: 0, w: 0, tl: 0.5 * G / T_MAX, tr: 0.5 * G / T_MAX, landed: false };
  const frames = [];
  let next = 0;
  while (s.t <= duration + 1e-9) {
    if (s.t >= next - 1e-9) { frames.push({ t: s.t, x: s.x, y: s.y, th: s.th, tl: s.tl, tr: s.tr }); next += 1 / FPS; }
    const [cl, cr] = command(s).map(v => Math.min(1, Math.max(0, v)));
    const k = 1 - Math.exp(-DT / TAU);
    s.tl += (cl - s.tl) * k;
    s.tr += (cr - s.tr) * k;
    const thrust = (s.tl + s.tr) * T_MAX;
    s.vx += Math.sin(s.th) * thrust * DT;
    s.vy += (G - Math.cos(s.th) * thrust) * DT;          // screen y points down
    s.w += (s.tl - s.tr) * ALPHA * DT;                    // left > right rotates clockwise
    s.w *= Math.exp(-0.6 * DT);                           // a little aerodynamic damping
    s.x += s.vx * DT; s.y += s.vy * DT; s.th += s.w * DT;
    if (s.y >= GROUND) { s.y = GROUND; s.vy = Math.min(0, s.vy); s.vx *= 0.9; s.th *= 0.9; s.w *= 0.5; s.landed = true; }
    else s.landed = false;
    s.t += DT;
  }
  return frames;
}

/** Cascaded hover controller: returns [left, right] thrust commands to hold (xs, ys). */
function hold(s, xs, ys, { maxTilt = 0.42 } = {}) {
  const axDes = 10 * (xs - s.x) - 6 * s.vx;                    // desired horizontal accel
  const ayDes = 14 * (ys - s.y) - 7 * s.vy;                    // desired vertical accel (screen down +)
  const thDes = Math.max(-maxTilt, Math.min(maxTilt, Math.atan2(axDes, G)));
  const total = (G - ayDes) / Math.max(0.5, Math.cos(s.th)) / T_MAX;   // both rotors, in units of one full rotor
  const diff = (140 * (thDes - s.th) - 22 * s.w) / ALPHA;
  return [total / 2 + diff / 2, total / 2 - diff / 2];
}

const TRICKS = {
  // tilt first, accelerate, counter-tilt to brake at +38, hold, come back
  'dart-r': { duration: 3.8, fly: (s) => hold(s, s.t < 1.6 ? 38 : 0, 0) },
  'dart-l': { duration: 3.8, fly: (s) => hold(s, s.t < 1.6 ? -38 : 0, 0) },
  // descend onto the legs, idle the rotors on the ground, spool up and climb back
  hop: { duration: 3.2, fly: (s) => (s.t < 1.1 ? hold(s, 0, GROUND + 4) : s.t < 1.9 ? [0, 0] : hold(s, 0, 0)) },
  // punch up, torque pulse, coast through 360° with thrust cut, counter-torque, then recover
  // (torque pulses use low total thrust, as pilots do, so the flip doesn't shove it sideways)
  flip: {
    duration: 3.9,
    fly(s) {
      s.phase ??= 'climb';
      if (s.phase === 'climb') { if (s.t > 0.45) s.phase = 'spin'; return [1, 1]; }
      if (s.phase === 'spin') { if (s.th > 1.0) s.phase = 'coast'; return [0.7, 0]; }
      if (s.phase === 'coast') { if (s.th > 2 * Math.PI - 1.05) s.phase = 'brake'; return [0.05, 0.05]; }
      if (s.phase === 'brake') { if (s.w < 0.3) { s.phase = 'recover'; s.th -= 2 * Math.PI; } return [0, 0.7]; }
      return hold(s, 0, 0);
    },
  },
};

const r = (v, d = 1) => Number(v.toFixed(d));
let css = '';
for (const [name, { duration, fly }] of Object.entries(TRICKS)) {
  const frames = simulate(duration, fly);
  // the flip unwraps its angle back to 0 after 360°, so add the turn back for a continuous CSS rotation
  let offset = 0, prev = 0;
  for (const f of frames) { if (f.th - prev < -Math.PI) offset += 2 * Math.PI; prev = f.th; f.rot = (f.th + offset) * 180 / Math.PI; }
  const last = frames.length - 1;
  const pct = (i) => r(100 * i / last, 2);
  const body = frames.map((f, i) => `${pct(i)}%{transform:translate(${r(f.x)}px,${r(f.y)}px) rotate(${r(name === 'flip' && i === last ? 360 : f.rot)}deg)}`);
  const disc = (side) => frames.map((f, i) => `${pct(i)}%{opacity:${r(0.15 + 0.85 * f[side], 2)}}`);
  // shadow follows x and shrinks with altitude (y is negative going up)
  const shadow = frames.map((f, i) => `${pct(i)}%{transform:translateX(${r(f.x)}px) scale(${r(Math.max(0.55, 1 + f.y / 90), 2)})}`);
  css += `@keyframes ${name}{${body.join('')}}\n@keyframes ${name}-l{${disc('tl').join('')}}\n@keyframes ${name}-r{${disc('tr').join('')}}\n@keyframes ${name}-shadow{${shadow.join('')}}\n`;
  css += `.rotor.${name} .body-group{animation:${name} ${duration}s linear 1}.rotor.${name} .rotor-l .disc{animation:${name}-l ${duration}s linear 1}`
       + `.rotor.${name} .rotor-r .disc{animation:${name}-r ${duration}s linear 1}.rotor.${name} .shadow{animation:${name}-shadow ${duration}s linear 1}\n`;
  const end = frames[last];
  console.log(name, `ends at x=${r(end.x)} y=${r(end.y)} tilt=${r(end.th * 180 / Math.PI)}°;`, `${duration}s`, `${frames.length} frames`, `max tilt ${r(Math.max(...frames.map(f => Math.abs(f.rot))))}°`,
              `x ${r(Math.min(...frames.map(f => f.x)))}..${r(Math.max(...frames.map(f => f.x)))}`, `y ${r(Math.min(...frames.map(f => f.y)))}..${r(Math.max(...frames.map(f => f.y)))}`);
}

const path = new URL('../web/css/ui.css', import.meta.url);
const START = '/* GENERATED by tools/mascot-anim.mjs */';
const END = '/* END GENERATED */';
const src = readFileSync(path, 'utf8');
const a = src.indexOf(START), b = src.indexOf(END);
if (a < 0 || b < 0) throw new Error('markers not found in ui.css');
writeFileSync(path, src.slice(0, a + START.length) + '\n' + css + src.slice(b));
console.log(`durations for mascot.js TRICKS: ${Object.entries(TRICKS).map(([n, t]) => `${n}: ${t.duration * 1000}`).join(', ')}`);
