/**
 * Property File page:
 *   GET / HEAD  /property        the light report page (no globe, no Cesium)
 *   GET         /property/app.js its client script (CSP: script-src 'self')
 *
 * Search hits the sidecar through the /api/property proxy mount and the
 * report renders in the design contract layout: header (address, town,
 * block/lot, pin, "prepared from public records" + not-a-title-commitment
 * disclaimer) -> headline tiles -> section cards -> the "Still needed"
 * flag -> registry card with its standing labels -> ONE small-print
 * sources block at the bottom. Citations live in that block, not inline.
 *
 * Print is the download path: the print CSS below makes the browser's
 * Print / Save-as-PDF produce the clean sheet. There is no server PDF.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { LIGHTHOUSE_CSS, lighthouseMarkSvg } from './lighthouseMark.js';

export const PROPERTY_DISCLAIMER =
  'Prepared from public records. This is not a title commitment, survey, or flood certification.';
export const STILL_NEEDED_HEADING =
  'Still needed from licensed professionals / official searches';

const CLIENT_JS = `
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (v) => v == null ? '—' : '$' + Number(v).toLocaleString('en-US');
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
  $('#report').innerHTML =
    band +
    '<header class="report-head"><h1>' + esc(d.address) + '</h1>' +
    '<p>' + esc(d.town) + ' · Block ' + esc(d.block_lot.block) + ', Lot ' + esc(d.block_lot.lot) +
    ' · PIN ' + esc(d.pin) + '</p><p class="disclaimer">' + esc(d.disclaimer) + '</p></header>' +
    '<div class="tiles">' + tiles + '</div>' +
    card('Last sale', rows({ price: money(h.last_sale.price), date: h.last_sale.date, sales_code: h.last_sale.sales_code, note: h.last_sale.code_note })) +
    card('Assessment', rows({ land: money(h.assessment.land), improvements: money(h.assessment.improvements), total: money(h.assessment.total) })) +
    card('Building', rows(d.sections.building)) +
    card('Land (Land Watch)', rows(h.land)) +
    card('Flood & elevation', rows({ flood: h.flood, elevation: h.elevation })) +
    card('Ownership', rows(d.sections.ownership)) +
    (d.sections.nearby_sales ? card(d.sections.nearby_sales.label || 'Nearby sales',
      (d.sections.nearby_sales.note ? '<p>' + esc(d.sections.nearby_sales.note) + '</p>' : '') +
      (Array.isArray(d.sections.nearby_sales.sales) && d.sections.nearby_sales.sales.length
        ? '<ul>' + d.sections.nearby_sales.sales.map((x) => '<li>' + esc(x.address || '') + (x.town ? ' (' + esc(x.town) + ')' : '') + ' — ' + money(x.price) + (x.date ? ' · ' + esc(x.date) : '') + (x.distance_m != null ? ' · ' + esc(x.distance_m) + ' m away' : '') + '</li>').join('') + '</ul>'
        : '<p>No arm\u2019s-length sales recorded nearby in the current extract.</p>')) : '') +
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
$('#go').addEventListener('click', search);
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
let typeTimer = 0;
$('#q').addEventListener('input', () => { clearTimeout(typeTimer); if ($('#q').value.trim().length < 3) return; typeTimer = setTimeout(search, 200); });
const startPin = new URLSearchParams(window.location.search).get('pin');
if (startPin) loadReport(startPin);
`;

export function renderPropertyHtml() {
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
  .flag { background:var(--flag); }
  .disclaimer { color:var(--muted); }
  dl div { display:flex; gap:12px; padding:4px 0; }
  dt { min-width:150px; color:var(--muted); text-transform:capitalize; }
  dd { margin:0; }
  .sources { color:var(--muted); font-size:0.78rem; margin-top:28px; border-top:1px solid var(--border); padding-top:12px; }
  ${LIGHTHOUSE_CSS}
  @media print {
    body { background:#fff; }
    .search, header.site nav, #results { display:none; }
    .card, .tile { break-inside:avoid; border-color:#999; }
    .wrap { max-width:none; padding:0; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav aria-label="Site navigation"><a href="/">Live Map</a><a href="/news">News</a><a href="/broadcast">Broadcast</a><a href="/submit">Share media</a></nav>
    </header>
    <main>
      <h1>Property File</h1>
      <p>One address in, one report out — ${PROPERTY_DISCLAIMER}</p>
      <div class="search">
        <input id="q" type="text" placeholder="Street address or PAMS PIN, e.g. 4 Moore Rd" aria-label="Search by address or PIN">
        <button id="go" type="button">Search</button>
      </div>
      <div id="results" aria-live="polite"></div>
      <div id="report" aria-live="polite"></div>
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

export function createPropertyPageHandler() {
  return async function handlePropertyRequest(req, res) {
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
    if (pathname !== '/property' && pathname !== '/property/app.js')
      return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }
    const isJs = pathname.endsWith('.js');
    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': isJs
        ? 'text/javascript; charset=utf-8'
        : 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(
      req.method === 'HEAD'
        ? undefined
        : isJs
          ? renderPropertyJs()
          : renderPropertyHtml(),
    );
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
