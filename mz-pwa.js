/* mz-pwa.js — extracted from moviezone.js. Load after moviezone.min.js. */


// === PWA INSTALL & NOTIFY ME SYSTEM ===
(function initPWA() {
  const isMzTV = (window.__mzBridge && window.__mzBridge.isMzTV) || window.isMzTV || (() => false);
  // 1. Service Worker is registered by the inline <head> PWA bootstrap.
  // Consume its shared readiness promise here; do not create duplicate registrations.
  if ('serviceWorker' in navigator) {
    const swReady = window.__mzServiceWorkerReady || navigator.serviceWorker.ready;
    Promise.resolve(swReady).then(reg => {
      if (reg) console.log('[MovieZone] Service Worker ready:', reg.scope);
    }).catch(err => console.warn('[MovieZone] SW readiness failed:', err));
  }

  // 2. PWA Install UI - driven by pwa-install.js shared live monitor.
  const navInstallBtn = document.getElementById('navInstallBtn');

  function applyPwaInstallState(installed) {
    if (!navInstallBtn) return;
    navInstallBtn.style.display = installed ? 'none' : 'flex';
    navInstallBtn.classList.toggle('mz-install-native-ready', !installed && !!window.deferredPrompt);
  }

  window.addEventListener('mz:pwa-statechange', function(event) {
    applyPwaInstallState(!!(event.detail && event.detail.installed));
  });

  /*  pwa-install.min.js is now loaded lazily (see the loader in index.html), so
   *  its monitor may not exist yet. This resolves the state from what is
   *  available now, and re-resolves it authoritatively when the controller
   *  arrives — the mz:pwainstallready event the loader fires on script load.
   */
  function syncPwaInstallState() {
    const monitor = window.__mzPwaInstallMonitor;
    if (monitor && typeof monitor.check === 'function') {
      monitor.check().then(applyPwaInstallState).catch(function() { applyPwaInstallState(false); });
      return;
    }
    // Cheap local signals, good enough to decide whether to show the button
    // before the controller lands.
    let installed = false;
    try { installed = localStorage.getItem('mz_app_installed') === '1'; } catch (_) {}
    const installedFallback = window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      window.navigator.standalone === true || installed;
    applyPwaInstallState(installedFallback);
  }
  setTimeout(syncPwaInstallState, 0);
  window.addEventListener('mz:pwainstallready', syncPwaInstallState);

  // Global install function - called from navbar button and banner.
  window.installPWA = function() {
    const monitor = window.__mzPwaInstallMonitor;
    if (monitor && monitor.isInstalled()) {
      applyPwaInstallState(true);
      if (typeof showToast === 'function') showToast('MovieZone is already installed on this device.');
      return;
    }

    if (typeof window.__mzTriggerInstall === 'function') {
      if (!window.deferredPrompt && window.__mzOpenInstallPopup) window.__mzOpenInstallPopup();
      return window.__mzTriggerInstall();
    }

    /*  The user got here before the lazy controller did — the common case being
     *  a click within the first second or two. Pull it in and re-enter once, so
     *  the click is honoured instead of being dropped on a "still loading" toast.
     */
    if (typeof window.__mzLoadPwaInstall === 'function' && !window.__mzInstallRetried) {
      window.__mzInstallRetried = true;
      if (typeof showToast === 'function') showToast('Preparing install…');
      window.__mzLoadPwaInstall().then(function () {
        window.__mzInstallRetried = false;
        window.installPWA();
      });
      return;
    }

    if (window.__mzOpenInstallPopup) {
      window.__mzOpenInstallPopup();
      return;
    }
    const overlay = document.getElementById('pwa-install-overlay');
    if (overlay) {
      overlay.classList.add('open');
      if (!isMzTV()) {
        document.body.style.overflow = 'hidden';
      }
    } else if (typeof showToast === 'function') {
      showToast('Install controls are still loading. Please try again.');
    }
  };

  window.closePWABanner = function() {
    const banner = document.getElementById('pwa-install-banner');
    if (banner) banner.remove();
    try { sessionStorage.setItem('mz_banner_closed', '1'); } catch (_) {}
  };

  // 3. NOTIFY ME System
  const NOTIFY_KEY = 'mz_notify_movies';

  // ── WEB PUSH SUBSCRIPTION ──

  /*  True when a response is the SPA shell rather than the API answering.
   *
   *  wrangler.jsonc sets not_found_handling to "single-page-application", so an
   *  /api/* route the Worker does not implement answers 200 with index.html
   *  instead of 404. response.ok was therefore true and response.json() threw
   *      Unexpected token '<', "<!DOCTYPE "... is not valid JSON
   *  which reads like a corrupt payload when the real fact is simply that the
   *  endpoint is not deployed on this host. Checking the content type is what
   *  separates those two cases. */
  const servedSpaShell = (response) =>
    !(response.headers.get('content-type') || '').toLowerCase().includes('application/json');

  // Readiness can stay pending forever when registration is blocked.
  async function bounded(task, ms = 6000) {
    let timer;
    try {
      return await Promise.race([task, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Push timed out')), ms);
      })]);
    } finally { clearTimeout(timer); }
  }

  async function pushApi(path, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(path, {
        cache: 'no-store', signal: controller.signal,
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body) } : {})
      });
      if (!response.ok || servedSpaShell(response)) throw new Error('Push service unavailable');
      const result = await response.json();
      if (!result || (body && path !== '/api/notify-movies/list' && result.success !== true)) throw new Error('Push request failed');
      return result;
    } finally { clearTimeout(timeout); }
  }

  async function subscribeToPush() {
    if (!('serviceWorker' in navigator) || !window.PushManager || !window.Notification ||
        Notification.permission === 'denied') return null;
    if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return null;
    const reg = await bounded(navigator.serviceWorker.ready);
    let subscription = await bounded(reg.pushManager.getSubscription());
    if (!subscription) {
      const { publicKey } = await pushApi('/api/push/vapid-key');
      if (!publicKey) return null;
      subscription = await bounded(reg.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey)
      }), 12000);
    }
    // Register only on explicit saves. Both backends require an active endpoint.
    await pushApi('/api/push/subscribe', subscription);
    return subscription;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = window.atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  const pending = new Set();
  const feedback = text => {
    if (typeof showToast === 'function') showToast(text);
    const status = document.querySelector('#mz-discovery .md-feedback');
    if (status) status.textContent = text;
  };
  window.getNotifyList = function() {
    try {
      const rows = JSON.parse(localStorage.getItem(NOTIFY_KEY));
      return Array.isArray(rows) ? rows.filter(m => m && Number.isInteger(m.id)) : [];
    } catch { return []; }
  };
  window.isNotifySet = id => getNotifyList().some(m => m.id === id);

  function refreshReminders() {
    const saved = new Map(getNotifyList().map(m => [m.id, m]));
    document.querySelectorAll('.notify-me-btn[data-movie-id], .md-event [data-movie-id]').forEach(btn => {
      const id = Number(btn.dataset.movieId);
      const movie = saved.get(id);
      const busy = pending.has(id);
      const label = btn.querySelector('span');
      btn.disabled = busy;
      btn.classList.toggle('notified', !!movie);
      btn.setAttribute('aria-pressed', String(!!movie));
      const title = btn.dataset.title || movie?.title || '';
      btn.setAttribute('aria-label', (movie ? 'Remove reminder for ' : 'Notify me about ') + title);
      if (label) label.textContent = busy ? (movie ? 'Removing…' : 'Saving…') :
        !movie ? 'Notify Me' : movie.local ? 'On device' : 'Reminder set';
    });
    window.dispatchEvent(new Event('mz:reminders'));
  }

  function updateMovie(id, movie) {
    // Re-read after every await so concurrent clicks on different films survive.
    const list = getNotifyList().filter(m => m.id !== id);
    if (movie) list.push(movie);
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(list));
  }

  window.refreshNotifyButtons = refreshReminders;

  window.toggleNotifyMe = async function(id, title, releaseDate) {
    if (pending.has(id)) return isNotifySet(id);
    const current = getNotifyList().find(m => m.id === id);
    pending.add(id);
    refreshReminders();
    try {
      if (current) {
        if (!current.local && navigator.serviceWorker && window.PushManager) {
          const reg = await bounded(navigator.serviceWorker.ready);
          const subscription = await bounded(reg.pushManager.getSubscription());
          if (subscription) await pushApi('/api/notify-movies/remove', {endpoint: subscription.endpoint, movieId:id});
        }
        updateMovie(id, null);
        feedback('Reminder removed for ' + title);
        return false;
      }
      if (!Number.isSafeInteger(id) || !title || !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
        feedback('This title needs a confirmed release date.');
        return false;
      }
      const movie = {id, title, releaseDate, addedAt:Date.now(), local:true};
      try {
        const subscription = await subscribeToPush();
        if (subscription) {
          const result = await pushApi('/api/notify-movies', {
            endpoint:subscription.endpoint, movieId:id, title, releaseDate, url:'/#upcoming', confirm:true
          });
          movie.local = result.saved !== true;
        }
      } catch (_) { /* Permission or server unavailable. Offer an in-app reminder. */ }
      try { updateMovie(id, movie); }
      catch (_) {
        feedback(movie.local ? 'Could not save. Allow site storage to use reminders.' :
          'Push scheduled. Site storage is unavailable on this device.');
        return !movie.local;
      }
      feedback(movie.local ? 'Saved on this device. Open MovieZone on or after release day for your reminder.' :
        'Push reminder set for ' + title + ' · ' + releaseDate);
      return true;
    } catch (_) {
      feedback('Could not remove this reminder. Please retry.');
      return !!current;
    } finally {
      pending.delete(id);
      refreshReminders();
    }
  };

  window.handleNotifyMe = btn => {
    if (!btn.disabled) return toggleNotifyMe(Number(btn.dataset.movieId), btn.dataset.title, btn.dataset.release);
  };
  window.addEventListener('storage', e => {
    if (!e.key || e.key === NOTIFY_KEY) refreshReminders();
  });

  // Reconcile previously scheduled push reminders without losing local entries.
  async function syncReminders() {
    const syncKey = 'mz_notify_synced_at';
    const before = localStorage.getItem(NOTIFY_KEY);
    if (Date.now()-Number(localStorage.getItem(syncKey)) < 12 * 60 * 60 * 1000) return;
    const reg = await bounded(navigator.serviceWorker.ready);
    const subscription = await bounded(reg.pushManager.getSubscription());
    if (!subscription) return;
    const {movies} = await pushApi('/api/notify-movies/list', {endpoint:subscription.endpoint});
    if (!Array.isArray(movies) || pending.size || before !== localStorage.getItem(NOTIFY_KEY)) return;
    const merged = new Map(movies.map(m => [m.movieId, {id:m.movieId,title:m.title,
      releaseDate:m.releaseDate,local:false,addedAt:Date.parse(m.createdAt)}]));
    for (const m of getNotifyList()) {
      // Older TV reminders had no mode flag and were never registered on the server.
      if (merged.has(m.id)) continue;
      if (m.local === undefined) merged.set(m.id, {...m,local:true});
      else if (m.local || Date.now()-m.addedAt < 60000) merged.set(m.id, m);
    }
    localStorage.setItem(NOTIFY_KEY, JSON.stringify([...merged.values()]));
    localStorage.setItem(syncKey, String(Date.now()));
    refreshReminders();
  }
  if (window.Notification?.permission === 'granted' && navigator.serviceWorker) {
    setTimeout(() => syncReminders().catch(() => {}), 1500);
  }
})();
