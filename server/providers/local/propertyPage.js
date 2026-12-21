/**
 * Property File page and Stage 2 paywall routes:
 *   GET / HEAD  /property                  light report page (SSR when ?pin= is set;
 *                                          handles Stripe Checkout ?session_id= return)
 *   GET / HEAD  /property/app.js           its client script (CSP: script-src 'self')
 *   GET / HEAD  /api/property/report       sidecar report proxy with server-side
 *                                          enrichment redaction for locked viewers
 *   POST        /property/checkout         creates a $4.99 Stripe Checkout Session
 *   POST        /api/property/checkout     JSON alias for checkout creation
 *
 * Security rule: locked (unpaid) viewers NEVER receive County PRESS enrichment
 * values anywhere in the served HTML or JSON. Withholding happens server-side
 * via `redactReportEnrichment` AND inside `renderEnrichmentCardHtml`.
 *
 * Print is the download path: the print CSS below makes the browser's
 * Print / Save-as-PDF produce the clean sheet. There is no server PDF.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { isPublicExposure } from '../../../src/publicExposure.mjs';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import { clientKey } from '../common/rate-limit.js';
import { readRequestBodyCapped } from '../common/request.js';
import { resolveSidecarUrl } from '../sidecar.js';
import { LIGHTHOUSE_CSS, lighthouseMarkSvg } from './lighthouseMark.js';
import {
  AGENT_COMP_CTA_TEXT,
  AGENT_COMP_PATH,
  buildAgentCompHref,
} from './agentCompPage.js';
import {
  ESTIMATES_HONESTY_NOTE,
  attachReportEstimates,
  computeNearbySalesEstimates,
  createAvmResolver,
  defaultAvmAdapters,
  defaultUnavailableAvmRows,
} from './propertyEstimates.js';
import {
  ENRICHMENT_FIELD_SPECS,
  PROPERTY_UNLOCK_PRICE_DISPLAY,
  STRIPE_API_BASE,
  buildUnlockSetCookieHeader,
  createStripeCheckoutSession,
  getPaywallConfig,
  getUnlockedPinsFromRequest,
  hasAnyAvailableEnrichmentField,
  isPinUnlockedForRequest,
  normalizePin,
  readUnlockSecret,
  redactReportEnrichment,
  retrieveStripeCheckoutSession,
  verifyPaidCheckoutSession,
} from './propertyPaywall.js';

export const PROPERTY_DISCLAIMER =
  'Prepared from public records. This is not a title commitment, survey, or flood certification.';
export const STILL_NEEDED_HEADING =
  'Still needed from licensed professionals / official searches';

const MAX_CHECKOUT_BODY_BYTES = 8 * 1024;
const SAFE_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
}

function formatMoney(value) {
  if (value == null || value === '') return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return escapeHtml(value);
  const hasCents = Math.abs(num % 1) > 1e-6;
  return (
    '$' +
    num.toLocaleString('en-US', {
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    })
  );
}

function formatSqft(value) {
  if (value == null || value === '') return '—';
  const num = Number(value);
  return Number.isFinite(num)
    ? `${num.toLocaleString('en-US')} sq ft`
    : String(value);
}

function formatAcres(value) {
  if (value == null || value === '') return '—';
  const num = Number(value);
  return Number.isFinite(num)
    ? `${num.toLocaleString('en-US')} acres`
    : String(value);
}

function formatValueHtml(v) {
  if (v == null) return '—';
  if (Array.isArray(v)) {
    if (!v.length) return '—';
    if (v.every((x) => x == null || typeof x !== 'object')) {
      return v.map((x) => escapeHtml(x ?? '—')).join(', ');
    }
    return `<ul>${v.map((x) => `<li>${formatValueHtml(x)}</li>`).join('')}</ul>`;
  }
  if (typeof v === 'object') {
    const parts = Object.entries(v)
      .filter(([, x]) => x != null && x !== '')
      .map(
        ([k, x]) =>
          `${escapeHtml(k.replaceAll('_', ' '))}: ${typeof x === 'object' ? formatValueHtml(x) : escapeHtml(x)}`,
      );
    return parts.length ? parts.join(' · ') : '—';
  }
  return escapeHtml(v);
}

function rowsHtml(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return `<dl>${Object.entries(obj)
    .map(
      ([k, v]) =>
        `<div><dt>${escapeHtml(k.replaceAll('_', ' '))}</dt><dd>${formatValueHtml(v)}</dd></div>`,
    )
    .join('')}</dl>`;
}

function tileHtml(label, value) {
  return `<div class="tile"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
}

function cardHtml(title, body, extraClass = '') {
  const cls = extraClass ? `card ${extraClass}` : 'card';
  return `<section class="${cls}"><h2>${escapeHtml(title)}</h2>${body}</section>`;
}

function lockedPlaceholderHtml(
  srLabel = 'Locked — unlock full report to view',
) {
  // Static fixed-width placeholder — NEVER derived from the real value or its length.
  return `<span class="locked-blur" aria-hidden="true">████████████</span><span class="sr-only">${escapeHtml(srLabel)}</span>`;
}

function unavailableFieldHtml(key) {
  const text =
    key === 'tax_billed'
      ? 'Not returned by PRESS — confirm with municipal tax office'
      : 'Unavailable in PRESS';
  return `<span class="field-unavailable">${escapeHtml(text)}</span>`;
}

function renderUnlockedAssessmentHtml(val) {
  if (!val || typeof val !== 'object') return '—';
  const summaryParts = [];
  if (val.year != null) summaryParts.push(`Year ${val.year}`);
  if (val.land != null) summaryParts.push(`Land ${formatMoney(val.land)}`);
  if (val.improvements != null)
    summaryParts.push(`Improvements ${formatMoney(val.improvements)}`);
  if (val.total != null) summaryParts.push(`Total ${formatMoney(val.total)}`);
  if (val.assessed != null && val.assessed !== val.total)
    summaryParts.push(`Assessed ${formatMoney(val.assessed)}`);
  if (val.exemption != null && Number(val.exemption) !== 0)
    summaryParts.push(`Exemption ${formatMoney(val.exemption)}`);
  const head = summaryParts.length
    ? `<p class="enrichment-inline">${escapeHtml(summaryParts.join(' · '))}</p>`
    : '';
  const history = Array.isArray(val.history) ? val.history : [];
  if (!history.length) return head || '—';
  const items = history
    .map((row) => {
      const parts = [];
      if (row.year != null) parts.push(String(row.year));
      if (row.total != null) parts.push(`Total ${formatMoney(row.total)}`);
      else if (row.assessed != null)
        parts.push(`Assessed ${formatMoney(row.assessed)}`);
      if (row.land != null && row.improvements != null) {
        parts.push(
          `(Land ${formatMoney(row.land)} / Imp ${formatMoney(row.improvements)})`,
        );
      }
      if (row.owner_info || row.owner)
        parts.push(String(row.owner_info || row.owner));
      return `<li>${escapeHtml(parts.join(' · '))}</li>`;
    })
    .join('');
  return `${head}<ul class="enrichment-sublist">${items}</ul>`;
}

function renderUnlockedDeedsHtml(deeds) {
  if (!Array.isArray(deeds) || !deeds.length) return '—';
  return `<ul class="deed-list">${deeds
    .map((deed) => {
      const lines = [];
      if (deed.book || deed.page) {
        const bp = [
          deed.book ? `Book ${deed.book}` : null,
          deed.page ? `Page ${deed.page}` : null,
        ]
          .filter(Boolean)
          .join(', ');
        lines.push(`<strong>${escapeHtml(bp)}</strong>`);
      }
      if (deed.type) lines.push(escapeHtml(deed.type));
      if (deed.instrument_number)
        lines.push(`Inst. #${escapeHtml(deed.instrument_number)}`);
      if (deed.sale_date)
        lines.push(`Sale date: ${escapeHtml(deed.sale_date)}`);
      if (deed.recorded_date)
        lines.push(`Recorded: ${escapeHtml(deed.recorded_date)}`);
      if (deed.price != null)
        lines.push(`Price: ${escapeHtml(formatMoney(deed.price))}`);
      const detailRows = [];
      if (deed.grantor)
        detailRows.push(`<div>Grantor: ${escapeHtml(deed.grantor)}</div>`);
      if (deed.grantee)
        detailRows.push(`<div>Grantee: ${escapeHtml(deed.grantee)}</div>`);
      return `<li class="deed-item"><div>${lines.join(' · ') || 'Recorded deed'}</div>${detailRows.join('')}</li>`;
    })
    .join('')}</ul>`;
}

function renderLockedDeedsPlaceholderHtml(entry) {
  const rawList = Array.isArray(entry?.value) ? entry.value : null;
  const count =
    typeof entry?.count === 'number' && entry.count > 0
      ? entry.count
      : rawList
        ? rawList.length
        : 0;
  const heading =
    count > 0
      ? `<p class="enrichment-inline">${escapeHtml(`${count} recorded deed reference${count === 1 ? '' : 's'} on file`)}</p>`
      : '';
  const hasBookPage = rawList
    ? rawList.some((d) => Boolean(d?.book || d?.page))
    : entry?.hasBookPage !== false;
  const hasDates = rawList
    ? rawList.some((d) => Boolean(d?.sale_date || d?.recorded_date))
    : entry?.hasDates !== false;
  const hasPrice = rawList
    ? rawList.some((d) => d?.price != null)
    : entry?.hasPrice !== false;
  const hasGrantor = rawList
    ? rawList.some((d) => Boolean(d?.grantor))
    : entry?.hasGrantor !== false;
  const hasGrantee = rawList
    ? rawList.some((d) => Boolean(d?.grantee))
    : entry?.hasGrantee !== false;
  const subRow = (label, present, sr) =>
    `<li class="deed-item">${label}: ${present ? lockedPlaceholderHtml(sr) : '<span class="field-unavailable">Unavailable in PRESS</span>'}</li>`;
  // Labels visible, values strictly static blur placeholders — zero real data.
  return (
    heading +
    '<ul class="deed-list">' +
    subRow('Book / Page', hasBookPage, 'Book and page locked') +
    subRow('Sale &amp; recorded dates', hasDates, 'Deed dates locked') +
    subRow('Sale price', hasPrice, 'Deed price locked') +
    subRow('Grantor', hasGrantor, 'Grantor locked') +
    subRow('Grantee', hasGrantee, 'Grantee locked') +
    '</ul>'
  );
}

/**
 * Server-side renderer for the County PRESS enrichment section.
 *
 * SECURITY: when `unlocked` is false, this function NEVER reads `.value` from
 * any enrichment field (even if an unredacted model is passed directly).
 */
export function renderEnrichmentCardHtml(
  enrichment,
  {
    pin = '',
    unlocked = false,
    checkoutAvailable = false,
    checkoutCancelled = false,
    checkoutError = null,
    unlockJustCompleted = false,
  } = {},
) {
  if (!enrichment || typeof enrichment !== 'object') return '';

  // Stage 1 honest unavailable path — no blur, no unlock offer.
  if (!hasAnyAvailableEnrichmentField(enrichment)) {
    const label =
      enrichment.label ||
      'Cape May County PRESS enrichment is unavailable for this parcel — no supplemental fields are asserted here.';
    return `<section class="card enrichment-card is-unavailable" data-enrichment-state="unavailable"><h2>County public records (PRESS)</h2><p class="field-unavailable">${escapeHtml(label)}</p></section>`;
  }

  const fields =
    enrichment.fields && typeof enrichment.fields === 'object'
      ? enrichment.fields
      : {};
  const isUnlocked = Boolean(unlocked);
  const rows = [];

  for (const spec of ENRICHMENT_FIELD_SPECS) {
    const entry = fields[spec.key];
    if (spec.optionalIfAbsent && !entry) continue;
    const isAvail = Boolean(
      entry && typeof entry === 'object' && entry.available === true,
    );
    let ddHtml;
    if (!isAvail) {
      ddHtml = unavailableFieldHtml(spec.key);
    } else if (!isUnlocked) {
      ddHtml =
        spec.key === 'deeds'
          ? renderLockedDeedsPlaceholderHtml(entry)
          : lockedPlaceholderHtml(`${spec.label} locked`);
    } else if (spec.kind === 'sqft') {
      ddHtml = escapeHtml(formatSqft(entry.value));
    } else if (spec.kind === 'acres') {
      ddHtml = escapeHtml(formatAcres(entry.value));
    } else if (spec.kind === 'money') {
      ddHtml = escapeHtml(formatMoney(entry.value));
    } else if (spec.kind === 'year') {
      ddHtml = escapeHtml(String(entry.value));
    } else if (spec.kind === 'assessment') {
      ddHtml = renderUnlockedAssessmentHtml(entry.value);
    } else if (spec.kind === 'deeds') {
      ddHtml = renderUnlockedDeedsHtml(entry.value);
    } else {
      ddHtml = escapeHtml(entry.value);
    }
    rows.push(
      `<div><dt>${escapeHtml(spec.label)}</dt><dd>${ddHtml}</dd></div>`,
    );
  }

  if (isUnlocked) {
    const okBanner = unlockJustCompleted
      ? '<p class="paywall-ok" role="status">Full report unlocked for this parcel. Use your browser&rsquo;s Print &rarr; Save as PDF to keep a copy.</p>'
      : '';
    const sourceLine = `<p class="disclaimer">Source: ${escapeHtml(enrichment.source || 'Cape May County PRESS')}${enrichment.fetched_date ? ' · fetched ' + escapeHtml(enrichment.fetched_date) : ''}</p>`;
    return `<section class="card enrichment-card is-unlocked" data-enrichment-state="unlocked"><h2>County public records (PRESS) <span class="enrichment-badge is-unlocked">Unlocked</span></h2>${okBanner}${sourceLine}<dl class="enrichment-fields">${rows.join('')}</dl></section>`;
  }

  const cancelledNote = checkoutCancelled
    ? '<p class="paywall-note" role="status">Checkout was cancelled. You were not charged.</p>'
    : '';
  const errorNote = checkoutError
    ? `<p class="paywall-err" role="alert">${escapeHtml(checkoutError)}</p>`
    : '';

  const ctaHtml = checkoutAvailable
    ? `<div class="paywall-cta" data-paywall="locked">` +
      `<p class="paywall-copy">Full county PRESS records are available for this parcel. Unlock once for ${PROPERTY_UNLOCK_PRICE_DISPLAY} — instant access via card or Apple Pay, no account required.</p>` +
      `<form class="paywall-form" method="POST" action="/property/checkout">` +
      `<input type="hidden" name="pin" value="${escapeHtml(pin)}">` +
      `<button type="submit" class="paywall-btn" data-act="property-unlock" data-pin="${escapeHtml(pin)}">Unlock full report — ${PROPERTY_UNLOCK_PRICE_DISPLAY}</button>` +
      `</form>` +
      `<p class="paywall-err" role="alert" hidden></p>` +
      `</div>`
    : `<div class="paywall-cta is-unavailable" data-paywall="unconfigured">` +
      `<p class="paywall-copy">Supplemental county PRESS records are available for this parcel, but checkout is not available yet.</p>` +
      `<button type="button" class="paywall-btn" disabled aria-disabled="true">Unlock full report — ${PROPERTY_UNLOCK_PRICE_DISPLAY}</button>` +
      `<p class="paywall-note">Online checkout is not configured on this server yet. No payment can be taken here.</p>` +
      `</div>`;

  return (
    `<section class="card enrichment-card is-locked" data-enrichment-state="locked">` +
    `<h2>County public records (PRESS) <span class="enrichment-badge is-locked">Locked</span></h2>` +
    cancelledNote +
    errorNote +
    `<dl class="enrichment-fields">${rows.join('')}</dl>` +
    ctaHtml +
    `</section>`
  );
}

/**
 * Server-side renderer for the Stage 3 Estimates & Verified Comparable Sales panel.
 *
 * Always computes median and average (mean) directly from `nearbySales.sales`
 * so the displayed statistics are guaranteed auditable against the comp
 * listings rendered immediately beneath them.
 */
export function renderEstimatesPanelHtml(
  nearbySales,
  { estimates = null } = {},
) {
  if (!nearbySales || typeof nearbySales !== 'object') return '';

  const our = computeNearbySalesEstimates(nearbySales);
  const thirdParty = Array.isArray(estimates?.third_party)
    ? estimates.third_party
    : defaultUnavailableAvmRows();
  const honestyNote = estimates?.honesty_note || ESTIMATES_HONESTY_NOTE;
  const heading =
    nearbySales.label ||
    'Verified comparable sales \u2014 the set, not a valuation';
  const baseNote = nearbySales.note
    ? `<p>${escapeHtml(nearbySales.note)}</p>`
    : '';
  const honestyHtml = `<p class="estimates-honesty">${escapeHtml(honestyNote)}</p>`;

  let figuresHtml;
  if (!our.sufficient) {
    figuresHtml = `<div class="estimates-empty" data-estimates-state="empty"><p>${escapeHtml(our.empty_note)}</p></div>`;
  } else {
    const state = our.small_sample ? 'small-sample' : 'computed';
    const caveatHtml =
      our.small_sample && our.small_sample_caveat
        ? `<p class="estimate-caveat" role="note">${escapeHtml(our.small_sample_caveat)}</p>`
        : '';
    figuresHtml =
      `<div class="estimates-grid" data-estimates-state="${state}">` +
      `<div class="estimate-stat">` +
      `<span class="estimate-name">Median sale price</span>` +
      `<strong class="estimate-value" data-estimate-stat="median">${escapeHtml(formatMoney(our.median))}</strong>` +
      `<p class="estimate-formula">${escapeHtml(our.median_formula)}</p>` +
      `</div>` +
      `<div class="estimate-stat">` +
      `<span class="estimate-name">Average (mean) sale price</span>` +
      `<strong class="estimate-value" data-estimate-stat="mean">${escapeHtml(formatMoney(our.mean))}</strong>` +
      `<p class="estimate-formula">${escapeHtml(our.mean_formula)}</p>` +
      `</div>` +
      `</div>` +
      caveatHtml;
  }

  const rawSales = Array.isArray(nearbySales.sales) ? nearbySales.sales : [];
  const salesListHtml =
    `<h3 class="estimates-subhead">Recorded comparable sales (${our.count})</h3>` +
    (rawSales.length
      ? `<ul class="comp-sales-list">${rawSales
          .map(
            (x) =>
              `<li>${escapeHtml(x.address || '')}${x.town ? ` (${escapeHtml(x.town)})` : ''} \u2014 ${escapeHtml(formatMoney(x.price))}${x.date ? ` · ${escapeHtml(x.date)}` : ''}${x.distance_m != null ? ` · ${escapeHtml(x.distance_m)} m away` : ''}</li>`,
          )
          .join('')}</ul>`
      : '<p class="field-unavailable">No arm&rsquo;s-length sales recorded nearby in the current extract.</p>');

  const avmItems = thirdParty
    .map((row) => {
      const sourceId = escapeHtml(row?.sourceId || '');
      if (row?.available === true && Number.isFinite(Number(row.value))) {
        const label = row.label || `${row.source || 'Third-party'} estimate`;
        const datePart = row.retrievedDate
          ? ` <span class="avm-date">· Retrieved ${escapeHtml(row.retrievedDate)}</span>`
          : '';
        return `<li class="avm-row is-available" data-avm-source="${sourceId}" data-avm-status="available"><strong>${escapeHtml(label)}</strong>: <span class="avm-value">${escapeHtml(formatMoney(row.value))}</span>${datePart}</li>`;
      }
      const unavailLabel =
        row?.label ||
        `${row?.source || 'Third-party'} estimate \u2014 not available`;
      const status = escapeHtml(row?.status || 'unavailable');
      return `<li class="avm-row is-unavailable" data-avm-source="${sourceId}" data-avm-status="${status}"><span>${escapeHtml(unavailLabel)}</span></li>`;
    })
    .join('');

  const avmHtml = thirdParty.length
    ? `<div class="avm-section" data-avm-section="true">` +
      `<h3 class="estimates-subhead">Third-party automated estimates</h3>` +
      `<p class="disclaimer">External automated references where source terms permit \u2014 not an appraisal or valuation.</p>` +
      `<ul class="avm-list">${avmItems}</ul>` +
      `</div>`
    : '';

  return (
    `<section class="card estimates-panel" data-estimates-panel="true">` +
    `<h2>${escapeHtml(heading)}</h2>` +
    baseNote +
    honestyHtml +
    figuresHtml +
    salesListHtml +
    avmHtml +
    `</section>`
  );
}

/**
 * Server-side renderer for the Stage 4 Local Agent Comp CTA on a Property File report.
 *
 * PRIVACY: carries ONLY the public subject address and PAMS PIN from the report;
 * never reads or embeds any enrichment value.
 */
export function renderAgentCompCtaHtml(report) {
  if (!report || typeof report !== 'object') return '';
  const href = buildAgentCompHref({
    pin: report.pin || '',
    address: report.address || '',
  });
  return (
    `<section class="card agent-comp-cta" data-agent-comp-cta="true">` +
    `<h2>${AGENT_COMP_CTA_TEXT}</h2>` +
    `<p>Public records and automated sales statistics are not a valuation. Request a personal comparable market analysis from a local Cape May County agent.</p>` +
    `<p><a class="agent-comp-btn" href="${escapeHtml(href)}">Request a local agent comp</a></p>` +
    `</section>`
  );
}

/**
 * Server-side renderer for a full Property File report model.
 * Redacts locked enrichment before emitting any markup.
 */
export function renderPropertyReportMarkup(
  report,
  {
    unlocked = false,
    env = process.env,
    checkoutAvailable,
    checkoutCancelled = false,
    checkoutError = null,
    unlockJustCompleted = false,
  } = {},
) {
  if (!report || typeof report !== 'object') return '';
  if (report.ok === false) {
    return `<p>${escapeHtml(report.note || report.error || 'Report unavailable.')}</p>`;
  }

  const safe = redactReportEnrichment(report, {
    unlocked,
    env,
    checkoutAvailable,
  });
  const h = safe.headline || {};
  const s = safe.sections || {};
  const ls = h.last_sale || {};
  const assess = h.assessment || {};
  const flood = h.flood || s.flood || {};
  const elev = h.elevation || s.elevation || {};
  const land = h.land || s.land || {};
  const lot = h.lot || {};
  const bl = safe.block_lot || {};

  const floodTile =
    flood.status === 'live' || flood.status === 'stored'
      ? `Zone ${flood.zone || '—'}${flood.sfha ? ' · SFHA' : ' · not SFHA'}`
      : flood.status === 'no_polygon'
        ? 'No NFHL polygon here — see Flood & elevation'
        : flood.label || '—';
  const lotTile =
    lot.acres != null
      ? `${lot.acres} acres${lot.land_desc ? ` (${lot.land_desc})` : ''}`
      : lot.land_desc || '—';
  const landTile = land.in_window
    ? land.character_class || '—'
    : land.label || '—';

  const tiles = [
    tileHtml('Flood', floodTile),
    tileHtml('Assessment (total)', formatMoney(assess.total)),
    tileHtml(
      'Last sale',
      ls.nominal
        ? `Nominal transfer${ls.date ? ' · ' + ls.date : ''}`
        : `${formatMoney(ls.price)}${ls.date ? ' · ' + ls.date : ''}`,
    ),
    tileHtml('Local records', 'Not in free feeds — see Still needed'),
    tileHtml('Land character', landTile),
    tileHtml(
      'Tenure',
      h.tenure_years == null ? '—' : `${h.tenure_years} years`,
    ),
    tileHtml('Lot', lotTile),
  ].join('');

  const enrichmentHtml = renderEnrichmentCardHtml(safe.enrichment, {
    pin: safe.pin || '',
    unlocked: Boolean(safe.paywall?.unlocked),
    checkoutAvailable: Boolean(safe.paywall?.checkoutAvailable),
    checkoutCancelled,
    checkoutError,
    unlockJustCompleted,
  });

  const nearbyHtml = renderEstimatesPanelHtml(s.nearby_sales, {
    estimates: s.estimates,
  });
  const agentCompCtaHtml = renderAgentCompCtaHtml(safe);

  const sensitiveHtml = s.sensitive_places
    ? cardHtml(
        s.sensitive_places.label || 'No Second Amendment Zones',
        (s.sensitive_places.within_place
          ? `<p>This parcel is inside the mapped footprint of ${escapeHtml(s.sensitive_places.within_place)}.</p>`
          : '') +
          (s.sensitive_places.nearest
            ? `<p>Nearest mapped place: ${escapeHtml(s.sensitive_places.nearest.name || '')}${s.sensitive_places.nearest.category ? ` (${escapeHtml(s.sensitive_places.nearest.category)})` : ''}${s.sensitive_places.nearest.distance_m != null ? ` — ${escapeHtml(s.sensitive_places.nearest.distance_m)} m away` : ''}</p>`
            : '') +
          `<p>${s.sensitive_places.in_drug_free_school_zone ? 'In a drug-free school zone (within 1,000 ft of a school) — N.J.S.A. 2C:35-7.' : 'Not in a mapped drug-free school zone.'}</p>` +
          (s.sensitive_places.note
            ? `<p>${escapeHtml(s.sensitive_places.note)}</p>`
            : ''),
      )
    : '';

  const registry = safe.registry
    ? cardHtml(
        'Registry check',
        `<p>${escapeHtml(safe.registry.line || '')}</p><ul>${(safe.registry.labels || []).map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` +
          `<p><a href="${escapeHtml(safe.registry.official_url || '')}">Official NJSP Megan&rsquo;s Law registry</a></p>`,
      )
    : '';

  const band =
    '<div class="report-band"><img src="/brand/cape-may-dispatch-badge.png" alt="Cape May Dispatch logo">' +
    '<div><p class="rb-wm">CAPE MAY DISPATCH</p>' +
    '<p class="rb-tag">Coastal Intelligence &amp; Dispatch</p></div></div>';

  return (
    band +
    `<header class="report-head"><h1>${escapeHtml(safe.address || safe.pin || '')}</h1>` +
    `<p>${escapeHtml(safe.town || '')} · Block ${escapeHtml(bl.block ?? '—')}, Lot ${escapeHtml(bl.lot ?? '—')} · PIN ${escapeHtml(safe.pin || '')}</p>` +
    `<p class="disclaimer">${escapeHtml(safe.disclaimer || PROPERTY_DISCLAIMER)}</p></header>` +
    `<div class="tiles">${tiles}</div>` +
    enrichmentHtml +
    cardHtml(
      'Last sale',
      rowsHtml({
        price: formatMoney(ls.price),
        date: ls.date,
        sales_code: ls.sales_code,
        note: ls.code_note,
      }),
    ) +
    cardHtml(
      'Assessment',
      rowsHtml({
        land: formatMoney(assess.land),
        improvements: formatMoney(assess.improvements),
        total: formatMoney(assess.total),
      }),
    ) +
    cardHtml('Building', rowsHtml(s.building || {})) +
    cardHtml('Land (Land Watch)', rowsHtml(land)) +
    cardHtml('Flood & elevation', rowsHtml({ flood, elevation: elev })) +
    cardHtml('Ownership', rowsHtml(s.ownership || {})) +
    nearbyHtml +
    agentCompCtaHtml +
    cardHtml(
      'Event history',
      `<p>${escapeHtml(safe.event_history?.label || '')}</p>`,
    ) +
    (s.local_records
      ? cardHtml('Local records', `<p>${escapeHtml(s.local_records)}</p>`)
      : '') +
    sensitiveHtml +
    `<section class="card flag"><h2>${escapeHtml(STILL_NEEDED_HEADING)}</h2><p>${escapeHtml(safe.still_needed || '')}</p></section>` +
    registry +
    `<footer class="sources"><p>${escapeHtml(safe.sources || '')}</p>` +
    `<div class="report-foot"><p class="rf-site">CAPE MAY DISPATCH</p>` +
    `<p class="rf-url">Live report: https://capemaydispatch.com/property?pin=${escapeHtml(safe.pin || '')}</p>` +
    `<p>To download this report, use your browser&rsquo;s Print &rarr; Save as PDF.</p></div></footer>`
  );
}

const CLIENT_JS = `
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (v) => {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return esc(v);
  const cents = Math.abs(n % 1) > 1e-6;
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
};
const ENRICHMENT_SPECS = ${JSON.stringify(ENRICHMENT_FIELD_SPECS)};
const PRICE_DISPLAY = ${JSON.stringify(PROPERTY_UNLOCK_PRICE_DISPLAY)};
const ESTIMATES_HONESTY = ${JSON.stringify(ESTIMATES_HONESTY_NOTE)};
const AGENT_COMP_PATH_CLIENT = ${JSON.stringify(AGENT_COMP_PATH)};
const AGENT_COMP_CTA_CLIENT = ${JSON.stringify(AGENT_COMP_CTA_TEXT)};

async function search() {
  const q = $('#q').value.trim();
  if (!q) return;
  $('#results').innerHTML = '<p>Searching…</p>';
  const r = await fetch('/api/property/search?q=' + encodeURIComponent(q));
  const data = await r.json();
  if (!data.ok) { $('#results').innerHTML = '<p>' + esc(data.note || 'Property store not configured yet.') + '</p>'; return; }
  if (!data.results.length) { $('#results').innerHTML = '<p>No parcels matched. Try a street name or a PAMS PIN.</p>'; return; }
  $('#results').innerHTML = data.results.map((x) =>
    '<button type="button" class="result" data-pin="' + esc(x.pin) + '">' +
    esc(x.address) + ' — ' + esc(x.town) + ' · PIN ' + esc(x.pin) + '</button>').join('');
  document.querySelectorAll('.result').forEach((b) =>
    b.addEventListener('click', () => loadReport(b.dataset.pin)));
}
function tile(label, value) {
  return '<div class="tile"><span>' + esc(label) + '</span><strong>' + esc(value) + '</strong></div>';
}
function card(title, body) {
  return '<section class="card"><h2>' + esc(title) + '</h2>' + body + '</section>';
}
function fmtVal(v) {
  if (v == null) return '—';
  if (Array.isArray(v)) {
    if (!v.length) return '—';
    if (v.every((x) => x == null || typeof x !== 'object')) return v.map((x) => esc(x ?? '—')).join(', ');
    return '<ul>' + v.map((x) => '<li>' + fmtVal(x) + '</li>').join('') + '</ul>';
  }
  if (typeof v === 'object') {
    const parts = Object.entries(v)
      .filter(([, x]) => x != null && x !== '')
      .map(([k, x]) => esc(k.replaceAll('_', ' ')) + ': ' + (typeof x === 'object' ? fmtVal(x) : esc(x)));
    return parts.length ? parts.join(' · ') : '—';
  }
  return esc(v);
}
function rows(obj) {
  return '<dl>' + Object.entries(obj).map(([k, v]) =>
    '<div><dt>' + esc(k.replaceAll('_', ' ')) + '</dt><dd>' + fmtVal(v) + '</dd></div>').join('') + '</dl>';
}
function lockedBlur(sr) {
  return '<span class="locked-blur" aria-hidden="true">████████████</span><span class="sr-only">' + esc(sr) + '</span>';
}
function renderEnrichment(d) {
  const e = d.enrichment;
  if (!e || typeof e !== 'object') return '';
  const pw = d.paywall || {};
  if (!e.available || pw.state === 'unavailable') {
    return '<section class="card enrichment-card is-unavailable" data-enrichment-state="unavailable"><h2>County public records (PRESS)</h2><p class="field-unavailable">' +
      esc(e.label || 'Cape May County PRESS enrichment is unavailable for this parcel — no supplemental fields are asserted here.') + '</p></section>';
  }
  const fields = e.fields || {};
  const unlocked = Boolean(pw.unlocked && !e.locked);
  const dlRows = ENRICHMENT_SPECS.map((spec) => {
    const entry = fields[spec.key];
    if (spec.optionalIfAbsent && !entry) return '';
    const avail = Boolean(entry && entry.available);
    let dd = '';
    if (!avail) {
      dd = '<span class="field-unavailable">' + esc(spec.key === 'tax_billed' ? 'Not returned by PRESS — confirm with municipal tax office' : 'Unavailable in PRESS') + '</span>';
    } else if (!unlocked) {
      if (spec.key === 'deeds') {
        const cnt = typeof entry.count === 'number' && entry.count > 0 ? '<p class="enrichment-inline">' + esc(entry.count + ' recorded deed reference' + (entry.count === 1 ? '' : 's') + ' on file') + '</p>' : '';
        const sub = (lbl, ok, sr) => '<li class="deed-item">' + lbl + ': ' + (ok ? lockedBlur(sr) : '<span class="field-unavailable">Unavailable in PRESS</span>') + '</li>';
        dd = cnt + '<ul class="deed-list">' +
          sub('Book / Page', entry.hasBookPage !== false, 'Book and page locked') +
          sub('Sale &amp; recorded dates', entry.hasDates !== false, 'Deed dates locked') +
          sub('Sale price', entry.hasPrice !== false, 'Deed price locked') +
          sub('Grantor', entry.hasGrantor !== false, 'Grantor locked') +
          sub('Grantee', entry.hasGrantee !== false, 'Grantee locked') + '</ul>';
      } else {
        dd = lockedBlur(spec.label + ' locked');
      }
    } else if (spec.kind === 'sqft') {
      dd = esc(Number(entry.value).toLocaleString('en-US') + ' sq ft');
    } else if (spec.kind === 'acres') {
      dd = esc(Number(entry.value).toLocaleString('en-US') + ' acres');
    } else if (spec.kind === 'money') {
      dd = esc(money(entry.value));
    } else if (spec.kind === 'assessment') {
      const a = entry.value || {};
      const parts = [a.year ? 'Year ' + a.year : '', a.land != null ? 'Land ' + money(a.land) : '', a.improvements != null ? 'Improvements ' + money(a.improvements) : '', a.total != null ? 'Total ' + money(a.total) : ''].filter(Boolean);
      const hist = Array.isArray(a.history) && a.history.length ? '<ul class="enrichment-sublist">' + a.history.map((r) => '<li>' + esc([r.year, r.total != null ? 'Total ' + money(r.total) : '', r.owner_info || r.owner || ''].filter(Boolean).join(' · ')) + '</li>').join('') + '</ul>' : '';
      dd = (parts.length ? '<p class="enrichment-inline">' + esc(parts.join(' · ')) + '</p>' : '') + hist;
    } else if (spec.kind === 'deeds') {
      const list = Array.isArray(entry.value) ? entry.value : [];
      dd = list.length ? '<ul class="deed-list">' + list.map((deed) => {
        const bp = [deed.book ? 'Book ' + deed.book : '', deed.page ? 'Page ' + deed.page : ''].filter(Boolean).join(', ');
        const top = [bp ? '<strong>' + esc(bp) + '</strong>' : '', deed.type ? esc(deed.type) : '', deed.instrument_number ? 'Inst. #' + esc(deed.instrument_number) : '', deed.sale_date ? 'Sale date: ' + esc(deed.sale_date) : '', deed.recorded_date ? 'Recorded: ' + esc(deed.recorded_date) : '', deed.price != null ? 'Price: ' + esc(money(deed.price)) : ''].filter(Boolean).join(' · ');
        const parties = (deed.grantor ? '<div>Grantor: ' + esc(deed.grantor) + '</div>' : '') + (deed.grantee ? '<div>Grantee: ' + esc(deed.grantee) + '</div>' : '');
        return '<li class="deed-item"><div>' + (top || 'Recorded deed') + '</div>' + parties + '</li>';
      }).join('') + '</ul>' : '—';
    } else {
      dd = esc(entry.value);
    }
    return '<div><dt>' + esc(spec.label) + '</dt><dd>' + dd + '</dd></div>';
  }).join('');
  if (unlocked) {
    return '<section class="card enrichment-card is-unlocked" data-enrichment-state="unlocked"><h2>County public records (PRESS) <span class="enrichment-badge is-unlocked">Unlocked</span></h2>' +
      '<p class="disclaimer">Source: ' + esc(e.source || 'Cape May County PRESS') + (e.fetched_date ? ' · fetched ' + esc(e.fetched_date) : '') + '</p>' +
      '<dl class="enrichment-fields">' + dlRows + '</dl></section>';
  }
  const cta = pw.checkoutAvailable
    ? '<div class="paywall-cta" data-paywall="locked"><p class="paywall-copy">Full county PRESS records are available for this parcel. Unlock once for ' + esc(PRICE_DISPLAY) + ' — instant access via card or Apple Pay, no account required.</p>' +
      '<form class="paywall-form" method="POST" action="/property/checkout"><input type="hidden" name="pin" value="' + esc(d.pin) + '">' +
      '<button type="submit" class="paywall-btn" data-act="property-unlock" data-pin="' + esc(d.pin) + '">Unlock full report — ' + esc(PRICE_DISPLAY) + '</button></form><p class="paywall-err" role="alert" hidden></p></div>'
    : '<div class="paywall-cta is-unavailable" data-paywall="unconfigured"><p class="paywall-copy">Supplemental county PRESS records are available for this parcel, but checkout is not available yet.</p>' +
      '<button type="button" class="paywall-btn" disabled aria-disabled="true">Unlock full report — ' + esc(PRICE_DISPLAY) + '</button>' +
      '<p class="paywall-note">Online checkout is not configured on this server yet. No payment can be taken here.</p></div>';
  return '<section class="card enrichment-card is-locked" data-enrichment-state="locked"><h2>County public records (PRESS) <span class="enrichment-badge is-locked">Locked</span></h2>' +
    '<dl class="enrichment-fields">' + dlRows + '</dl>' + cta + '</section>';
}
async function startCheckout(pin, btn, errEl) {
  if (!pin) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Opening checkout…'; }
  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
  try {
    const r = await fetch('/api/property/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await r.json();
    if (data && data.ok && data.url) {
      window.location.assign(data.url);
      return;
    }
    throw new Error((data && (data.note || data.error)) || 'Checkout is not available yet.');
  } catch (err) {
    if (errEl) {
      errEl.textContent = String(err && err.message ? err.message : 'Unable to start checkout.');
      errEl.hidden = false;
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Unlock full report — ' + PRICE_DISPLAY; }
  }
}
function computeClientCompStats(ns) {
  const raw = Array.isArray(ns && ns.sales) ? ns.sales : [];
  const radiusM = Number(ns && ns.radius_m) > 0 ? Number(ns.radius_m) : 1200;
  const nomMax = Number(ns && ns.nominal_price_max) >= 0 ? Number(ns.nominal_price_max) : 100;
  const prices = raw.map((x) => Number(x && x.price)).filter((p) => Number.isFinite(p) && p > 0);
  const rLbl = Math.round(radiusM).toLocaleString('en-US') + ' m';
  const nLbl = '$' + Math.round(nomMax).toLocaleString('en-US');
  if (!prices.length) {
    return {
      count: 0, sufficient: false, small_sample: false, small_sample_caveat: null,
      median: null, mean: null, median_formula: null, mean_formula: null,
      empty_note: 'Not enough recorded nearby sales within ' + rLbl + ' to compute a median or average sale price (0 arm\\u2019s-length sales in the current extract; nominal transfers excluded). No figure is computed or fabricated.',
    };
  }
  const sorted = prices.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const w = sorted.length === 1 ? "arm's-length sale" : "arm's-length sales";
  const tail = 'of the ' + sorted.length + ' ' + w + ' within ' + rLbl + ' shown below; nominal transfers (' + nLbl + ' or less) excluded.';
  return {
    count: sorted.length, sufficient: true, small_sample: sorted.length <= 2,
    small_sample_caveat: sorted.length === 1
      ? "Small-sample caveat: only 1 recorded arm's-length sale was found within " + rLbl + '. A single nearby sale is too small a sample to read as a market trend.'
      : sorted.length === 2
        ? "Small-sample caveat: only 2 recorded arm's-length sales were found within " + rLbl + '. A two-sale sample is very small and sensitive to outliers.'
        : null,
    median, mean,
    median_formula: 'Median ' + tail,
    mean_formula: 'Average (mean) ' + tail,
    empty_note: null,
  };
}
function renderEstimatesPanel(d) {
  const ns = d && d.sections && d.sections.nearby_sales;
  if (!ns || typeof ns !== 'object') return '';
  const est = (d.sections && d.sections.estimates) || null;
  const our = (est && est.our_figures) || computeClientCompStats(ns);
  const avm = (est && Array.isArray(est.third_party)) ? est.third_party : [];
  const honesty = (est && est.honesty_note) || ESTIMATES_HONESTY;
  let figures = '';
  if (!our.sufficient) {
    figures = '<div class="estimates-empty" data-estimates-state="empty"><p>' + esc(our.empty_note || '') + '</p></div>';
  } else {
    figures = '<div class="estimates-grid" data-estimates-state="' + (our.small_sample ? 'small-sample' : 'computed') + '">' +
      '<div class="estimate-stat"><span class="estimate-name">Median sale price</span><strong class="estimate-value" data-estimate-stat="median">' + esc(money(our.median)) + '</strong><p class="estimate-formula">' + esc(our.median_formula || '') + '</p></div>' +
      '<div class="estimate-stat"><span class="estimate-name">Average (mean) sale price</span><strong class="estimate-value" data-estimate-stat="mean">' + esc(money(our.mean)) + '</strong><p class="estimate-formula">' + esc(our.mean_formula || '') + '</p></div>' +
      '</div>' +
      (our.small_sample && our.small_sample_caveat ? '<p class="estimate-caveat" role="note">' + esc(our.small_sample_caveat) + '</p>' : '');
  }
  const sales = Array.isArray(ns.sales) ? ns.sales : [];
  const list = '<h3 class="estimates-subhead">Recorded comparable sales (' + esc(our.count) + ')</h3>' +
    (sales.length
      ? '<ul class="comp-sales-list">' + sales.map((x) => '<li>' + esc(x.address || '') + (x.town ? ' (' + esc(x.town) + ')' : '') + ' — ' + money(x.price) + (x.date ? ' · ' + esc(x.date) : '') + (x.distance_m != null ? ' · ' + esc(x.distance_m) + ' m away' : '') + '</li>').join('') + '</ul>'
      : '<p class="field-unavailable">No arm\\u2019s-length sales recorded nearby in the current extract.</p>');
  const avmHtml = avm.length
    ? '<div class="avm-section" data-avm-section="true"><h3 class="estimates-subhead">Third-party automated estimates</h3>' +
      '<p class="disclaimer">External automated references where source terms permit — not an appraisal or valuation.</p>' +
      '<ul class="avm-list">' + avm.map((row) => {
        if (row && row.available && Number.isFinite(Number(row.value))) {
          return '<li class="avm-row is-available" data-avm-source="' + esc(row.sourceId || '') + '" data-avm-status="available"><strong>' + esc(row.label || (row.source + ' estimate')) + '</strong>: <span class="avm-value">' + esc(money(row.value)) + '</span>' + (row.retrievedDate ? ' <span class="avm-date">· Retrieved ' + esc(row.retrievedDate) + '</span>' : '') + '</li>';
        }
        return '<li class="avm-row is-unavailable" data-avm-source="' + esc((row && row.sourceId) || '') + '" data-avm-status="' + esc((row && row.status) || 'unavailable') + '"><span>' + esc((row && row.label) || ((row && row.source ? row.source : 'Third-party') + ' estimate — not available')) + '</span></li>';
      }).join('') + '</ul></div>'
    : '';
  return '<section class="card estimates-panel" data-estimates-panel="true"><h2>' + esc(ns.label || 'Verified comparable sales — the set, not a valuation') + '</h2>' +
    (ns.note ? '<p>' + esc(ns.note) + '</p>' : '') +
    '<p class="estimates-honesty">' + esc(honesty) + '</p>' +
    figures + list + avmHtml + '</section>';
}
function renderAgentCompCta(d) {
  if (!d || typeof d !== 'object') return '';
  const qs = new URLSearchParams();
  if (d.pin) qs.set('pin', String(d.pin).trim());
  if (d.address) qs.set('address', String(d.address).trim());
  const href = qs.toString() ? AGENT_COMP_PATH_CLIENT + '?' + qs.toString() : AGENT_COMP_PATH_CLIENT;
  return '<section class="card agent-comp-cta" data-agent-comp-cta="true"><h2>' + esc(AGENT_COMP_CTA_CLIENT) + '</h2>' +
    '<p>Public records and automated sales statistics are not a valuation. Request a personal comparable market analysis from a local Cape May County agent.</p>' +
    '<p><a class="agent-comp-btn" href="' + esc(href) + '">Request a local agent comp</a></p></section>';
}
async function loadReport(pin) {
  $('#report').innerHTML = '<p>Loading report…</p>';
  const r = await fetch('/api/property/report?pin=' + encodeURIComponent(pin));
  const d = await r.json();
  if (!d.ok) { $('#report').innerHTML = '<p>' + esc(d.note || d.error || 'Report unavailable.') + '</p>'; return; }
  const h = d.headline;
  const floodTile = (h.flood.status === 'live' || h.flood.status === 'stored') ? ('Zone ' + (h.flood.zone || '—') + (h.flood.sfha ? ' · SFHA' : ' · not SFHA')) : (h.flood.status === 'no_polygon' ? 'No NFHL polygon here — see Flood & elevation' : h.flood.label);
  const lotTile = h.lot && h.lot.acres != null ? (h.lot.acres + ' acres' + (h.lot.land_desc ? ' (' + h.lot.land_desc + ')' : '')) : (h.lot && h.lot.land_desc ? h.lot.land_desc : '—');
  const landTile = h.land.in_window ? (h.land.character_class || '—') : h.land.label;
  const tiles = [
    tile('Flood', floodTile),
    tile('Assessment (total)', money(h.assessment.total)),
    tile('Last sale', h.last_sale.nominal ? ('Nominal transfer' + (h.last_sale.date ? ' · ' + h.last_sale.date : '')) : money(h.last_sale.price) + (h.last_sale.date ? ' · ' + h.last_sale.date : '')),
    tile('Local records', 'Not in free feeds — see Still needed'),
    tile('Land character', landTile),
    tile('Tenure', h.tenure_years == null ? '—' : h.tenure_years + ' years'),
    tile('Lot', lotTile),
  ].join('');
  const registry = card('Registry check',
    '<p>' + esc(d.registry.line) + '</p><ul>' +
    d.registry.labels.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>' +
    '<p><a href="' + esc(d.registry.official_url) + '">Official NJSP Megan\\'s Law registry</a></p>');
  const band =
    '<div class="report-band"><img src="/brand/cape-may-dispatch-badge.png" alt="Cape May Dispatch logo">' +
    '<div><p class="rb-wm">CAPE MAY DISPATCH</p>' +
    '<p class="rb-tag">Coastal Intelligence &amp; Dispatch</p></div></div>';
  $('#report').dataset.ssrPin = d.pin || '';
  $('#report').innerHTML =
    band +
    '<header class="report-head"><h1>' + esc(d.address) + '</h1>' +
    '<p>' + esc(d.town) + ' · Block ' + esc(d.block_lot.block) + ', Lot ' + esc(d.block_lot.lot) +
    ' · PIN ' + esc(d.pin) + '</p><p class="disclaimer">' + esc(d.disclaimer) + '</p></header>' +
    '<div class="tiles">' + tiles + '</div>' +
    renderEnrichment(d) +
    card('Last sale', rows({ price: money(h.last_sale.price), date: h.last_sale.date, sales_code: h.last_sale.sales_code, note: h.last_sale.code_note })) +
    card('Assessment', rows({ land: money(h.assessment.land), improvements: money(h.assessment.improvements), total: money(h.assessment.total) })) +
    card('Building', rows(d.sections.building)) +
    card('Land (Land Watch)', rows(h.land)) +
    card('Flood & elevation', rows({ flood: h.flood, elevation: h.elevation })) +
    card('Ownership', rows(d.sections.ownership)) +
    renderEstimatesPanel(d) +
    renderAgentCompCta(d) +
    card('Event history', '<p>' + esc(d.event_history.label) + '</p>') +
    (d.sections.local_records ? card('Local records', '<p>' + esc(d.sections.local_records) + '</p>') : '') +
    (d.sections.sensitive_places ? card(d.sections.sensitive_places.label || 'No Second Amendment Zones',
      (d.sections.sensitive_places.within_place ? '<p>This parcel is inside the mapped footprint of ' + esc(d.sections.sensitive_places.within_place) + '.</p>' : '') +
      (d.sections.sensitive_places.nearest ? '<p>Nearest mapped place: ' + esc(d.sections.sensitive_places.nearest.name || '') + (d.sections.sensitive_places.nearest.category ? ' (' + esc(d.sections.sensitive_places.nearest.category) + ')' : '') + (d.sections.sensitive_places.nearest.distance_m != null ? ' — ' + esc(d.sections.sensitive_places.nearest.distance_m) + ' m away' : '') + '</p>' : '') +
      '<p>' + (d.sections.sensitive_places.in_drug_free_school_zone ? 'In a drug-free school zone (within 1,000 ft of a school) — N.J.S.A. 2C:35-7.' : 'Not in a mapped drug-free school zone.') + '</p>' +
      (d.sections.sensitive_places.note ? '<p>' + esc(d.sections.sensitive_places.note) + '</p>' : '')) : '') +
    '<section class="card flag"><h2>' + esc(${JSON.stringify(STILL_NEEDED_HEADING)}) + '</h2><p>' + esc(d.still_needed) + '</p></section>' +
    registry +
    '<footer class="sources"><p>' + esc(d.sources) + '</p>' +
    '<div class="report-foot"><p class="rf-site">CAPE MAY DISPATCH</p>' +
    '<p class="rf-url">Live report: https://capemaydispatch.com/property?pin=' + esc(d.pin) + '</p>' +
    '<p>To download this report, use your browser\\'s Print → Save as PDF.</p></div></footer>';
}
$('#report').addEventListener('submit', (e) => {
  const form = e.target.closest('.paywall-form');
  if (!form) return;
  e.preventDefault();
  const pinInput = form.querySelector('input[name="pin"]');
  const btn = form.querySelector('button[type="submit"]');
  const errEl = form.parentElement ? form.parentElement.querySelector('.paywall-err') : null;
  void startCheckout(pinInput ? pinInput.value : '', btn, errEl);
});
$('#go').addEventListener('click', search);
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
let typeTimer = 0;
$('#q').addEventListener('input', () => { clearTimeout(typeTimer); if ($('#q').value.trim().length < 3) return; typeTimer = setTimeout(search, 200); });
const startPin = new URLSearchParams(window.location.search).get('pin');
const ssrPin = $('#report') ? $('#report').dataset.ssrPin : '';
if (startPin && ssrPin !== startPin) loadReport(startPin);
`;

export function renderPropertyHtml({
  report = null,
  reportError = null,
  unlocked = false,
  env = process.env,
  checkoutAvailable,
  checkoutCancelled = false,
  checkoutError = null,
  unlockJustCompleted = false,
} = {}) {
  const ssrPinAttr =
    report && report.ok !== false && report.pin
      ? ` data-ssr-pin="${escapeHtml(report.pin)}"`
      : '';
  const reportBody = report
    ? renderPropertyReportMarkup(report, {
        unlocked,
        env,
        checkoutAvailable,
        checkoutCancelled,
        checkoutError,
        unlockJustCompleted,
      })
    : reportError
      ? `<p role="alert">${escapeHtml(reportError)}</p>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>Property File — Cape May Dispatch</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<style>
  :root { --bg:#f7f5f0; --panel:#ffffff; --border:#d8d2c4; --text:#1c2330; --muted:#5b6472; --accent:#0e7490; --flag:#fef3c7; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--text); font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height:1.6; }
  .wrap { max-width:860px; margin:0 auto; padding:24px 18px 56px; }
  header.site { display:flex; justify-content:space-between; gap:12px; padding-bottom:16px; margin-bottom:20px; border-bottom:1px solid var(--border); }
  .brand { font-weight:700; color:var(--text); text-decoration:none; display:flex; align-items:center; gap:10px; }
  .brand .lh-mark { width:38px; height:38px; }
  .brand-mark { width:36px; height:36px; border-radius:8px; }
  .report-band { display:flex; align-items:center; gap:14px; background:#050d17; border-radius:12px; padding:14px 18px; margin:20px 0 4px; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .report-band img { width:52px; height:52px; border-radius:9px; }
  .rb-wm { color:#fff; font-weight:800; letter-spacing:0.12em; font-size:1.05rem; margin:0; }
  .rb-tag { color:#3fd0c8; font-size:0.72rem; font-weight:700; letter-spacing:0.28em; text-transform:uppercase; margin:2px 0 0; }
  .report-foot { background:#050d17; border-radius:12px; padding:14px 18px; margin-top:16px; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .report-foot p { color:#c7d3dc; margin:0; }
  .report-foot .rf-site { color:#fff; font-weight:800; letter-spacing:0.1em; font-size:0.95rem; }
  .report-foot .rf-url { color:#3fd0c8; margin:2px 0 4px; font-size:0.85rem; word-break:break-all; }
  nav a { color:var(--muted); text-decoration:none; margin-left:14px; font-size:0.9rem; }
  h1 { font-size:1.7rem; line-height:1.25; margin:0 0 6px; }
  .search { display:flex; gap:8px; margin:18px 0; }
  .search input { flex:1; padding:12px; border-radius:8px; border:1px solid var(--border); font-size:1rem; }
  button { background:var(--accent); color:#fff; font-weight:700; border:0; border-radius:8px; padding:12px 18px; font-size:1rem; cursor:pointer; }
  .result { display:block; width:100%; text-align:left; background:var(--panel); color:var(--text); border:1px solid var(--border); margin:8px 0; font-weight:600; }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; margin:20px 0; }
  .tile { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }
  .tile span { display:block; color:var(--muted); font-size:0.82rem; text-transform:uppercase; letter-spacing:0.04em; }
  .tile strong { display:block; margin-top:4px; font-size:1.02rem; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin:16px 0; }
  .card h2 { margin:0 0 10px; font-size:1.15rem; }
  .enrichment-card { border-color:var(--accent); }
  .enrichment-badge { display:inline-block; font-size:0.75rem; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; padding:2px 8px; border-radius:999px; margin-left:8px; vertical-align:middle; }
  .enrichment-badge.is-locked { background:#fef3c7; color:#78350f; }
  .enrichment-badge.is-unlocked { background:#dcfce7; color:#14532d; }
  .locked-blur { display:inline-block; min-width:11ch; padding:1px 8px; border-radius:4px; background:#cbd5e1; color:transparent; filter:blur(4px); user-select:none; -webkit-user-select:none; pointer-events:none; }
  .field-unavailable { color:var(--muted); font-style:italic; }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
  .paywall-cta { margin-top:16px; padding:14px 16px; border-radius:10px; background:#f0f9ff; border:1px solid #bae6fd; }
  .paywall-cta.is-unavailable { background:#f8fafc; border-color:var(--border); }
  .paywall-copy { margin:0 0 10px; font-weight:600; }
  .paywall-note { margin:8px 0 0; color:var(--muted); font-size:0.9rem; }
  .paywall-err { margin:8px 0 0; color:#b91c1c; font-size:0.9rem; font-weight:600; }
  .paywall-ok { margin:0 0 12px; padding:10px 12px; border-radius:8px; background:#dcfce7; color:#14532d; font-weight:600; }
  .paywall-btn:disabled { background:#94a3b8; cursor:not-allowed; opacity:0.85; }
  .enrichment-inline { margin:0 0 6px; }
  .enrichment-sublist { margin:4px 0 0; padding-left:18px; }
  .deed-list { list-style:none; padding:0; margin:4px 0 0; }
  .deed-item { border-top:1px solid var(--border); padding:6px 0; }
  .deed-item:first-child { border-top:0; padding-top:0; }
  .estimates-honesty { margin:0 0 12px; color:var(--muted); font-size:0.92rem; }
  .estimates-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:12px; margin:12px 0; }
  .estimate-stat { background:#f8fafc; border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
  .estimate-name { display:block; color:var(--muted); font-size:0.8rem; font-weight:700; text-transform:uppercase; letter-spacing:0.05em; }
  .estimate-value { display:block; margin-top:4px; font-size:1.35rem; color:var(--text); }
  .estimate-formula { margin:6px 0 0; font-size:0.86rem; color:var(--muted); line-height:1.45; }
  .estimate-caveat { margin:10px 0 12px; padding:10px 12px; border-radius:8px; background:var(--flag); border:1px solid #f59e0b; font-size:0.92rem; }
  .estimates-empty { margin:10px 0 12px; padding:12px 14px; border-radius:8px; background:#f8fafc; border:1px solid var(--border); color:var(--muted); }
  .estimates-empty p { margin:0; }
  .estimates-subhead { margin:16px 0 6px; font-size:0.96rem; color:var(--text); }
  .comp-sales-list { margin:6px 0 0; padding-left:20px; }
  .avm-section { margin-top:16px; padding-top:12px; border-top:1px solid var(--border); }
  .avm-list { list-style:none; padding:0; margin:6px 0 0; }
  .avm-row { padding:6px 0; border-top:1px solid #ede9df; }
  .avm-row:first-child { border-top:0; padding-top:0; }
  .avm-row.is-unavailable { color:var(--muted); font-style:italic; }
  .avm-value { font-weight:700; }
  .avm-date { color:var(--muted); font-size:0.88rem; }
  .agent-comp-cta { border-color:var(--accent); background:#f0f9ff; }
  .agent-comp-btn { display:inline-block; background:var(--accent); color:#fff; font-weight:700; text-decoration:none; border-radius:8px; padding:11px 18px; font-size:0.98rem; }
  .agent-comp-btn:hover { opacity:0.92; }
  .flag { background:var(--flag); }
  .disclaimer { color:var(--muted); }
  dl div { display:flex; gap:12px; padding:4px 0; }
  dt { min-width:170px; color:var(--muted); text-transform:capitalize; }
  dd { margin:0; flex:1; }
  .sources { color:var(--muted); font-size:0.78rem; margin-top:28px; border-top:1px solid var(--border); padding-top:12px; }
  ${LIGHTHOUSE_CSS}
  @media print {
    body { background:#fff; }
    .search, header.site nav, #results, .paywall-form, .paywall-btn, .agent-comp-cta { display:none; }
    .card, .tile { break-inside:avoid; border-color:#999; }
    .wrap { max-width:none; padding:0; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav aria-label="Site navigation"><a href="/">Live Map</a><a href="/news">News</a><a href="/dispatch">Dispatch</a><a href="/submit">Share media</a></nav>
    </header>
    <main>
      <h1>Property File</h1>
      <p>One address in, one report out — ${PROPERTY_DISCLAIMER}</p>
      <div class="search">
        <input id="q" type="text" placeholder="Street address or PAMS PIN, e.g. 4 Moore Rd" aria-label="Search by address or PIN">
        <button id="go" type="button">Search</button>
      </div>
      <div id="results" aria-live="polite"></div>
      <div id="report" aria-live="polite"${ssrPinAttr}>${reportBody}</div>
      <p>To download a report, open it above and use your browser's Print → Save as PDF.</p>
    </main>
  </div>
  <script src="/property/app.js" defer></script>
</body>
</html>`;
}

export function renderPropertyJs() {
  return CLIENT_JS;
}

function isSecureRequest(req, env = process.env) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;
  if (req?.socket?.encrypted) return true;
  return isPublicExposure(env);
}

function resolvePublicOrigin(req, env = process.env) {
  const explicit = String(env?.GEV_PUBLIC_ORIGIN || env?.PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (explicit) {
    try {
      const u = new URL(explicit);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    } catch {
      /* fall through */
    }
  }
  const host = String(req?.headers?.host || '').trim();
  const proto = isSecureRequest(req, env) ? 'https' : 'http';
  if (host && SAFE_HOST_RE.test(host)) {
    return `${proto}://${host}`;
  }
  return isPublicExposure(env)
    ? 'https://capemaydispatch.com'
    : 'http://localhost:4173';
}

function isCrossOriginPost(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return false;
  const host = String(req?.headers?.host || '').trim();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() !== host.toLowerCase();
  } catch {
    return true;
  }
}

function wantsJsonResponse(req, pathname) {
  if (pathname.startsWith('/api/')) return true;
  const accept = String(req?.headers?.accept || '').toLowerCase();
  const ct = String(req?.headers?.['content-type'] || '').toLowerCase();
  return ct.includes('application/json') || accept.includes('application/json');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export async function fetchSidecarReport(pin, { baseUrl, fetchImpl }) {
  const url = `${baseUrl}/api/property/report?pin=${encodeURIComponent(pin)}`;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'gods-eye-view-property-page',
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data, rawText: text };
  } catch (error) {
    return {
      ok: false,
      status: 502,
      data: {
        ok: false,
        error: 'sidecar_unavailable',
        detail: String(error?.message || error),
      },
      rawText: '',
    };
  }
}

export function createPropertyPageHandler({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  sidecarFetch = null,
  stripeFetch = null,
  avmFetch = null,
  avmAdapters = null,
  avmCache = null,
  avmTimeoutMs = undefined,
  avmResolver = null,
  sidecarUrl = null,
  stripeApiBase = STRIPE_API_BASE,
  now = Date.now,
  allowCheckout = makeRateLimiter({
    windowMs: 60_000,
    max: 20,
    globalMax: 200,
  }),
} = {}) {
  const fetchSidecar = sidecarFetch || fetchImpl;
  const fetchStripe = stripeFetch || fetchImpl;
  const resolvedAvmResolver =
    typeof avmResolver === 'function'
      ? avmResolver
      : createAvmResolver({
          adapters: avmAdapters || defaultAvmAdapters(),
          fetchImpl: avmFetch || fetchImpl,
          ...(avmCache ? { cache: avmCache } : {}),
          ...(avmTimeoutMs !== undefined ? { timeoutMs: avmTimeoutMs } : {}),
          now,
        });
  const resolvedSidecar = resolveSidecarUrl(
    sidecarUrl == null ? env : { SIDECAR_URL: sidecarUrl },
  );

  return async function handlePropertyRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    // 1. Static client script: GET/HEAD /property/app.js
    if (pathname === '/property/app.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {
          ...BROWSER_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
        });
        res.end('Method Not Allowed');
        return true;
      }
      res.writeHead(200, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(req.method === 'HEAD' ? undefined : renderPropertyJs());
      return true;
    }

    // 2. Public report JSON proxy with server-side redaction: GET/HEAD /api/property/report
    if (pathname === '/api/property/report') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          Allow: 'GET, HEAD',
          'Cache-Control': 'private, no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
        return true;
      }
      const rawPin = url.searchParams.get('pin') || '';
      const pin = normalizePin(rawPin);
      if (!pin) {
        sendJson(res, 400, { ok: false, error: 'invalid_pin' });
        return true;
      }
      const upstream = await fetchSidecarReport(pin, {
        baseUrl: resolvedSidecar,
        fetchImpl: fetchSidecar,
      });
      if (!upstream.ok || !upstream.data || typeof upstream.data !== 'object') {
        const status = upstream.status || 502;
        const payload = upstream.data || {
          ok: false,
          error: 'sidecar_unavailable',
        };
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(payload));
        return true;
      }
      const reportPin = normalizePin(upstream.data.pin) || pin;
      const unlocked = isPinUnlockedForRequest(req, reportPin, { env, now });
      const withEstimates = await attachReportEstimates(upstream.data, {
        avmResolver: resolvedAvmResolver,
      });
      const redacted = redactReportEnrichment(withEstimates, { unlocked, env });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(redacted));
      return true;
    }

    // 3. Stripe Checkout creation: POST /property/checkout & /api/property/checkout
    if (
      pathname === '/property/checkout' ||
      pathname === '/api/property/checkout'
    ) {
      if (req.method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          Allow: 'POST',
          'Cache-Control': 'private, no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
        return true;
      }
      if (isCrossOriginPost(req)) {
        sendJson(res, 403, { ok: false, error: 'cross_origin_forbidden' });
        return true;
      }
      if (!allowCheckout(clientKey(req))) {
        sendJson(
          res,
          429,
          { ok: false, error: 'rate_limited' },
          { 'Retry-After': '60' },
        );
        return true;
      }
      let rawBody;
      try {
        rawBody = (
          await readRequestBodyCapped(req, MAX_CHECKOUT_BODY_BYTES)
        ).toString('utf8');
      } catch (err) {
        const status = err?.code === 'BODY_TOO_LARGE' ? 413 : 400;
        sendJson(res, status, { ok: false, error: 'invalid_request_body' });
        return true;
      }
      const ct = String(req.headers?.['content-type'] || '').toLowerCase();
      let pinInput = '';
      if (ct.includes('application/json')) {
        try {
          pinInput = JSON.parse(rawBody || '{}')?.pin || '';
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_json' });
          return true;
        }
      } else {
        pinInput = new URLSearchParams(rawBody || '').get('pin') || '';
      }
      const pin = normalizePin(pinInput);
      if (!pin) {
        sendJson(res, 400, { ok: false, error: 'invalid_pin' });
        return true;
      }
      const paywallCfg = getPaywallConfig(env);
      if (!paywallCfg.configured) {
        sendJson(res, 503, {
          ok: false,
          configured: false,
          error: 'checkout_not_available',
          note: 'Checkout is not available yet.',
        });
        return true;
      }
      if (isPinUnlockedForRequest(req, pin, { env, now })) {
        const target = `/property?pin=${encodeURIComponent(pin)}`;
        if (wantsJsonResponse(req, pathname)) {
          sendJson(res, 200, { ok: true, alreadyUnlocked: true, url: target });
        } else {
          res.writeHead(303, {
            ...BROWSER_HEADERS,
            Location: target,
            'Cache-Control': 'private, no-store',
          });
          res.end();
        }
        return true;
      }
      const upstream = await fetchSidecarReport(pin, {
        baseUrl: resolvedSidecar,
        fetchImpl: fetchSidecar,
      });
      if (!upstream.ok || !upstream.data || upstream.data.ok === false) {
        sendJson(res, upstream.status === 404 ? 404 : 502, {
          ok: false,
          error:
            upstream.status === 404
              ? 'parcel_not_found'
              : 'sidecar_unavailable',
        });
        return true;
      }
      if (!hasAnyAvailableEnrichmentField(upstream.data.enrichment)) {
        sendJson(res, 409, {
          ok: false,
          error: 'enrichment_unavailable',
          note: 'No supplemental PRESS records are available for this parcel.',
        });
        return true;
      }
      const origin = resolvePublicOrigin(req, env);
      const encodedPin = encodeURIComponent(pin);
      // Leave {CHECKOUT_SESSION_ID} unencoded so Stripe substitutes the live session ID.
      const successUrl = `${origin}/property?pin=${encodedPin}&session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${origin}/property?pin=${encodedPin}&checkout=cancelled`;
      const session = await createStripeCheckoutSession({
        pin,
        address: upstream.data.address || '',
        successUrl,
        cancelUrl,
        env,
        fetchImpl: fetchStripe,
        apiBase: stripeApiBase,
      });
      if (!session.ok) {
        sendJson(res, session.status === 503 ? 503 : 502, {
          ok: false,
          error: session.error,
          note: 'Unable to start checkout right now. Please try again shortly.',
        });
        return true;
      }
      if (wantsJsonResponse(req, pathname)) {
        sendJson(res, 200, {
          ok: true,
          sessionId: session.id,
          url: session.url,
        });
      } else {
        res.writeHead(303, {
          ...BROWSER_HEADERS,
          Location: session.url,
          'Cache-Control': 'private, no-store',
        });
        res.end();
      }
      return true;
    }

    // 4. Property File page: GET/HEAD /property (empty search shell or SSR ?pin=...)
    if (pathname !== '/property') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }

    const rawPin = url.searchParams.get('pin');
    if (rawPin == null || !String(rawPin).trim()) {
      res.writeHead(200, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(req.method === 'HEAD' ? undefined : renderPropertyHtml());
      return true;
    }

    const pin = normalizePin(rawPin);
    if (!pin) {
      res.writeHead(400, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : renderPropertyHtml({ reportError: 'Invalid parcel PIN.' }),
      );
      return true;
    }

    const sessionId = String(url.searchParams.get('session_id') || '').trim();
    const checkoutCancelled = url.searchParams.get('checkout') === 'cancelled';
    const unlockJustCompleted = url.searchParams.get('unlocked') === '1';
    let checkoutError = null;

    // Server-side Checkout Session confirmation before issuing any unlock cookie.
    if (sessionId && req.method === 'GET') {
      if (!readUnlockSecret(env)) {
        checkoutError =
          'Checkout confirmation is not available on this server yet.';
      } else {
        const lookup = await retrieveStripeCheckoutSession(sessionId, {
          env,
          fetchImpl: fetchStripe,
          apiBase: stripeApiBase,
        });
        const verified = lookup.ok
          ? verifyPaidCheckoutSession(lookup.session, pin)
          : { ok: false, reason: lookup.error };
        if (verified.ok) {
          const existingPins = getUnlockedPinsFromRequest(req, { env, now });
          existingPins.add(pin);
          const setCookie = buildUnlockSetCookieHeader(existingPins, {
            env,
            now,
            secure: isSecureRequest(req, env),
          });
          if (setCookie) {
            res.writeHead(303, {
              ...BROWSER_HEADERS,
              'Set-Cookie': setCookie,
              Location: `/property?pin=${encodeURIComponent(pin)}&unlocked=1`,
              'Cache-Control': 'private, no-store',
            });
            res.end();
            return true;
          }
        }
        checkoutError =
          'We could not verify payment for that checkout session. No unlock was granted.';
      }
    }

    const upstream = await fetchSidecarReport(pin, {
      baseUrl: resolvedSidecar,
      fetchImpl: fetchSidecar,
    });
    if (!upstream.ok || !upstream.data || typeof upstream.data !== 'object') {
      const status = upstream.status === 404 ? 404 : 502;
      const msg =
        status === 404
          ? 'Parcel not found in the Cape May County property store.'
          : 'Property store is temporarily unavailable. Please try again shortly.';
      res.writeHead(status, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : renderPropertyHtml({ reportError: msg }),
      );
      return true;
    }

    const reportPin = normalizePin(upstream.data.pin) || pin;
    const unlocked = isPinUnlockedForRequest(req, reportPin, { env, now });
    const withEstimates = await attachReportEstimates(upstream.data, {
      avmResolver: resolvedAvmResolver,
    });
    const html = renderPropertyHtml({
      report: withEstimates,
      unlocked,
      env,
      checkoutCancelled,
      checkoutError,
      unlockJustCompleted: unlockJustCompleted && unlocked,
    });
    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : html);
    return true;
  };
}

export const handlePropertyRequest = createPropertyPageHandler();

export function installPropertyRoutes(server) {
  server.middlewares.use((req, res, next) => {
    handlePropertyRequest(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Property page failed.' }));
        }
      });
  });
}
