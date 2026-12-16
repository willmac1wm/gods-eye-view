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

/** One field value as readable text — objects flatten to "key: value"
 * lines, never raw JSON (the report model nests: nearest_hotspot, the
 * flood determination, the no-polygon nearest zone). */
function fmtFieldValue(v) {
  if (v == null) return '—';
  if (Array.isArray(v)) {
    if (!v.length) return '—';
    if (v.every((x) => x == null || typeof x !== 'object')) {
      return v.map((x) => escapeHtml(x ?? '—')).join(', ');
    }
    return v.map((x) => fmtFieldValue(x)).join(' · ');
  }
  if (typeof v === 'object') {
    const parts = Object.entries(v)
      .filter(([, x]) => x != null && x !== '')
      .map(
        ([k, x]) =>
          `${escapeHtml(k.replace(/_/g, ' '))}: ${typeof x === 'object' ? fmtFieldValue(x) : escapeHtml(x)}`,
      );
    return parts.length ? parts.join(' · ') : '—';
  }
  return escapeHtml(v);
}

function fieldRows(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj)
    .map(
      ([k, v]) =>
        `<div><dt>${escapeHtml(k.replace(/_/g, ' '))}</dt><dd>${fmtFieldValue(v)}</dd></div>`,
    )
    .join('');
}

function card(title, innerHtml) {
  if (!innerHtml) return '';
  return `<section class="gev-local-card"><h3>${escapeHtml(title)}</h3>${innerHtml}</section>`;
}

/**
 * The report model → panel HTML, consuming the sidecar's actual model
 * (nested headline.last_sale / assessment / lot, sections.*, registry,
 * still_needed) — the same model the standalone /property page renders.
 * An earlier panel renderer read a flat headline shape the API never
 * sent, so the tab showed dashes where the page showed facts; the test
 * fixture now mirrors the API model so the two cannot drift apart
 * silently again.
 */
export function propertyReportHtml(d) {
  if (!d || typeof d !== 'object') return '';
  const h = d.headline || {};
  const s = d.sections || {};
  const ls = h.last_sale || {};
  const flood = s.flood || h.flood || {};
  const elev = s.elevation || h.elevation || {};
  const floodLine =
    flood.status === 'stored' || flood.status === 'live'
      ? 'Zone ' + (flood.zone || '—') + (flood.sfha ? ' · SFHA' : '')
      : flood.status === 'no_polygon'
        ? 'No NFHL polygon at this parcel' +
          (flood.nearest
            ? ' — nearest mapped: Zone ' +
              (flood.nearest.zone || '—') +
              (flood.nearest.distance_m != null
                ? ', ' + num(flood.nearest.distance_m) + ' m away'
                : '')
            : '')
        : flood.label || '—';
  const glance = [
    [
      'Last sale',
      ls.price != null
        ? money(ls.price) +
          (ls.date ? ' · ' + ls.date : '') +
          (ls.nominal ? ' (nominal transfer)' : '')
        : '—',
    ],
    ['Assessed value', money(h.assessment?.total)],
    ['Tenure', h.tenure_years != null ? h.tenure_years + ' years' : '—'],
    [
      'Lot',
      h.lot?.acres != null
        ? h.lot.acres +
          ' acres' +
          (h.lot.acres_basis ? ' — ' + h.lot.acres_basis : '')
        : h.lot?.land_desc || '—',
    ],
    ['Flood', floodLine],
    [
      'Ground elevation',
      elev.elevation_ft != null ? elev.elevation_ft + ' ft' : '—',
    ],
  ]
    .map(
      ([k, v]) =>
        `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`,
    )
    .join('');
  const nearby =
    s.nearby_sales && Array.isArray(s.nearby_sales.sales)
      ? card(
          s.nearby_sales.label || 'Nearby sales',
          (s.nearby_sales.note
            ? `<p>${escapeHtml(s.nearby_sales.note)}</p>`
            : '') +
            (s.nearby_sales.sales.length
              ? '<ul>' +
                s.nearby_sales.sales
                  .map(
                    (x) =>
                      `<li>${escapeHtml(x.address || '')}${x.town ? ' (' + escapeHtml(x.town) + ')' : ''} — ${escapeHtml(money(x.price))}${x.date ? ' · ' + escapeHtml(x.date) : ''}${x.distance_m != null ? ' · ' + escapeHtml(x.distance_m) + ' m away' : ''}</li>`,
                  )
                  .join('') +
                '</ul>'
              : '<p>No arm’s-length sales recorded nearby in the current extract.</p>'),
        )
      : '';
  const history = d.event_history?.label
    ? `<p>${escapeHtml(d.event_history.label)}</p>`
    : '';
  const sensitive =
    s.sensitive_places && typeof s.sensitive_places === 'object'
      ? card(
          s.sensitive_places.label || 'No Second Amendment Zones',
          (s.sensitive_places.within_place
            ? `<p>This parcel is inside the mapped footprint of ${escapeHtml(s.sensitive_places.within_place)}.</p>`
            : '') +
            (s.sensitive_places.nearest
              ? `<p>Nearest mapped place: ${escapeHtml(s.sensitive_places.nearest.name || '')}${s.sensitive_places.nearest.category ? ' (' + escapeHtml(s.sensitive_places.nearest.category) + ')' : ''}${s.sensitive_places.nearest.distance_m != null ? ' — ' + escapeHtml(s.sensitive_places.nearest.distance_m) + ' m away' : ''}</p>`
              : '') +
            `<p>${s.sensitive_places.in_drug_free_school_zone ? 'In a drug-free school zone (within 1,000 ft of a school) — N.J.S.A. 2C:35-7.' : 'Not in a mapped drug-free school zone.'}</p>` +
            (s.sensitive_places.note
              ? `<p>${escapeHtml(s.sensitive_places.note)}</p>`
              : ''),
        )
      : '';
  const gaps = d.still_needed
    ? card('Still needed', `<p>${escapeHtml(d.still_needed)}</p>`)
    : '';
  const localRecords =
    typeof s.local_records === 'string' && s.local_records
      ? card('Local records', `<p>${escapeHtml(s.local_records)}</p>`)
      : '';
  const registry = d.registry?.line
    ? card('Registry check', `<p>${escapeHtml(d.registry.line)}</p>`)
    : '';
  const sources =
    typeof d.sources === 'string' && d.sources
      ? `<p class="gev-local-note">${escapeHtml(d.sources)}</p>`
      : '';
  const bl = d.block_lot || {};
  return `
    <p class="gev-local-meta"><span>${escapeHtml(d.town || '')}</span><span>Block ${escapeHtml(bl.block ?? '—')} · Lot ${escapeHtml(bl.lot ?? '—')}</span><span>PIN ${escapeHtml(d.pin || '')}</span>${h.building?.prop_class ? `<span class="gev-local-badge" data-tone="info">Class ${escapeHtml(h.building.prop_class)}</span>` : ''}</p>
    <div class="gev-local-cards">
      ${card('At a glance', `<dl class="gev-local-fields">${glance}</dl>`)}
      ${card('Last sale', `<dl class="gev-local-fields">${fieldRows({ price: ls.price != null ? (ls.nominal ? 'Nominal transfer' : money(ls.price)) : null, date: ls.date, sales_code: ls.sales_code, note: ls.code_note })}</dl>`)}
      ${card('Assessment & tax', `<dl class="gev-local-fields">${fieldRows({ land: s.taxes?.assessment?.land != null ? money(s.taxes.assessment.land) : null, improvements: s.taxes?.assessment?.improvements != null ? money(s.taxes.assessment.improvements) : null, total: s.taxes?.assessment?.total != null ? money(s.taxes.assessment.total) : null })}</dl>`)}
      ${card('Building', `<dl class="gev-local-fields">${fieldRows(s.building)}</dl>`)}
      ${card('The land', `<dl class="gev-local-fields">${fieldRows(s.land)}</dl>`)}
      ${card('Flood & elevation', `<dl class="gev-local-fields">${fieldRows({ flood: floodLine, flood_note: flood.note || flood.label, elevation: elev.elevation_ft != null ? elev.elevation_ft + ' ft' : elev.label, elevation_note: elev.note })}</dl>`)}
      ${card('Ownership & records', `<dl class="gev-local-fields">${fieldRows(s.ownership)}</dl>`)}
      ${card('Event history', history)}
    </div>
    ${nearby}
    ${sensitive}
    ${localRecords}
    ${gaps}
    ${registry}
    ${sources}
    <p class="gev-local-note">${escapeHtml(d.disclaimer || 'Planning-grade compilation from public records — not a survey, appraisal, title search or legal opinion.')} <a href="/property?pin=${encodeURIComponent(d.pin || '')}" target="_blank" rel="noopener">Open the printable report</a></p>`;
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
  // The pin is a point, not a Cesium label: repo rule (noCesiumLabels)
  // sends all world text through the world-overlay host, and the
  // address already reads in the report the selection opens.
  let pinEntity = null;
  const showPin = ({ lat, lon }) => {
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
      });
    } else {
      pinEntity.position = new Cesium.ConstantProperty(position);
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
