/* Adapt URL assumptions at host-owned boundaries; pristine loader/runtime bytes
 * remain unchanged. The configured mount takes precedence over the page URL. */
(function () {
  'use strict';
  const prefix = window.ORCA_HOST_PREFIX;
  // The pristine install inventory resolves its metadata against location.href,
  // unlike script elements which honor <base>. Route that one metadata fetch to
  // the runtime installation too, even when the visible shell is elsewhere.
  const metadata = new URL('files.js', location.href);
  const fetch = window.fetch.bind(window);
  window.fetch = function (input, ...options) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin === location.origin && url.pathname === metadata.pathname) {
      const target = new URL(window.ORCA_RUNTIME + 'files.js' + url.search, location.origin);
      input = input instanceof Request ? new Request(target, input) : target.href;
    }
    return fetch(input, ...options);
  };
  // Native file:///orca paths belong to the virtual filesystem. Only their HTTP
  // representation carries the mount; absolute same-origin URLs already mounted
  // must not gain it twice, including mounts which themselves start with /orca.
  for (const name of ['wxwvResolve', 'wxwvUnresolve', 'wxwvHouseUrl']) {
    let implementation;
    Object.defineProperty(Module, name, { configurable: true,
      get: () => implementation,
      set(fn) {
        implementation = function (value) {
          if (name === 'wxwvResolve') {
            // Native LAN classification also recognizes localhost/the host's
            // private IP. Already mounted app URLs must not tunnel to ourselves.
            try {
              const url = new URL(value);
              if (url.origin === location.origin && ['/orca/', '/api/', '/host/'].some(path => url.pathname.startsWith(prefix + path))) return value;
            } catch (_) { /* Native code handles file and non-URL values. */ }
          }
          if (prefix && name === 'wxwvUnresolve') {
            try {
              const url = new URL(value);
              if (url.origin === location.origin && url.pathname.startsWith(prefix + '/')) {
                value = url.origin + url.pathname.slice(prefix.length) + url.search + url.hash;
              }
            } catch (_) { /* Native code handles non-URL values. */ }
          }
          const result = fn(value);
          if (name === 'wxwvHouseUrl' && result) {
            // Native LAN classification and bridge setup remain authoritative.
            // Its successful URL uses location.href, so rebuild only its local
            // representation inside the worker scope, even for the root shell.
            try {
              const source = new URL(value), resolved = new URL(result);
              if (resolved.origin === location.origin && (source.protocol === 'http:' || source.protocol === 'https:')) {
                const port = source.port || (source.protocol === 'https:' ? '443' : '80');
                return location.origin + prefix + '/orca/__lan/' + encodeURIComponent(source.hostname) + '/' + port + source.pathname + source.search + source.hash;
              }
            } catch (_) { /* Preserve native failure and non-URL results. */ }
          }
          if (prefix && name === 'wxwvResolve') {
            try {
              const url = new URL(result);
              if (url.origin === location.origin && url.pathname.startsWith('/orca/') && !['/orca/', '/api/', '/host/'].some(path => url.pathname.startsWith(prefix + path))) {
                return url.origin + prefix + url.pathname + url.search + url.hash;
              }
            } catch (_) { /* Preserve native resolution for other schemes. */ }
          }
          return result;
        };
      },
    });
  }
})();
