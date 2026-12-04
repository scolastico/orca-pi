/* Preserve the native webview bridge while keeping live LAN login/session data
 * out of persistent browser CacheStorage. Saved credentials remain native
 * keyring/configuration state hydrated by the page's server adapter. */
(function () {
  'use strict';
  const prefix = /*ORCA_PATH_PREFIX*/null ?? self.location.pathname.slice(0, self.location.pathname.lastIndexOf('/orca/'));
  const bridge = new URL(prefix + '/api/v1/printer-link', self.location.origin);
  bridge.protocol = bridge.protocol === 'https:' ? 'wss:' : 'ws:';
  // The native page posts its legacy helper address on every webview setup.
  // Force the container endpoint before the pristine listener receives it.
  self.addEventListener('message', event => {
    if (typeof event.data?.wxwvLanBridge === 'string') event.data.wxwvLanBridge = bridge.href;
  });
  const open = caches.open.bind(caches), sessions = new Map();
  caches.open = function (name) {
    if (name !== 'wxwv-lan') return open(name);
    return Promise.resolve({
      async match(key) { return String(key) === 'bridge' ? new Response(bridge.href) : sessions.get(String(key))?.clone(); },
      async put(key, response) { sessions.set(String(key), response.clone()); },
      async delete(key) { return sessions.delete(String(key)); },
    });
  };
})();
// Native web pages contain origin-root resource URLs. Redirect those requests
// through the same reverse-proxy prefix as the controlling webview worker.
const prefix = /*ORCA_PATH_PREFIX*/null ?? self.location.pathname.slice(0, self.location.pathname.lastIndexOf('/orca/'));
if (prefix) self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/orca/') && !['/orca/', '/api/', '/host/'].some(path => url.pathname.startsWith(prefix + path))) {
    event.stopImmediatePropagation();
    event.respondWith(fetch(new Request(url.origin + prefix + url.pathname + url.search, event.request)));
  }
});
importScripts('./pristine-wxwebview-sw.js');
