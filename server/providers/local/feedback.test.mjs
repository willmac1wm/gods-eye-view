import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  SEED_IDEAS,
  VOTER_COOKIE,
  createFeedbackHandler,
  createFeedbackStore,
  hashVoter,
  renderFeedbackHtml,
} from './feedback.js';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import { BROWSER_CSP } from '../../../build/vite.js';

function req(url, { method = 'GET', body = null, headers = {} } = {}) {
  const stream = Readable.from(body ? [body] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function res() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : String(chunk || '');
    },
  };
}

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-feedback-'));
  const file = path.join(dir, 'feedback.json');
  const store = createFeedbackStore({ file });
  const handle = createFeedbackHandler({ store, ...options });
  return { dir, file, store, handle };
}

const formReq = (url, fields, headers = {}) =>
  req(url, {
    method: 'POST',
    body: Buffer.from(new URLSearchParams(fields).toString()),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
  });

const jsonReq = (url, payload, headers = {}) =>
  req(url, {
    method: 'POST',
    body: Buffer.from(JSON.stringify(payload)),
    headers: { 'content-type': 'application/json', ...headers },
  });

const voter = (token) => ({ cookie: `${VOTER_COOKIE}=${token}` });

async function submitAndGetId(handle, fields = {}) {
  const r = res();
  await handle(
    jsonReq('/feedback/submit', {
      type: 'idea',
      title: 'Add a ferry status layer',
      details: 'Show whether the Cape May-Lewes ferry is running.',
      ...fields,
    }),
    r,
  );
  assert.equal(r.status, 201);
  return JSON.parse(r.body).id;
}

test('GET /feedback serves the board with the seed list, vote buttons and the submission form', async () => {
  const { handle } = setup();
  const r = res();
  assert.equal(await handle(req('/feedback'), r), true);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.ok(r.body.includes('// FEEDBACK'));
  assert.ok(
    r.body.includes(
      'Submissions are reviewed before anything appears publicly',
    ),
  );
  assert.ok(r.body.includes('deduplicated with an anonymous hash'));
  for (const seed of SEED_IDEAS) {
    assert.ok(r.body.includes(seed.title), seed.title);
    assert.ok(r.body.includes(`value="${seed.id}"`), seed.id);
  }
  for (const field of ['name="type"', 'name="title"', 'name="details"'])
    assert.ok(r.body.includes(field), field);
  assert.match(r.body, /action="\/feedback\/submit"/);
  assert.match(r.body, /action="\/feedback\/vote"/);
  assert.ok(!/<script\b/i.test(r.body), 'no inline script');
  // A first-time visitor is handed their anonymous voter token cookie.
  assert.match(r.headers['Set-Cookie'] || '', new RegExp(`${VOTER_COOKIE}=`));
  assert.match(r.headers['Set-Cookie'] || '', /HttpOnly/);
  assert.ok(
    renderFeedbackHtml({ ideas: [], shipped: [] }).includes('// FEEDBACK'),
  );
});

test('GET /api/feedback returns the seed list as public JSON', async () => {
  const { handle } = setup();
  const r = res();
  await handle(req('/api/feedback'), r);
  assert.equal(r.status, 200);
  const body = JSON.parse(r.body);
  assert.equal(body.ideas.length, SEED_IDEAS.length);
  assert.equal(body.shipped.length, 0);
  assert.ok(
    body.ideas.every((idea) => idea.status === 'open' && idea.votes === 0),
  );
});

test('a submission lands pending-review and is NOT public', async () => {
  const { handle, store } = setup();
  const id = await submitAndGetId(handle);
  const stored = store.listAll().find((idea) => idea.id === id);
  assert.equal(stored.status, 'pending-review');

  const api = res();
  await handle(req('/api/feedback'), api);
  assert.ok(!api.body.includes('ferry status layer'));

  const page = res();
  await handle(req('/feedback'), page);
  assert.ok(!page.body.includes('ferry status layer'));
});

test('approval makes a submission public; rejection keeps it private', async () => {
  const { handle, store } = setup();
  const approvedId = await submitAndGetId(handle);
  const rejectedId = await submitAndGetId(handle, {
    title: 'A second idea entirely',
  });
  store.setStatus(approvedId, 'open');
  store.setStatus(rejectedId, 'rejected');

  const api = res();
  await handle(req('/api/feedback'), api);
  const body = JSON.parse(api.body);
  assert.ok(body.ideas.some((idea) => idea.id === approvedId));
  assert.ok(!body.ideas.some((idea) => idea.id === rejectedId));
  assert.ok(!body.shipped.some((idea) => idea.id === rejectedId));
});

test('votes dedupe per anonymous hash: same voter twice counts once', async () => {
  const { handle, file } = setup();
  const target = SEED_IDEAS[0].id;

  const first = res();
  await handle(
    jsonReq('/feedback/vote', { id: target }, voter('token-a')),
    first,
  );
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(first.body), {
    ok: true,
    id: target,
    votes: 1,
    alreadyVoted: false,
  });

  const again = res();
  await handle(
    jsonReq('/feedback/vote', { id: target }, voter('token-a')),
    again,
  );
  assert.deepEqual(JSON.parse(again.body), {
    ok: true,
    id: target,
    votes: 1,
    alreadyVoted: true,
  });

  const other = res();
  await handle(
    jsonReq('/feedback/vote', { id: target }, voter('token-b')),
    other,
  );
  assert.equal(JSON.parse(other.body).votes, 2);

  // The store holds only hashes — never the raw cookie tokens.
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('token-a'));
  assert.ok(!raw.includes('token-b'));
  assert.ok(raw.includes(hashVoter('gev-fb-voter:token-a')));
});

test('voting on a pending or unknown idea is refused', async () => {
  const { handle } = setup();
  const pendingId = await submitAndGetId(handle);
  for (const id of [pendingId, 'no-such-idea']) {
    const r = res();
    await handle(jsonReq('/feedback/vote', { id }, voter('token-a')), r);
    assert.equal(r.status, 404, id);
  }
});

test('shipped ideas move to the shipped section and stop taking votes', async () => {
  const { handle, store } = setup();
  const target = SEED_IDEAS[1].id;
  store.setStatus(target, 'shipped');

  const api = res();
  await handle(req('/api/feedback'), api);
  const body = JSON.parse(api.body);
  assert.ok(body.shipped.some((idea) => idea.id === target));
  assert.ok(!body.ideas.some((idea) => idea.id === target));

  const page = res();
  await handle(req('/feedback'), page);
  assert.ok(page.body.includes('Shipped'));

  const vote = res();
  await handle(
    jsonReq('/feedback/vote', { id: target }, voter('token-a')),
    vote,
  );
  assert.equal(vote.status, 404);
});

test('invalid submissions are rejected and store nothing new', async () => {
  const { handle, store } = setup();
  const before = store.listAll().length;
  for (const payload of [
    { type: 'idea', title: 'no' },
    { type: 'spam', title: 'A perfectly long title' },
    { type: 'bug', title: '' },
  ]) {
    const r = res();
    await handle(jsonReq('/feedback/submit', payload), r);
    assert.equal(r.status, 400, JSON.stringify(payload));
  }
  assert.equal(store.listAll().length, before);
});

test('the submission rate limit holds', async () => {
  const { handle } = setup({
    allowSubmit: makeRateLimiter({
      windowMs: 3600e3,
      max: 1,
      globalMax: 100,
    }),
  });
  await submitAndGetId(handle);
  const r = res();
  await handle(
    jsonReq('/feedback/submit', {
      type: 'idea',
      title: 'One submission too many',
    }),
    r,
  );
  assert.equal(r.status, 429);
});

test('the form (urlencoded) path answers with the success page and a vote redirect', async () => {
  const { handle } = setup();
  const submit = res();
  await handle(
    formReq('/feedback/submit', {
      type: 'problem',
      title: 'The tide gauge card is blank',
      details: 'On the local panel, since Tuesday.',
    }),
    submit,
  );
  assert.equal(submit.status, 201);
  assert.match(submit.body, /Thanks — we got it/);
  assert.match(submit.body, /not<\/strong> public yet/);

  const vote = res();
  await handle(formReq('/feedback/vote', { id: SEED_IDEAS[0].id }), vote);
  assert.equal(vote.status, 303);
  assert.equal(vote.headers.Location, `/feedback#idea-${SEED_IDEAS[0].id}`);
});

test('unknown paths are not handled', async () => {
  const { handle } = setup();
  const r = res();
  assert.equal(await handle(req('/something-else'), r), false);
});
