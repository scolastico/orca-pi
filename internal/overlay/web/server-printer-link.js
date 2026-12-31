/* Host-owned routing for the pinned native helper UI. Loaded before the pristine
 * runtime; neither its loader nor WebAssembly needs modification. */
(function () {
  'use strict';
  const bridge = new URL(window.ORCA_HOST_PREFIX + '/api/v1/printer-link', location.origin);
  bridge.protocol = bridge.protocol === 'https:' ? 'wss:' : 'ws:';
  Module.lanBridge = bridge.href;
  Module.relayUrl = bridge.href;
  // The pinned B3DHelper control UI reads ?bridge= rather than Module.lanBridge.
  // Adapt just that endpoint at the socket boundary, without changing project
  // URLs, overriding general URL parsing, or sending old browser pairing tokens.
  const configured = new URLSearchParams(location.search).get('bridge');
  const endpoints = ['ws://localhost:8770/', configured].filter(Boolean).map(value => {
    try { const url = new URL(value, location.href); return url.origin + url.pathname; } catch (_) { return ''; }
  });
  // The pinned runtime opens the slicer's own printer sockets (upload and print) while window.WebSocket is
  // swapped for its tunnel socket, and from inside that it asks the helper line to open when the helper is not
  // linked yet. The helper line then opens through the tunnel class too, which asks again: the recursion ends
  // in a stack overflow and the printer connection is refused. It only worked after a web view (Device tab) had
  // linked the helper. Let the asking happen after the printer socket is made, with the page's own WebSocket.
  const preRun = Module.preRun = [].concat(Module.preRun || []);
  preRun.push(function () {
    const helper = typeof B3DHelper === 'undefined' ? null : B3DHelper;
    if (!helper || typeof helper.reaching !== 'function') return;
    const reaching = helper.reaching;
    let waiting = false;
    helper.reaching = function () {
      if (waiting) return;
      waiting = true;
      setTimeout(() => { waiting = false; reaching.call(helper); }, 0);
    };
  });
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(value, ...protocols) {
      let destination = value;
      try {
        const url = new URL(String(value), location.href);
        if (endpoints.includes(url.origin + url.pathname)) {
          const target = new URL(bridge);
          if (url.searchParams.has('to')) target.searchParams.set('to', url.searchParams.get('to'));
          destination = target.href;
        }
      } catch (_) { /* Let the browser report malformed socket addresses. */ }
      super(destination, ...protocols);
    }
    // Same rule as in the webview worker (server-worker.js): a ?to= tunnel is a byte stream, and a proxy in
    // front of this host may refuse one large message, so large sends go out in pieces.
    send(data) {
      const url = new URL(this.url), PIECE = 256 * 1024;
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (!bytes || bytes.length <= PIECE || url.origin + url.pathname !== bridge.origin + bridge.pathname || !url.searchParams.has('to')) return super.send(data);
      for (let at = 0; at < bytes.length; at += PIECE) super.send(bytes.subarray(at, at + PIECE));
    }
  };
})();
