import * as Cesium from 'cesium';
import { createFleetTrackerLayer } from '../../layers/fleetTracker/index.js';
import * as picking from '../../data/pickRegistry.js';
import { isPointerFree } from '../../data/inputOwnership.js';
import { hitTestWorldOverlay } from '../../overlays/worldOverlay.js';
import { t } from '../../i18n/index.js';
import { overlayHost } from './overlayHost.js';

/** Wire the USNI fleet tracker to the application overlay host and pick registry. */
export function createApplicationFleetTracker(options) {
  return createFleetTrackerLayer({
    overlayHost: { ...overlayHost, hitTest: hitTestWorldOverlay },
    picking,
    pointer: { isPointerFree },
    screenSpaceEventHandlerFactory: (viewer) =>
      new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas),
    translate: t,
    ...options,
  });
}
