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
  };
})();
