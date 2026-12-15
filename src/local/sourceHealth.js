/**
 * Source health inside the app: the Local panel's Sources tab.
 *
 * William's hardening directive (Dec 15, 2026): "find where things can
 * fail and create fail safes before they happen." The OSM Places failure
 * that prompted it sat invisible for a whole session because no surface
 * listed the state of every feed in one place — each layer's row in the
 * Data Layers panel knew its own state, but nobody could see them all
 * at a glance. This tab is that surface. It renders the SAME snapshots
 * the voice/HUD provenance uses (src/data/layerSnapshot.js over the
 * manager's getAll() rows), so what the operator sees here is what the
 * assistant would report — one envelope, no second opinion.
 *
 * One state is added at this surface only: NO DATA YET — a layer that
 * is on, has received nothing, and has reported no error. That is the
 * exact shape OSM Places wore ("OpenStreetMap · never"), and the shared
 * classifier calls it nominal because nothing has technically failed.
 * Here it is flagged, in words, because "on but silent" is precisely
 * what an operator scanning for trouble needs to see.
 */
import { layerSnapshots } from '../data/layerSnapshot.js';
import { escapeHtml } from './format.js';

/** Display states for this tab, worst first (sort rank). */
const DISPLAY_ORDER = Object.freeze({
  unavailable: 0,
  degraded: 1,
  stale: 2,
  partial: 3,
  fallback: 4,
  loading: 5,
  nodata: 6,
  nominal: 7,
  off: 8,
});

const DISPLAY_LABEL = Object.freeze({
  unavailable: 'FAILED',
  degraded: 'DEGRADED',
  stale: 'STALE',
  partial: 'PARTIAL',
  fallback: 'FALLBACK',
  loading: 'LOADING',
  nodata: 'NO DATA YET',
  nominal: 'OK',
  off: 'OFF',
});

const DISPLAY_TONE = Object.freeze({
  unavailable: 'bad',
  degraded: 'bad',
  stale: 'warn',
  partial: 'warn',
  fallback: 'warn',
  loading: 'info',
  nodata: 'warn',
  nominal: 'ok',
  off: 'muted',
});

/**
 * The state this tab shows for one snapshot: the shared feed state,
 * with the on-but-silent shape called out as NO DATA YET.
 * @param {{enabled: boolean, feedState: string, lastUpdate: number|null, count: number}} snapshot
 */
export function sourceDisplayState(snapshot) {
  if (!snapshot?.enabled) return 'off';
  const feed = snapshot.feedState || 'nominal';
  if (feed !== 'nominal') return feed;
  if (!snapshot.lastUpdate && !snapshot.count) return 'nodata';
  return 'nominal';
}

/** Snapshots sorted worst-first, then by name — trouble at the top. */
export function sortSourceSnapshots(snapshots) {
  return [...(snapshots || [])].sort((a, b) => {
    const rank =
      (DISPLAY_ORDER[sourceDisplayState(a)] ?? 9) -
      (DISPLAY_ORDER[sourceDisplayState(b)] ?? 9);
    if (rank !== 0) return rank;
    return String(a?.name || '').localeCompare(String(b?.name || ''));
  });
}

/** Headline counts: how many sources need a look, and why. */
export function sourceHealthSummary(snapshots) {
  const counts = { attention: 0, ok: 0, off: 0, total: 0 };
  for (const snapshot of snapshots || []) {
    counts.total += 1;
    const state = sourceDisplayState(snapshot);
    if (state === 'off') counts.off += 1;
    else if (state === 'nominal' || state === 'loading') counts.ok += 1;
    else counts.attention += 1;
  }
  return counts;
}

function snapshotRow(snapshot) {
  const state = sourceDisplayState(snapshot);
  const label = DISPLAY_LABEL[state] || state.toUpperCase();
  const tone = DISPLAY_TONE[state] || 'muted';
  const age = snapshot.lastUpdate
    ? `last success ${snapshot.ageLabel || ''}`.trim()
    : 'never loaded';
  const meta = [
    snapshot.source || '',
    snapshot.enabled ? age : 'off',
    snapshot.enabled && snapshot.count ? `${snapshot.count} shown` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return `<li class="gev-local-item" style="cursor:default">
    <span class="gev-local-row"><span class="gev-local-badge" data-tone="${tone}">${label}</span><strong>${escapeHtml(snapshot.name || snapshot.id || 'Layer')}</strong></span>
    ${meta ? `<span>${escapeHtml(meta)}</span>` : ''}
    ${snapshot.error ? `<small role="alert">${escapeHtml(snapshot.error)}</small>` : ''}
    ${state === 'nodata' ? '<small>On, but nothing has arrived and no error was reported. If this source should be live, its pipeline is the place to look.</small>' : ''}
  </li>`;
}

/** The whole tab body for a snapshot list (pure — tests pin this). */
export function sourceHealthHtml(snapshots, { now = Date.now() } = {}) {
  const sorted = sortSourceSnapshots(snapshots);
  const summary = sourceHealthSummary(sorted);
  const asOf = new Date(now).toLocaleTimeString('en-US');
  const headline =
    summary.attention > 0
      ? `${summary.attention} of ${summary.total} sources need a look — the worst are at the top.`
      : `All ${summary.ok} running sources report healthy. ${summary.off} off.`;
  if (!sorted.length) {
    return '<div class="gev-local-empty" role="status">No layers are registered with the data manager.</div>';
  }
  return `
    <p class="gev-local-note" role="status">${escapeHtml(headline)} As of ${escapeHtml(asOf)} — reopen or refresh the tab for a fresh reading.</p>
    <p><button type="button" class="gev-local-btn" data-act="sources-refresh">Refresh</button></p>
    <ul class="gev-local-list">${sorted.map(snapshotRow).join('')}</ul>`;
}

/**
 * The Sources tab renderer (shell RENDERERS signature plus options).
 * @param {HTMLElement} body
 * @param {number} _token
 * @param {{layers?: object[], isCurrent?: () => boolean, onRefresh?: () => void}} [options]
 */
export function renderSourcesTab(body, _token, options = {}) {
  const { layers = [], onRefresh } = options;
  const snapshots = layerSnapshots(layers, { now: Date.now() });
  // i18n-ignore: the Local panel is English-only county content.
  body.innerHTML = sourceHealthHtml(snapshots);
  body.onclick = (event) => {
    if (event.target.closest?.('[data-act="sources-refresh"]')) onRefresh?.();
  };
}
