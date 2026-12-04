/* Host startup UI. The installer and native program remain pristine. */
(function () {
  'use strict';
  const card = document.getElementById('server-startup');
  const stage = document.getElementById('startup-stage');
  const detail = document.getElementById('progress-text');
  const bar = document.getElementById('progress-bar');
  const fill = document.getElementById('progress-bar-position');
  const percent = document.getElementById('startup-percent');
  const retry = document.getElementById('startup-retry');
  const openTab = document.getElementById('startup-open-tab');
  let hydrated = false, hydrating = false, nativeReady = false, finished = false, blocked = false;
  let fatal = false;
  let waitingForNetwork = false, downloadedShare = 0;
  let retryAction = null;

  function show(label, text, share) {
    if (finished) return;
    // Announce stage changes only; byte/count updates stay outside the live region.
    if (stage.textContent !== label) stage.textContent = label;
    detail.textContent = text;
    const known = typeof share === 'number' && Number.isFinite(share) && share >= 0 && share <= 1;
    bar.dataset.determinate = String(known);
    if (known) {
      const value = Math.floor(share * 100);
      bar.setAttribute('aria-valuenow', String(value));
      fill.style.width = (share * 100) + '%';
      percent.textContent = value + '%';
    } else {
      bar.removeAttribute('aria-valuenow');
      fill.style.width = '';
      percent.textContent = '';
    }
    card.dataset.state = blocked ? 'error' : 'loading';
    retry.hidden = !blocked;
  }
  function dismiss() {
    if (!hydrated || !nativeReady || blocked || finished) return;
    finished = true;
    card.hidden = true;
    document.getElementById('server-workspace').dataset.starting = 'false';
    // Do not leave keyboard focus inside a now-hidden Retry control.
    if (card.contains(document.activeElement)) document.getElementById('server-files')?.focus();
  }
  function fail(text, action) {
    if (finished || fatal) return;
    fatal = !action;
    blocked = true; retryAction = action || (() => location.reload());
    show('Startup blocked', text);
  }
  retry.onclick = () => { if (retryAction) retryAction(); };
  Module.serverStartup = {
    hydrate() {
      if (fatal) return;
      hydrating = true; blocked = false;
      show('Loading server workspace', 'Restoring configuration and files from your server.');
    },
    hydrated() {
      hydrated = true; hydrating = false;
      if (blocked) return;
      show('Starting OrcaSlicer', 'Preparing the native application. Your server workspace is loaded.');
      dismiss();
    },
    fail,
    // The runtime's threads share WebAssembly memory, which needs a cross-origin isolated page. Inside an
    // embedding application's iframe only browsers with Document-Isolation-Policy (Chromium) isolate it;
    // Firefox does not. A tab of its own is isolated by the page's COOP/COEP, so offer that instead.
    isolated() {
      if (window.crossOriginIsolated) return true;
      blocked = true; fatal = true;
      if (window !== window.top) {
        openTab.href = location.href;
        show('Open OrcaSlicer in its own tab', 'This browser cannot run OrcaSlicer inside an embedded page. It runs in a tab of its own.');
        retry.hidden = true; openTab.hidden = false;
      } else {
        show('Startup blocked', 'This page is not cross-origin isolated. OrcaSlicer needs HTTPS (or localhost) and the server\'s isolation headers.');
      }
      return false;
    },
  };
  window.SLICER_CREDIT = {
    show(share, text) {
      if (blocked || hydrating || hydrated || finished) return;
      if (/Waiting for the network/i.test(text)) {
        waitingForNetwork = true;
        show('Waiting for connection', text);
        retryAction = () => location.reload(); retry.hidden = false;
        return;
      }
      // The upstream timer repeats the old fraction even while requests retry.
      // Keep the warning until bytes advance or the installer starts the program.
      const starting = /^Starting\b/i.test(text);
      if (waitingForNetwork && !starting && !(Number.isFinite(share) && share > downloadedShare && share <= 1)) return;
      waitingForNetwork = false;
      if (typeof share === 'number' && Number.isFinite(share) && share >= 0 && share <= 1) downloadedShare = share;
      if (starting) show('Starting OrcaSlicer', 'Preparing the runtime.');
      else show('Downloading OrcaSlicer', text, share);
    },
  };
  Module.setStatus = function (text) {
    if (blocked || hydrating || finished) return;
    const count = /^(.*?)\s*\(([\d.]+)\/([\d.]+)\)\s*$/.exec(text);
    if (/download/i.test(text) && !/complete/i.test(text)) {
      show('Downloading OrcaSlicer', text, count && Number(count[3]) > 0 ? Number(count[2]) / Number(count[3]) : null);
    } else if (count) {
      show('Preparing runtime', text, Number(count[3]) > 0 ? Number(count[2]) / Number(count[3]) : null);
    } else {
      show('Starting OrcaSlicer', 'Waiting for native startup.');
    }
  };
  const print = Module.print;
  Module.print = function (text) {
    print.apply(this, arguments);
    // This post-OnInit marker is also used by the host native file bridge.
    if (text === 'Running app') { nativeReady = true; dismiss(); }
  };
  // Loading failures may occur before Emscripten can invoke onAbort.
  window.addEventListener('error', event => {
    if (event.target instanceof HTMLScriptElement) fail('A runtime script could not be loaded. Retry to reload OrcaSlicer.');
    else if (event.target === window) fail('OrcaSlicer could not start. ' + (event.message || 'An unexpected runtime error occurred.') + ' Retry to reload.');
  }, true);
  window.addEventListener('unhandledrejection', () => fail('OrcaSlicer could not start. An unexpected runtime error occurred. Retry to reload.'));
  show('Downloading OrcaSlicer', 'Connecting to the runtime. This may take a moment on a slow connection.');
})();
