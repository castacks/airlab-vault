// "Rotor": AirLab's kiosk mascot, an original retro-cartoon character built on the AirLab logo,
// a lab flask hanging under a single long rotor, wearing an AirLab scarf. Drawn with
// currentColor so it tints with the theme.
// Moods: idle, scan, happy, error, sleep. Tricks: roll (barrel roll), wave, look, flip.

export const MASCOT_SVG = `
<svg class="rotor" viewBox="0 0 240 250" role="img" aria-label="Rotor, the AirLab mascot">
  <defs>
    <clipPath id="flask-clip">
      <path d="M106 92 L106 104 L62 176 Q54 192 74 194 L166 194 Q186 192 178 176 L134 104 L134 92 Z"/>
    </clipPath>
  </defs>
  <ellipse class="shadow" cx="120" cy="236" rx="62" ry="7"/>
  <g class="body-group">
    <!-- rotor: a blade seen edge-on, plus the blur disc it sweeps -->
    <ellipse class="disc" cx="120" cy="26" rx="104" ry="7"/>
    <g class="blade-wrap" transform="translate(120 26)">
      <path class="blade fill" d="M-104 -1.5 Q-60 -4 -12 -3 L12 -3 Q60 -4 104 -1.5 L104 1.5 Q60 3 12 3 L-12 3 Q-60 3 -104 1.5 Z"/>
    </g>
    <ellipse class="fill" cx="120" cy="24" rx="12" ry="6"/>
    <rect class="fill" x="116" y="28" width="8" height="12" rx="2"/>
    <rect class="fill" x="78" y="40" width="84" height="7" rx="3"/>
    <circle class="rivet" cx="86" cy="43.5" r="1.6"/><circle class="rivet" cx="154" cy="43.5" r="1.6"/>

    <!-- arms (behind the flask) -->
    <g class="arm arm-l"><path class="stroke" d="M80 150 Q56 152 52 176"/><circle class="fill" cx="52" cy="180" r="7"/></g>
    <g class="arm arm-r"><path class="stroke" d="M160 150 Q184 146 192 124"/><circle class="fill" cx="193" cy="119" r="7"/></g>

    <!-- flask -->
    <g clip-path="url(#flask-clip)">
      <rect class="glass" x="40" y="88" width="160" height="110"/>
      <g class="liquid">
        <path class="liquid-fill" d="M20 160 Q40 152 60 160 T100 160 T140 160 T180 160 T220 160 T260 160 V200 H20 Z"/>
      </g>
      <g class="swirls">
        <path class="swirl" d="M84 178 a7 7 0 1 1 7 7 a4 4 0 1 1 -3 -5"/>
        <path class="swirl" d="M140 180 a6 6 0 1 0 -6 6 a3.5 3.5 0 1 0 3 -4"/>
        <path class="swirl" d="M114 186 a5 5 0 1 1 5 5"/>
      </g>
      <g class="bubbles">
        <circle cx="96" cy="190" r="3"/><circle cx="128" cy="192" r="2.4"/><circle cx="150" cy="188" r="2"/>
      </g>
    </g>
    <path class="flask stroke" d="M106 47 L106 104 L62 176 Q54 192 74 194 L166 194 Q186 192 178 176 L134 104 L134 47"/>
    <path class="shine" d="M100 116 L76 158"/>

    <!-- scarf -->
    <path class="fill" d="M98 86 Q120 96 142 86 L143 98 Q120 108 97 98 Z"/>
    <text x="120" y="98" class="scarf-text">AIRLAB</text>
    <g class="scarf-tail"><path class="fill" d="M132 98 l12 22 l-9 3 l-10 -21 z"/><path class="fill" d="M139 101 l16 15 l-6 6 l-14 -15 z"/></g>

    <!-- face -->
    <g class="face">
      <path class="brow brow-l stroke-thin" d="M92 116 L108 120"/>
      <path class="brow brow-r stroke-thin" d="M148 116 L132 120"/>
      <g class="eye-l"><ellipse class="eye" cx="102" cy="132" rx="10" ry="12"/></g>
      <g class="eye-r"><ellipse class="eye" cx="138" cy="132" rx="10" ry="12"/></g>
      <g class="pupils">
        <circle class="fill" cx="104" cy="134" r="5"/><circle class="fill" cx="140" cy="134" r="5"/>
        <circle class="glint" cx="106" cy="131" r="1.6"/><circle class="glint" cx="142" cy="131" r="1.6"/>
      </g>
      <path class="closed stroke-thin" d="M92 134 Q102 141 112 134 M128 134 Q138 141 148 134"/>
      <path class="mouth mouth-happy stroke-thin" d="M104 152 Q120 166 136 152"/>
      <path class="mouth mouth-grin" d="M102 150 Q120 174 138 150 Z"/>
      <path class="mouth mouth-flat stroke-thin" d="M108 156 Q120 152 132 156"/>
      <ellipse class="mouth mouth-oh" cx="120" cy="156" rx="5" ry="6"/>
      <circle class="cheek" cx="88" cy="150" r="5"/><circle class="cheek" cx="152" cy="150" r="5"/>
    </g>

    <!-- searchlight + sleep -->
    <path class="beam" d="M108 194 L64 250 H176 L132 194 Z"/>
    <g class="zzz"><text x="160" y="80">z</text><text x="174" y="66">z</text><text x="190" y="50">Z</text></g>
    <g class="steam"><path class="stroke-thin" d="M112 80 q-6 -8 0 -14 q6 -6 0 -14"/><path class="stroke-thin" d="M128 80 q6 -8 0 -14 q-6 -6 0 -14"/></g>
  </g>
</svg>`;

const TRICKS = ['wave', 'look', 'look', 'flip'];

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
