// "Rotor": AirLab's kiosk mascot, an original cartoon take on the drone that forms the "A" in the
// AirLab logo: a rounded body with a camera-lens eye, two rotor arms and A-frame landing legs,
// wearing an AirLab scarf. Drawn with currentColor so it tints with the theme.
// Moods: idle, scan, happy, error, sleep. Tricks: flip, dart-r, dart-l, hop, look.
// Motion is choreographed as a planar two-rotor craft: the only forces are each rotor's thrust (along the
// body's up axis) and gravity, so it tilts before it translates and spins up/brakes every rotation.
// Each rotor's disc brightness shows its thrust (see the trick keyframes in ui.css).

const ROTOR = (x, side) => `
  <g class="rotor-${side}" transform="translate(${x} 34)">
    <ellipse class="disc" rx="40" ry="4.5"/>
    <g class="blade-wrap"><path class="blade fill" d="M-40 -1.5 Q-18 -3.2 -4 -2.4 L4 -2.4 Q18 -3.2 40 -1.5 L40 1.5 Q18 2.8 4 2.4 L-4 2.4 Q-18 2.8 -40 1.5 Z"/></g>
    <ellipse class="fill" rx="6" ry="3.5"/>
    <rect class="fill" x="-3" y="2" width="6" height="12" rx="2"/>
  </g>`;

export const MASCOT_SVG = `
<svg class="rotor" viewBox="0 0 260 240" role="img" aria-label="Rotor, the AirLab mascot">
  <ellipse class="shadow" cx="130" cy="226" rx="56" ry="6"/>
  <g class="hover-group">
  <g class="body-group">
    ${ROTOR(46, 'l')}${ROTOR(214, 'r')}
    <!-- arms: straight out from the fuselage to the rotor masts -->
    <path class="stroke" d="M46 48 H96 M214 48 H164"/>

    <!-- A-frame legs -->
    <g class="legs">
      <path class="stroke" d="M120 96 L96 206 M140 96 L164 206 M106 160 H154"/>
      <path class="stroke" d="M86 208 H106 M154 208 H174"/>
    </g>

    <!-- fuselage -->
    <rect class="shell" x="92" y="40" width="76" height="46" rx="20"/>
    <circle class="rivet" cx="103" cy="52" r="1.8"/><circle class="rivet" cx="157" cy="52" r="1.8"/>
    <path class="antenna stroke-thin" d="M156 40 L163 24"/><circle class="fill antenna-tip" cx="164" cy="21" r="3.5"/>

    <!-- camera-lens eye -->
    <g class="eye">
      <circle class="lens-ring" cx="130" cy="63" r="14"/>
      <g class="iris"><circle class="fill" cx="130" cy="64" r="7"/><circle class="glint" cx="133" cy="61" r="2.4"/></g>
    </g>
    <path class="eye-happy stroke" d="M119 67 Q130 52 141 67"/>
    <path class="eye-closed stroke" d="M119 63 Q130 71 141 63"/>
    <path class="brow stroke-thin" d="M114 44 L144 50"/>

    <!-- scarf -->
    <path class="fill" d="M108 86 Q130 96 152 86 L152 95 Q130 105 108 95 Z"/>
    <text x="130" y="97" class="scarf-text">AIRLAB</text>
    <g class="scarf-tail"><path class="fill" d="M140 97 l12 20 l-8 4 l-10 -20 z"/><path class="fill" d="M146 100 l16 12 l-5 6 l-14 -12 z"/></g>

    <path class="beam" d="M122 76 L84 240 H176 L138 76 Z"/>
    <g class="zzz"><text x="180" y="76">z</text><text x="194" y="60">z</text><text x="210" y="44">Z</text></g>
    <g class="steam"><path class="stroke-thin" d="M120 36 q-5 -7 0 -12 q5 -5 0 -12"/><path class="stroke-thin" d="M140 36 q5 -7 0 -12 q-5 -5 0 -12"/></g>
  </g>
  </g>
</svg>`;

// Idle tricks and how long each runs (ms); keep in sync with the keyframe durations in ui.css.
const TRICKS = { 'dart-r': 2600, 'dart-l': 2600, hop: 3200, look: 1600, flip: 1500 };
const IDLE_PICKS = ['dart-r', 'dart-l', 'hop', 'look', 'look', 'dart-r', 'flip'];

export function mountMascot(el, { idleTricks = true } = {}) {
  el.innerHTML = MASCOT_SVG;
  const svg = el.querySelector('svg');
  let moodTimer, trickTimer;

  function trick(name, ms = TRICKS[name] || 1500) {
    if (svg.classList.contains('trick')) return;
    svg.classList.add('trick', name);
    setTimeout(() => svg.classList.remove('trick', name), ms);
  }

  svg.addEventListener('click', () => trick('flip'));
  if (idleTricks) {
    trickTimer = setInterval(() => {
      if ((svg.dataset.mood || 'idle') === 'idle' && Math.random() < 0.5 && document.visibilityState === 'visible') {
        trick(IDLE_PICKS[Math.floor(Math.random() * IDLE_PICKS.length)]);
      }
    }, 9000);
  }

  return {
    el: svg,
    trick,
    set(mood, holdMs) {
      svg.dataset.mood = mood;
      clearTimeout(moodTimer);
      if (mood === 'happy') trick('flip');
      if (mood === 'error') trick('sputter', 1800);
      if (holdMs) moodTimer = setTimeout(() => { svg.dataset.mood = 'idle'; }, holdMs);
    },
    destroy() { clearInterval(trickTimer); },
  };
}
