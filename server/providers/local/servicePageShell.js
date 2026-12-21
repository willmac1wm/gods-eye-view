/**
 * Shared dark-brand light-page shell and intake form renderer for
 * Cape May Dispatch service pages.
 *
 * Keeps /property-report, /contractor-request, /property-management,
 * /emergency-preparedness, and the intake confirmation page visually
 * unified with the existing lighthouse mark (lighthouseMark.js) and
 * dark brand styling (#0a0e17 / #111827 / #38bdf8 / #3fd0c8) — zero
 * inline scripts, zero external image hotlinks, and clearly-marked
 * artwork placeholder slots for future illustrations.
 */
import { LIGHTHOUSE_CSS, lighthouseMarkSvg } from './lighthouseMark.js';

export const EXAMPLE_ADDRESS =
  'Cape May County Courthouse, 4 Moore Rd, Cape May Court House, NJ 08210';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Clearly-marked placeholder slot where section artwork will drop in
 * later. Renders no broken image or hotlinked asset.
 */
export function artworkSlot(slotName, note = 'Drop section artwork here') {
  const slug = String(slotName || 'section').replace(/[^a-z0-9_-]/gi, '');
  return (
    `<!-- ARTWORK SLOT: ${slug} (${note}) -->\n` +
    `<div class="artwork-slot" data-artwork-slot="${escapeHtml(slug)}" aria-hidden="true"></div>`
  );
}

export const DARK_BRAND_CSS = `
  :root {
    --bg: #0a0e17;
    --bg-deep: #050d17;
    --panel: #111827;
    --panel-alt: #0f172a;
    --border: #1f2937;
    --text: #e5e7eb;
    --muted: #9ca3af;
    --accent: #38bdf8;
    --teal: #3fd0c8;
    --gold: #f5c542;
    --danger: #f87171;
    --warn: #fbbf24;
    --ok: #34d399;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    max-width: 900px;
    margin: 0 auto;
    padding: max(24px, env(safe-area-inset-top)) 20px max(56px, env(safe-area-inset-bottom));
  }
  header.site {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 16px;
    margin-bottom: 24px;
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    font-size: 1.05rem;
    color: var(--text);
    text-decoration: none;
  }
  .brand .lh-mark { width: 38px; height: 38px; }
  nav.site-nav {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    font-size: 0.9rem;
  }
  nav.site-nav a {
    color: var(--muted);
    text-decoration: none;
  }
  nav.site-nav a:hover, nav.site-nav a.active {
    color: var(--accent);
  }
  h1 {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 2rem;
    line-height: 1.2;
    margin: 0 0 10px;
    color: #f9fafb;
  }
  h2 {
    font-size: 1.22rem;
    margin: 26px 0 10px;
    color: #f9fafb;
  }
  h3 {
    font-size: 1.04rem;
    margin: 0 0 6px;
    color: #f3f4f6;
  }
  p, li, label {
    color: #d1d5db;
    font-size: 0.97rem;
  }
  ul { padding-left: 20px; margin: 8px 0 14px; }
  li { margin-bottom: 6px; }
  a { color: var(--accent); }
  .lead { font-size: 1.08rem; color: #e5e7eb; max-width: 720px; }
  .muted { color: var(--muted); }
  .eyebrow {
    font-size: 0.76rem;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--teal);
    margin: 0 0 6px;
  }
  .page-hero {
    background: linear-gradient(180deg, var(--bg-deep), var(--panel));
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 24px 22px;
    margin-bottom: 22px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
    gap: 14px;
    margin: 16px 0;
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
    margin: 16px 0;
  }
  .grid .card { margin: 0; }
  .card h2 { margin-top: 0; }
  .emergency-banner {
    border-left: 4px solid var(--danger);
    background: rgba(248, 113, 113, 0.08);
  }
  .notice-active {
    border-left: 4px solid var(--warn);
    background: rgba(251, 191, 36, 0.1);
  }
  .upsell-note {
    border-left: 4px solid var(--teal);
    background: rgba(63, 208, 200, 0.08);
  }
  .cta-row {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    margin-top: 14px;
  }
  .btn {
    display: inline-block;
    background: var(--accent);
    color: #082f49;
    font-weight: 700;
    border: 0;
    border-radius: 8px;
    padding: 11px 18px;
    font-size: 0.98rem;
    text-decoration: none;
    cursor: pointer;
  }
  .btn.is-quiet {
    background: transparent;
    color: var(--accent);
    border: 1px solid var(--accent);
  }
  .field {
    display: block;
    margin: 14px 0;
  }
  .field > span {
    display: block;
    font-weight: 600;
    margin-bottom: 5px;
    color: #f3f4f6;
  }
  .field small {
    display: block;
    color: var(--muted);
    font-size: 0.84rem;
    margin-top: 4px;
  }
  input[type="text"],
  input[type="number"],
  input[type="email"],
  input[type="tel"],
  select,
  textarea {
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }
  input[type="file"] {
    width: 100%;
    padding: 8px 0;
    color: var(--muted);
    font: inherit;
  }
  textarea { min-height: 110px; resize: vertical; }
  .hp-field {
    position: absolute;
    left: -9999px;
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
  .artwork-slot {
    display: none;
  }
  footer.site-footer {
    margin-top: 36px;
    padding-top: 18px;
    border-top: 1px solid var(--border);
    color: var(--muted);
    font-size: 0.84rem;
  }
  footer.site-footer p {
    color: var(--muted);
    font-size: 0.84rem;
    margin: 6px 0;
  }
  .footer-links {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    margin-top: 10px;
  }
  ${LIGHTHOUSE_CSS}
  @media print {
    body { background: #fff; color: #111; }
    header.site nav, .btn, form { display: none; }
    .card { break-inside: avoid; border-color: #999; background: #fff; }
    .wrap { max-width: none; padding: 0; }
  }
`;

const NAV_LINKS = [
  { href: '/home', slug: 'home', label: 'Home' },
  { href: '/', slug: 'map', label: 'Live Map' },
  { href: '/dispatch', slug: 'dispatch', label: 'Daily Brief' },
  {
    href: '/property-report',
    slug: 'property-report',
    label: 'Property Report',
  },
  {
    href: '/contractor-request',
    slug: 'contractor-request',
    label: 'Contractors',
  },
  {
    href: '/property-management',
    slug: 'property-management',
    label: 'Property Mgmt',
  },
  {
    href: '/emergency-preparedness',
    slug: 'emergency-preparedness',
    label: 'Preparedness',
  },
];

export function renderServicePageShell({
  title,
  activeSlug = '',
  bodyHtml,
  extraCss = '',
  scriptSrc = null,
}) {
  const nav = NAV_LINKS.map(({ href, slug, label }) => {
    const active =
      activeSlug === slug ? ' aria-current="page" class="active"' : '';
    return `<a href="${href}"${active}>${escapeHtml(label)}</a>`;
  }).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>${escapeHtml(title)} — Cape May Dispatch</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<style>
${DARK_BRAND_CSS}
${extraCss}
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav class="site-nav" aria-label="Site navigation">${nav}</nav>
    </header>
    <main>
      ${bodyHtml}
    </main>
    <footer class="site-footer">
      <p>Cape May Dispatch is an independent situational-awareness and local-services platform for Cape May County, New Jersey. It is not a 9-1-1 service: in an emergency, always dial 9-1-1.</p>
      <div class="footer-links">
        <a href="/home">Home</a>
        <a href="/">Live Map</a>
        <a href="/dispatch">Daily Dispatch</a>
        <a href="/property">Property File</a>
        <a href="/news">News</a>
        <a href="/submit">Share Media</a>
        <a href="/feedback">Feedback</a>
        <a href="/support">Support</a>
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
      </div>
    </footer>
  </div>
  ${scriptSrc ? `<script src="${escapeHtml(scriptSrc)}" defer></script>` : ''}
</body>
</html>`;
}

/**
 * Shared HTML form builder for any service backed by POST /intake.
 * Always includes the hidden `service` field, the off-screen `gev_hp`
 * honeypot input, and core name/contact/address/details fields.
 */
export function renderIntakeForm({
  service,
  id = '',
  heading,
  intro = '',
  submitLabel = 'Send request',
  addressLabel = 'Property address in Cape May County',
  addressRequired = false,
  detailsLabel = 'Details',
  detailsPlaceholder = 'Tell us what you need and the best time to reach you.',
  extraFieldsHtml = '',
  allowPhotos = true,
  photosLabel = 'Photos (optional — jpg, png, or webp, up to 50 MB each)',
  showAddressField = true,
}) {
  const enctype = allowPhotos ? ' enctype="multipart/form-data"' : '';
  const addressHtml = showAddressField
    ? `<label class="field"><span>${escapeHtml(addressLabel)}</span>
          <input type="text" name="address" maxlength="300" placeholder="${escapeHtml(EXAMPLE_ADDRESS)}"${addressRequired ? ' required' : ''}>
        </label>`
    : '';
  const photosHtml = allowPhotos
    ? `<label class="field"><span>${escapeHtml(photosLabel)}</span>
          <input type="file" name="photos" multiple accept="image/jpeg,image/png,image/webp">
          <small>Saved privately for review. Photos are never posted publicly.</small>
        </label>`
    : '';
  return `<section class="card"${id ? ` id="${escapeHtml(id)}"` : ''}>
      ${heading ? `<h2>${escapeHtml(heading)}</h2>` : ''}
      ${intro ? `<p>${escapeHtml(intro)}</p>` : ''}
      <form method="post" action="/intake"${enctype}>
        <input type="hidden" name="service" value="${escapeHtml(service)}">
        <div class="hp-field" aria-hidden="true">
          <label>Leave this field blank
            <input type="text" name="gev_hp" value="" tabindex="-1" autocomplete="off">
          </label>
        </div>
        ${extraFieldsHtml}
        <label class="field"><span>Your name</span>
          <input type="text" name="name" maxlength="120" required autocomplete="name">
        </label>
        <label class="field"><span>Email or phone number</span>
          <input type="text" name="contact" maxlength="160" required placeholder="you@example.com or 609-555-0100">
        </label>
        ${addressHtml}
        <label class="field"><span>${escapeHtml(detailsLabel)}</span>
          <textarea name="details" maxlength="4000" placeholder="${escapeHtml(detailsPlaceholder)}"></textarea>
        </label>
        ${photosHtml}
        <button class="btn" type="submit">${escapeHtml(submitLabel)}</button>
      </form>
      <p class="muted" style="margin-top:12px">Your request is saved privately in pending-review status. Nothing you send here is published publicly.</p>
    </section>`;
}
