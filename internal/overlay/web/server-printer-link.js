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
