// Hidden minigame (tap the mascot 7 times): fly a two-rotor drone to grab inventory hanging in the air.
// Hold the left or right half of the screen (or ← / →) to power that rotor. Physics is a planar
// birotor: each rotor pushes along the body's up axis, uneven thrust rotates it, gravity pulls down.
// A crash that makes the shared top 10 asks for a leaderboard name.
import { qualifies, cleanBoardName, BOARD_NAME_MAX } from './api.js';

const G = 900;                 // px/s²
const ROTOR_THRUST = 0.82 * G; // per rotor (acceleration it gives the whole craft); both ≈ 1.64 g
const ARM = 30;                // px from centre to each rotor (drawing)
const ANG_ACCEL = 12;          // rad/s² with one rotor full and the other off: a 0.3 s tap tilts ~30°
const MOTOR_TAU = 0.06;        // s, rotor spin-up / spin-down
const DRAG = 0.35;             // linear damping, 1/s
const ANG_DRAG = 2.2;          // angular damping, 1/s
const CRASH_SPEED = 650;       // px/s vertical speed that breaks the landing gear
const BOUNCE_SPEED = 300;      // px/s above which a landing bounces instead of settling
const MAX_LAND_TILT = 0.9;     // rad (~52°): more than this on touchdown tips it over
const ITEM = 46;               // item box size, px
const ITEM_LIFE = 9;           // s before an uncollected item fades and moves
const MAX_ITEMS = 3;
const BEST_KEY = 'airlab.game.best';
const NAME_KEY = 'airlab.game.name';
const NAME_DELAY = 700;        // ms after a crash before the name form appears, so stray taps don't skip it

/**
 * leaderboard: { load() → Promise<[{name, score}]>, submit(name, score) → Promise<{added, scores}> }.
 * Without one (or while it can't be reached) the game runs with only the local best.
 */
export function startGame({ items = [], beep = () => {}, onExit = () => {}, leaderboard = null } = {}) {
  const root = document.createElement('div');
  root.className = 'game';
  root.innerHTML = `
    <canvas></canvas>
    <div class="game-hud"><span class="game-score">0</span><span class="game-best"></span>
      <button class="game-exit small ghost" aria-label="Exit">&#x2715;&#xFE0E;</button></div>
    <div class="game-msg"></div>
    <div class="game-board" hidden></div>
    <div class="game-hint"><span>&#9664;&#xFE0E; LEFT ROTOR</span><span class="game-keys">KEYS: &#8592; &#8593; &#8594;</span><span>RIGHT ROTOR &#9654;&#xFE0E;</span></div>`;
  document.querySelector('.crt').append(root);
  const canvas = root.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const color = getComputedStyle(document.documentElement).getPropertyValue('--fg').trim() || '#14ff7a';
  const pics = items.filter(i => i.thumb).map(i => { const im = new Image(); im.src = i.thumb; return { im, name: i.name }; });
  const names = items.map(i => i.name).filter(Boolean);

  let W = 0, H = 0, raf = 0, last = 0, state, best = Number(localStorage.getItem(BEST_KEY) || 0);
  const held = { l: new Set(), r: new Set() };
  const boardEl = root.querySelector('.game-board');
  // null until loaded (or when offline): then no name is asked for
  let board = null, nameTimer = 0;
  const loadBoard = () => leaderboard?.load().then(b => { board = b; }).catch(() => {});
  loadBoard();

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = root.clientWidth; H = root.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function reset() {
    state = {
      x: W / 2, y: H - 40, vx: 0, vy: 0, th: 0, w: 0, tl: 0, tr: 0,
      items: [], spawnIn: 0.8, t: 0, score: 0, over: false, landed: true, flash: '', flashT: 0, life: ITEM_LIFE,
      entering: false,
    };
    held.l.clear(); held.r.clear();
    clearTimeout(nameTimer);
    boardEl.hidden = true; boardEl.innerHTML = '';
    root.classList.remove('has-board');
    root.querySelector('.game-msg').textContent = matchMedia('(pointer: fine)').matches ? 'HOLD ↑ (OR ← + →) TO TAKE OFF' : 'HOLD BOTH SIDES TO TAKE OFF';
    hud();
  }

  function hud() {
    root.querySelector('.game-score').textContent = `CAUGHT ${state.score}`;
    root.querySelector('.game-best').textContent = best ? `BEST ${best}` : '';
  }

  /** Items hang still in the air (never near the floor or the drone), so you have to fly to them. */
  function spawn() {
    const p = pics.length ? pics[Math.floor(Math.random() * pics.length)] : null;
    const name = p?.name || names[Math.floor(Math.random() * names.length)] || 'GEAR';
    let x, y, tries = 0;
    do {
      x = ITEM + Math.random() * (W - 2 * ITEM);
      y = H * 0.12 + Math.random() * H * 0.5;
    } while (++tries < 20 && (Math.hypot(x - state.x, y - state.y) < 160 || state.items.some(o => Math.hypot(o.x - x, o.y - y) < ITEM * 2)));
    state.items.push({ x, y, age: 0, phase: Math.random() * 6, p, name });
    // items come a little faster and live a little shorter as the run goes on
    state.spawnIn = Math.max(0.6, 1.6 - state.t * 0.01);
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
      const tilt = Math.atan2(Math.sin(s.th), Math.cos(s.th));
      if (s.vy > CRASH_SPEED || Math.abs(tilt) > MAX_LAND_TILT) return crash();
      s.y = floor;
      // springy gear: hard touchdowns bounce, and a tilted touchdown rocks back upright on the feet
      s.vy = s.vy > BOUNCE_SPEED ? -s.vy * 0.3 : 0;
      s.th = tilt * 0.85; s.w = s.w * 0.4 - tilt * 6 * dt; s.vx *= 0.8;
      if (s.vy === 0 && !s.landed) beep(330, 40, 'triangle');
      s.landed = s.vy === 0;
    } else if (s.landed && s.y < floor - 4) {
      s.landed = false;
      root.querySelector('.game-msg').textContent = '';
    }

    s.spawnIn -= dt;
    if (s.spawnIn <= 0 && s.items.length < MAX_ITEMS) spawn();
    const life = Math.max(5, ITEM_LIFE - s.t * 0.03);
    for (const it of s.items) {
      it.age += dt;
      if (!it.got && Math.hypot(it.x - s.x, it.y - s.y) < ITEM / 2 + 26) {
        it.got = true; s.score++; hud();
        s.flash = it.name; s.flashT = 1.2;
        beep(1046, 60); setTimeout(() => beep(1568, 80), 60);
      }
    }
    s.items = s.items.filter(it => !it.got && it.age < life);
    s.life = life;
    s.flashT = Math.max(0, s.flashT - dt);
  }

  function crash() {
    const s = state;
    s.over = true;
    beep(180, 300, 'sawtooth');
    if (s.score > best) { best = s.score; try { localStorage.setItem(BEST_KEY, String(best)); } catch { /* private mode */ } }
    hud();
    const msg = root.querySelector('.game-msg');
    if (board && qualifies(board, s.score)) {
      s.entering = true;
      msg.innerHTML = `CRASHED · ${s.score} CAUGHT<br><small>TOP 10!</small>`;
      nameTimer = setTimeout(askName, NAME_DELAY);
    } else {
      msg.innerHTML = `CRASHED · ${s.score} CAUGHT<br><small>TAP TO FLY AGAIN</small>`;
      showBoard();
    }
  }

  function askName() {
    const s = state;
    root.classList.add('has-board');
    boardEl.hidden = false;
    boardEl.innerHTML = `
      <form class="game-name">
        <label>LEADERBOARD NAME</label>
        <input maxlength="${BOARD_NAME_MAX}" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="done">
        <div class="game-name-btns"><button type="button" class="small ghost game-skip">SKIP</button>
          <button class="small primary game-save">SAVE</button></div>
        <div class="game-name-err"></div>
      </form>`;
    const form = boardEl.querySelector('form');
    const input = form.querySelector('input');
    input.value = localStorage.getItem(NAME_KEY) || '';
    input.addEventListener('input', () => { input.value = input.value.toUpperCase(); });
    input.focus();
    input.select();
    const done = (mine) => {
      s.entering = false;
      root.querySelector('.game-msg').innerHTML = `CRASHED · ${s.score} CAUGHT<br><small>TAP TO FLY AGAIN</small>`;
      showBoard(mine);
    };
    form.querySelector('.game-skip').addEventListener('click', () => done());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = cleanBoardName(input.value);
      if (!name) { input.focus(); return; }
      try { localStorage.setItem(NAME_KEY, name); } catch { /* private mode */ }
      form.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
      try {
        const res = await leaderboard.submit(name, s.score);
        board = res.scores;
        if (state !== s) return; // already flying again
        beep(1318, 90);
        done(res.added ? board.find(r => r.name === name && r.score === s.score) : null);
      } catch {
        if (state !== s) return;
        form.querySelectorAll('button, input').forEach(el => { el.disabled = false; });
        form.querySelector('.game-name-err').textContent = "COULDN'T SAVE · TRY AGAIN OR SKIP";
      }
    });
  }

  /** Top 10 under the crash message; `mine` is the row to highlight. */
  function showBoard(mine) {
    if (!board?.length) return;
    root.classList.add('has-board');
    boardEl.hidden = false;
    boardEl.innerHTML = '<h3>TOP 10</h3><ol></ol>';
    const ol = boardEl.querySelector('ol');
    board.forEach((r, i) => {
      const li = document.createElement('li');
      if (r === mine) li.className = 'mine';
      const [rank, name, score] = ['span', 'span', 'span'].map(t => li.appendChild(document.createElement(t)));
      rank.textContent = String(i + 1).padStart(2, ' ');
      name.textContent = r.name;
      score.textContent = r.score;
      ol.append(li);
    });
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
      const left = 1 - it.age / (s.life || ITEM_LIFE);
      ctx.save(); ctx.translate(it.x, it.y + Math.sin(it.age * 2 + it.phase) * 3);
      ctx.globalAlpha = Math.min(1, it.age * 4, left * 4);
      ctx.strokeStyle = color; ctx.lineWidth = 2;
      // time-left ring
      ctx.beginPath(); ctx.arc(0, 0, ITEM * 0.78, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * left); ctx.stroke();
      if (it.p?.im.complete && it.p.im.naturalWidth) {
        ctx.filter = 'grayscale(1) sepia(1) hue-rotate(70deg) saturate(3)';
        ctx.drawImage(it.p.im, -ITEM / 2, -ITEM / 2, ITEM, ITEM);
        ctx.filter = 'none';
      } else {
        ctx.fillStyle = color; ctx.font = '11px monospace'; ctx.textAlign = 'center';
        ctx.fillText(String(it.name).slice(0, 8).toUpperCase(), 0, 4);
      }
      ctx.strokeRect(-ITEM / 2, -ITEM / 2, ITEM, ITEM);
      ctx.globalAlpha = 1;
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
    if (state.entering) return;
    if (state.over) { reset(); return; }
    (e.clientX < W / 2 ? held.l : held.r).add(e.pointerId);
  }
  function release(e) { held.l.delete(e.pointerId); held.r.delete(e.pointerId); }
  // ← / A = left rotor, → / D = right rotor, ↑ / W / Space = both. Each key holds its own claim on a rotor.
  const KEYS = { arrowleft: ['l'], a: ['l'], arrowright: ['r'], d: ['r'], arrowup: ['l', 'r'], w: ['l', 'r'], ' ': ['l', 'r'] };
  function key(e, down) {
    // typing a leaderboard name: leave the keys to the input
    if (e.target.closest?.('.game-name')) return;
    const k = e.key.toLowerCase();
    if (k === 'escape' && down) { exit(); return; }
    const sides = KEYS[k];
    if (!sides) return;
    e.preventDefault();
    if (down && !e.repeat && state.over) { if (!state.entering) reset(); return; }
    for (const side of sides) held[side][down ? 'add' : 'delete'](`key:${k}`);
  }
  const kd = (e) => key(e, true), ku = (e) => key(e, false);

  function exit() {
    cancelAnimationFrame(raf);
    clearTimeout(nameTimer);
    removeEventListener('resize', resize);
    removeEventListener('keydown', kd);
    removeEventListener('keyup', ku);
    root.remove();
    onExit();
  }

  const block = (e) => e.preventDefault();
  root.addEventListener('touchstart', (e) => { if (!e.target.closest('.game-exit, .game-name')) e.preventDefault(); }, { passive: false });
  root.addEventListener('touchmove', block, { passive: false });
  root.addEventListener('contextmenu', block);
  root.addEventListener('selectstart', block);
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
  return { exit, get state() { return state; } };
}
