// Hidden minigame (tap the mascot 7 times): fly a two-rotor drone and catch inventory falling from above.
// Hold the left or right half of the screen (or ← / →) to power that rotor. Physics is a planar
// birotor: each rotor pushes along the body's up axis, uneven thrust rotates it, gravity pulls down.

const G = 900;                 // px/s²
const ROTOR_THRUST = 0.82 * G; // per rotor (acceleration it gives the whole craft); both ≈ 1.64 g
const ARM = 30;                // px from centre to each rotor (drawing)
const ANG_ACCEL = 12;          // rad/s² with one rotor full and the other off: a 0.3 s tap tilts ~30°
const MOTOR_TAU = 0.06;        // s, rotor spin-up / spin-down
const DRAG = 0.35;             // linear damping, 1/s
const ANG_DRAG = 2.2;          // angular damping, 1/s
const CRASH_SPEED = 380;       // px/s vertical speed that breaks it on landing
const ITEM = 46;               // falling item box size, px
const BEST_KEY = 'airlab.game.best';

export function startGame({ items = [], beep = () => {}, onExit = () => {} } = {}) {
  const root = document.createElement('div');
  root.className = 'game';
  root.innerHTML = `
    <canvas></canvas>
    <div class="game-hud"><span class="game-score">0</span><span class="game-best"></span>
      <button class="game-exit small ghost" aria-label="Exit">&#x2715;&#xFE0E;</button></div>
    <div class="game-msg"></div>
    <div class="game-hint"><span>◀ LEFT ROTOR</span><span>RIGHT ROTOR ▶</span></div>`;
  document.querySelector('.crt').append(root);
  const canvas = root.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const color = getComputedStyle(document.documentElement).getPropertyValue('--fg').trim() || '#14ff7a';
  const pics = items.filter(i => i.thumb).map(i => { const im = new Image(); im.src = i.thumb; return { im, name: i.name }; });
  const names = items.map(i => i.name).filter(Boolean);

  let W = 0, H = 0, raf = 0, last = 0, state, best = Number(localStorage.getItem(BEST_KEY) || 0);
  const held = { l: new Set(), r: new Set() };

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = root.clientWidth; H = root.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function reset() {
    state = {
      x: W / 2, y: H - 40, vx: 0, vy: 0, th: 0, w: 0, tl: 0, tr: 0,
      items: [], spawnIn: 1.2, t: 0, score: 0, over: false, landed: true, flash: '', flashT: 0,
    };
    root.querySelector('.game-msg').textContent = 'HOLD BOTH SIDES TO TAKE OFF';
    hud();
  }

  function hud() {
    root.querySelector('.game-score').textContent = `CAUGHT ${state.score}`;
    root.querySelector('.game-best').textContent = best ? `BEST ${best}` : '';
  }

  function spawn() {
    const p = pics.length ? pics[Math.floor(Math.random() * pics.length)] : null;
    const name = p?.name || names[Math.floor(Math.random() * names.length)] || 'GEAR';
    const speed = 90 + Math.min(220, state.t * 6) + Math.random() * 60;
    state.items.push({ x: ITEM + Math.random() * (W - 2 * ITEM), y: -ITEM, vy: speed, rot: (Math.random() - .5) * 2, a: 0, p, name });
    state.spawnIn = Math.max(0.45, 1.4 - state.t * 0.02) * (0.7 + Math.random() * 0.6);
  }

  function step(dt) {
    const s = state;
    if (s.over) return;
    s.t += dt;
    // motors chase their commands with a short time constant
    const k = 1 - Math.exp(-dt / MOTOR_TAU);
    s.tl += ((held.l.size ? 1 : 0) - s.tl) * k;
    s.tr += ((held.r.size ? 1 : 0) - s.tr) * k;
    const thrust = (s.tl + s.tr) * ROTOR_THRUST;
    // body up axis in screen coords (y down); th > 0 = tilted clockwise (top toward the right)
    s.vx += (Math.sin(s.th) * thrust) * dt;
    s.vy += (-Math.cos(s.th) * thrust + G) * dt;
    s.w += (s.tl - s.tr) * ANG_ACCEL * dt;
    s.vx *= Math.exp(-DRAG * dt); s.vy *= Math.exp(-DRAG * dt * 0.5); s.w *= Math.exp(-ANG_DRAG * dt);
    s.x += s.vx * dt; s.y += s.vy * dt; s.th += s.w * dt;

    // walls and ceiling
    if (s.x < 40) { s.x = 40; s.vx = Math.abs(s.vx) * 0.4; }
    if (s.x > W - 40) { s.x = W - 40; s.vx = -Math.abs(s.vx) * 0.4; }
    if (s.y < 30) { s.y = 30; s.vy = Math.abs(s.vy) * 0.3; }
    // ground: gentle and upright = landed, otherwise crashed
    const floor = H - 40;
    if (s.y >= floor) {
      const upright = Math.abs(Math.atan2(Math.sin(s.th), Math.cos(s.th))) < 0.5;
      if (s.vy > CRASH_SPEED || !upright) return crash();
      s.y = floor; s.vy = 0; s.vx *= 0.8; s.w *= 0.5; s.th *= 0.8;
      s.landed = true;
    } else if (s.landed && s.y < floor - 4) {
      s.landed = false;
      root.querySelector('.game-msg').textContent = '';
    }

    if (!s.landed || s.t > 2) {
      s.spawnIn -= dt;
      if (s.spawnIn <= 0) spawn();
    }
    for (const it of s.items) {
      it.y += it.vy * dt; it.a += it.rot * dt;
      if (!it.got && Math.hypot(it.x - s.x, it.y - s.y) < ITEM / 2 + 26) {
        it.got = true; s.score++; hud();
        s.flash = it.name; s.flashT = 1.2;
        beep(1046, 60); setTimeout(() => beep(1568, 80), 60);
      }
    }
    s.items = s.items.filter(it => !it.got && it.y < H + ITEM);
    s.flashT = Math.max(0, s.flashT - dt);
  }

  function crash() {
    const s = state;
    s.over = true;
    beep(180, 300, 'sawtooth');
    if (s.score > best) { best = s.score; try { localStorage.setItem(BEST_KEY, String(best)); } catch { /* private mode */ } }
    hud();
    root.querySelector('.game-msg').innerHTML = `CRASHED · ${s.score} CAUGHT<br><small>TAP TO FLY AGAIN</small>`;
  }

  function drawDrone(s) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(s.th);
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 3; ctx.lineCap = 'round';
    ctx.shadowColor = color; ctx.shadowBlur = 8;
    // rotor glow = thrust
    for (const [x, t] of [[-ARM, s.tl], [ARM, s.tr]]) {
      ctx.globalAlpha = 0.15 + 0.85 * t;
      ctx.beginPath(); ctx.ellipse(x, -18, 20, 3.5, 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(x, -16); ctx.lineTo(x, -8); ctx.stroke();
      if (t > 0.3) { // downwash
        ctx.globalAlpha = 0.35 * t;
        ctx.beginPath(); ctx.moveTo(x - 10, -12); ctx.lineTo(x, 10 + 14 * t); ctx.lineTo(x + 10, -12); ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    ctx.beginPath(); ctx.moveTo(-ARM, -8); ctx.lineTo(ARM, -8); ctx.stroke();
    ctx.fillStyle = '#031208';
    ctx.beginPath(); ctx.roundRect(-16, -16, 32, 20, 9); ctx.fill(); ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(0, -6, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(-5, 4); ctx.lineTo(-13, 26); ctx.moveTo(5, 4); ctx.lineTo(13, 26); ctx.moveTo(-9, 16); ctx.lineTo(9, 16); ctx.stroke();
    ctx.restore();
  }

  function draw() {
    const s = state;
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = color; ctx.globalAlpha = 0.35; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(0, H - 12); ctx.lineTo(W, H - 12); ctx.stroke();
    ctx.globalAlpha = 1;
    // shadow on the floor: smaller and fainter with altitude
    const alt = Math.max(0, H - 40 - s.y);
    ctx.fillStyle = color; ctx.globalAlpha = 0.25 * Math.max(0.2, 1 - alt / H);
    ctx.beginPath(); ctx.ellipse(s.x, H - 12, 30 * Math.max(0.4, 1 - alt / H), 4, 0, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    for (const it of s.items) {
      ctx.save(); ctx.translate(it.x, it.y); ctx.rotate(it.a);
      ctx.strokeStyle = color; ctx.lineWidth = 2;
      if (it.p?.im.complete && it.p.im.naturalWidth) {
        ctx.filter = 'grayscale(1) sepia(1) hue-rotate(70deg) saturate(3)';
        ctx.drawImage(it.p.im, -ITEM / 2, -ITEM / 2, ITEM, ITEM);
        ctx.filter = 'none';
      } else {
        ctx.fillStyle = color; ctx.font = '11px monospace'; ctx.textAlign = 'center';
        ctx.fillText(String(it.name).slice(0, 8).toUpperCase(), 0, 4);
      }
      ctx.strokeRect(-ITEM / 2, -ITEM / 2, ITEM, ITEM);
      ctx.restore();
    }
    drawDrone(s);
    if (s.flashT > 0) {
      ctx.globalAlpha = Math.min(1, s.flashT * 2); ctx.fillStyle = color; ctx.font = '22px VT323, monospace'; ctx.textAlign = 'center';
      ctx.fillText(`+1 ${String(s.flash).toUpperCase()}`, s.x, s.y - 44);
      ctx.globalAlpha = 1;
    }
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now;
    for (let i = 0; i < 4; i++) step(dt / 4);
    draw();
    raf = requestAnimationFrame(frame);
  }

  function press(e) {
    e.preventDefault();
    if (e.target.closest('.game-exit')) return;
    if (state.over) { reset(); return; }
    (e.clientX < W / 2 ? held.l : held.r).add(e.pointerId);
  }
  function release(e) { held.l.delete(e.pointerId); held.r.delete(e.pointerId); }
  function key(e, down) {
    const side = { ArrowLeft: 'l', a: 'l', ArrowRight: 'r', d: 'r' }[e.key];
    if (e.key === 'Escape' && down) { exit(); return; }
    if (!side) return;
    e.preventDefault();
    if (down && state.over) { reset(); return; }
    held[side][down ? 'add' : 'delete']('key');
  }
  const kd = (e) => key(e, true), ku = (e) => key(e, false);

  function exit() {
    cancelAnimationFrame(raf);
    removeEventListener('resize', resize);
    removeEventListener('keydown', kd);
    removeEventListener('keyup', ku);
    root.remove();
    onExit();
  }

  canvas.addEventListener('pointerdown', press);
  root.querySelector('.game-msg').addEventListener('pointerdown', press);
  addEventListener('pointerup', release);
  addEventListener('pointercancel', release);
  addEventListener('resize', resize);
  addEventListener('keydown', kd);
  addEventListener('keyup', ku);
  root.querySelector('.game-exit').addEventListener('click', exit);
  resize();
  reset();
  raf = requestAnimationFrame((t) => { last = t; frame(t); });
  return { exit };
}
