import {
  createLandChangeLayer,
  createLandCharacterLayer,
} from '../../layers/landWatch/index.js';

/** Land Character 2025 over one explicitly supplied bundled source. */
export function createApplicationLandCharacter(options) {
  return createLandCharacterLayer(options);
}

/** Land Change 2017–2025 over one explicitly supplied bundled source. */
export function createApplicationLandChange(options) {
  return createLandChangeLayer(options);
}
