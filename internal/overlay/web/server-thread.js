/* Host-owned entry script of the runtime's threads; the pristine program bytes
 * stay unchanged and load below. The native window code asks its transferred
 * canvas for the 2D context again after every resize. Firefox builds with the
 * fix of Mozilla bug 2079676 but without bug 2082349 answer every such repeated
 * request on a worker with an InvalidStateError, which unwinds native startup.
 * A canvas has one context for its lifetime, so answer repeats from here. */
(function () {
  'use strict';
  if (!self.OffscreenCanvas) return;
  const native = OffscreenCanvas.prototype.getContext, contexts = new WeakMap();
  OffscreenCanvas.prototype.getContext = function (type, ...options) {
    const known = contexts.get(this);
    if (known && known.type === type) return known.context;
    const context = native.call(this, type, ...options);
    if (context) contexts.set(this, { type, context });
    return context;
  };
})();
importScripts('./orcaslicer.js');
