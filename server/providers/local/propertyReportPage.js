/**
 * Home Property Report service page:
 *   GET / HEAD  /property-report
 *
 * Explains what the Cape May Dispatch Home Property Report contains,
 * notes the agent white-label option ("ask for a quote"), sends report
 * orders into the existing /property flow (no payment on this page),
 * and offers the shared intake form with service=property-report-question
 * for questions.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import {
  artworkSlot,
  renderIntakeForm,
  renderServicePageShell,
} from './servicePageShell.js';

export function renderPropertyReportHtml() {
  const body = `
    <section class="page-hero">
      <p class="eyebrow">Home Property Report</p>
      <h1>One Cape May County address in, one clear report out.</h1>
      <p class="lead">Before you buy, insure, list, or renovate a home in Cape May County, see the public record and local history in one plain-English sheet.</p>
      ${artworkSlot('property-report-hero', 'Home Property Report illustration')}
      <div class="cta-row">
        <a class="btn" href="/property">Open Property File</a>
        <a class="btn is-quiet" href="#property-report-questions">Ask a question</a>
      </div>
    </section>

    <section class="card">
      <h2>What the report contains</h2>
      <p>Every Property File pulls from county, state, federal, and Cape May Dispatch records and labels each source honestly — never guessing where a public feed is blank.</p>
      <ul>
        <li><strong>Parcel details:</strong> Block, lot, PAMS PIN, lot size, land description, and recorded building facts.</li>
        <li><strong>Assessment:</strong> Current county roll land value, improvement value, and total assessment.</li>
        <li><strong>Deed and sales history:</strong> Recorded deed date, last sale price, sales code, and plain-English transfer notes.</li>
        <li><strong>FEMA flood-zone position:</strong> Stored-first NFHL flood zone and Special Flood Hazard Area (SFHA) standing.</li>
        <li><strong>Incident history near the address:</strong> Nearby public-safety and local event history from our own Cape May Dispatch record.</li>
        <li><strong>Nearby sales:</strong> Recent arm&rsquo;s-length sales near the parcel for local context.</li>
        <li><strong>Address-specific storm and flood risk:</strong> Ground elevation, land character, and coastal storm/flood exposure notes.</li>
      </ul>
      ${artworkSlot('property-report-contents', 'Sample report sections preview artwork')}
      <p class="muted">Prepared from public records. A Property File is not a title commitment, survey, or official flood certification. No payment is taken on this page — look up your address directly in <a href="/property">Property File</a>.</p>
      <div class="cta-row">
        <a class="btn" href="/property">Look up a property now</a>
      </div>
    </section>

    <section class="card upsell-note">
      <h2>For realtors and brokerages: white-label agent reports</h2>
      <p>Want to hand buyers or sellers a clean Property File carrying your name, brokerage logo, and contact block? We prepare white-label agent versions for Cape May County realtors and teams.</p>
      <p><strong>Pricing:</strong> Ask for a quote using the question form below and tell us how many listings you handle each season.</p>
    </section>

    ${renderIntakeForm({
      service: 'property-report-question',
      id: 'property-report-questions',
      heading: 'Have a question about a report or white-label setup?',
      intro:
        'To look up or print a report right now, go straight to Property File (/property). Use this form if you have a question about a specific parcel or want a quote for white-label agent reports.',
      submitLabel: 'Send question',
      addressLabel: 'Property address (optional)',
      addressRequired: false,
      detailsLabel: 'Your question',
      detailsPlaceholder:
        'Tell us what you are checking on, or mention if you are asking about white-label agent reports.',
      allowPhotos: true,
    })}
  `;
  return renderServicePageShell({
    title: 'Home Property Report',
    activeSlug: 'property-report',
    bodyHtml: body,
  });
}

export function createPropertyReportPageHandler() {
  return async function handlePropertyReportRequest(req, res) {
    let pathname = '/';
    try {
      pathname =
        new URL(req.url || '/', 'http://localhost').pathname.replace(
          /\/+$/,
          '',
        ) || '/';
    } catch {
      return false;
    }
    if (pathname !== '/property-report') return false;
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
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(req.method === 'HEAD' ? undefined : renderPropertyReportHtml());
    return true;
  };
}

export const handlePropertyReportRequest = createPropertyReportPageHandler();

export function installPropertyReportRoutes(server) {
  const handler = createPropertyReportPageHandler();
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Property Report page failed.' }));
        }
      });
  });
}
