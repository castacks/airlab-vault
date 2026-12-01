// "Rotor": AirLab's original kiosk mascot, a retro cartoon quadrotor wearing an
// AirLab cap and scarf. Drawn in the phosphor palette via currentColor so the
// whole thing tints with the theme. Moods: idle, scan, happy, error, sleep.

const PROP = (x) => `
  <g transform="translate(${x} 34)">
    <g class="prop"><ellipse class="blade" rx="30" ry="5"/></g>
    <circle r="4" class="fill"/>
  </g>`;

export const MASCOT_SVG = `
<svg class="rotor" viewBox="0 0 240 220" role="img" aria-label="Rotor, the AirLab drone">
  <g class="body-group">
    <!-- arms + props -->
    <path class="stroke" d="M120 95 L40 40 M120 95 L200 40" />
    <path class="stroke" d="M40 40 v-6 M200 40 v-6" />
    ${PROP(40)}${PROP(200)}

    <!-- body -->
    <rect class="shell" x="62" y="70" width="116" height="84" rx="38"/>
    <!-- cap -->
    <path class="fill" d="M78 82 Q120 40 162 82 Z"/>
    <path class="fill" d="M150 80 h34 q6 0 4 5 l-2 3 h-36 z"/>
    <text x="120" y="76" class="cap-text">AIR</text>

    <!-- face -->
    <g class="face">
      <g class="eyes">
        <ellipse class="eye fill" cx="100" cy="108" rx="7" ry="9"/>
        <ellipse class="eye fill" cx="140" cy="108" rx="7" ry="9"/>
      </g>
      <path class="mouth mouth-happy stroke" d="M102 128 Q120 144 138 128"/>
      <path class="mouth mouth-flat stroke" d="M106 132 H134"/>
      <path class="mouth mouth-oh stroke" d="M114 132 a6 6 0 1 0 12 0 a6 6 0 1 0 -12 0"/>
      <g class="zzz"><text x="170" y="70">z</text><text x="184" y="56">z</text><text x="198" y="42">Z</text></g>
    </g>

    <!-- scarf -->
    <path class="fill" d="M70 146 Q120 166 170 146 L170 158 Q120 176 70 158 Z"/>
    <path class="fill scarf-tail" d="M150 160 l14 30 l-12 2 l-12 -28 z"/>

    <!-- skids -->
    <path class="stroke" d="M90 156 L82 184 M150 156 L158 184 M70 184 H104 M136 184 H170"/>

    <!-- camera / searchlight -->
    <circle class="shell" cx="120" cy="164" r="7"/>
    <path class="beam" d="M113 170 L70 220 H170 L127 170 Z"/>
  </g>
</svg>`;

export function mountMascot(el) {
  el.innerHTML = MASCOT_SVG;
  const svg = el.querySelector('svg');
  let timer;
  return {
    set(mood, holdMs) {
      svg.dataset.mood = mood;
      clearTimeout(timer);
      if (holdMs) timer = setTimeout(() => { svg.dataset.mood = 'idle'; }, holdMs);
    },
  };
}
