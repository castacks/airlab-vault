// "Rotor": AirLab's kiosk mascot, an original cartoon take on the drone that forms the "A" in the
// AirLab logo: a rounded body with a camera-lens eye, two rotor arms and A-frame landing legs,
// wearing an AirLab scarf. Drawn with currentColor so it tints with the theme.
// Moods: idle, scan, happy, error, sleep. Tricks: roll (barrel roll), flip, waggle, look.

const ROTOR = (x) => `
  <g transform="translate(${x} 30)">
    <ellipse class="disc" rx="46" ry="5"/>
    <g class="blade-wrap"><path class="blade fill" d="M-46 -1.5 Q-20 -3.5 -4 -2.5 L4 -2.5 Q20 -3.5 46 -1.5 L46 1.5 Q20 3 4 2.5 L-4 2.5 Q-20 3 -46 1.5 Z"/></g>
    <ellipse class="fill" rx="7" ry="4"/>
    <rect class="fill" x="-3" y="2" width="6" height="12" rx="2"/>
  </g>`;

export const MASCOT_SVG = `
<svg class="rotor" viewBox="0 0 260 240" role="img" aria-label="Rotor, the AirLab mascot">
  <ellipse class="shadow" cx="130" cy="228" rx="64" ry="7"/>
  <g class="body-group">
    ${ROTOR(42)}${ROTOR(218)}
    <!-- arms -->
    <path class="stroke" d="M42 44 Q60 46 84 62 M218 44 Q200 46 176 62"/>

    <!-- A-frame legs -->
    <g class="legs">
      <path class="stroke" d="M114 104 L88 206 M146 104 L172 206 M102 160 H158"/>
      <path class="stroke" d="M78 208 H98 M162 208 H182"/>
    </g>

    <!-- body -->
    <rect class="shell" x="76" y="48" width="108" height="62" rx="28"/>
    <circle class="rivet" cx="90" cy="64" r="2"/><circle class="rivet" cx="170" cy="64" r="2"/>
    <circle class="rivet" cx="90" cy="94" r="2"/><circle class="rivet" cx="170" cy="94" r="2"/>
    <path class="antenna stroke-thin" d="M150 48 L160 26"/><circle class="fill antenna-tip" cx="161" cy="23" r="4"/>

    <!-- camera-lens eye -->
    <g class="eye">
      <circle class="lens-ring" cx="130" cy="78" r="22"/>
      <g class="iris"><circle class="fill" cx="130" cy="79" r="11"/><circle class="glint" cx="134" cy="75" r="3.5"/><circle class="glint" cx="126" cy="83" r="1.5"/></g>
    </g>
    <path class="eye-happy stroke" d="M114 82 Q130 62 146 82"/>
    <path class="eye-closed stroke" d="M114 78 Q130 88 146 78"/>
    <path class="brow stroke-thin" d="M110 52 L148 60"/>
    <path class="mouth stroke-thin" d="M122 103 Q130 108 138 103"/>

    <!-- scarf -->
    <path class="fill" d="M100 108 Q130 120 160 108 L160 118 Q130 130 100 118 Z"/>
    <text x="130" y="120" class="scarf-text">AIRLAB</text>
    <g class="scarf-tail"><path class="fill" d="M146 120 l14 22 l-9 4 l-12 -22 z"/><path class="fill" d="M153 123 l18 14 l-6 6 l-16 -14 z"/></g>

    <path class="beam" d="M118 96 L80 240 H180 L142 96 Z"/>
    <g class="zzz"><text x="190" y="90">z</text><text x="204" y="74">z</text><text x="220" y="56">Z</text></g>
    <g class="steam"><path class="stroke-thin" d="M118 44 q-6 -8 0 -14 q6 -6 0 -14"/><path class="stroke-thin" d="M142 44 q6 -8 0 -14 q-6 -6 0 -14"/></g>
  </g>
</svg>`;

const TRICKS = ['waggle', 'look', 'look', 'flip'];

export function mountMascot(el, { idleTricks = true } = {}) {
  el.innerHTML = MASCOT_SVG;
  const svg = el.querySelector('svg');
  let moodTimer, trickTimer;

  function trick(name, ms = 1200) {
    if (svg.classList.contains('trick')) return;
    svg.classList.add('trick', name);
    setTimeout(() => svg.classList.remove('trick', name), ms);
  }

  svg.addEventListener('click', () => trick('roll', 1000));
  if (idleTricks) {
    trickTimer = setInterval(() => {
      if ((svg.dataset.mood || 'idle') === 'idle' && Math.random() < 0.5 && document.visibilityState === 'visible') {
        trick(TRICKS[Math.floor(Math.random() * TRICKS.length)], 1600);
      }
    }, 9000);
  }

  return {
    el: svg,
    trick,
    set(mood, holdMs) {
      svg.dataset.mood = mood;
      clearTimeout(moodTimer);
      if (mood === 'happy') trick('flip', 1100);
      if (holdMs) moodTimer = setTimeout(() => { svg.dataset.mood = 'idle'; }, holdMs);
    },
    destroy() { clearInterval(trickTimer); },
  };
}
