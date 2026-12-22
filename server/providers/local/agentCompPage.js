/**
 * Stage 4 Local Agent Comp funnel page and server-side owner-match helper:
 *   GET / HEAD  /agent-comp
 *
 * PRIVACY RULE (hard requirement):
 *   This page NEVER displays, pre-fills, echoes, or confirms the parcel
 *   owner's name, email, or any PRESS enrichment value — to anyone, at any
 *   step, including in HTML, JSON, success messages, or error messages.
 *   Only the public property address and PAMS PIN from the report link are
 *   shown and pre-filled. The visitor enters their own name, email, phone,
 *   and explicit call consent.
 *
 *   Owner matching (`evaluateOwnerMatch`) runs strictly server-side during
 *   POST /intake and emits ONLY a boolean/`'unknown'` flag (`owner_match`).
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { sanitizeReportText } from '../../../src/publicExposure.mjs';
import { normalizePin } from './propertyPaywall.js';
import {
  EXAMPLE_ADDRESS,
  escapeHtml,
  renderServicePageShell,
} from './servicePageShell.js';

export const AGENT_COMP_PATH = '/agent-comp';
export const AGENT_COMP_CTA_TEXT =
  "Want a local agent's own comp for this property?";
export const AGENT_COMP_CONSENT_LABEL =
  "I'm OK with having one of your agents call me";

const MAX_ADDRESS_CHARS = 300;

const NAME_PREFIXES = new Set([
  'MR',
  'MRS',
  'MS',
  'MISS',
  'MX',
  'DR',
  'PROF',
  'REV',
]);

const NAME_SUFFIXES = new Set([
  'JR',
  'SR',
  'II',
  'III',
  'IV',
  'V',
  'ESQ',
  'MD',
  'PHD',
  'DDS',
  'CPA',
]);

const OWNER_NOISE_TOKENS = new Set([
  'AND',
  'ET',
  'AL',
  'UX',
  'ETAL',
  'ETUX',
  'HW',
  'TRUST',
  'TR',
  'TRST',
  'TRUSTEE',
  'TRUSTEES',
  'REV',
  'REVOCABLE',
  'IRREVOCABLE',
  'LIVING',
  'FAMILY',
  'ESTATE',
  'OF',
  'THE',
  'LLC',
  'INC',
  'CORP',
  'CO',
  'LP',
  'LLP',
  'LTD',
  'PA',
  'PC',
  'ASSN',
  'ASSOC',
  'HOLDINGS',
  'PROPERTIES',
  'REALTY',
  'GROUP',
  'PARTNERS',
  'PARTNERSHIP',
  'ENTERPRISES',
  'C',
  'O',
]);

function normalizeTextForTokens(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toUpperCase()
    .replace(/['’`]/g, '');
}

function splitCleanTokens(
  text,
  { dropPrefixes = false, dropOwnerNoise = false } = {},
) {
  const raw = normalizeTextForTokens(text)
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
  if (!raw) return [];
  const tokens = raw.split(/\s+/);
  const out = [];
  for (const tok of tokens) {
    if (!tok) continue;
    if (NAME_SUFFIXES.has(tok)) continue;
    if (dropPrefixes && NAME_PREFIXES.has(tok)) continue;
    if (dropOwnerNoise && OWNER_NOISE_TOKENS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

/**
 * Normalize a PRESS owner_name string (e.g. "LAST, FIRST & FIRST2" or
 * "LAST FIRST & FIRST2") into matchable full-word tokens (length >= 2),
 * excluding legal/entity/connector filler words.
 */
export function normalizeOwnerTokens(ownerName) {
  return splitCleanTokens(ownerName, {
    dropPrefixes: true,
    dropOwnerNoise: true,
  }).filter((tok) => tok.length >= 2);
}

/**
 * Parse a visitor's entered full name into `{ surnameTokens, givenTokens }`.
 * Handles both "First [Middle] Last" and "Last, First [Middle]", plus
 * salutations, suffixes, apostrophes, and hyphenated surnames.
 *
 * Returns `null` for incomplete or ambiguous inputs (fewer than two name
 * parts, single-letter surname, or only single-letter given-name initials).
 */
export function parseVisitorName(visitorName) {
  const raw = String(visitorName ?? '').trim();
  if (!raw) return null;

  const commaIdx = raw.indexOf(',');
  if (commaIdx !== -1) {
    const left = raw.slice(0, commaIdx);
    const right = raw.slice(commaIdx + 1);
    const leftTokens = splitCleanTokens(left, {
      dropPrefixes: true,
      dropOwnerNoise: false,
    }).filter((t) => t !== 'AND');
    const rightTokens = splitCleanTokens(right, {
      dropPrefixes: true,
      dropOwnerNoise: false,
    }).filter((t) => t !== 'AND');
    // Only treat as "LAST, FIRST" when both sides have real tokens
    // (so "William Macomber, Jr." falls through to First Last parsing).
    if (leftTokens.length > 0 && rightTokens.length > 0) {
      if (leftTokens.some((t) => t.length < 2)) return null;
      const givenTokens = rightTokens.filter((t) => t.length >= 2);
      if (!givenTokens.length) return null;
      return { surnameTokens: leftTokens, givenTokens };
    }
  }

  // Keep hyphenated words intact while identifying the trailing surname word,
  // then split hyphenated parts into individual surname tokens so both
  // "Smith-Jones" and "Smith Jones" match consistently without false positives.
  const wordChunks = normalizeTextForTokens(raw)
    .replace(/[^A-Z0-9-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((chunk) => chunk.replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .filter((chunk) => {
      if (chunk === 'AND') return false;
      if (NAME_PREFIXES.has(chunk)) return false;
      if (NAME_SUFFIXES.has(chunk)) return false;
      return true;
    });

  if (wordChunks.length < 2) return null;

  const lastChunk = wordChunks[wordChunks.length - 1];
  const surnameTokens = lastChunk
    .split('-')
    .filter(Boolean)
    .filter((t) => !NAME_SUFFIXES.has(t));
  if (!surnameTokens.length || surnameTokens.some((t) => t.length < 2)) {
    return null;
  }

  const givenTokens = wordChunks
    .slice(0, -1)
    .flatMap((chunk) => chunk.split('-'))
    .filter(
      (t) => t.length >= 2 && !NAME_PREFIXES.has(t) && !NAME_SUFFIXES.has(t),
    );

  if (!givenTokens.length) return null;

  return { surnameTokens, givenTokens };
}

/**
 * Deterministic, case/punctuation-insensitive token comparator between a
 * visitor's entered name and a PRESS owner-of-record string.
 *
 * Matches ONLY when every visitor surname token and at least one full visitor
 * given-name token (length >= 2) appear as distinct tokens in the owner record.
 * Ambiguous or incomplete cases always resolve to `false` — never a guess.
 */
export function matchVisitorToOwnerName(visitorName, ownerName) {
  const ownerTokens = normalizeOwnerTokens(ownerName);
  if (ownerTokens.length < 2) return false;

  const parsedVisitor = parseVisitorName(visitorName);
  if (!parsedVisitor) return false;

  const remaining = new Map();
  for (const tok of ownerTokens) {
    remaining.set(tok, (remaining.get(tok) || 0) + 1);
  }

  for (const surnameTok of parsedVisitor.surnameTokens) {
    const count = remaining.get(surnameTok) || 0;
    if (count < 1) return false;
    remaining.set(surnameTok, count - 1);
  }

  return parsedVisitor.givenTokens.some(
    (givenTok) => (remaining.get(givenTok) || 0) >= 1,
  );
}

/**
 * Extract the Stage 1 PRESS owner-of-record string from a report model.
 * Internal server-side helper — callers MUST NEVER echo, log, or store
 * the returned value.
 */
export function extractOwnerNameFromReport(report) {
  if (!report || typeof report !== 'object') return null;
  const field =
    report.enrichment?.fields?.owner_name ??
    report.sections?.enrichment?.fields?.owner_name ??
    null;
  if (!field || typeof field !== 'object' || field.available !== true) {
    return null;
  }
  const value = typeof field.value === 'string' ? field.value.trim() : '';
  return value || null;
}

/**
 * Evaluate owner_match from a report model without exposing the owner name.
 * Returns `true`, `false`, or `'unknown'` when PRESS owner enrichment is
 * unavailable.
 */
export function evaluateOwnerMatch(visitorName, report) {
  const ownerName = extractOwnerNameFromReport(report);
  if (!ownerName) return 'unknown';
  return matchVisitorToOwnerName(visitorName, ownerName);
}

/**
 * Build the Property File -> Agent Comp funnel link carrying ONLY the public
 * property PIN and address. Never accepts or encodes enrichment values.
 */
export function buildAgentCompHref({ pin = '', address = '' } = {}) {
  const params = new URLSearchParams();
  const cleanPin = normalizePin(pin);
  const cleanAddress = sanitizeReportText(address).slice(0, MAX_ADDRESS_CHARS);
  if (cleanPin) params.set('pin', cleanPin);
  if (cleanAddress) params.set('address', cleanAddress);
  const qs = params.toString();
  return qs ? `${AGENT_COMP_PATH}?${qs}` : AGENT_COMP_PATH;
}

const AGENT_COMP_CSS = `
  .property-subject {
    border-left: 4px solid var(--teal);
    background: rgba(63, 208, 200, 0.08);
  }
  .property-subject dl {
    margin: 8px 0 0;
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 16px;
  }
  .property-subject dt {
    color: var(--muted);
    font-weight: 600;
    font-size: 0.9rem;
  }
  .property-subject dd {
    margin: 0;
    color: #f9fafb;
    font-weight: 600;
  }
  .consent-field {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 18px 0 16px;
    padding: 12px 14px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    cursor: pointer;
  }
  .consent-field input[type="checkbox"] {
    width: 18px;
    height: 18px;
    margin: 2px 0 0;
    flex-shrink: 0;
    accent-color: var(--accent);
  }
  .consent-field span {
    color: #f3f4f6;
    font-weight: 600;
    font-size: 0.96rem;
  }
`;

/**
 * Render the Agent Comp funnel page HTML.
 *
 * PRIVACY: Only `{ address, pin }` are read; any other keys on the argument
 * (such as an enrichment block or owner name) are completely ignored.
 */
export function renderAgentCompHtml({ address = '', pin = '' } = {}) {
  const cleanPin = normalizePin(pin) || '';
  const cleanAddress = sanitizeReportText(address).slice(0, MAX_ADDRESS_CHARS);

  const subjectCard =
    cleanAddress || cleanPin
      ? `<section class="card property-subject" data-agent-comp-subject="true">
      <h2>Property selected for your comp</h2>
      <dl>
        ${cleanAddress ? `<dt>Address</dt><dd>${escapeHtml(cleanAddress)}</dd>` : ''}
        ${cleanPin ? `<dt>Parcel PIN</dt><dd><code>${escapeHtml(cleanPin)}</code></dd>` : ''}
      </dl>
      ${cleanPin ? `<p class="muted" style="margin:10px 0 0"><a href="/property?pin=${escapeHtml(encodeURIComponent(cleanPin))}">Back to Property File report</a></p>` : ''}
    </section>`
      : '';

  const body = `
    <section class="page-hero">
      <p class="eyebrow">Local Agent Comp</p>
      <h1>${AGENT_COMP_CTA_TEXT}</h1>
      <p class="lead">Public records and automated nearby-sale statistics are useful context, not a valuation. Ask for a personal comparative market analysis prepared by a local Cape May County real estate agent.</p>
    </section>

    ${subjectCard}

    <section class="card" id="agent-comp-form">
      <h2>Request a local agent comp</h2>
      <p>Enter your own contact information below so a local agent can follow up with a tailored comp for this property.</p>
      <form method="post" action="/intake">
        <input type="hidden" name="service" value="agent-comp">
        <div class="hp-field" aria-hidden="true">
          <label>Leave this field blank
            <input type="text" name="gev_hp" value="" tabindex="-1" autocomplete="off">
          </label>
        </div>
        <label class="field"><span>Property address</span>
          <input type="text" name="address" maxlength="${MAX_ADDRESS_CHARS}" required value="${escapeHtml(cleanAddress)}" placeholder="${escapeHtml(EXAMPLE_ADDRESS)}">
        </label>
        <label class="field"><span>Parcel PIN</span>
          <input type="text" name="pin" maxlength="64" value="${escapeHtml(cleanPin)}" placeholder="e.g. 0504_94_6">
          <small>Pre-filled from your Property File report when available.</small>
        </label>
        <label class="field"><span>Your name</span>
          <input type="text" name="name" maxlength="120" required autocomplete="name" placeholder="Your full name">
        </label>
        <label class="field"><span>Your email</span>
          <input type="email" name="email" maxlength="160" required autocomplete="email" placeholder="you@example.com">
        </label>
        <label class="field"><span>Your phone number</span>
          <input type="tel" name="phone" maxlength="40" required autocomplete="tel" placeholder="609-555-0100">
        </label>
        <label class="field"><span>Notes (optional)</span>
          <textarea name="details" maxlength="4000" placeholder="Optional: your timeline, recent renovations, or the best time to call."></textarea>
        </label>
        <label class="consent-field">
          <input type="checkbox" name="consent" value="yes" required>
          <span>${AGENT_COMP_CONSENT_LABEL}</span>
        </label>
        <button class="btn" type="submit">Request a local agent comp</button>
      </form>
      <p class="muted" style="margin-top:12px">Your request is saved privately in pending-review status and reviewed personally before follow-up. Nothing you submit here is published publicly.</p>
    </section>
  `;

  return renderServicePageShell({
    title: 'Local Agent Comp',
    activeSlug: 'property-report',
    bodyHtml: body,
    extraCss: AGENT_COMP_CSS,
  });
}

export function createAgentCompPageHandler({ fetchReport = null } = {}) {
  return async function handleAgentCompPage(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== AGENT_COMP_PATH) return false;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }

    const pin = normalizePin(url.searchParams.get('pin')) || '';
    let address = sanitizeReportText(url.searchParams.get('address')).slice(
      0,
      MAX_ADDRESS_CHARS,
    );

    // If a visitor arrives with only ?pin= and an optional report fetcher is
    // provided, read ONLY the public parcel address — never any enrichment.
    if (pin && !address && typeof fetchReport === 'function') {
      try {
        const report = await fetchReport(pin);
        if (report && typeof report.address === 'string') {
          address = sanitizeReportText(report.address).slice(
            0,
            MAX_ADDRESS_CHARS,
          );
        }
      } catch {
        // Degrade gracefully with empty address; visitor can type it in.
      }
    }

    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
    });
    res.end(
      req.method === 'HEAD' ? undefined : renderAgentCompHtml({ address, pin }),
    );
    return true;
  };
}

export const handleAgentCompPage = createAgentCompPageHandler();

export function installAgentCompRoutes(server, deps = {}) {
  const handler = createAgentCompPageHandler(deps);
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Agent Comp page failed.' }));
        }
      });
  });
}
