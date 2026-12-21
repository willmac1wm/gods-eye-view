/**
 * Property Management Client Sign-Up service page:
 *   GET / HEAD  /property-management
 *
 * Portfolio alerts, turnover documentation, seasonal open/close packages,
 * storm documentation for insurance, and priority contractor requests.
 * Submits to the shared intake spine with service=property-management.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import {
  EXAMPLE_ADDRESS,
  artworkSlot,
  escapeHtml,
  renderIntakeForm,
  renderServicePageShell,
} from './servicePageShell.js';

export function renderPropertyManagementHtml() {
  const body = `
    <section class="page-hero">
      <p class="eyebrow">Property Management</p>
      <h1>Eyes on every shore house in your portfolio.</h1>
      <p class="lead">Built for Cape May County property managers, rental hosts, and multi-home owners who need fast local alerts, timestamped condition records, and reliable boots on the ground.</p>
      ${artworkSlot('property-management-hero', 'Property Management illustration')}
      <div class="cta-row">
        <a class="btn" href="#property-management-signup">Sign up your portfolio</a>
      </div>
    </section>

    <section class="card">
      <h2>What is included for property management clients</h2>
      <p>Pick the pieces your portfolio needs — ask for a quote based on your home count and seasonal schedule.</p>
      <ul>
        <li><strong>Portfolio alerts per property:</strong> Know quickly when a fire, flood, power outage, or severe weather warning hits near any address you manage.</li>
        <li><strong>Turnover documentation:</strong> Timestamped condition photos captured between guests or tenants so every handoff is documented.</li>
        <li><strong>Seasonal open and close packages with condition reports:</strong> Spring opening and fall winterizing walkthroughs paired with a written condition report.</li>
        <li><strong>Storm documentation for insurance:</strong> Timestamped exterior and interior photos right after coastal storms to support claims and owner updates.</li>
        <li><strong>Priority contractor requests:</strong> Direct scheduling priority for repairs and storm stabilization with our local contracting team.</li>
      </ul>
      ${artworkSlot('property-management-services', 'Portfolio documentation and seasonal packages artwork')}
      <p class="muted">No fixed tiers listed here — every portfolio is different. Ask for a quote below and we will put together a simple plan for your properties.</p>
    </section>

    ${renderIntakeForm({
      service: 'property-management',
      id: 'property-management-signup',
      heading: 'Sign up your portfolio',
      intro:
        'Share how many homes you manage and list their addresses below (one per line). We will follow up with a tailored quote.',
      submitLabel: 'Send portfolio sign-up',
      showAddressField: false,
      detailsLabel: 'Services needed and notes',
      detailsPlaceholder:
        'Tell us which services you want (portfolio alerts, turnover photos, seasonal open/close, storm documentation, priority repairs) and any timing notes.',
      extraFieldsHtml: `<label class="field"><span>Number of properties</span>
          <input type="number" name="propertyCount" min="1" max="5000" required placeholder="e.g. 6">
        </label>
        <label class="field"><span>Property addresses (one per line)</span>
          <textarea name="propertyAddresses" maxlength="4000" required placeholder="${escapeHtml(EXAMPLE_ADDRESS)}&#10;Enter one Cape May County address per line"></textarea>
        </label>`,
      allowPhotos: true,
    })}
  `;
  return renderServicePageShell({
    title: 'Property Management',
    activeSlug: 'property-management',
    bodyHtml: body,
  });
}

export function createPropertyManagementPageHandler() {
  return async function handlePropertyManagementRequest(req, res) {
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
    if (pathname !== '/property-management') return false;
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
    res.end(req.method === 'HEAD' ? undefined : renderPropertyManagementHtml());
    return true;
  };
}

export const handlePropertyManagementRequest =
  createPropertyManagementPageHandler();

export function installPropertyManagementRoutes(server) {
  const handler = createPropertyManagementPageHandler();
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ error: 'Property Management page failed.' }),
          );
        }
      });
  });
}
