/* Start the runtime's threads through the host thread script. It lives beside
 * the pristine program, so a thread resolves relative addresses as before and
 * starts further threads through the same script. */
(function () {
  'use strict';
  const entry = new URL(window.ORCA_RUNTIME + 'server-thread.js', location.href).href;
  window.Worker = new Proxy(window.Worker, {
    construct(target, parameters, newTarget) {
      // Emscripten marks its threads with exactly this worker name.
      if (parameters[1]?.name === 'em-pthread') parameters = [entry, ...parameters.slice(1)];
      return Reflect.construct(target, parameters, newTarget);
    },
  });
})();
