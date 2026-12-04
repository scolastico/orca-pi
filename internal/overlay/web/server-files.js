/* Native file dialogs and imports stay native; only their byte source changes. */
(function () {
  'use strict';
  const workspace = Module.serverWorkspace;
  const { ImportQueue } = OrcaServerCore;
  const panel = document.getElementById('server-workspace');
  const showError = error => {
    panel.dataset.state = 'error';
    panel.querySelector('[role=status]').textContent = error.message;
  };
  let activeInput = null, pickerChain = Promise.resolve(), nativeReady = false;
  let awaitingReads = null, requested = false, openingPaused = false;
  const importStatus = document.createElement('span'), cancelOpen = document.createElement('button'), resumeOpen = document.createElement('button');
  importStatus.id = 'server-import-status'; cancelOpen.textContent = 'Cancel automatic open'; resumeOpen.textContent = 'Open uploaded files';
  panel.querySelector('.server-workspace-statuses').append(importStatus);
  panel.querySelector('.server-workspace-actions').append(cancelOpen, resumeOpen);
  function updateImports() {
    importStatus.hidden = !imports.length;
    importStatus.textContent = !imports.length ? '' : imports.blocked ? 'Uploaded batch does not match this picker. Files remain on server; choose compatible files or skip automatic open.' : !imports.queue[0].files ? 'Preparing server files…' : !nativeReady ? 'Uploaded; waiting for native startup.' : requested ? 'Opening uploaded files…' : imports.claimed ? 'Loading uploaded files…' : 'Uploaded; waiting for native dialog or setup to finish.';
    cancelOpen.textContent = imports.blocked ? 'Skip automatic open' : 'Cancel automatic open';
    cancelOpen.hidden = !requested && !imports.blocked; resumeOpen.hidden = !openingPaused || !imports.length || imports.blocked;
  }
  function modalOpen() {
    return [...document.querySelectorAll('.window.decorated, .window.menu, .window.popup')]
      .some(element => element.style.display !== 'none' && element.getBoundingClientRect().width > 0);
  }
  function nativeBusy() { return /^(wait|progress)$/.test(document.body.style.cursor); }
  function canImport() {
    return !openingPaused && !workspace.browsing && nativeReady && workspace.hydrated && Module.wxRunning?.() && !activeInput && !awaitingReads && !modalOpen() && !nativeBusy() && !workspace.error;
  }
  function focusNative() {
    // Restore the main native accelerator chain after an embedded page had focus.
    const canvas = Object.values(Module.wxPage.gl || {}).find(element => element.style.display !== 'none' && element.getBoundingClientRect().width > 0);
    const rect = canvas?.getBoundingClientRect();
    const cx = rect ? rect.left + rect.width / 2 : innerWidth - 8;
    const cy = rect ? rect.bottom - 8 : 62;
    const now = performance.timeOrigin + performance.now();
    const mouse = { wx: 'in', ts: now, now, cx, cy, sx: cx + screenX, sy: cy + screenY, mx: 0, my: 0, button: 0, mods: 0, detail: 1 };
    Module.wxPage.post({ ...mouse, t: 'mousedown', buttons: 1 });
    Module.wxPage.post({ ...mouse, t: 'mouseup', buttons: 0 });
  }
  const imports = new ImportQueue({
    upload: files => workspace.browse({ mode: 'drop', files }), canImport,
    invoke() {
      requested = true;
      // wx keeps native widget focus independently of DOM focus. A click on
      // empty canvas space restores the main frame's accelerator chain after
      // an embedded wizard/home page had focus. No native export is bypassed.
      focusNative();
      const now = performance.timeOrigin + performance.now();
      const project = imports.armed?.project;
      const key = { wx: 'in', key: project ? 'o' : 'i', code: project ? 'KeyO' : 'KeyI', keyCode: project ? 79 : 73, which: project ? 79 : 73, charCode: 0, location: 0, repeat: false, mods: 1, ts: now, now };
      Module.wxPage.post({ ...key, t: 'keydown' });
      Module.wxPage.post({ ...key, t: 'keyup' });
      updateImports();
    },
  });
  workspace.imports = imports;
  workspace.browserClosed = () => { workspace.projectSettled?.(); imports.pump(); updateImports(); };
  cancelOpen.onclick = () => {
    if (imports.blocked) { imports.skipBlocked(); updateImports(); return; }
    openingPaused = true; requested = false; imports.armed = null; updateImports();
  };
  resumeOpen.onclick = () => { openingPaused = false; imports.pump(); updateImports(); };
  updateImports();
  workspace.nativeBlocked = () => modalOpen() || nativeBusy() || !!activeInput || !!awaitingReads;
  Object.defineProperty(workspace, 'nativeReady', { get: () => nativeReady });
  Object.defineProperty(workspace, 'nativeIdle', { get: () => canImport() && !imports.armed && !imports.claimed });
  Object.defineProperty(workspace, 'importing', { get: () => !!(activeInput || awaitingReads || imports.length) });
  const print = Module.print;
  Module.print = function (text) {
    print.apply(this, arguments);
    // This is the pinned program's native post-OnInit marker, emitted by the
    // main pthread, rather than Emscripten's earlier runtime initialization.
    if (text === 'Running app') { nativeReady = true; workspace.projectNativeReady?.(); imports.pump(); updateImports(); }
  };
  async function feed(input, metadata, claim) {
    const files = await workspace.select(metadata);
    if (claim && !claim.current()) throw Object.assign(new Error('Superseded project Open'), { cancelled: true });
    // The pinned picker consumes only name and arrayBuffer, and joins name to
    // Uploads. Its upstream folder bridge uses this same interface for paths.
    // File/DataTransfer sanitize slashes, so supply the supported list directly.
    const picked = files.map(file => {
      Module.FS.mkdirTree('/home/web_user/' + file.serverPath.slice(0, file.serverPath.lastIndexOf('/')));
      return { name: file.serverPath.slice('Uploads/'.length), size: file.size, arrayBuffer: () => file.arrayBuffer() };
    });
    Object.defineProperty(input, 'files', { configurable: true, value: picked });
    awaitingReads = { remaining: new Set(files.map(file => '/home/web_user/' + file.serverPath)), requireBusy: files.some(file => /\.(stl|3mf|obj|amf|step|stp|svg|gcode)$/i.test(file.name)), sawBusy: nativeBusy(), complete: () => { claim?.complete(); if (claim?.project) workspace.projectOpenFinished?.(); } };
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function pick(input) {
    activeInput = input;
    const cancelled = imports.takeCancelledHandoff();
    const claim = cancelled ? null : imports.claim(input.accept, input.multiple);
    requested = false;
    try {
      if (cancelled) { input.dispatchEvent(new Event('cancel')); return; }
      const selected = claim ? claim.files : await workspace.browse({ accept: input.accept, multiple: input.multiple });
      if (selected) await feed(input, selected, claim);
      else input.dispatchEvent(new Event('cancel'));
    } catch (error) {
      if (claim && !claim.current()) error.cancelled = true;
      if (!error.cancelled) showError(new Error('Server file operation failed: ' + error.message));
      if (claim?.project && !error.cancelled) workspace.projectOpenFailed?.(error);
      input.dispatchEvent(new Event('cancel'));
      // A committed drop stays available on the server even when opening fails.
      claim?.complete(); awaitingReads = null;
    } finally {
      activeInput = null;
      workspace.projectSettled?.();
      imports.pump();
      updateImports();
    }
  }
  const nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file' || this.hasAttribute('data-server-upload')) return nativeClick.apply(this, arguments);
    const input = this;
    pickerChain = pickerChain.then(() => pick(input)).catch(showError);
  };
  const nativeShowPicker = HTMLInputElement.prototype.showPicker;
  HTMLInputElement.prototype.showPicker = function () {
    if (this.type === 'file' && !this.hasAttribute('data-server-upload')) return this.click();
    // Native code currently uses click; keep other browser picker types intact.
    if (nativeShowPicker) return nativeShowPicker.apply(this, arguments);
  };
  // The parser closes source files before mesh loading and UI work finish.
  // Native ProgressDialog and wxBusyCursor lifetimes enclose that work; their
  // completed state, after the last source close, releases the next import.
  function settleImport() {
    if (!awaitingReads) return;
    if (nativeBusy()) awaitingReads.sawBusy = true;
    if ((awaitingReads.requireBusy && !awaitingReads.sawBusy) || awaitingReads.remaining.size || modalOpen() || nativeBusy()) return;
    const finished = awaitingReads; awaitingReads = null;
    workspace.projectSettled?.(); finished.complete(); imports.pump(); updateImports();
  }
  workspace.nativeReadClosed = function (path) {
    if (!imports.claimed?.cancelled) workspace.projectReadClosed?.(path);
    if (!awaitingReads || !awaitingReads.remaining.delete(path)) return;
    settleImport();
  };
  const changes = new MutationObserver(() => { settleImport(); workspace.projectSettled?.(); imports.pump(); updateImports(); });
  changes.observe(document.getElementById('window-container'), { attributes: true, childList: true, subtree: true, attributeFilter: ['style', 'class'] });
  changes.observe(document.body, { attributes: true, attributeFilter: ['style'] });
  // Lock native input only for the synthetic shortcut-to-picker handoff. This
  // prevents a simultaneous user shortcut from claiming the committed drop.
  for (const type of ['mousedown', 'mouseup', 'keydown', 'keyup']) {
    window.addEventListener(type, event => {
      if (requested && !event.target.closest?.('[data-server-control], #server-workspace')) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    }, true);
  }
  function hasFiles(event) { return [...(event.dataTransfer?.types || [])].includes('Files'); }
  function dragover(event) {
    if (!hasFiles(event)) return;
    event.preventDefault(); event.stopImmediatePropagation(); event.dataTransfer.dropEffect = 'copy';
  }
  function drop(event) {
    if (!hasFiles(event)) return;
    const files = [...event.dataTransfer.files]; // Retain File objects before awaiting.
    event.preventDefault(); event.stopImmediatePropagation();
    if (files.length) {
      if (workspace.stageDrop(files)) return;
      imports.enqueue(files).then(updateImports).catch(error => { updateImports(); showError(new Error('Upload failed; nothing opened: ' + error.message)); });
      updateImports();
    }
  }
  function saveKey(event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.code !== 'KeyS') return;
    // The pinned webview forwards a clone but does not cancel the original
    // event. Own both halves here so Save Page cannot escape from a child frame,
    // and neither wx's forwarding listener nor its main input bridge sends twice.
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.type !== 'keydown' || event.repeat || !nativeReady || !Module.wxRunning?.() || workspace.browsing) return;
    if (event.view && event.view !== window) focusNative();
    const now = performance.timeOrigin + performance.now();
    const packet = { wx: 'in', key: event.shiftKey ? 'S' : 's', code: 'KeyS', keyCode: 83, which: 83, charCode: 0, location: 0, repeat: false, mods: 1 | (event.shiftKey ? 2 : 0), ts: now, now };
    Module.wxPage.post({ ...packet, t: 'keydown' });
    Module.wxPage.post({ ...packet, t: 'keyup' });
  }
  const documents = new WeakSet(), frames = new WeakSet();
  function applicationDocument(doc) {
    if (doc === document) return true;
    try {
      // Native HTML views and nested application documents can use srcdoc.
      // Inherit only from an application owner, never from a printer document.
      const owner = doc.defaultView.frameElement;
      if (doc.URL === 'about:srcdoc' || doc.URL === 'about:blank' && (!owner?.hasAttribute('src') || owner.src === 'about:blank')) {
        return !!owner && applicationDocument(owner.ownerDocument);
      }
      const url = new URL(doc.URL);
      return url.origin === location.origin && url.pathname.startsWith(window.ORCA_HOST_PREFIX + '/orca/resources/web/');
    } catch (_) { return false; }
  }
  function watch(doc) {
    if (!doc || documents.has(doc) || !applicationDocument(doc)) return;
    documents.add(doc);
    const win = doc.defaultView;
    win.addEventListener('dragover', dragover, true);
    win.addEventListener('drop', drop, true);
    win.addEventListener('keydown', saveKey, true);
    win.addEventListener('keyup', saveKey, true);
    function scan() {
      doc.querySelectorAll('iframe').forEach(frame => {
        const connect = () => { try { watch(frame.contentDocument); } catch (_) { /* Printer/foreign documents keep their own events. */ } };
        if (!frames.has(frame)) { frames.add(frame); frame.addEventListener('load', connect); }
        connect();
      });
    }
    new MutationObserver(scan).observe(doc.documentElement, { childList: true, subtree: true });
    scan();
  }
  watch(document);
})();
