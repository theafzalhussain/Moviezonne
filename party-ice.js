'use strict';
/* ICE configuration for watch party calls.
 *
 * Browsers must never see a TURN key, so short-lived credentials are minted
 * here and handed to the page. Three modes, picked from the environment:
 *
 *   1. Cloudflare TURN  — TURN_KEY_ID + TURN_KEY_SECRET. Credentials are
 *      generated per request and cached until shortly before they expire.
 *   2. Static TURN      — TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL, for a
 *      self-hosted coturn or any provider issuing long-lived credentials.
 *   3. STUN only        — nothing configured. Direct paths only, which fails
 *      for anyone behind a symmetric or carrier-grade NAT.
 *
 * Mode 3 is the default and is why mobile users on Jio, Airtel and similar
 * carriers cannot connect: those networks hand out carrier-grade NAT addresses
 * that no amount of STUN can punch through. Setting either TURN mode fixes it.
 *
 * Run `node party-ice.js` to check the configured credentials without starting
 * the server.
 */

// Address discovery only; no media ever traverses these.
const STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];

// generate-ice-servers, not the older generate. It returns iceServers as an
// ARRAY and includes TURN on ports 80 and 443, which is what gets a relay
// through networks that only allow web traffic — the same restrictive mobile
// and corporate networks this whole relay exists for.
const CF_HOST = 'https://rtc.live.cloudflare.com/v1/turn/keys/';
const CF_PATH = '/credentials/generate-ice-servers';
const MAX_TTL = 172800;      // Cloudflare rejects anything above 48 hours.
const MIN_TTL = 60;
const DEFAULT_TTL = 7200;    // A long film plus interruptions, refreshed early.
const SKEW = 300;            // Re-mint this many seconds before expiry.

// .env values arrive with stray quotes and trailing spaces often enough that
// not trimming them is the single most common cause of a 401 here.
const clean = value => String(value ?? '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();

// Chrome and Firefox refuse port 53, and a URL they refuse fails silently
// rather than falling through to the next one.
const browserSafe = url => typeof url === 'string' && !/:53(\?|$)/.test(url);

function ttlFrom(env) {
  const raw = Number(clean(env.TURN_TTL));
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TTL;
  return Math.min(Math.max(Math.floor(raw), MIN_TTL), MAX_TTL);
}

// Cloudflare documents the key secret as TURN_KEY_API_TOKEN; this project has
// always called it TURN_KEY_SECRET. Accept both so copying either the docs or
// the .env example works.
const keyId = env => clean(env.TURN_KEY_ID);
const keySecret = env => clean(env.TURN_KEY_SECRET) || clean(env.TURN_KEY_API_TOKEN);

function staticTurn(env) {
  const urls = clean(env.TURN_URLS).split(',')
    .map(url => url.trim()).filter(url => /^turns?:/.test(url)).filter(browserSafe);
  const username = clean(env.TURN_USERNAME);
  const credential = clean(env.TURN_CREDENTIAL);
  if (!urls.length || !username || !credential) return null;
  return { urls, username, credential };
}

// Explains a failure in terms of what to go and change, because "401" on its
// own sends people looking at the wrong credential.
function explain(status, body) {
  const detail = body ? ' ' + String(body).replace(/\s+/g, ' ').slice(0, 180) : '';
  if (status === 401 || status === 403) {
    return 'Cloudflare TURN rejected the key (' + status + ').' + detail +
      ' TURN_KEY_SECRET must be the "secret" returned when the TURN key was created' +
      ' (it normally starts with k1), NOT a Cloudflare API token and not the account ID.' +
      ' A secret is only shown once, so create a new key if it was not saved.';
  }
  if (status === 404) {
    return 'Cloudflare TURN key not found (404).' + detail +
      ' Check TURN_KEY_ID is the "uid" of the key, not the account ID.';
  }
  if (status === 400) {
    return 'Cloudflare TURN rejected the request (400).' + detail +
      ' TURN_TTL must be between ' + MIN_TTL + ' and ' + MAX_TTL + ' seconds.';
  }
  return 'Cloudflare TURN returned ' + status + '.' + detail;
}

// Accepts both response shapes: generate-ice-servers returns an array, the
// older generate endpoint returns a single object. Entries are split by URL
// scheme rather than by whether credentials are present, because the legacy
// shape puts the STUN URL in the same credentialed object as the relays.
function readServers(data) {
  const block = data && data.iceServers;
  const list = Array.isArray(block) ? block : block ? [block] : [];
  const stun = [], relay = [];
  for (const entry of list) {
    if (!entry) continue;
    const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).filter(browserSafe);
    stun.push(...urls.filter(url => /^stun:/.test(url)));
    const turn = urls.filter(url => /^turns?:/.test(url));
    if (turn.length && entry.username && entry.credential) {
      relay.push({ urls: turn, username: String(entry.username), credential: String(entry.credential) });
    }
  }
  return { stun, relay };
}

function createIceProvider({ env = process.env, fetchImpl, log = console } = {}) {
  const call = fetchImpl || globalThis.fetch;
  let cached = null;       // { payload, expires }
  let inFlight = null;
  let cookie = '';         // speeds up repeated key lookups; never sent to a browser

  const stunOnly = () => ({ enabled: true, relay: false, iceServers: [{ urls: STUN }], ttl: 0 });
  const withStatic = fixed => ({
    enabled: true, relay: true, ttl: ttlFrom(env), iceServers: [{ urls: STUN }, fixed]
  });

  async function mintCloudflare() {
    const ttl = ttlFrom(env);
    const headers = {
      Authorization: 'Bearer ' + keySecret(env),
      'Content-Type': 'application/json'
    };
    if (cookie) headers.Cookie = cookie;
    const res = await call(CF_HOST + encodeURIComponent(keyId(env)) + CF_PATH, {
      method: 'POST', headers, body: JSON.stringify({ ttl })
    });
    if (!res.ok) {
      let body = '';
      try { body = await res.text(); } catch {}
      throw new Error(explain(res.status, body));
    }
    const setCookie = res.headers && res.headers.get && res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];

    const { stun, relay } = readServers(await res.json());
    if (!relay.length) {
      throw new Error('Cloudflare TURN returned no relay servers. ' +
        'The key is valid but produced nothing usable.');
    }
    return {
      payload: {
        enabled: true,
        relay: true,
        ttl,
        // Cloudflare's own STUN first, then ours as a second opinion.
        iceServers: [{ urls: stun.length ? [...new Set([...stun, ...STUN])] : STUN }, ...relay]
      },
      expires: Date.now() + Math.max(Math.min(ttl - SKEW, ttl), Math.floor(ttl / 2)) * 1000
    };
  }

  return {
    mode() {
      if (keyId(env) && keySecret(env)) return 'cloudflare';
      return staticTurn(env) ? 'static' : 'stun';
    },

    // Resolved per request so a rotated credential is picked up without a
    // restart, and so one slow upstream call is never made twice at once.
    async resolve() {
      const fixed = staticTurn(env);
      if (!(keyId(env) && keySecret(env))) {
        return fixed ? withStatic(fixed) : stunOnly();
      }
      if (cached && cached.expires > Date.now()) return cached.payload;
      if (!inFlight) {
        inFlight = mintCloudflare()
          .then(fresh => { cached = fresh; return fresh.payload; })
          .catch(err => {
            // A relay outage must not take voice chat down with it: fall back
            // to whatever still works and say so in the logs.
            log.warn('Party TURN credentials unavailable: ' + err.message);
            cached = null;
            return fixed ? withStatic(fixed) : stunOnly();
          })
          .finally(() => { inFlight = null; });
      }
      return inFlight;
    },

    // Same path as a real request, but reports instead of degrading quietly.
    async diagnose() {
      const mode = this.mode();
      if (mode === 'stun') {
        return { mode, ok: false, relay: false,
          message: 'No TURN relay configured. Calls are direct-only, so people behind ' +
            'carrier-grade NAT (common on mobile networks) will not connect. ' +
            'Set TURN_KEY_ID + TURN_KEY_SECRET, or TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL.' };
      }
      if (mode === 'static') {
        const fixed = staticTurn(env);
        return { mode, ok: true, relay: true,
          message: 'Static relay configured: ' + fixed.urls.join(', '),
          iceServers: withStatic(fixed).iceServers };
      }
      try {
        const fresh = await mintCloudflare();
        const relay = fresh.payload.iceServers.filter(s => s.username);
        return { mode, ok: true, relay: true, ttl: fresh.payload.ttl,
          message: 'Cloudflare TURN issued credentials valid for ' + fresh.payload.ttl + 's across ' +
            relay.reduce((n, s) => n + s.urls.length, 0) + ' relay URLs.',
          iceServers: fresh.payload.iceServers };
      } catch (err) {
        return { mode, ok: false, relay: false, message: err.message };
      }
    }
  };
}

module.exports = { createIceProvider, STUN, MAX_TTL, MIN_TTL, DEFAULT_TTL, browserSafe, clean };

// node party-ice.js — check the configured credentials without the server.
// Guarded so the Cloudflare bundle, which imports this module for the same
// endpoint, never evaluates any of it.
const isNodeCli = typeof process !== 'undefined' && process.versions && process.versions.node &&
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;
if (isNodeCli) {
  try { require('dotenv').config({ quiet: true }); } catch {}
  const id = keyId(process.env), secret = keySecret(process.env);
  const provider = createIceProvider();

  // Shape of a Cloudflare TURN key, from the credential docs: the key id is the
  // 32-hex `uid`, and the secret is the `secret` returned with it — either the
  // current `k1…` format or a 64-character hex legacy key.
  const idShape = /^[a-f0-9]{32}$/i.test(id) ? 'looks right'
    : id ? 'NOT a 32-character hex key id' : 'unset';
  const secretShape = secret.startsWith('k1') ? 'looks right (k1 format)'
    : /^[a-f0-9]{64}$/i.test(secret) ? 'looks right (legacy hex)'
    : secret ? 'NOT a TURN key secret' : 'unset';

  provider.diagnose().then(result => {
    console.log('mode            : ' + result.mode);
    if (result.mode === 'cloudflare') {
      console.log('TURN_KEY_ID     : ' + (id ? id.slice(0, 6) + '\u2026 (' + id.length +
        ' chars) \u2014 ' + idShape : '(unset)'));
      console.log('TURN_KEY_SECRET : ' + (secret ? secret.slice(0, 2) + '\u2026 (' + secret.length +
        ' chars) \u2014 ' + secretShape : '(unset)'));
    }
    console.log('result          : ' + (result.ok ? 'OK' : 'FAILED'));
    console.log('\n' + result.message);
    if (!result.ok && result.mode === 'cloudflare') {
      console.log('\nA Cloudflare TURN key looks like this:');
      console.log('  uid    2b9c5ee75e3a45f034f2a9d688661035   <- TURN_KEY_ID, 32 hex chars');
      console.log('  secret k1ASucXudeOkXwNPKp1ohmEDVrMi8f8x\u2026 <- TURN_KEY_SECRET, starts with k1');
      console.log('\nCreate one with:  npx cf realtime turn keys create --name moviezone');
      console.log('or in the dashboard: Realtime > TURN Server. The secret is shown once.');
      console.log('Realtime SFU app credentials are a different product and will not work here.');
    }
    // exitCode rather than exit(), so the output above is flushed first.
    process.exitCode = result.ok ? 0 : 1;
  });
}
