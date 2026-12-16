/**
 * Property File inside the app: the Local panel's Property tab.
 *
 * PR #99 shipped the standalone /property page on the sidecar's parcel
 * store (95,290 Cape May County parcels). This tab is the same report
 * without leaving Cape Dispatch: search by street address, PAMS PIN or
 * block/lot (the store's search already accepted all three), open the
 * report in the panel, and — while this tab is active — click a parcel
 * on the map to open its report. The store carries parcel CENTROIDS, not
 * boundaries, so a click resolves through /api/property/at to the
 * nearest centroid within 250 m and the tab says the distance; a click
 * with no parcel that close (the bay, a beach, off-county) is an honest
 * miss, never a guess. The printable page and its ?pin= deep links are
 * untouched; the tab links out to them for printing.
 */
import { escapeHtml } from './format.js';
import { isSurfacePick, pickGroundPosition } from '../data/scenePick.js';

const money = (v) =>
  v == null ? '—' : '$' + Number(v).toLocaleString('en-US');
const num = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US'));

/** GET the sidecar search through the app proxy. Throws on HTTP errors. */
export async function searchPropertyReports(q, fetchImpl = fetch) {
  const res = await fetchImpl(
    '/api/property/search?q=' + encodeURIComponent(q || ''),
  );
  if (!res.ok) throw new Error('property search failed (' + res.status + ')');
  return res.json();
}

/** GET one parcel's full report model. Throws on HTTP errors (404 incl.). */
export async function fetchPropertyReport(pin, fetchImpl = fetch) {
  const res = await fetchImpl(
    '/api/property/report?pin=' + encodeURIComponent(pin || ''),
  );
  if (!res.ok) throw new Error('property report failed (' + res.status + ')');
  return res.json();
}

/** GET the nearest parcel centroid to a map point. Throws on HTTP errors. */
export async function fetchParcelAtPoint(lat, lon, fetchImpl = fetch) {
  const res = await fetchImpl(
    '/api/property/at?lat=' +
      encodeURIComponent(lat) +
      '&lon=' +
      encodeURIComponent(lon),
  );
  if (!res.ok) throw new Error('parcel lookup failed (' + res.status + ')');
  return res.json();
}

function fieldRows(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj)
    .map(([k, v]) => {
      const val =
        v && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '—');
      return `<div><dt>${escapeHtml(k.replace(/_/g, ' '))}</dt><dd>${escapeHtml(val)}</dd></div>`;
    })
    .join('');
}

function card(title, innerHtml) {
  if (!innerHtml) return '';
  return `<section class="gev-local-card"><h3>${escapeHtml(title)}</h3>${innerHtml}</section>`;
}

/**
 * The report model → panel HTML. Same content as the standalone page
 * (headline facts, sale, assessment, building, land, flood, ownership,
 * history, gaps, registry), rendered with the panel's own card styles.
 */
export function propertyReportHtml(d) {
  if (!d || typeof d !== 'object') return '';
  const h = d.headline || {};
  const glance = [
    [
      'Last sale',
      h.last_sale_price != null
        ? money(h.last_sale_price) +
          (h.last_sale_date ? ' · ' + h.last_sale_date : '')
        : '—',
    ],
    ['Assessed value', money(h.assessed_value)],
    [
      'Annual tax',
      h.annual_tax != null
        ? money(h.annual_tax) + (h.tax_note ? ' — ' + h.tax_note : '')
        : '—',
    ],
    [
      'Living area',
      h.living_area_sqft != null ? num(h.living_area_sqft) + ' sq ft' : '—',
    ],
    ['Lot', h.lot_acres != null ? h.lot_acres + ' acres' : '—'],
    ['Flood zone', h.flood_zone || '—'],
    [
      'Ground elevation',
      h.ground_elevation_ft != null ? h.ground_elevation_ft + ' ft' : '—',
    ],
  ]
    .map(
      ([k, v]) =>
        `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`,
    )
    .join('');
  const history =
    Array.isArray(d.event_history) && d.event_history.length
      ? '<ul>' +
        d.event_history
          .map(
            (e) =>
              `<li>${escapeHtml(e.date || '')} — ${escapeHtml(e.event || '')}${e.detail ? ' · ' + escapeHtml(e.detail) : ''}</li>`,
          )
          .join('') +
        '</ul>'
      : '';
  const gaps =
    Array.isArray(d.data_gaps) && d.data_gaps.length
      ? card(
          'Still needed',
          '<ul>' +
            d.data_gaps.map((g) => `<li>${escapeHtml(g)}</li>`).join('') +
            '</ul>',
        )
      : '';
  const sources =
    Array.isArray(d.sources) && d.sources.length
      ? `<p class="gev-local-note">${d.sources
          .map((s) => escapeHtml(s.name || ''))
          .filter(Boolean)
          .join(' · ')}</p>`
      : '';
  return `
    <p class="gev-local-meta"><span>${escapeHtml(d.town || '')}</span><span>Block ${escapeHtml(d.block ?? '—')} · Lot ${escapeHtml(d.lot ?? '—')}</span><span>PIN ${escapeHtml(d.pin || '')}</span>${d.property_class ? `<span class="gev-local-badge" data-tone="info">Class ${escapeHtml(d.property_class)}</span>` : ''}</p>
    <div class="gev-local-cards">
      ${card('At a glance', `<dl class="gev-local-fields">${glance}</dl>`)}
      ${card('Last sale', `<dl class="gev-local-fields">${fieldRows(d.last_sale)}</dl>`)}
      ${card('Assessment & tax', `<dl class="gev-local-fields">${fieldRows(d.assessment)}</dl>`)}
      ${card('Building', `<dl class="gev-local-fields">${fieldRows(d.building)}</dl>`)}
      ${card('The land', `<dl class="gev-local-fields">${fieldRows(d.land)}</dl>`)}
      ${card('Flood & elevation', `<dl class="gev-local-fields">${fieldRows(d.flood_and_elevation)}</dl>`)}
      ${card('Ownership & records', `<dl class="gev-local-fields">${fieldRows(d.ownership)}</dl>`)}
      ${card('Event history', history)}
    </div>
    ${gaps}
    ${card('Registry check', `<dl class="gev-local-fields">${fieldRows(d.registry_check)}</dl>`)}
    ${sources}
    <p class="gev-local-note">Planning-grade compilation from public records — not a survey, appraisal, title search or legal opinion. Owner name is not in any free public feed for these parcels. <a href="/property?pin=${encodeURIComponent(d.pin || '')}" target="_blank" rel="noopener">Open the printable report</a></p>`;
}

/** Search outcome → results list HTML (or the honest empty state). */
export function propertySearchResultsHtml(data, query) {
  if (!data || data.ok === false) {
    return `<div class="gev-local-empty" role="status">${escapeHtml(data?.note || 'The property store is not available on this server.')}</div>`;
  }
  const results = Array.isArray(data.results) ? data.results : [];
  if (!results.length) {
    return `<div class="gev-local-empty" role="status">No parcel matches “${escapeHtml(query || '')}”. Try a street name, a house number, or the PAMS PIN.</div>`;
  }
  return (
    '<ul class="gev-local-list">' +
    results
      .map(
        (r) =>
          `<li><button type="button" class="gev-local-item" data-act="property-open" data-pin="${escapeHtml(r.pin || '')}"${Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon)) ? ` data-lat="${escapeHtml(r.lat)}" data-lon="${escapeHtml(r.lon)}"` : ''}><strong>${escapeHtml(r.address || r.pin || '')}</strong><span>${escapeHtml(r.town || '')}${r.prop_class ? ' · Class ' + escapeHtml(r.prop_class) : ''}</span><small>${escapeHtml(r.pin || '')}</small></button></li>`,
      )
      .join('') +
    '</ul>'
  );
}

/** Click-lookup outcome → the notice shown at the top of the tab. */
export function propertyPickNoticeHtml(at) {
  if (!at || at.ok === false) {
    return `<div class="gev-local-empty gev-local-error" role="alert">That click could not be checked against the parcel store.</div>`;
  }
  if (!at.found) {
    return `<div class="gev-local-empty" role="status">No parcel within ${escapeHtml(at.radius_m ?? 250)} m of that click. Parcels cover Cape May County land — open water, beaches and out-of-county clicks find nothing.</div>`;
  }
  return `<p class="gev-local-note" role="status">Nearest parcel to your click: ${escapeHtml(at.parcel?.address || '')} (${escapeHtml(at.parcel?.town || '')}), centroid ${escapeHtml(at.distance_m ?? '—')} m away. The store carries centroids, not boundaries — close in, not a survey.</p>`;
}

/**
 * The click-to-report decision, pure: a click becomes a parcel lookup
 * only while the pick is armed, the pick is bare surface (an entity
 * click belongs to the details panel), and the point is a real position.
 */
export function propertyPickTarget({ armed, surface, lat, lon } = {}) {
  if (!armed || !surface) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

// --- Tab state -----------------------------------------------------------
let pickArmed = true;
let queuedPin = null;
let queuedNoticeHtml = '';

export function propertyPickIsArmed() {
  return pickArmed;
}
export function setPropertyPickArmed(on) {
  pickArmed = Boolean(on);
}
/** Queue a report for the next tab render (the map-pick entry point). */
export function queuePropertyReport(pin) {
  queuedPin = pin || null;
}
export function queuePropertyNotice(html) {
  queuedNoticeHtml = html || '';
}

/**
 * Where a chosen parcel sits, from a search stub (lat/lon) or a report
 * model (centroid) — pure, so the fly-to decision is testable without a
 * globe. Null when the source carries no real position.
 */
export function propertyFocusTarget(source) {
  const lat = Number(source?.centroid?.lat ?? source?.lat);
  const lon = Number(source?.centroid?.lon ?? source?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon, label: source?.address || source?.pin || '' };
}

let focusHandler = null;
/** The map side (installPropertyMapPick) registers the pin + camera here. */
export function setPropertyFocusHandler(fn) {
  focusHandler = typeof fn === 'function' ? fn : null;
}
/**
 * Ask the map to pin a chosen parcel — and fly to it unless told otherwise
 * (a map click is already there, so it pins without flying). Returns the
 * target, or null when there is no position or no map registered.
 */
export function focusPropertyParcel(source, { fly = true } = {}) {
  const target = propertyFocusTarget(source);
  if (!target || !focusHandler) return null;
  focusHandler(target, { fly });
  return target;
}

let renderSeq = 0;

/**
 * The Property tab renderer (shell RENDERERS signature: (body, token),
 * plus an isCurrent guard supplied by the shell so stale async loads
 * never paint over a newer tab).
 */
export function renderPropertyTab(body, _token, isCurrent = () => true) {
  const seq = ++renderSeq;
  const pin = queuedPin;
  queuedPin = null;
  const notice = queuedNoticeHtml;
  queuedNoticeHtml = '';
  // i18n-ignore: the Local panel is English-only county content.
  body.innerHTML = `
    <form class="gev-local-form" data-form="property-search">
      <label class="gev-local-label" for="gev-property-q">Street address, PAMS PIN, or block / lot</label>
      <input id="gev-property-q" name="q" type="search" autocomplete="off" placeholder="4 Moore Rd" />
      <button type="submit" class="gev-local-btn">Search</button>
    </form>
    <p class="gev-local-note">Every Cape May County parcel in the county store (95,290). Or click a property on the map while this tab is open — the nearest parcel's report opens here.</p>
    <p><button type="button" class="gev-local-btn${pickArmed ? ' is-active' : ''}" data-act="property-pick" aria-pressed="${pickArmed}">${pickArmed ? 'Map clicks: ON — click a parcel' : 'Map clicks: OFF'}</button></p>
    <div data-region="property-notice">${notice}</div>
    <div data-region="property-results"></div>
    <div data-region="property-report">${pin ? '<div class="gev-local-empty" role="status">Loading the report…</div>' : ''}</div>`;
  const resultsEl = body.querySelector('[data-region="property-results"]');
  const reportEl = body.querySelector('[data-region="property-report"]');
  const noticeEl = body.querySelector('[data-region="property-notice"]');
  const alive = () => seq === renderSeq && isCurrent() && body.isConnected;

  const openReport = async (nextPin) => {
    reportEl.innerHTML =
      // i18n-ignore: the Local panel is English-only county content.
      '<div class="gev-local-empty" role="status">Loading the report…</div>';
    try {
      const report = await fetchPropertyReport(nextPin);
      if (!alive()) return;
      reportEl.innerHTML =
        `<h3 class="gev-local-section-head">${escapeHtml(report.address || nextPin)}</h3>` +
        propertyReportHtml(report);
    } catch {
      if (!alive()) return;
      reportEl.innerHTML =
        // i18n-ignore: the Local panel is English-only county content.
        '<div class="gev-local-empty gev-local-error" role="alert">That report could not be loaded. The parcel store may be unavailable on this server.</div>';
    }
  };

  const runSearch = async (q) => {
    resultsEl.innerHTML =
      // i18n-ignore: the Local panel is English-only county content.
      '<div class="gev-local-empty" role="status">Searching the parcel store…</div>';
    try {
      const data = await searchPropertyReports(q);
      if (!alive()) return;
      resultsEl.innerHTML = propertySearchResultsHtml(data, q);
    } catch {
      if (!alive()) return;
      resultsEl.innerHTML =
        // i18n-ignore: the Local panel is English-only county content.
        '<div class="gev-local-empty gev-local-error" role="alert">Search could not reach the parcel store.</div>';
    }
  };

  const form = body.querySelector('[data-form="property-search"]');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const q = new FormData(form).get('q')?.toString().trim() || '';
    if (!q) return;
    await runSearch(q);
  });

  // Type-ahead: the same search, debounced, as the address is typed — the
  // store answers partial streets and full postal addresses alike.
  const qInput = body.querySelector('#gev-property-q');
  let typeTimer = 0;
  qInput?.addEventListener('input', () => {
    window.clearTimeout(typeTimer);
    const q = qInput.value.trim();
    if (q.length < 3) return;
    typeTimer = window.setTimeout(() => void runSearch(q), 200);
  });

  body.onclick = (event) => {
    const openBtn = event.target.closest?.('[data-act="property-open"]');
    if (openBtn?.dataset.pin) {
      // Selecting a suggestion pins it on the map and flies there, the
      // report opening alongside — the Google-Places shape, served from
      // the county's own parcel index (no outside geocoder involved).
      focusPropertyParcel({
        lat: Number(openBtn.dataset.lat),
        lon: Number(openBtn.dataset.lon),
        address: openBtn.querySelector('strong')?.textContent || '',
      });
      void openReport(openBtn.dataset.pin);
      return;
    }
    const pickBtn = event.target.closest?.('[data-act="property-pick"]');
    if (pickBtn) {
      setPropertyPickArmed(!pickArmed);
      pickBtn.classList.toggle('is-active', pickArmed);
      pickBtn.setAttribute('aria-pressed', String(pickArmed));
      // i18n-ignore: the Local panel is English-only county content.
      pickBtn.textContent = pickArmed
        ? 'Map clicks: ON — click a parcel'
        : 'Map clicks: OFF';
    }
  };

  if (pin) void openReport(pin);
  return { noticeEl, resultsEl, reportEl };
}

/**
 * The map pick: while the Property tab is active and armed, a bare-ground
 * click resolves the nearest parcel and opens its report in the tab.
 * Entity clicks are left to the details panel untouched.
 */
export function installPropertyMapPick({ viewer, isActive, openPanel } = {}) {
  if (!viewer?.scene || !viewer.canvas) return () => {};
  const Cesium = globalThis.Cesium;
  if (!Cesium?.ScreenSpaceEventHandler) return () => {};

  // The search-select focus: one reusable pin entity + a camera flight.
  // Registered for the tab's lifetime; selecting a suggestion flies,
  // a map click only pins (the camera is already where the user clicked).
  let pinEntity = null;
  const showPin = ({ lat, lon, label }) => {
    const position = Cesium.Cartesian3.fromDegrees(lon, lat);
    if (!pinEntity) {
      pinEntity = viewer.entities.add({
        position,
        point: {
          pixelSize: 14,
          color: Cesium.Color.fromCssColorString('#22d3ee'),
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: label || '',
          font: '13px sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -22),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    } else {
      pinEntity.position = new Cesium.ConstantProperty(position);
      if (pinEntity.label) {
        pinEntity.label.text = new Cesium.ConstantProperty(label || '');
      }
    }
    pinEntity.show = true;
  };
  setPropertyFocusHandler((target, { fly } = {}) => {
    showPin(target);
    if (fly) {
      viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(target.lon, target.lat, 900),
        orientation: {
          heading: 0,
          pitch: Cesium.Math.toRadians(-60),
          roll: 0,
        },
        duration: 1.6,
      });
    }
  });

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.canvas);
  handler.setInputAction((click) => {
    if (!isActive?.()) return;
    const picked = viewer.scene.pick(click.position);
    const surface = isSurfacePick(picked);
    const ground = surface ? pickGroundPosition(viewer, click.position) : null;
    const target = propertyPickTarget({
      armed: propertyPickIsArmed(),
      surface,
      lat: ground?.lat,
      lon: ground?.lon,
    });
    if (!target) return;
    void (async () => {
      try {
        const at = await fetchParcelAtPoint(target.lat, target.lon);
        if (at?.found && at.parcel?.centroid) {
          showPin({
            lat: at.parcel.centroid.lat,
            lon: at.parcel.centroid.lon,
            label: at.parcel.address || '',
          });
        }
        if (at?.found && at.parcel?.pin) queuePropertyReport(at.parcel.pin);
        queuePropertyNotice(propertyPickNoticeHtml(at));
      } catch {
        queuePropertyNotice(propertyPickNoticeHtml(null));
      }
      openPanel?.();
    })();
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  return () => {
    try {
      handler.destroy();
    } catch {
      /* already gone */
    }
  };
}
