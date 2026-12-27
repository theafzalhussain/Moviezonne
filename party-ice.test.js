'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createIceProvider, browserSafe, clean, MAX_TTL, MIN_TTL } = require('./party-ice');

const quiet = { warn() {}, error() {}, log() {} };

function stubFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options, headers: options.headers, body: JSON.parse(options.body) });
    return handler(calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const headers = (map = {}) => ({ get: name => map[name.toLowerCase()] || null });
const ok = (body, extra = {}) => ({
  ok: true, status: 201, headers: headers(extra), json: async () => body, text: async () => ''
});
const err = (status, text = '') => ({
  ok: false, status, headers: headers(), text: async () => text, json: async () => ({})
});

// What generate-ice-servers actually returns: iceServers as an ARRAY, with the
// relay block carrying ports 80 and 443 alongside 3478.
const iceServersReply = (extra = {}) => ok({
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:53?transport=udp',
        'turn:turn.cloudflare.com:443?transport=udp',
        'turn:turn.cloudflare.com:80?transport=tcp',
        'turns:turn.cloudflare.com:443?transport=tcp'
      ],
      username: 'g26b1074e1.ASucXude',
      credential: '4009f81678411368b357'
    }
  ]
}, extra);

test('with nothing configured it returns STUN only and reports no relay', async () => {
  const ice = createIceProvider({ env: {}, log: quiet });
  assert.equal(ice.mode(), 'stun');
  const config = await ice.resolve();
  assert.equal(config.enabled, true);
  assert.equal(config.relay, false);
  assert.equal(config.iceServers.length, 1);
  assert.ok(config.iceServers[0].urls.every(url => url.startsWith('stun:')));
  assert.equal(JSON.stringify(config).includes('credential'), false);
});

test('a static TURN block is passed through and port 53 is dropped', async () => {
  const ice = createIceProvider({
    env: {
      TURN_URLS: 'turn:relay.example.com:3478?transport=udp, turn:relay.example.com:53, ' +
        'turns:relay.example.com:5349?transport=tcp, http://not-a-turn-url',
      TURN_USERNAME: 'user', TURN_CREDENTIAL: 'secret'
    },
    log: quiet
  });
  assert.equal(ice.mode(), 'static');
  const config = await ice.resolve();
  assert.equal(config.relay, true);
  const turn = config.iceServers[1];
  assert.deepEqual(turn.urls, [
    'turn:relay.example.com:3478?transport=udp',
    'turns:relay.example.com:5349?transport=tcp'
  ]);
  assert.equal(turn.username, 'user');
  assert.equal(turn.credential, 'secret');
});

test('an incomplete static TURN block falls back instead of sending half a credential', async () => {
  for (const env of [{ TURN_URLS: 'turn:a.example.com:3478' },
                     { TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' },
                     { TURN_URLS: 'turn:a.example.com:3478', TURN_USERNAME: 'u' }]) {
    const config = await createIceProvider({ env, log: quiet }).resolve();
    assert.equal(config.relay, false, JSON.stringify(env));
    assert.equal(config.iceServers.length, 1);
  }
});

test('Cloudflare credentials come from generate-ice-servers, capped and cached', async () => {
  const fetchImpl = stubFetch(() => iceServersReply());
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'key-1', TURN_KEY_SECRET: 'k1shhh', TURN_TTL: '999999' },
    fetchImpl, log: quiet
  });
  assert.equal(ice.mode(), 'cloudflare');
  const config = await ice.resolve();

  // The newer endpoint is the one that returns ports 80 and 443.
  assert.match(fetchImpl.calls[0].url,
    /^https:\/\/rtc\.live\.cloudflare\.com\/v1\/turn\/keys\/key-1\/credentials\/generate-ice-servers$/);
  assert.equal(fetchImpl.calls[0].options.method, 'POST');

  // The secret authenticates the server, and never travels to the browser.
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer k1shhh');
  assert.equal(JSON.stringify(config).includes('k1shhh'), false);
  assert.equal(JSON.stringify(config).includes('key-1'), false);

  // Cloudflare rejects a TTL above 48 hours outright.
  assert.equal(fetchImpl.calls[0].body.ttl, MAX_TTL);
  assert.equal(config.ttl, MAX_TTL);

  assert.equal(config.relay, true);
  const turn = config.iceServers[1];
  assert.equal(turn.username, 'g26b1074e1.ASucXude');
  // Chrome and Firefox refuse port 53, and refuse it silently.
  assert.ok(turn.urls.every(url => !url.includes(':53')), turn.urls.join(','));
  // The web ports are what gets a relay through a restrictive mobile network.
  assert.ok(turn.urls.some(url => url.includes(':443')));
  assert.ok(turn.urls.some(url => url.includes(':80?')));
  // Cloudflare's STUN is kept, and ours is retained as a second opinion.
  assert.ok(config.iceServers[0].urls.includes('stun:stun.cloudflare.com:3478'));
  assert.ok(config.iceServers[0].urls.includes('stun:stun.l.google.com:19302'));

  await ice.resolve();
  assert.equal(fetchImpl.calls.length, 1);
});

test('the legacy single-object response shape is still understood', async () => {
  const fetchImpl = stubFetch(() => ok({
    iceServers: {
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
      username: 'legacy', credential: 'pass'
    }
  }));
  const config = await createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' }, fetchImpl, log: quiet
  }).resolve();
  assert.equal(config.relay, true);
  assert.equal(config.iceServers[1].username, 'legacy');
  assert.deepEqual(config.iceServers[1].urls, ['turn:turn.cloudflare.com:3478?transport=udp']);
});

test('quoted and padded environment values do not produce a bad Authorization header', async () => {
  const fetchImpl = stubFetch(() => iceServersReply());
  const ice = createIceProvider({
    env: { TURN_KEY_ID: '  key-2 \n', TURN_KEY_SECRET: '"k1quoted"  ', TURN_TTL: ' 3600 ' },
    fetchImpl, log: quiet
  });
  await ice.resolve();
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer k1quoted');
  assert.match(fetchImpl.calls[0].url, /keys\/key-2\/credentials/);
  assert.equal(fetchImpl.calls[0].body.ttl, 3600);
});

test('the key secret may also be named TURN_KEY_API_TOKEN, as Cloudflare documents it', async () => {
  const fetchImpl = stubFetch(() => iceServersReply());
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_API_TOKEN: 'k1fromdocs' }, fetchImpl, log: quiet
  });
  assert.equal(ice.mode(), 'cloudflare');
  await ice.resolve();
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer k1fromdocs');
});

test('a 401 is explained in terms of the credential to go and fix', async () => {
  const messages = [];
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' },
    fetchImpl: stubFetch(() => err(401, '{"error":"unauthorized"}')),
    log: { warn: m => messages.push(m) }
  });
  assert.equal((await ice.resolve()).relay, false);
  const said = messages.join(' ');
  assert.match(said, /401/);
  assert.match(said, /TURN_KEY_SECRET/);
  assert.match(said, /k1/);
  assert.match(said, /NOT a Cloudflare API token/);

  // diagnose() reports the same thing instead of degrading quietly.
  const report = await ice.diagnose();
  assert.equal(report.ok, false);
  assert.equal(report.mode, 'cloudflare');
  assert.match(report.message, /rejected the key/);
});

test('404 and 400 point at the key id and the TTL respectively', async () => {
  const at = status => createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' },
    fetchImpl: stubFetch(() => err(status)), log: quiet
  }).diagnose();
  assert.match((await at(404)).message, /TURN_KEY_ID/);
  assert.match((await at(400)).message, new RegExp(String(MAX_TTL)));
});

test('the key-lookup cookie is reused and never reaches the browser', async () => {
  const fetchImpl = stubFetch(n => n === 1
    ? iceServersReply({ 'set-cookie': 'cfturn=abc123; Path=/; HttpOnly' })
    : iceServersReply());
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' }, fetchImpl, log: quiet
  });
  const first = await ice.resolve();
  assert.equal(fetchImpl.calls[0].headers.Cookie, undefined);
  // The cookie belongs to the server, exactly like the key secret.
  assert.equal(JSON.stringify(first).includes('abc123'), false);

  // diagnose() always mints fresh, which is the second request here.
  await ice.diagnose();
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[1].headers.Cookie, 'cfturn=abc123');
});

test('a short TTL still leaves a refresh margin before expiry', async () => {
  const fetchImpl = stubFetch(() => iceServersReply());
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's', TURN_TTL: '120' }, fetchImpl, log: quiet
  });
  const before = Date.now();
  await ice.resolve();
  // 120s TTL must not be cached for the whole 120s, or a credential would be
  // handed out at the moment it stops working.
  await ice.resolve();
  assert.equal(fetchImpl.calls.length, 1);
  assert.ok(Date.now() - before < 120000);
});

test('a relay outage degrades to the next best option rather than failing the call', async () => {
  const down = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' },
    fetchImpl: stubFetch(() => err(503)), log: quiet
  });
  const bare = await down.resolve();
  assert.equal(bare.enabled, true);
  assert.equal(bare.relay, false);

  const both = createIceProvider({
    env: {
      TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's',
      TURN_URLS: 'turn:backup.example.com:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c'
    },
    fetchImpl: stubFetch(() => { throw new Error('network down'); }), log: quiet
  });
  const backup = await both.resolve();
  assert.equal(backup.relay, true);
  assert.equal(backup.iceServers[1].urls[0], 'turn:backup.example.com:3478');

  // A 200 with nothing usable is treated as a failure, not shipped onward.
  const junk = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' },
    fetchImpl: stubFetch(() => ok({ iceServers: [{ urls: ['turn:x:53'], username: 'u',
      credential: 'c' }] })), log: quiet
  });
  assert.equal((await junk.resolve()).relay, false);
});

test('concurrent resolves share one upstream call', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const fetchImpl = stubFetch(async () => { await gate; return iceServersReply(); });
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' }, fetchImpl, log: quiet
  });
  const all = Promise.all([ice.resolve(), ice.resolve(), ice.resolve()]);
  release();
  const [a, b, c] = await all;
  assert.equal(fetchImpl.calls.length, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
});

test('a failed mint is retried on the next request instead of being cached', async () => {
  let attempt = 0;
  const fetchImpl = stubFetch(() => (++attempt === 1 ? err(500) : iceServersReply()));
  const ice = createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's' }, fetchImpl, log: quiet
  });
  assert.equal((await ice.resolve()).relay, false);
  assert.equal((await ice.resolve()).relay, true);
  assert.equal(fetchImpl.calls.length, 2);
});

test('TTL is clamped to the range Cloudflare accepts', async () => {
  const ttlFor = async value => {
    const fetchImpl = stubFetch(() => iceServersReply());
    await createIceProvider({
      env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's', TURN_TTL: value }, fetchImpl, log: quiet
    }).resolve();
    return fetchImpl.calls[0].body.ttl;
  };
  assert.equal(await ttlFor('10'), MIN_TTL);
  assert.equal(await ttlFor('999999'), MAX_TTL);
  assert.equal(await ttlFor('3600'), 3600);
  assert.equal(await ttlFor('nonsense'), 7200);
  assert.equal(await ttlFor(''), 7200);
});

test('diagnose reports each mode without hiding the problem', async () => {
  const none = await createIceProvider({ env: {}, log: quiet }).diagnose();
  assert.equal(none.mode, 'stun');
  assert.equal(none.ok, false);
  assert.match(none.message, /carrier-grade NAT/);

  const fixed = await createIceProvider({
    env: { TURN_URLS: 'turn:r.example.com:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' },
    log: quiet
  }).diagnose();
  assert.equal(fixed.mode, 'static');
  assert.equal(fixed.ok, true);

  const live = await createIceProvider({
    env: { TURN_KEY_ID: 'k', TURN_KEY_SECRET: 's', TURN_TTL: '3600' },
    fetchImpl: stubFetch(() => iceServersReply()), log: quiet
  }).diagnose();
  assert.equal(live.ok, true);
  assert.equal(live.ttl, 3600);
  assert.match(live.message, /relay URLs/);
});

test('clean strips the quoting mistakes that break a bearer token', () => {
  assert.equal(clean('  k1abc  '), 'k1abc');
  assert.equal(clean('"k1abc"'), 'k1abc');
  assert.equal(clean("'k1abc'"), 'k1abc');
  assert.equal(clean('" k1abc "'), 'k1abc');
  assert.equal(clean(undefined), '');
  // A quote in the middle is part of the value, not wrapping it.
  assert.equal(clean('k1a"bc'), 'k1a"bc');
});

test('browserSafe rejects exactly the ports browsers refuse', () => {
  assert.equal(browserSafe('turn:turn.cloudflare.com:3478?transport=udp'), true);
  assert.equal(browserSafe('turns:turn.cloudflare.com:443?transport=tcp'), true);
  assert.equal(browserSafe('turn:turn.cloudflare.com:80?transport=tcp'), true);
  assert.equal(browserSafe('turn:turn.cloudflare.com:53'), false);
  assert.equal(browserSafe('turn:turn.cloudflare.com:53?transport=udp'), false);
  assert.equal(browserSafe('turn:turn.cloudflare.com:5349?transport=tcp'), true);
  assert.equal(browserSafe('turn:turn.cloudflare.com:5353'), true);
  assert.equal(browserSafe(undefined), false);
});
