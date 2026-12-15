import { createFleetTrackerLayer } from '../../layers/fleetTracker/index.js';
import { overlayHost } from './overlayHost.js';
/** Wire the USNI fleet tracker to the application overlay host. */
export function createApplicationFleetTracker(options) {
  return createFleetTrackerLayer({ overlayHost, ...options });
}
