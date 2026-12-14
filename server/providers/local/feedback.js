/**
 * Public feedback & votes board:
 *   GET / HEAD  /feedback          the board: approved ideas, vote buttons,
 *                                  and the submission form
 *   POST        /feedback/submit   a new idea, bug report or problem
 *   POST        /feedback/vote     a +1 for an approved idea
 *   GET         /api/feedback      the public board as JSON
 *
 * Modeled on the public feedback board at military-aircraft-tracker.com:
 * anyone may submit, submissions are reviewed before anything appears
 * publicly, and voting needs no account and stores no personal data —
 * votes are deduplicated with an anonymous hash.
 *
 * Submissions land in `.gev-data/feedback/` (the same private, git-ignored
 * data area as `.gev-data/media-submissions/`), in one JSON store:
 *
 *   { ideas: [...], votes: { [ideaId]: [voterHash, ...] } }
 *
 * A submission arrives with status `pending-review` and is never served —
 * not on the page, not in the JSON — until an operator approves it with
 * `scripts/feedback-review.mjs` (see docs/FEEDBACK.md). Statuses:
 * `pending-review` and `rejected` are private; `open`, `planned` and
 * `shipped` are public, with shipped ideas shown in their own section so
 * voters can see requests turning into features.
 *
 * Voting: the server sets one anonymous random cookie (`gev_fb_voter`)
 * and stores only the SHA-256 hash of its value against the idea. No IP
 * addresses, no accounts, no contact details are ever stored. A repeat
 * vote from the same hash is a no-op, never a second count.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { readRequestBodyCapped } from '../common/request.js';
import { clientKey } from '../common/rate-limit.js';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import { sanitizeReportText } from '../../../src/publicExposure.mjs';

export const FEEDBACK_TYPES = Object.freeze(['idea', 'bug', 'problem']);
export const PUBLIC_STATUSES = Object.freeze(['open', 'planned', 'shipped']);
export const VOTER_COOKIE = 'gev_fb_voter';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 140;
const MAX_DETAILS_CHARS = 2000;

export const FEEDBACK_DIR = path.join(process.cwd(), '.gev-data', 'feedback');
export const FEEDBACK_FILE = path.join(FEEDBACK_DIR, 'feedback.json');

/**
 * The starting list, written into the store the first time it is created
 * so the board is never empty on day one. Real candidates from the
 * project's own backlog, in plain words.
 */
export const SEED_IDEAS = Object.freeze([
  Object.freeze({
    id: 'seed-2d-map-front-door',
    type: 'idea',
    title: 'A faster 2D map as the front door (the 3D globe as drill-in)',
    details:
      'Open on a light 2D map of the county that loads fast on any phone. Keep the full 3D globe one tap deeper for anyone who wants it.',
  }),
  Object.freeze({
    id: 'seed-happening-now-strip',
    type: 'idea',
    title:
      'Happening-now strip on the homepage — current warnings and major incidents',
    details:
      'A live strip above the map showing what is happening in the county right now, without loading the whole globe first.',
  }),
  Object.freeze({
    id: 'seed-mobile-app',
    type: 'idea',
    title: 'Mobile app (iPhone/Android)',
    details:
      'A light app for the phone: incidents near you, your places, and alerts — without the heavy desktop map.',
  }),
  Object.freeze({
    id: 'seed-home-incident-alerts',
    type: 'idea',
    title: 'Slack or text alerts when a major incident is near your home',
    details:
      'A message the moment a structure fire, serious crash or water rescue is reported near your address — and only then.',
  }),
  Object.freeze({
    id: 'seed-scanner-archive',
    type: 'idea',
    title: 'Local scanner radio archive from our own receiver',
    details:
      'Every dispatch call recorded by our own receiver in the county, transcribed and searchable by street, town and call type.',
  }),
  Object.freeze({
    id: 'seed-property-file',
    type: 'idea',
    title: 'Property File reports for any county address',
    details:
      'One plain-English sheet per address: flood zone, elevation, taxes, sales history, what is on record — the closing-and-insurance picture.',
  }),
  Object.freeze({
    id: 'seed-aircraft-watchlist-alerts',
    type: 'idea',
    title: 'Email alerts when an aircraft from a watchlist is overhead',
    details:
      'Pick aircraft you care about and get an email when one of them is in the sky over the county.',
  }),
]);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function emptyStore() {
  return {
    ideas: SEED_IDEAS.map((seed) => ({
      ...seed,
      status: 'open',
      origin: 'seed',
      submittedAt: null,
    })),
    votes: {},
  };
}

/**
 * The feedback store: one JSON file, read-modify-write per change, written
 * through a temp file + rename so a crash never leaves a torn store.
 * `votes` maps idea id -> array of anonymous voter hashes; an idea's vote
 * count is the length of its array, so the count can never drift from the
 * dedup record.
 */
export function createFeedbackStore({ file = FEEDBACK_FILE } = {}) {
  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.ideas) && parsed.votes) return parsed;
    } catch {
      // Missing or unreadable store: start from the seed list below.
    }
    const fresh = emptyStore();
    save(fresh);
    return fresh;
  }
  function save(store) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  }
  const votesFor = (store, id) =>
    Array.isArray(store.votes[id]) ? store.votes[id] : [];
  const toPublic = (store, idea) => ({
    id: idea.id,
    type: idea.type,
    title: idea.title,
    details: idea.details,
    status: idea.status,
    votes: votesFor(store, idea.id).length,
  });

  return {
    file,
    /** Every idea including private ones — operator use only. */
    listAll() {
      return load().ideas;
    },
    /** Approved ideas only: open + planned first (most votes first), then shipped. */
    listPublic() {
      const store = load();
      const pub = store.ideas
        .filter((idea) => PUBLIC_STATUSES.includes(idea.status))
        .map((idea) => toPublic(store, idea));
      const byVotes = (a, b) => b.votes - a.votes;
      return {
        ideas: pub.filter((i) => i.status !== 'shipped').sort(byVotes),
        shipped: pub.filter((i) => i.status === 'shipped').sort(byVotes),
      };
    },
    /** A new submission. Always lands as pending-review, never public. */
    addSubmission({ type, title, details }) {
      const store = load();
      const idea = {
        id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        type,
        title,
        details,
        status: 'pending-review',
        origin: 'public',
        submittedAt: new Date().toISOString(),
      };
      store.ideas.push(idea);
      save(store);
      return idea;
    },
    /**
     * Cast one vote for a public, not-yet-shipped idea. Returns
     * { votes, alreadyVoted } or null when the idea is not votable
     * (unknown, pending, rejected or already shipped).
     */
    vote(id, voterHash) {
      const store = load();
      const idea = store.ideas.find((entry) => entry.id === id);
      if (!idea || !['open', 'planned'].includes(idea.status)) return null;
      const hashes = votesFor(store, id);
      if (hashes.includes(voterHash)) {
        return { votes: hashes.length, alreadyVoted: true };
      }
      hashes.push(voterHash);
      store.votes[id] = hashes;
      save(store);
      return { votes: hashes.length, alreadyVoted: false };
    },
    /** Operator moderation: move an idea to a new status. */
    setStatus(id, status) {
      const store = load();
      const idea = store.ideas.find((entry) => entry.id === id);
      if (!idea) return null;
      idea.status = status;
      idea.reviewedAt = new Date().toISOString();
      save(store);
      return idea;
    },
  };
}

/** SHA-256 of a value — the only form in which a voter is ever stored. */
export function hashVoter(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function voterTokenFrom(req) {
  const cookie = String(req.headers?.cookie || '');
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === VOTER_COOKIE) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/**
 * The anonymous hash identifying this voter. Prefers the random cookie
 * token; falls back to a hash of the connection key + user agent so a
 * cookie-less vote still dedups. Only the hash is ever stored.
 */
export function voterHashFor(req) {
  const token = voterTokenFrom(req);
  if (token) return hashVoter(`gev-fb-voter:${token}`);
  return hashVoter(
    `gev-fb-fallback:${clientKey(req)}|${String(req.headers?.['user-agent'] || '')}`,
  );
}

function ideaCard(idea) {
  const status =
    idea.status === 'planned'
      ? '<span class="badge planned">Planned</span>'
      : '';
  return `<article class="card idea" id="idea-${escapeHtml(idea.id)}">
    <div class="idea-main">
      <h3>${escapeHtml(idea.title)} ${status}</h3>
      ${idea.details ? `<p>${escapeHtml(idea.details)}</p>` : ''}
      <p class="meta">${escapeHtml(idea.type)} · ${idea.votes} vote${idea.votes === 1 ? '' : 's'}</p>
    </div>
    <form method="post" action="/feedback/vote" class="vote">
      <input type="hidden" name="id" value="${escapeHtml(idea.id)}">
      <button type="submit" aria-label="Vote for: ${escapeHtml(idea.title)}">+1</button>
      <span class="count">${idea.votes}</span>
    </form>
  </article>`;
}

export function renderFeedbackHtml({ ideas, shipped }) {
  const openList = ideas.length
    ? ideas.map(ideaCard).join('\n')
    : '<p>Nothing open for voting yet — send the first idea below.</p>';
  const shippedSection = shipped.length
    ? `<h2>Shipped</h2>
  <p>These were asked for here, and they are built.</p>
  ${shipped
    .map(
      (idea) => `<article class="card idea shipped">
    <div class="idea-main">
      <h3>${escapeHtml(idea.title)} <span class="badge shipped">Shipped</span></h3>
      ${idea.details ? `<p>${escapeHtml(idea.details)}</p>` : ''}
      <p class="meta">${escapeHtml(idea.type)} · ${idea.votes} vote${idea.votes === 1 ? '' : 's'}</p>
    </div>
  </article>`,
    )
    .join('\n')}`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>Feedback — Cape May Dispatch</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<style>
  :root { --bg:#0a0e17; --panel:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --accent:#38bdf8; --ok:#34d399; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--text); font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height:1.65; }
  .wrap { max-width:820px; margin:0 auto; padding:24px 20px 48px; }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding-bottom:18px; margin-bottom:24px; border-bottom:1px solid var(--border); }
  .brand { font-weight:700; color:var(--text); text-decoration:none; }
  nav { display:flex; flex-wrap:wrap; gap:14px; font-size:0.9rem; }
  nav a { color:var(--muted); text-decoration:none; }
  h1 { font-size:1.75rem; line-height:1.25; margin:0 0 8px; }
  h2 { margin-top:36px; }
  p, li, label { color:#d1d5db; font-size:0.96rem; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:16px 18px; margin:18px 0; }
  .idea { display:flex; gap:16px; align-items:flex-start; justify-content:space-between; }
  .idea h3 { margin:0 0 6px; font-size:1.05rem; }
  .idea p { margin:4px 0; }
  .meta { color:var(--muted); font-size:0.85rem; }
  .badge { font-size:0.72rem; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; border-radius:999px; padding:2px 8px; vertical-align:middle; }
  .badge.planned { background:rgba(56,189,248,0.15); color:var(--accent); }
  .badge.shipped { background:rgba(52,211,153,0.15); color:var(--ok); }
  .vote { display:flex; flex-direction:column; align-items:center; gap:4px; flex:none; }
  .vote button { background:var(--accent); color:#082f49; font-weight:700; border:0; border-radius:8px; padding:8px 14px; font-size:1rem; cursor:pointer; }
  .vote .count { font-weight:700; }
  a { color:var(--accent); }
  .field { display:block; margin:14px 0; }
  .field span { display:block; font-weight:600; margin-bottom:4px; }
  input[type="text"], select, textarea { width:100%; padding:10px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--text); }
  textarea { min-height:110px; }
  button.submit { background:var(--accent); color:#082f49; font-weight:700; border:0; border-radius:8px; padding:12px 20px; font-size:1rem; cursor:pointer; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">Cape May Dispatch</a>
      <nav aria-label="Site navigation">
        <a href="/">Live Map</a>
        <a href="/guide">Field Guide</a>
        <a href="/support">Support</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Use</a>
      </nav>
    </header>
    <main>
      <h1>// FEEDBACK</h1>
      <p>Vote on what we build next, or send a bug report, problem, or idea. Submissions are reviewed before anything appears publicly. No account needed. No personal data stored — votes are deduplicated with an anonymous hash.</p>
      <h2>Vote on what we build next</h2>
      ${openList}
      ${shippedSection}
      <h2>Send an idea, bug or problem</h2>
      <form method="post" action="/feedback/submit">
        <label class="field"><span>Kind</span>
          <select name="type">
            <option value="idea">Idea</option>
            <option value="bug">Bug report</option>
            <option value="problem">Problem</option>
          </select>
        </label>
        <label class="field"><span>Title</span>
          <input type="text" name="title" maxlength="${MAX_TITLE_CHARS}" required>
        </label>
        <label class="field"><span>Details</span>
          <textarea name="details" maxlength="${MAX_DETAILS_CHARS}"></textarea>
        </label>
        <button class="submit" type="submit">Send for review</button>
      </form>
      <p>Please do not put personal information in a submission — there is no way to reply to it. A person reads every submission before it can appear above.</p>
    </main>
  </div>
</body>
</html>`;
}

export function renderFeedbackSuccessHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Submission received — Cape May Dispatch</title>
</head>
<body>
  <main>
    <h1>Thanks — we got it.</h1>
    <p>Your submission was saved privately and is waiting for a person to review it. It is <strong>not</strong> public yet, and nothing has been posted anywhere.</p>
    <p><a href="/feedback">Back to the feedback board</a></p>
  </main>
</body>
</html>`;
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function jsonError(res, status, error) {
  json(res, status, { error });
}

/** Parse a urlencoded or JSON POST body into a plain field object. */
async function readFields(req) {
  const body = await readRequestBodyCapped(req, MAX_BODY_BYTES);
  const contentType = String(req.headers?.['content-type'] || '');
  const text = body.toString('utf8');
  if (/application\/json/i.test(contentType)) {
    const parsed = JSON.parse(text || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  }
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  return null;
}

const wantsJson = (req) =>
  /application\/json/i.test(String(req.headers?.['content-type'] || '')) ||
  /application\/json/i.test(String(req.headers?.accept || ''));

export function createFeedbackHandler({
  store = createFeedbackStore(),
  allowSubmit = makeRateLimiter({
    windowMs: 3600e3,
    max: 5,
    globalMax: 100,
  }),
  allowVote = makeRateLimiter({
    windowMs: 3600e3,
    max: 60,
    globalMax: 5000,
  }),
} = {}) {
  return async function handleFeedbackRequest(req, res) {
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
    const known = [
      '/feedback',
      '/feedback/submit',
      '/feedback/vote',
      '/api/feedback',
    ];
    if (!known.includes(pathname)) return false;

    if (pathname === '/feedback' || pathname === '/api/feedback') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {
          ...BROWSER_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
        });
        res.end('Method Not Allowed');
        return true;
      }
      const headers = { ...BROWSER_HEADERS, 'Cache-Control': 'no-store' };
      // Hand the visitor their anonymous voter token if they do not have
      // one yet. Only its hash is ever stored (see voterHashFor).
      if (!voterTokenFrom(req)) {
        const token = crypto.randomBytes(32).toString('hex');
        headers['Set-Cookie'] =
          `${VOTER_COOKIE}=${token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;
      }
      if (pathname === '/api/feedback') {
        res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify(store.listPublic()),
        );
        return true;
      }
      res.writeHead(200, {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : renderFeedbackHtml(store.listPublic()),
      );
      return true;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'POST',
      });
      res.end('Method Not Allowed');
      return true;
    }

    if (pathname === '/feedback/submit') {
      if (!allowSubmit(clientKey(req))) {
        jsonError(
          res,
          429,
          'Too many submissions from this connection. Try again later.',
        );
        return true;
      }
      let fields;
      try {
        fields = await readFields(req);
      } catch {
        jsonError(res, 413, 'Submission is too large.');
        return true;
      }
      if (!fields) {
        jsonError(
          res,
          415,
          'Content-Type must be application/x-www-form-urlencoded or application/json.',
        );
        return true;
      }
      const type = String(fields.type || 'idea')
        .trim()
        .toLowerCase();
      const title = sanitizeReportText(fields.title).slice(0, MAX_TITLE_CHARS);
      const details = sanitizeReportText(fields.details).slice(
        0,
        MAX_DETAILS_CHARS,
      );
      if (!FEEDBACK_TYPES.includes(type)) {
        jsonError(res, 400, 'Kind must be idea, bug or problem.');
        return true;
      }
      if (title.length < 3) {
        jsonError(res, 400, 'Please give your submission a title.');
        return true;
      }
      const idea = store.addSubmission({ type, title, details });
      if (wantsJson(req)) {
        json(res, 201, { ok: true, id: idea.id, status: idea.status });
        return true;
      }
      res.writeHead(201, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderFeedbackSuccessHtml());
      return true;
    }

    // POST /feedback/vote
    if (!allowVote(clientKey(req))) {
      jsonError(
        res,
        429,
        'Too many votes from this connection. Try again later.',
      );
      return true;
    }
    let fields;
    try {
      fields = await readFields(req);
    } catch {
      jsonError(res, 413, 'Vote is too large.');
      return true;
    }
    if (!fields) {
      jsonError(
        res,
        415,
        'Content-Type must be application/x-www-form-urlencoded or application/json.',
      );
      return true;
    }
    const id = String(fields.id || '').trim();
    if (!id) {
      jsonError(res, 400, 'Missing idea id.');
      return true;
    }
    const result = store.vote(id, voterHashFor(req));
    if (!result) {
      jsonError(res, 404, 'That idea is not open for voting.');
      return true;
    }
    if (wantsJson(req)) {
      json(res, 200, { ok: true, id, ...result });
      return true;
    }
    res.writeHead(303, { Location: `/feedback#idea-${id}` });
    res.end();
    return true;
  };
}

export const handleFeedbackRequest = createFeedbackHandler();

export function installFeedbackRoutes(server) {
  server.middlewares.use((req, res, next) => {
    handleFeedbackRequest(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Feedback failed.' }));
        }
      });
  });
}
