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
  // A request to the printer leaves as one WebSocket message, a file upload included. A reverse proxy in
  // front of this host may close a socket on a large message (Home Assistant's panel proxy above 4 MiB),
  // which the page reports as "The printer did not answer". A ?to= tunnel is a plain byte stream, so large
  // sends go out in pieces; the control socket's messages have a meaning of their own and stay whole.
  const Native = self.WebSocket, PIECE = 256 * 1024;
  if (Native) self.WebSocket = class extends Native {
    send(data) {
      const url = new URL(this.url);
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (!bytes || bytes.length <= PIECE || url.origin + url.pathname !== bridge.origin + bridge.pathname || !url.searchParams.has('to')) return super.send(data);
      for (let at = 0; at < bytes.length; at += PIECE) super.send(bytes.subarray(at, at + PIECE));
    }
  };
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
