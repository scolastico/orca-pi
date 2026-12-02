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
  panel.append(importStatus, cancelOpen, resumeOpen);
  function updateImports() {
    importStatus.hidden = !imports.length;
    importStatus.textContent = !imports.length ? '' : imports.blocked ? 'Uploaded batch does not match this picker. Files remain on server; choose compatible files or skip automatic open.' : !imports.queue[0].files ? 'Uploading files…' : !nativeReady ? 'Uploaded; waiting for native startup.' : requested ? 'Opening uploaded files…' : imports.claimed ? 'Loading uploaded files…' : 'Uploaded; waiting for native dialog or setup to finish.';
    cancelOpen.textContent = imports.blocked ? 'Skip automatic open' : 'Cancel automatic open';
    cancelOpen.hidden = !requested && !imports.blocked; resumeOpen.hidden = !openingPaused || !imports.length || imports.blocked;
  }
  function modalOpen() {
    return [...document.querySelectorAll('.window.decorated, .window.menu, .window.popup')]
      .some(element => element.style.display !== 'none' && element.getBoundingClientRect().width > 0);
  }
  function nativeBusy() { return /^(wait|progress)$/.test(document.body.style.cursor); }
  function canImport() {
    return !openingPaused && nativeReady && workspace.hydrated && Module.wxRunning?.() && !activeInput && !awaitingReads && !modalOpen() && !nativeBusy() && !workspace.error;
  }
  const imports = new ImportQueue({
    upload: files => workspace.upload(files), canImport,
    invoke() {
      requested = true;
      // wx keeps native widget focus independently of DOM focus. A click on
      // empty canvas space restores the main frame's accelerator chain after
      // an embedded wizard/home page had focus. No native export is bypassed.
      const canvas = Object.values(Module.wxPage.gl).find(element => element.style.display !== 'none' && element.getBoundingClientRect().width > 0);
      const rect = canvas?.getBoundingClientRect();
      const cx = rect ? rect.left + rect.width / 2 : innerWidth - 8;
      const cy = rect ? rect.bottom - 8 : 62;
      const now = performance.timeOrigin + performance.now();
      const mouse = { wx: 'in', ts: now, now, cx, cy, sx: cx + screenX, sy: cy + screenY, mx: 0, my: 0, button: 0, mods: 0, detail: 1 };
      Module.wxPage.post({ ...mouse, t: 'mousedown', buttons: 1 });
      Module.wxPage.post({ ...mouse, t: 'mouseup', buttons: 0 });
      const key = { wx: 'in', key: 'i', code: 'KeyI', keyCode: 73, which: 73, charCode: 0, location: 0, repeat: false, mods: 1, ts: now, now };
      Module.wxPage.post({ ...key, t: 'keydown' });
      Module.wxPage.post({ ...key, t: 'keyup' });
      updateImports();
    },
  });
  workspace.imports = imports;
  cancelOpen.onclick = () => {
    if (imports.blocked) { imports.skipBlocked(); updateImports(); return; }
    openingPaused = true; requested = false; imports.armed = null; updateImports();
  };
  resumeOpen.onclick = () => { openingPaused = false; imports.pump(); updateImports(); };
  updateImports();
  Object.defineProperty(workspace, 'nativeReady', { get: () => nativeReady });
  Object.defineProperty(workspace, 'nativeIdle', { get: () => canImport() && !imports.armed && !imports.claimed });
  Object.defineProperty(workspace, 'importing', { get: () => !!(activeInput || awaitingReads || imports.length) });
  const print = Module.print;
  Module.print = function (text) {
    print.apply(this, arguments);
    // This is the pinned program's native post-OnInit marker, emitted by the
    // main pthread, rather than Emscripten's earlier runtime initialization.
    if (text === 'Running app') { nativeReady = true; imports.pump(); updateImports(); }
  };
  function filesDialog(accept, multiple) {
    return new Promise(async (resolve, reject) => {
      const dialog = document.createElement('dialog');
      dialog.dataset.serverControl = '';
      dialog.setAttribute('aria-label', 'Server files');
      dialog.innerHTML = '<form><h2>Server files</h2><p class="server-file-hint"></p><div class="server-file-list" role="group" aria-label="Available files"></div><footer><button type="button" value="cancel">Cancel</button><button type="submit">Open selected</button></footer></form>';
      dialog.querySelector('.server-file-hint').textContent = accept ? 'Allowed: ' + accept : 'Choose files stored on the server.';
      const form = dialog.querySelector('form'), list = dialog.querySelector('.server-file-list');
      const finish = value => { dialog.close(); dialog.remove(); resolve(value); };
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
      dialog.querySelector('[value=cancel]').onclick = () => finish(null);
      document.body.appendChild(dialog); dialog.showModal();
      try {
        const files = await workspace.list(accept);
        if (!files.length) list.textContent = 'No matching server files. Drop a file into OrcaSlicer to upload it.';
        files.forEach((file, index) => {
          const label = document.createElement('label'), input = document.createElement('input');
          input.type = multiple ? 'checkbox' : 'radio'; input.name = 'server-file'; input.value = String(index);
          input.setAttribute('aria-label', file.name); input.dataset.fileId = file.id;
          const name = document.createElement('span'); name.textContent = file.name;
          const size = document.createElement('small'); size.textContent = `${file.size} bytes · ${file.id}`;
          label.append(input, name, size); list.appendChild(label);
        });
        form.onsubmit = event => {
          event.preventDefault();
          const chosen = [...list.querySelectorAll('input:checked')].map(input => files[Number(input.value)]);
          if (chosen.length) finish(chosen);
        };
      } catch (error) { dialog.close(); dialog.remove(); reject(error); }
    });
  }
  async function feed(input, metadata, claim) {
    const files = await workspace.select(metadata);
    const transfer = new DataTransfer(); files.forEach(file => transfer.items.add(file));
    input.files = transfer.files;
    awaitingReads = { remaining: new Set(files.map(file => '/home/web_user/Uploads/' + file.name)), requireBusy: files.some(file => /\.(stl|3mf|obj|amf|step|stp|svg|gcode)$/i.test(file.name)), sawBusy: nativeBusy(), complete: claim?.complete || (() => {}) };
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function pick(input) {
    activeInput = input;
    const claim = imports.claim(input.accept, input.multiple);
    requested = false;
    try {
      const selected = claim ? claim.files : await filesDialog(input.accept, input.multiple);
      if (selected) await feed(input, selected, claim);
      else input.dispatchEvent(new Event('cancel'));
    } catch (error) {
      showError(new Error('Server file operation failed: ' + error.message));
      input.dispatchEvent(new Event('cancel'));
      // A committed drop stays available on the server even when opening fails.
      claim?.complete(); awaitingReads = null;
    } finally {
      activeInput = null;
      if (!claim) imports.pump();
      updateImports();
    }
  }
  const nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file') return nativeClick.apply(this, arguments);
    const input = this;
    pickerChain = pickerChain.then(() => pick(input)).catch(showError);
  };
  const nativeShowPicker = HTMLInputElement.prototype.showPicker;
  HTMLInputElement.prototype.showPicker = function () {
    if (this.type === 'file') return this.click();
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
    finished.complete(); imports.pump(); updateImports();
  }
  workspace.nativeReadClosed = function (path) {
    if (!awaitingReads || !awaitingReads.remaining.delete(path)) return;
    settleImport();
  };
  const changes = new MutationObserver(() => { settleImport(); imports.pump(); updateImports(); });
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
  window.addEventListener('dragover', event => {
    if (!hasFiles(event)) return;
    event.preventDefault(); event.stopImmediatePropagation(); event.dataTransfer.dropEffect = 'copy';
  }, true);
  window.addEventListener('drop', event => {
    if (!hasFiles(event)) return;
    const files = [...event.dataTransfer.files]; // Retain File objects before awaiting.
    event.preventDefault(); event.stopImmediatePropagation();
    if (files.length) {
      imports.enqueue(files).then(updateImports).catch(error => { updateImports(); showError(new Error('Upload failed; nothing opened: ' + error.message)); });
      updateImports();
    }
  }, true);
})();
