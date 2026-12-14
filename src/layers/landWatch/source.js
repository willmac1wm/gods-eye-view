/**
 * Bundled LandWatch overlays: the PNGs are committed build products
 * (tools/landwatch/render_overlays.py), so the snapshot is static and
 * resolved from the module URL, following the bundled-cable source
 * pattern — importing this module never needs a network request.
 */
import { LANDWATCH_RECTANGLE } from './model.js';

const CHARACTER_IMAGE = new URL(
  './assets/land-character-2025.png',
  import.meta.url,
).href;
const CHANGE_IMAGE = new URL(
  './assets/land-change-2017-2025.png',
  import.meta.url,
).href;

function createBundledLandWatchSource(imageUrl) {
  return {
    async getSnapshot() {
      return { imageUrl, rectangle: [...LANDWATCH_RECTANGLE] };
    },
  };
}

export function createLandCharacterSource() {
  return createBundledLandWatchSource(CHARACTER_IMAGE);
}

export function createLandChangeSource() {
  return createBundledLandWatchSource(CHANGE_IMAGE);
}
