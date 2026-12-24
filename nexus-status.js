'use strict';

// A cross-origin iframe fires load even for a Cloudflare 1027 error page.
// Probe only the fixed Nexus root, never a user URL or a title. The site-wide
// limit also applies to HEAD. Cache values, not cross-request Worker promises.
let cached;
function result() {
  // Send a relative delay so a phone's clock skew cannot extend a block.
  return { limited: cached.limited, retryInMs: Math.max(0, cached.until - Date.now()) };
}

async function nexusStatus() {
  if (cached && cached.until > Date.now()) return result();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const res = await fetch('https://www.moviesnexus.fun/', {
      method: 'HEAD', redirect: 'manual', signal: controller.signal
    });
    if (res.status === 429) {
      const seconds = Number(res.headers.get('retry-after')) || 300;
      const delay = Math.max(30, Math.min(seconds, 300)) * 1000;
      const now = Date.now();
      const midnight = now - now % 86400000 + 86400000;
      cached = { limited: true, until: Math.min(now + delay, midnight) };
    } else {
      cached = { limited: false, until: Date.now() + 60000 };
    }
  } catch (_) {
    // An unavailable health check must never disable working playback.
    cached = { limited: false, until: Date.now() + 15000 };
  } finally {
    clearTimeout(timer);
  }
  return result();
}

module.exports = nexusStatus;
