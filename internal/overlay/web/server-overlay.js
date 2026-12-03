/* Installed before install-and-lazy-load.js may inject the pristine program. */
(function () {
  'use strict';
  const HOME = '/home/web_user', ROOTS = ['.OrcaSlicer', '.config', '.local/share/keyrings'];
  const { Workspace, memoryStorage } = OrcaServerCore;
  const panel = document.createElement('section');
  panel.id = 'server-workspace';
  panel.dataset.starting = 'true';
  panel.innerHTML = '<div role="status" id="server-status">Loading server workspace…</div><button id="server-retry" hidden>Retry</button><button id="server-preserve" hidden>Download pending files</button>';
  document.body.appendChild(panel);
  const message = panel.querySelector('#server-status'), retry = panel.querySelector('#server-retry'), preserve = panel.querySelector('#server-preserve');
  const status = (state, text) => {
    panel.dataset.state = state; message.textContent = text;
    retry.hidden = state !== 'error';
    preserve.hidden = state !== 'error' || !Module.serverWorkspace?.outputs.length;
    const filesButton = panel.querySelector('#server-files');
    if (filesButton) filesButton.disabled = !Module.serverWorkspace?.hydrated;
  };
  const prefix = window.ORCA_HOST_PREFIX;
  const workspace = new Workspace({ status, base: prefix + '/api/v1' });
  // The upstream webview maps file:///orca/... to the origin root. A path-mode
  // reverse proxy adds a prefix to HTTP addresses, never to native FS paths.
  if (prefix) {
    for (const name of ['wxwvResolve', 'wxwvUnresolve']) {
      let implementation;
      Object.defineProperty(Module, name, { configurable: true,
        get: () => implementation,
        set(fn) {
          implementation = function (value) {
            if (name === 'wxwvUnresolve' && value.startsWith(location.origin + prefix + '/')) {
              value = location.origin + value.slice((location.origin + prefix).length);
            }
            const result = fn(value);
            if (name === 'wxwvResolve' && result.startsWith(location.origin + '/orca/')) {
              return location.origin + prefix + result.slice(location.origin.length);
            }
            return result;
          };
        },
      });
    }
  }
  Module.serverWorkspace = workspace;
  preserve.onclick = () => {
    // Explicit recovery never acknowledges or discards conflicted server writes.
    for (const file of workspace.pendingFiles()) {
      const address = URL.createObjectURL(file), link = document.createElement('a');
      link.href = address; link.download = file.name; link.hidden = true;
      document.body.append(link); link.click(); link.remove();
      window.addEventListener('pagehide', () => URL.revokeObjectURL(address), { once: true });
    }
  };
  // Redirect every runtime config/keyring key, including wx's generic enumerated
  // keys. The old browser Storage object is never read, copied or restored.
  Object.defineProperty(window, 'localStorage', { configurable: true, value: workspace.storage });
  Object.defineProperty(window, 'sessionStorage', { configurable: true, value: memoryStorage(() => {}) });
  let startupRetry = null;
  retry.onclick = () => { (startupRetry ? startupRetry() : workspace.retry()).catch(error => status('error', error.message)); };
  // Prevent wx's document input bridge from interpreting host controls as native input.
  for (const type of ['mousedown', 'mouseup', 'mousemove', 'wheel', 'touchstart', 'touchend', 'touchmove', 'keydown', 'keyup']) {
    window.addEventListener(type, event => {
      if (event.target.closest?.('[data-server-control], #server-workspace, #server-startup')) {
        if ((type === 'keydown' || type === 'keyup') && (event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyS') event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { capture: true, passive: false });
  }
  function configPath(path) {
    return typeof path === 'string' && ROOTS.some(root => path.startsWith(HOME + '/' + root + '/'));
  }
  function transient(path) {
    return /\.(tmp|lock)$/i.test(path) || /\/\.OrcaSlicer\/(log|cache|tmp)(\/|$)/.test(path);
  }
  function base64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(binary);
  }
  function recentBytes(path, bytes) {
    if (path !== HOME + '/.OrcaSlicer/OrcaSlicer.conf') return bytes;
    try {
      const config = JSON.parse(new TextDecoder().decode(bytes));
      let changed = false;
      for (const [key, value] of Object.entries(config.recent_projects || {})) {
        if (typeof value !== 'string' || !value.startsWith(HOME + '/')) continue;
        const next = workspace.pathAliases.get(value.slice(HOME.length + 1));
        if (next && HOME + '/' + next !== value) { config.recent_projects[key] = HOME + '/' + next; changed = true; }
      }
      if (changed) { workspace.needsMigration = true; return new TextEncoder().encode(JSON.stringify(config)); }
    } catch (_) { /* Unknown native configuration formats remain untouched. */ }
    return bytes;
  }
  function snapshot() {
    const FS = Module.FS, files = [];
    function walk(path) {
      if (transient(path)) return;
      let stat;
      try { stat = FS.lstat(path); } catch (_) { return; }
      if (FS.isLink(stat.mode)) return;
      if (FS.isDir(stat.mode)) {
        for (const name of FS.readdir(path)) if (name !== '.' && name !== '..') walk(path + '/' + name);
      } else if (FS.isFile(stat.mode)) {
        files.push({ path: path.slice(HOME.length + 1), dataBase64: base64(recentBytes(path, FS.readFile(path))), mode: stat.mode & 511, mtimeMs: Math.trunc(Number(stat.mtime)) });
      }
    }
    for (const root of ROOTS) walk(HOME + '/' + root);
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }
  function restore(snapshot, contents) {
    const FS = Module.FS;
    function write(path, bytes, mode, mtimeMs) {
      path = HOME + '/' + path;
      FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      FS.writeFile(path, recentBytes(path, bytes));
      if (mode !== undefined) FS.chmod(path, mode);
      if (mtimeMs !== undefined) FS.utime(path, mtimeMs, mtimeMs);
    }
    for (const file of snapshot.files) write(file.path, Uint8Array.from(atob(file.dataBase64), c => c.charCodeAt(0)), file.mode, file.mtimeMs);
    for (const file of contents) write(file.path, file.bytes);
  }
  function observeFilesystem() {
    const FS = Module.FS;
    let syncingAliases = false;
    workspace.snapshot = snapshot;
    workspace.syncAliases = (id, bytes) => {
      // Native recents can reopen any persisted alias without a server picker.
      // Keep those live files current without manufacturing native save events.
      syncingAliases = true;
      try {
        for (const [relative, bound] of Object.entries(workspace.bindings)) {
          if (bound !== id) continue;
          const path = HOME + '/' + relative;
          let stat;
          try { stat = FS.lstat(path); } catch (error) { if (error.errno === 44) continue; throw error; }
          if (FS.isFile(stat.mode)) FS.writeFile(path, bytes);
        }
      } finally { syncingAliases = false; }
    };
    workspace.removeLocalFiles = paths => {
      for (const relative of paths) {
        const path = HOME + '/' + relative;
        if (!relative || path === HOME || !path.startsWith(HOME + '/') || relative.split('/').some(part => part === '..' || part === '.')) throw new Error('Invalid bound path');
        try { FS.unlink(path); } catch (error) { if (error.errno !== 44) throw error; }
      }
    };
    function completed(path) {
      if (syncingAliases) return;
      if (configPath(path) && !transient(path)) workspace.changed();
      if (typeof path !== 'string' || !path.startsWith(HOME + '/') || transient(path)) return;
      const relative = path.slice(HOME.length + 1);
      if (!relative.startsWith('Downloads/') && !workspace.bindings[relative] && !workspace.deletedPaths.has(relative)) return;
      try {
        if (FS.isFile(FS.lstat(path).mode)) workspace.output(relative, FS.readFile(path));
      } catch (error) { status('error', 'Could not retain output: ' + error.message); }
    }
    const close = FS.close;
    FS.close = function (stream) {
      const path = stream.path, wrote = (stream.flags & 3) !== 0;
      const result = close.apply(this, arguments);
      if (wrote) completed(path);
      else workspace.nativeReadClosed?.(path);
      return result;
    };
    const rename = FS.rename;
    FS.rename = function (from, to) {
      const result = rename.apply(this, arguments);
      if (configPath(from) && !transient(from)) workspace.changed();
      completed(to); return result;
    };
    for (const method of ['unlink', 'rmdir', 'mkdir', 'chmod', 'utime', 'truncate']) {
      const original = FS[method];
      if (!original) continue;
      FS[method] = function (path) {
        const result = original.apply(this, arguments);
        if (configPath(path) && !transient(path)) workspace.changed();
        return result;
      };
    }
    // Native watcher returns immediately when this sentinel is already installed.
    Module.wxDownloads = completed;
  }
  Module.preRun.push(function () {
    Module.addRunDependency('server-state');
    let hydrating = false;
    async function hydrate() {
      if (hydrating) return;
      hydrating = true; status('pending', 'Loading server workspace…');
      Module.serverStartup.hydrate();
      try {
        if (!workspace.hydrated) {
          await workspace.hydrate(restore);
          observeFilesystem();
          if (workspace.needsMigration) workspace.changed();
        }
        // A failed migration retains its pending snapshot and startup barrier.
        // Retry acknowledges that same write before allowing native main().
        if (workspace.error) await workspace.retry(); else await workspace.flush();
        startupRetry = null;
        Module.serverStartup.hydrated();
        Module.removeRunDependency('server-state');
      } catch (error) {
        status('error', 'Startup blocked: ' + error.message + '. Retry server connection.');
        Module.serverStartup.fail('Could not load your server workspace: ' + error.message + '. Retry the server connection.', () => retry.click());
      } finally { hydrating = false; }
    }
    startupRetry = hydrate;
    // preRun itself stays synchronous; the explicit dependency holds main().
    hydrate();
  });
  const previousAbort = Module.onAbort;
  Module.onAbort = reason => {
    status('error', 'Native startup failed: ' + reason);
    Module.serverStartup.fail('Native startup failed: ' + reason + '. Retry to reload OrcaSlicer.');
    previousAbort?.(reason);
  };
})();
