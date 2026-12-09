import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  createAuthHandler,
  verifyFirebaseIdToken,
  upsertFirebaseAccount,
  loadAccountStore,
  cleanDisplayName,
} from './auth.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const KEY_ID = 'test-firebase-kid-1';

function base64Url(objOrBuf) {
  const buf = Buffer.isBuffer(objOrBuf)
    ? objOrBuf
    : Buffer.from(JSON.stringify(objOrBuf), 'utf8');
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signTestFirebaseJwt(claims = {}, headerOverrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: KEY_ID, typ: 'JWT', ...headerOverrides };
  const payload = {
    iss: 'https://securetoken.google.com/cape-dispatch',
    aud: 'cape-dispatch',
    sub: 'firebase-uid-123',
    email: 'resident@capemay.test',
    email_verified: true,
    name: 'Cape Resident',
    iat: nowSec - 10,
    exp: nowSec + 3600,
    firebase: { sign_in_provider: 'google.com' },
    ...claims,
  };
  const unsigned = `${base64Url(header)}.${base64Url(payload)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const sig = signer.sign(privateKey);
  return `${unsigned}.${base64Url(sig)}`;
}

function makeReq({
  method = 'GET',
  url = '/',
  headers = {},
  body = null,
} = {}) {
  const stream = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = { ...this.headers, ...headers };
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk = '') {
      this.body = String(chunk || '');
      this.writableEnded = true;
    },
  };
}

test('verifyFirebaseIdToken validates cape-dispatch RS256 Google and Apple tokens and rejects bad claims', async () => {
  const certProvider = async () => ({ [KEY_ID]: publicPem });

  const googleToken = signTestFirebaseJwt({
    sub: 'uid-google-1',
    email: 'pilot@capemaydispatch.com',
    firebase: { sign_in_provider: 'google.com' },
  });
  const verifiedGoogle = await verifyFirebaseIdToken(googleToken, {
    certProvider,
  });
  assert.equal(verifiedGoogle.uid, 'uid-google-1');
  assert.equal(verifiedGoogle.email, 'pilot@capemaydispatch.com');
  assert.equal(verifiedGoogle.provider, 'google');

  const appleToken = signTestFirebaseJwt({
    sub: 'uid-apple-9',
    email: 'privaterelay@appleid.com',
    firebase: { sign_in_provider: 'apple.com' },
  });
  const verifiedApple = await verifyFirebaseIdToken(appleToken, {
    certProvider,
  });
  assert.equal(verifiedApple.uid, 'uid-apple-9');
  assert.equal(verifiedApple.provider, 'apple');

  const wrongProject = signTestFirebaseJwt({ aud: 'other-project' });
  await assert.rejects(
    () => verifyFirebaseIdToken(wrongProject, { certProvider }),
    /Invalid Firebase token audience/,
  );

  const expired = signTestFirebaseJwt({
    exp: Math.floor(Date.now() / 1000) - 120,
  });
  await assert.rejects(
    () => verifyFirebaseIdToken(expired, { certProvider }),
    /Firebase token has expired/,
  );
});

test('legacy SQLite members table accounts are preserved with same username, role, and tier', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-auth-sqlite-'));
  try {
    const dbPath = path.join(tmpDir, 'cape_dispatch.db');
    const sqlite = process.getBuiltinModule?.('node:sqlite');
    if (sqlite?.DatabaseSync) {
      const db = new sqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE members (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          email TEXT DEFAULT '',
          display_name TEXT DEFAULT '',
          avatar_url TEXT DEFAULT '',
          tier TEXT DEFAULT 'free',
          role TEXT DEFAULT 'member',
          firebase_uid TEXT DEFAULT NULL,
          auth_provider TEXT DEFAULT 'local',
          created_at TEXT
        );
        INSERT INTO members (id, username, email, display_name, tier, role, firebase_uid, auth_provider)
        VALUES (7, 'captain_may', 'captain@capemay.org', 'Captain May', 'founder', 'trusted', 'legacy-uid-7', 'google');
      `);
      db.close();

      const env = {
        GEV_DATA_DIR: path.join(tmpDir, '.gev-data'),
        CAPE_DISPATCH_DB_PATH: dbPath,
        DISPATCH_ADMINS: 'willmac1wm',
      };
      const store = loadAccountStore(env);
      assert.equal(store.accounts.length, 1);
      assert.equal(store.accounts[0].username, 'captain_may');
      assert.equal(store.accounts[0].role, 'trusted');
      assert.equal(store.accounts[0].tier, 'founder');

      // Signing in with matching email links/preserves the same account
      const user = upsertFirebaseAccount(
        {
          uid: 'legacy-uid-7',
          email: 'captain@capemay.org',
          emailVerified: true,
          displayName: 'Captain May',
          provider: 'google',
        },
        env,
      );
      assert.equal(user.id, 7);
      assert.equal(user.username, 'captain_may');
      assert.equal(user.role, 'trusted');
      assert.equal(user.tier, 'founder');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/auth/firebase issues session cookie, GET /api/auth/me reads it, and POST /api/auth/delete-account removes account', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-auth-flow-'));
  try {
    const env = {
      GEV_DATA_DIR: tmpDir,
      FIREBASE_PROJECT_ID: 'cape-dispatch',
      FIREBASE_WEB_API_KEY: 'AIzaTestKeyForClientConfig',
      DISPATCH_ADMINS: 'chief@capemaydispatch.com',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    };
    const handle = createAuthHandler({
      env,
      certProvider: async () => ({ [KEY_ID]: publicPem }),
    });

    // 1. Check /api/auth/firebase-config
    const cfgRes = makeRes();
    assert.equal(
      await handle(
        makeReq({ method: 'GET', url: '/api/auth/firebase-config' }),
        cfgRes,
      ),
      true,
    );
    const cfg = JSON.parse(cfgRes.body);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.projectId, 'cape-dispatch');

    // 2. Sign in via POST /api/auth/firebase
    const idToken = signTestFirebaseJwt({
      sub: 'chief-uid-1',
      email: 'chief@capemaydispatch.com',
      name: 'Dispatch Chief',
      firebase: { sign_in_provider: 'apple.com' },
    });
    const loginRes = makeRes();
    await handle(
      makeReq({
        method: 'POST',
        url: '/api/auth/firebase',
        body: { id_token: idToken },
      }),
      loginRes,
    );
    assert.equal(loginRes.status, 200);
    const loginData = JSON.parse(loginRes.body);
    assert.equal(loginData.ok, true);
    assert.equal(loginData.user.isAdmin, true);
    assert.equal(loginData.user.role, 'admin');
    assert.equal(loginData.user.authProvider, 'apple');

    const cookieHeader = String(loginRes.headers['Set-Cookie'] || '').split(
      ';',
    )[0];
    assert.ok(cookieHeader.startsWith('gev_session='));

    // 3. Verify GET /api/auth/me returns the signed-in admin
    const meRes = makeRes();
    await handle(
      makeReq({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: cookieHeader },
      }),
      meRes,
    );
    const meData = JSON.parse(meRes.body);
    assert.equal(meData.authenticated, true);
    assert.equal(meData.user.email, 'chief@capemaydispatch.com');
    assert.equal(meData.user.isAdmin, true);

    // 4. Verify GET /login renders Google and Apple sign-in without inline scripts
    const pageRes = makeRes();
    await handle(makeReq({ method: 'GET', url: '/login' }), pageRes);
    assert.equal(pageRes.status, 200);
    assert.ok(pageRes.body.includes('Continue with Google'));
    assert.ok(pageRes.body.includes('Continue with Apple'));
    assert.ok(pageRes.body.includes('src="/cape-auth.js"'));

    // 5. Self-service account deletion via POST /api/auth/delete-account
    const delRes = makeRes();
    await handle(
      makeReq({
        method: 'POST',
        url: '/api/auth/delete-account',
        headers: { cookie: cookieHeader },
      }),
      delRes,
    );
    assert.equal(delRes.status, 200);
    assert.equal(JSON.parse(delRes.body).deleted, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('display names are cleaned: controls and direction overrides removed, 1 to 40 characters', () => {
  assert.equal(cleanDisplayName('  Cape   Resident \n'), 'Cape Resident');
  assert.equal(cleanDisplayName('Dan\u202eevil'), 'Danevil');
  assert.equal(cleanDisplayName('   '), null);
  assert.equal(cleanDisplayName('x'.repeat(41)), null);
  assert.equal(cleanDisplayName('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(cleanDisplayName(null), null);
  assert.equal(cleanDisplayName('tab\there'), 'tab here');
  // Joiners stay: emoji sequences and some scripts need them.
  const firefighter = '\u{1F468}\u200D\u{1F692}';
  assert.equal(cleanDisplayName(firefighter), firefighter);
  assert.equal(cleanDisplayName('a\u200Bb\u2066c\u2069'), 'abc');
});

test('POST /api/auth/profile renames the signed-in member and nobody else', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-auth-profile-'));
  try {
    const env = {
      GEV_DATA_DIR: tmpDir,
      FIREBASE_PROJECT_ID: 'cape-dispatch',
      FIREBASE_WEB_API_KEY: 'AIzaTestKeyForClientConfig',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    };
    const handle = createAuthHandler({
      env,
      certProvider: async () => ({ [KEY_ID]: publicPem }),
    });
    const loginRes = makeRes();
    await handle(
      makeReq({
        method: 'POST',
        url: '/api/auth/firebase',
        body: {
          id_token: signTestFirebaseJwt({
            sub: 'renamer-1',
            email: 'renamer@capemay.test',
          }),
        },
      }),
      loginRes,
    );
    const cookie = String(loginRes.headers['Set-Cookie'] || '').split(';')[0];
    const post = async (
      body,
      headers = { cookie, 'content-type': 'application/json' },
    ) => {
      const res = makeRes();
      await handle(
        makeReq({ method: 'POST', url: '/api/auth/profile', headers, body }),
        res,
      );
      return { status: res.status, body: JSON.parse(res.body || '{}') };
    };

    // Signed out: refused.
    assert.equal(
      (await post({ displayName: 'X' }, { 'content-type': 'application/json' }))
        .status,
      401,
    );
    // A form post (not JSON): refused before anything else.
    assert.equal(
      (
        await post(
          { displayName: 'X' },
          { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        )
      ).status,
      415,
    );
    // Too long: refused with the reason.
    const long = await post({ displayName: 'x'.repeat(41) });
    assert.equal(long.status, 400);
    assert.match(long.body.error, /1 to 40/);

    const ok = await post({ displayName: '  Lifeguard   Dan ' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.displayName, 'Lifeguard Dan');
    assert.equal(ok.body.user.email, 'renamer@capemay.test');

    // Stored, and /api/auth/me reads the new name.
    const meRes = makeRes();
    await handle(
      makeReq({ method: 'GET', url: '/api/auth/me', headers: { cookie } }),
      meRes,
    );
    assert.equal(JSON.parse(meRes.body).user.displayName, 'Lifeguard Dan');
    const stored = loadAccountStore(env).accounts.find(
      (a) => a.email === 'renamer@capemay.test',
    );
    assert.equal(stored.displayName, 'Lifeguard Dan');

    // Signing in again keeps the chosen name rather than Google's.
    const again = makeRes();
    await handle(
      makeReq({
        method: 'POST',
        url: '/api/auth/firebase',
        body: {
          id_token: signTestFirebaseJwt({
            sub: 'renamer-1',
            email: 'renamer@capemay.test',
            name: 'Google Name',
          }),
        },
      }),
      again,
    );
    assert.equal(JSON.parse(again.body).user.displayName, 'Lifeguard Dan');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a kept cookie from a deleted account cannot read, rename or delete the member who reuses its username', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-auth-replay-'));
  try {
    const env = {
      GEV_DATA_DIR: tmpDir,
      FIREBASE_PROJECT_ID: 'cape-dispatch',
      FIREBASE_WEB_API_KEY: 'AIzaTestKeyForClientConfig',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    };
    const handle = createAuthHandler({
      env,
      certProvider: async () => ({ [KEY_ID]: publicPem }),
    });
    const signIn = async (sub, email, name) => {
      const res = makeRes();
      await handle(
        makeReq({
          method: 'POST',
          url: '/api/auth/firebase',
          body: { id_token: signTestFirebaseJwt({ sub, email, name }) },
        }),
        res,
      );
      return {
        user: JSON.parse(res.body).user,
        cookie: String(res.headers['Set-Cookie'] || '').split(';')[0],
      };
    };
    const call = async (method, url, cookie, body) => {
      const res = makeRes();
      await handle(
        makeReq({
          method,
          url,
          headers: { cookie, 'content-type': 'application/json' },
          body,
        }),
        res,
      );
      return { status: res.status, body: JSON.parse(res.body || '{}') };
    };

    // The first member keeps a copy of their cookie, then deletes the account.
    const first = await signIn('first-uid', 'alice@first.test', 'First');
    assert.equal(first.user.username, 'alice');
    assert.equal(
      (await call('POST', '/api/auth/delete-account', first.cookie)).body
        .deleted,
      true,
    );

    // A new member signs up and is given the freed username.
    const second = await signIn('second-uid', 'alice@second.test', 'Second');
    assert.equal(second.user.username, 'alice');
    assert.notEqual(second.user.id, first.user.id);

    // The old cookie must not see, rename or delete the new member.
    const me = await call('GET', '/api/auth/me', first.cookie);
    assert.notEqual(me.body.user?.email, 'alice@second.test');
    const rename = await call('POST', '/api/auth/profile', first.cookie, {
      displayName: 'pwned',
    });
    assert.equal(rename.status, 401);
    const del = await call('POST', '/api/auth/delete-account', first.cookie);
    assert.equal(del.body.deleted, false);

    const stored = loadAccountStore(env).accounts;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].email, 'alice@second.test');
    assert.equal(stored[0].displayName, 'Second');

    // The new member's own cookie still works.
    const own = await call('POST', '/api/auth/profile', second.cookie, {
      displayName: 'Alice',
    });
    assert.equal(own.status, 200);
    assert.equal(own.body.user.displayName, 'Alice');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OAuth entry + callback routes render the sign-in page with the matching auto-provider (cape-auth.js starts that provider)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-auth-callback-'));
  try {
    const env = {
      GEV_DATA_DIR: tmpDir,
      FIREBASE_PROJECT_ID: 'cape-dispatch',
      FIREBASE_WEB_API_KEY: 'AIzaTestKeyForClientConfig',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    };
    const handle = createAuthHandler({
      env,
      certProvider: async () => ({ [KEY_ID]: publicPem }),
    });

    // The callback URLs are where a provider returns the browser; they are
    // NOT a separate token exchange in this app — they must render the same
    // sign-in page as the entry URLs, with data-auto-provider set so
    // public/cape-auth.js auto-starts exactly that provider's sign-in.
    for (const [url, provider] of [
      ['/auth/google', 'google'],
      ['/auth/google/callback', 'google'],
      ['/auth/apple', 'apple'],
      ['/auth/apple/callback', 'apple'],
    ]) {
      const res = makeRes();
      assert.equal(
        await handle(makeReq({ method: 'GET', url }), res),
        true,
        url,
      );
      assert.equal(res.status, 200, url);
      assert.equal(
        res.headers['Content-Type'],
        'text/html; charset=utf-8',
        url,
      );
      assert.equal(res.headers['Cache-Control'], 'no-store', url);
      assert.ok(res.body.includes(`data-auto-provider="${provider}"`), url);
      assert.ok(res.body.includes('src="/cape-auth.js"'), url);
      assert.ok(res.body.includes('Continue with Google'), url);
      assert.ok(res.body.includes('Continue with Apple'), url);
    }

    // Plain /login must NOT auto-start any provider.
    const loginRes = makeRes();
    assert.equal(
      await handle(makeReq({ method: 'GET', url: '/login' }), loginRes),
      true,
    );
    assert.ok(loginRes.body.includes('data-auto-provider=""'));

    // HEAD on a callback: 200 with an empty body, same as /login.
    const headRes = makeRes();
    assert.equal(
      await handle(
        makeReq({ method: 'HEAD', url: '/auth/google/callback' }),
        headRes,
      ),
      true,
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, '');

    // POST to a callback is refused, never treated as a token exchange.
    const postRes = makeRes();
    assert.equal(
      await handle(
        makeReq({ method: 'POST', url: '/auth/apple/callback' }),
        postRes,
      ),
      true,
    );
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.Allow, 'GET, HEAD');

    // An unknown /auth/* path falls through to the SPA, not the auth handler.
    const otherRes = makeRes();
    assert.equal(
      await handle(
        makeReq({ method: 'GET', url: '/auth/unknown/callback' }),
        otherRes,
      ),
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
