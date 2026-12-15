import { normalizeSnapshotBundle, selectLatestWeek } from './records.js';
import snapshotsData from './snapshots.json' with { type: 'json' };

/**
 * Bundled-snapshot source: there is no network call. USNI News sits
 * behind Cloudflare bot protection (the feed and the articles return
 * HTTP 403 to automated clients from every host tried), and the project
 * does not evade bot protection — no user-agent rotation, no challenge
 * solving, no scraping a republisher. Instead the weekly reader reads
 * the newest Fleet and Marine Tracker article at a human pace and the
 * extracted facts ship in snapshots.json (see this folder's README.md
 * for the refresh step).
 *
 * The source validates the bundle on every snapshot request and hands
 * the layer every week plus the latest one. `data` is injectable for
 * tests; production uses the bundled file.
 *
 * Attribution (baked into the layer panel): "Source: USNI News Fleet
 * and Marine Tracker", with the caveat that regions are approximate.
 */
export function createFleetTrackerSource({ data = snapshotsData } = {}) {
  return {
    label: 'USNI News', // i18n-ignore: data provider name
    async getSnapshot({ signal } = {}) {
      signal?.throwIfAborted();
      const weeks = normalizeSnapshotBundle(data);
      const latest = selectLatestWeek(weeks);
      if (!latest) throw new Error('Malformed fleet tracker snapshot bundle');
      return {
        weeks,
        latest,
        articleDate: latest.articleDate,
        articleUrl: latest.articleUrl,
        caveat: latest.caveat,
        fetchedAt: Date.now(),
        stale: false,
      };
    },
  };
}
