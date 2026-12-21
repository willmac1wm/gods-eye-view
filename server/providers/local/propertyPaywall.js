/**
 * Stage 2 Property File paywall ($4.99) — pure server-side helpers:
 *   - HMAC-SHA256 signed unlock cookie (`gev_property_unlock`) scoped to PIN(s)
 *   - Direct Stripe Checkout REST API calls (form-encoded POST, zero npm deps)
 *   - Server-side Checkout Session verification (`payment_status === 'paid'`
 *     and `metadata.pin` match) before setting any unlock cookie
 *   - Server-side enrichment redaction so locked responses NEVER carry real
 *     PRESS values in HTML or JSON
 *   - Honest degradation when `STRIPE_SECRET_KEY` or `GEV_PROPERTY_UNLOCK_SECRET`
 *     is absent
 */
import crypto from 'node:crypto';

export const PROPERTY_UNLOCK_PRICE_CENTS = 499;
export const PROPERTY_UNLOCK_PRICE_DISPLAY = '$4.99';
export const PROPERTY_UNLOCK_COOKIE_NAME = 'gev_property_unlock';
export const PROPERTY_UNLOCK_MAX_AGE_SEC = 365 * 24 * 3600;
export const MAX_UNLOCKED_PINS = 100;
export const STRIPE_API_BASE = 'https://api.stripe.com/v1';

const PIN_RE = /^[0-9A-Za-z._-]{1,64}$/;
const STRIPE_SESSION_ID_RE = /^cs_(?:test_|live_)?[A-Za-z0-9_]{8,128}$/;

/** Ordered PRESS enrichment field metadata for both locked and unlocked views. */
export const ENRICHMENT_FIELD_SPECS = Object.freeze([
  Object.freeze({ key: 'owner_name', label: 'Owner of record', kind: 'text' }),
  Object.freeze({
    key: 'mailing_address',
    label: 'Mailing address',
    kind: 'text',
  }),
  Object.freeze({
    key: 'living_area_sqft',
    label: 'Living area',
    kind: 'sqft',
  }),
  Object.freeze({ key: 'year_built', label: 'Year built', kind: 'year' }),
  Object.freeze({
    key: 'tax_billed',
    label: 'Tax billed',
    kind: 'money',
    optionalIfAbsent: false,
  }),
  Object.freeze({
    key: 'lot_acres',
    label: 'Lot acreage (PRESS)',
    kind: 'acres',
    optionalIfAbsent: true,
  }),
  Object.freeze({
    key: 'lot_desc',
    label: 'Lot description (PRESS)',
    kind: 'text',
    optionalIfAbsent: true,
  }),
  Object.freeze({
    key: 'building_desc',
    label: 'Building description (PRESS)',
    kind: 'text',
    optionalIfAbsent: true,
  }),
  Object.freeze({
    key: 'property_class',
    label: 'Property class (PRESS)',
    kind: 'text',
    optionalIfAbsent: true,
  }),
  Object.freeze({
    key: 'zone',
    label: 'Zone (PRESS)',
    kind: 'text',
    optionalIfAbsent: true,
  }),
  Object.freeze({
    key: 'assessment',
    label: 'Assessment history (PRESS)',
    kind: 'assessment',
  }),
  Object.freeze({
    key: 'deeds',
    label: 'Deed references',
    kind: 'deeds',
  }),
]);

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const normalized = String(str || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const pad =
    normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

export function normalizePin(pin) {
  const s = String(pin ?? '').trim();
  if (!s || !PIN_RE.test(s)) return null;
  return s;
}

export function readStripeSecretKey(env = process.env) {
  return String(env?.STRIPE_SECRET_KEY || '').trim();
}

export function readUnlockSecret(env = process.env) {
  return String(env?.GEV_PROPERTY_UNLOCK_SECRET || '').trim();
}

export function getPaywallConfig(env = process.env) {
  const stripeConfigured = Boolean(readStripeSecretKey(env));
  const unlockSecretConfigured = Boolean(readUnlockSecret(env));
  return {
    configured: stripeConfigured && unlockSecretConfigured,
    stripeConfigured,
    unlockSecretConfigured,
    priceCents: PROPERTY_UNLOCK_PRICE_CENTS,
    priceDisplay: PROPERTY_UNLOCK_PRICE_DISPLAY,
  };
}

export function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * Create an HMAC-SHA256 signed unlock token naming one or more PAMS PINs.
 * Returns null when no signing secret is configured or no valid PINs exist.
 */
export function signUnlockToken(
  pins,
  {
    secret,
    env = process.env,
    now = Date.now,
    maxAgeSec = PROPERTY_UNLOCK_MAX_AGE_SEC,
  } = {},
) {
  const key = String(secret ?? readUnlockSecret(env)).trim();
  if (!key) return null;
  const list = Array.isArray(pins)
    ? pins
    : pins instanceof Set
      ? [...pins]
      : [pins];
  const deduped = [];
  const seen = new Set();
  for (const candidate of list) {
    const norm = normalizePin(candidate);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      deduped.push(norm);
    }
  }
  if (!deduped.length) return null;
  const bounded = deduped.slice(-MAX_UNLOCKED_PINS);
  const nowSec = Math.floor(now() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({
      v: 1,
      pins: bounded,
      iat: nowSec,
      exp: nowSec + Math.max(60, Math.floor(Number(maxAgeSec) || 0)),
    }),
  );
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', key).update(body).digest(),
  );
  return `${body}.${sig}`;
}

/**
 * Verify an HMAC-SHA256 signed unlock token. Returns `{ pins, pinList, iat, exp }`
 * when signature, structure, and expiry are all valid; otherwise null.
 */
export function verifyUnlockToken(
  token,
  { secret, env = process.env, now = Date.now } = {},
) {
  const key = String(secret ?? readUnlockSecret(env)).trim();
  if (!key) return null;
  const raw = String(token || '').trim();
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', key).update(body).digest(),
  );
  const actualBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(body).toString('utf8'));
    if (!payload || payload.v !== 1 || !Array.isArray(payload.pins)) {
      return null;
    }
    const nowSec = Math.floor(now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return null;
    }
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
      return null;
    }
    const pins = new Set();
    for (const p of payload.pins) {
      const norm = normalizePin(p);
      if (norm) pins.add(norm);
    }
    if (!pins.size) return null;
    return {
      pins,
      pinList: [...pins],
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

export function getUnlockedPinsFromRequest(req, options = {}) {
  const cookies = parseCookies(req?.headers?.cookie);
  const token = cookies[PROPERTY_UNLOCK_COOKIE_NAME];
  if (!token) return new Set();
  const verified = verifyUnlockToken(token, options);
  return verified ? verified.pins : new Set();
}

export function isPinUnlockedForRequest(req, pin, options = {}) {
  const norm = normalizePin(pin);
  if (!norm) return false;
  return getUnlockedPinsFromRequest(req, options).has(norm);
}

export function buildUnlockSetCookieHeader(
  pins,
  {
    secret,
    env = process.env,
    now = Date.now,
    maxAgeSec = PROPERTY_UNLOCK_MAX_AGE_SEC,
    secure = false,
  } = {},
) {
  const token = signUnlockToken(pins, { secret, env, now, maxAgeSec });
  if (!token) return null;
  const parts = [
    `${PROPERTY_UNLOCK_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(60, Math.floor(Number(maxAgeSec) || 0))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * Create a Stripe Checkout Session ($4.99 one-time payment) via direct
 * form-encoded REST POST — no stripe npm package, no email/account gate.
 */
export async function createStripeCheckoutSession({
  pin,
  address = '',
  successUrl,
  cancelUrl,
  secretKey,
  env = process.env,
  fetchImpl = globalThis.fetch,
  apiBase = STRIPE_API_BASE,
} = {}) {
  const normalizedPin = normalizePin(pin);
  if (!normalizedPin) {
    return { ok: false, error: 'invalid_pin', status: 400 };
  }
  const key = String(secretKey ?? readStripeSecretKey(env)).trim();
  if (!key) {
    return { ok: false, error: 'stripe_not_configured', status: 503 };
  }
  if (!successUrl || !cancelUrl) {
    return { ok: false, error: 'missing_return_urls', status: 400 };
  }

  const cleanAddress = String(address || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const productName = cleanAddress
    ? `Cape May Dispatch Property File — ${cleanAddress} (PIN ${normalizedPin})`
    : `Cape May Dispatch Property File — PIN ${normalizedPin}`;

  const form = new URLSearchParams();
  form.set('mode', 'payment');
  form.set('line_items[0][price_data][currency]', 'usd');
  form.set(
    'line_items[0][price_data][unit_amount]',
    String(PROPERTY_UNLOCK_PRICE_CENTS),
  );
  form.set('line_items[0][price_data][product_data][name]', productName);
  form.set(
    'line_items[0][price_data][product_data][description]',
    'Full Cape May County PRESS public-record enrichment: owner of record, mailing address, living area, year built, assessment history, and deed references.',
  );
  form.set('line_items[0][quantity]', '1');
  form.set('success_url', successUrl);
  form.set('cancel_url', cancelUrl);
  form.set('metadata[pin]', normalizedPin);
  form.set('metadata[product]', 'property_file_enrichment');
  form.set('client_reference_id', normalizedPin);

  const base = String(apiBase || STRIPE_API_BASE).replace(/\/+$/, '');
  try {
    const response = await fetchImpl(`${base}/checkout/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!response.ok) {
      return {
        ok: false,
        error: 'stripe_checkout_failed',
        status: response.status,
        detail:
          data?.error?.message || `Stripe returned HTTP ${response.status}`,
      };
    }
    const url = typeof data?.url === 'string' ? data.url : '';
    const id = typeof data?.id === 'string' ? data.id : '';
    if (!id || !/^https:\/\//i.test(url)) {
      return {
        ok: false,
        error: 'stripe_invalid_session',
        status: 502,
      };
    }
    return { ok: true, id, url };
  } catch (error) {
    return {
      ok: false,
      error: 'stripe_unreachable',
      status: 502,
      detail: String(error?.message || error),
    };
  }
}

/**
 * Retrieve a Stripe Checkout Session server-side for payment confirmation.
 */
export async function retrieveStripeCheckoutSession(
  sessionId,
  {
    secretKey,
    env = process.env,
    fetchImpl = globalThis.fetch,
    apiBase = STRIPE_API_BASE,
  } = {},
) {
  const id = String(sessionId || '').trim();
  if (!STRIPE_SESSION_ID_RE.test(id)) {
    return { ok: false, error: 'invalid_session_id', status: 400 };
  }
  const key = String(secretKey ?? readStripeSecretKey(env)).trim();
  if (!key) {
    return { ok: false, error: 'stripe_not_configured', status: 503 };
  }
  const base = String(apiBase || STRIPE_API_BASE).replace(/\/+$/, '');
  try {
    const response = await fetchImpl(
      `${base}/checkout/sessions/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!response.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        error: 'stripe_session_lookup_failed',
        status: response.status,
      };
    }
    return { ok: true, session: data };
  } catch (error) {
    return {
      ok: false,
      error: 'stripe_unreachable',
      status: 502,
      detail: String(error?.message || error),
    };
  }
}

/**
 * Validate that a retrieved Stripe Checkout Session actually paid for the
 * requested parcel PIN before issuing an unlock cookie.
 */
export function verifyPaidCheckoutSession(session, expectedPin) {
  const normExpected = normalizePin(expectedPin);
  if (!normExpected) return { ok: false, reason: 'invalid_pin' };
  if (!session || typeof session !== 'object') {
    return { ok: false, reason: 'missing_session' };
  }
  if (session.payment_status !== 'paid') {
    return { ok: false, reason: 'not_paid' };
  }
  if (session.mode != null && session.mode !== 'payment') {
    return { ok: false, reason: 'wrong_mode' };
  }
  if (
    session.currency != null &&
    String(session.currency).toLowerCase() !== 'usd'
  ) {
    return { ok: false, reason: 'wrong_currency' };
  }
  if (
    session.amount_total != null &&
    Number(session.amount_total) < PROPERTY_UNLOCK_PRICE_CENTS
  ) {
    return { ok: false, reason: 'underpaid' };
  }
  const metaPin = normalizePin(session.metadata?.pin);
  if (!metaPin || metaPin !== normExpected) {
    return { ok: false, reason: 'pin_mismatch' };
  }
  return {
    ok: true,
    pin: normExpected,
    sessionId: typeof session.id === 'string' ? session.id : null,
  };
}

/**
 * Whether an enrichment object has `available === true` and at least one
 * individual PRESS field marked `available === true`.
 */
export function hasAnyAvailableEnrichmentField(enrichment) {
  if (!enrichment || typeof enrichment !== 'object') return false;
  if (enrichment.available !== true) return false;
  const fields = enrichment.fields;
  if (!fields || typeof fields !== 'object') return false;
  return Object.values(fields).some((entry) =>
    Boolean(entry && typeof entry === 'object' && entry.available === true),
  );
}

/**
 * Server-side enrichment sanitization.
 *
 * SECURITY RULE: when `unlocked` is false, this constructs a brand-new object
 * containing ONLY availability flags and counts — NEVER any real value from
 * PRESS (owner name, mailing address, sq ft, year built, tax billed, deeds,
 * assessment history).
 */
export function redactEnrichmentSection(enrichment, { unlocked = false } = {}) {
  if (!enrichment || typeof enrichment !== 'object') return null;

  const source = enrichment.source || 'Cape May County PRESS';
  const sourceUrl = enrichment.source_url || null;
  const fetchedAt = enrichment.fetched_at || null;
  const fetchedDate = enrichment.fetched_date || null;
  const rawFields =
    enrichment.fields && typeof enrichment.fields === 'object'
      ? enrichment.fields
      : {};

  if (!hasAnyAvailableEnrichmentField(enrichment)) {
    const emptyFields = {};
    for (const key of Object.keys(rawFields)) {
      emptyFields[key] = { value: null, available: false };
    }
    return {
      status: enrichment.status || 'unavailable',
      available: false,
      locked: false,
      unlocked: false,
      source,
      source_url: sourceUrl,
      fetched_at: fetchedAt,
      fetched_date: fetchedDate,
      cached: false,
      reason: enrichment.reason || null,
      label:
        enrichment.label ||
        `${source} enrichment unavailable — no supplemental fields are asserted here.`,
      fields: emptyFields,
    };
  }

  if (unlocked) {
    return {
      ...enrichment,
      available: true,
      locked: false,
      unlocked: true,
    };
  }

  // Locked view: strict allowlist reconstruction with value: null everywhere.
  const lockedFields = {};
  for (const [key, entry] of Object.entries(rawFields)) {
    const isAvail = Boolean(
      entry && typeof entry === 'object' && entry.available === true,
    );
    if (!isAvail) {
      lockedFields[key] = { value: null, available: false, locked: false };
    } else if (key === 'deeds') {
      const deedsList = Array.isArray(entry.value) ? entry.value : [];
      const hasSubFlags = deedsList.length > 0;
      lockedFields[key] = {
        value: null,
        available: true,
        locked: true,
        count: deedsList.length,
        hasBookPage: hasSubFlags
          ? deedsList.some((d) => Boolean(d?.book || d?.page))
          : Boolean(entry.hasBookPage),
        hasDates: hasSubFlags
          ? deedsList.some((d) => Boolean(d?.sale_date || d?.recorded_date))
          : Boolean(entry.hasDates),
        hasPrice: hasSubFlags
          ? deedsList.some((d) => d?.price != null)
          : Boolean(entry.hasPrice),
        hasGrantor: hasSubFlags
          ? deedsList.some((d) => Boolean(d?.grantor))
          : Boolean(entry.hasGrantor),
        hasGrantee: hasSubFlags
          ? deedsList.some((d) => Boolean(d?.grantee))
          : Boolean(entry.hasGrantee),
      };
    } else if (key === 'assessment') {
      lockedFields[key] = {
        value: null,
        available: true,
        locked: true,
        historyCount: Array.isArray(entry.value?.history)
          ? entry.value.history.length
          : 0,
      };
    } else {
      lockedFields[key] = { value: null, available: true, locked: true };
    }
  }

  return {
    status: enrichment.status === 'cached' ? 'cached' : 'live',
    available: true,
    locked: true,
    unlocked: false,
    source,
    source_url: sourceUrl,
    fetched_at: fetchedAt,
    fetched_date: fetchedDate,
    cached: Boolean(enrichment.cached),
    fields: lockedFields,
    note: `Supplemental ${source} records are available for this parcel. Unlock the full report (${PROPERTY_UNLOCK_PRICE_DISPLAY}) to view them.`,
  };
}

/**
 * Return a copy of a Property File report model with enrichment sanitized in
 * BOTH `report.enrichment` and `report.sections.enrichment`, plus a top-level
 * `paywall` status block for the renderer/client.
 */
export function redactReportEnrichment(
  report,
  { unlocked = false, env = process.env, checkoutAvailable } = {},
) {
  if (!report || typeof report !== 'object') return report;
  const rawEnrichment =
    report.enrichment ?? report.sections?.enrichment ?? null;
  const hasPaywalledData = hasAnyAvailableEnrichmentField(rawEnrichment);
  const isUnlocked = Boolean(unlocked && hasPaywalledData);
  const cfg = getPaywallConfig(env);
  const canCheckout =
    checkoutAvailable !== undefined
      ? Boolean(checkoutAvailable)
      : cfg.configured;
  const safeEnrichment = redactEnrichmentSection(rawEnrichment, {
    unlocked: isUnlocked,
  });

  const next = {
    ...report,
    paywall: {
      state: !hasPaywalledData
        ? 'unavailable'
        : isUnlocked
          ? 'unlocked'
          : 'locked',
      locked: hasPaywalledData && !isUnlocked,
      unlocked: isUnlocked,
      checkoutAvailable: hasPaywalledData && !isUnlocked ? canCheckout : false,
      priceCents: PROPERTY_UNLOCK_PRICE_CENTS,
      priceDisplay: PROPERTY_UNLOCK_PRICE_DISPLAY,
    },
  };

  if (safeEnrichment !== null || 'enrichment' in report) {
    next.enrichment = safeEnrichment;
  }
  if (report.sections && typeof report.sections === 'object') {
    next.sections = { ...report.sections };
    if (safeEnrichment !== null || 'enrichment' in report.sections) {
      next.sections.enrichment = safeEnrichment;
    }
  }
  return next;
}
