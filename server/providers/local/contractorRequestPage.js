/**
 * Contractor Request service page:
 *   GET / HEAD  /contractor-request
 *
 * Work is performed by Essential Trade Contractors LLC, with photography
 * by Listing Pixl. Lists the four exact services and submits to the
 * shared intake spine with service=contractor-request.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { CONTRACTOR_JOB_TYPES } from './intake.js';
import {
  artworkSlot,
  escapeHtml,
  renderIntakeForm,
  renderServicePageShell,
} from './servicePageShell.js';

export function renderContractorRequestHtml() {
  const jobOptions = CONTRACTOR_JOB_TYPES.map(
    (job) =>
      `<option value="${escapeHtml(job.value)}">${escapeHtml(job.label)}</option>`,
  ).join('\n            ');

  const body = `
    <section class="page-hero">
      <p class="eyebrow">Contractor Request</p>
      <h1>Local hands on the ground in Cape May County.</h1>
      <p class="lead">Work is performed by <strong>Essential Trade Contractors LLC</strong>, with photography by <strong>Listing Pixl</strong>. Tell us what the house needs and we will follow up to schedule and quote the job.</p>
      ${artworkSlot('contractor-request-hero', 'Contractor Request illustration')}
      <div class="cta-row">
        <a class="btn" href="#contractor-form">Request a quote</a>
      </div>
    </section>

    <section class="card">
      <h2>Services we handle</h2>
      <p>Every job starts with a straightforward conversation and an estimate — ask for a quote.</p>
      <div class="grid">
        <article class="card">
          <h3>Handyman and small repairs</h3>
          <p>Doors, trim, railings, decks, hardware, drywall patches, and the small fixes that keep a shore house tight.</p>
        </article>
        <article class="card">
          <h3>Storm damage (board-up, tarping, cleanup)</h3>
          <p>Fast stabilization after coastal wind or flooding: board-ups, roof tarping, and yard or debris cleanup.</p>
        </article>
        <article class="card">
          <h3>Pre-listing punch list (getting a house ready to sell)</h3>
          <p>Walk-through repairs, touch-ups, and curb-appeal items knocked out before photos and showings.</p>
        </article>
        <article class="card">
          <h3>Drone roof and property inspection (photography via Listing Pixl)</h3>
          <p>Clear aerial photography of rooflines, flashing, siding, and exterior condition captured by Listing Pixl.</p>
        </article>
      </div>
      ${artworkSlot('contractor-request-services', 'Contractor services artwork')}
      <p class="muted">All contracting work is performed by Essential Trade Contractors LLC. Drone and property photography is provided by Listing Pixl. Ask for a quote for any project.</p>
    </section>

    ${renderIntakeForm({
      service: 'contractor-request',
      id: 'contractor-form',
      heading: 'Request a contractor quote',
      intro:
        'Pick the service below, add your address and contact details, and attach photos if you have them. Ask for a quote — there is no obligation.',
      submitLabel: 'Send contractor request',
      addressLabel: 'Property address in Cape May County',
      addressRequired: true,
      detailsLabel: 'What needs to be done?',
      detailsPlaceholder:
        'Describe the repair, storm damage, pre-listing list, or roof inspection details, plus your timing.',
      extraFieldsHtml: `<label class="field"><span>Service needed</span>
          <select name="jobType" required>
            <option value="">Select a service…</option>
            ${jobOptions}
          </select>
        </label>`,
      allowPhotos: true,
    })}
  `;
  return renderServicePageShell({
    title: 'Contractor Request',
    activeSlug: 'contractor-request',
    bodyHtml: body,
  });
}

export function createContractorRequestPageHandler() {
  return async function handleContractorRequestPage(req, res) {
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
    if (pathname !== '/contractor-request') return false;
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
    res.end(req.method === 'HEAD' ? undefined : renderContractorRequestHtml());
    return true;
  };
}

export const handleContractorRequestPage = createContractorRequestPageHandler();

export function installContractorRequestRoutes(server) {
  const handler = createContractorRequestPageHandler();
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Contractor Request page failed.' }));
        }
      });
  });
}
