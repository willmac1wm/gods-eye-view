/**
 * The Cape May Dispatch lighthouse mark, as an inline SVG with a
 * rotating light beam — William's ask (Dec 16, 2026): "a little
 * animation where the light beams spin like a lighthouse."
 *
 * One beam group rotates around the lamp (two opposed cones, the way
 * a real rotating beacon reads). The animation is pure CSS, lives in
 * LIGHTHOUSE_CSS, and stops dead under prefers-reduced-motion. The
 * mark is decoration beside the wordmark — pages keep a text label,
 * so nothing depends on the SVG for meaning.
 */
export function lighthouseMarkSvg(className = 'lh-mark') {
  return (
    `<svg class="${className}" viewBox="0 0 48 48" aria-hidden="true" focusable="false">` +
    `<rect class="lh-bg" x="0" y="0" width="48" height="48" rx="10" />` +
    `<g class="lh-beams">` +
    `<path d="M25.5 12 L47 6.5 L47 17.5 Z" />` +
    `<path d="M22.5 12 L1 6.5 L1 17.5 Z" />` +
    `</g>` +
    `<path class="lh-tower" d="M20 44 L22.2 20 L25.8 20 L28 44 Z" />` +
    `<path class="lh-stripe" d="M21.1 34.5 L26.9 34.5 L27.4 39.5 L20.6 39.5 Z" />` +
    `<path class="lh-stripe" d="M22 24.5 L26 24.5 L26.4 29 L21.6 29 Z" />` +
    `<rect class="lh-lamp" x="21.4" y="13.4" width="5.2" height="5.4" rx="1" />` +
    `<path class="lh-roof" d="M20.4 13.4 L27.6 13.4 L24 9.2 Z" />` +
    `<rect class="lh-base" x="17.5" y="44" width="13" height="2.2" rx="1" />` +
    `</svg>`
  );
}

export const LIGHTHOUSE_CSS = `
  .lh-mark { flex:none; display:block; }
  .lh-mark .lh-bg { fill:#050d17; }
  .lh-mark .lh-beams { fill:#f5c542; opacity:0.55; transform-origin:24px 12px; transform-box:view-box; animation:lh-spin 14s linear infinite; }
  .lh-mark .lh-tower { fill:#e8edf2; }
  .lh-mark .lh-stripe { fill:#1c2330; }
  .lh-mark .lh-lamp { fill:#f5c542; }
  .lh-mark .lh-roof { fill:#0e7490; }
  .lh-mark .lh-base { fill:#0e7490; }
  @keyframes lh-spin { to { transform:rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .lh-mark .lh-beams { animation:none; } }
`;
