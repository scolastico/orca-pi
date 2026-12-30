/* One server browser for native selection, management and staged drop uploads. */
(function () {
  'use strict';
  const workspace = Module.serverWorkspace;
  const browsers = [];
  let chain = Promise.resolve(), pending = 0;
  Object.defineProperty(workspace, 'browsing', { get: () => pending > 0 });
  workspace.stageDrop = files => {
    const current = browsers.findLast(browser => browser.mode !== 'destination');
    if (!current || current.mode === 'drop') return false;
    current.stage(files); return true;
  };
  workspace.browse = options => {
    pending++;
    const current = browsers.findLast(browser => browser.mode === 'drop');
    const operation = options?.mode === 'drop' && current ? current.enqueue(options.files) : chain.then(() => browse(options));
    const result = operation.finally(() => { pending--; workspace.browserClosed?.(); });
    if (options?.mode === 'drop' && current) return result;
    chain = result.catch(() => {});
    return result;
  };
  function browse({ mode = 'picker', accept = '', multiple = false, files = [], parentId = 'root' } = {}) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.dataset.serverControl = '';
      dialog.setAttribute('aria-label', mode === 'destination' ? 'Choose destination folder' : 'Server files');
      dialog.innerHTML = `<header><div><h2>${mode === 'destination' ? 'Choose destination folder' : 'Server files'}</h2><p class="server-file-hint"></p></div><button type="button" data-action="close" aria-label="Close file browser" title="Close file browser">×</button></header>
        <p class="server-browser-error" role="alert" hidden></p>
        <nav aria-label="Folder breadcrumbs"></nav>
        <div class="server-browser-toolbar"><button type="button" data-action="up">Up</button><button type="button" data-action="refresh">Refresh</button><button type="button" data-action="upload">Upload</button><button type="button" data-action="multi" aria-pressed="false">Select multiple</button></div>
        <div class="server-bulk" hidden><span class="server-bulk-count" role="status"></span><button type="button" data-action="all">Select all</button><button type="button" data-action="bulk-move">Move selected</button><button type="button" data-action="bulk-delete">Delete selected</button></div>
        <form class="server-new-folder"><label>Folder name <input name="folder" required></label><button>Create folder</button></form>
        <div class="server-browser-content"><div class="server-editor"></div>
        <section class="server-staged" hidden><h3>Files to upload</h3><div></div><button type="button" data-action="commit"></button></section>
        <div class="server-file-list" role="group" aria-label="Available files"></div></div>
        <input type="file" multiple hidden data-server-upload>
        <footer><button type="button" data-action="cancel">${mode === 'manage' ? 'Close' : 'Cancel'}</button><button type="button" data-action="select">${mode === 'destination' ? 'Move here' : 'Open selected'}</button></footer>`;
      const list = dialog.querySelector('.server-file-list'), error = dialog.querySelector('[role=alert]');
      const editor = dialog.querySelector('.server-editor'), staged = dialog.querySelector('.server-staged');
      const uploadInput = dialog.querySelector('input[type=file]'), selected = new Map();
      let view = null, busy = false, closed = false, firstResult = null, multi = false;
      const batches = files.length ? [{ files: [...files], names: files.map(file => file.name) }] : [];
      const controller = { mode, stage: addFiles, enqueue: files => new Promise(resolve => {
        rememberNames(); batches.push({ files: [...files], names: files.map(file => file.name), resolve }); stage();
      }) };
      browsers.push(controller);
      const button = action => dialog.querySelector(`[data-action="${action}"]`);
      const finish = result => {
        if (busy) return;
        closed = true; browsers.splice(browsers.indexOf(controller), 1);
        for (const batch of batches) batch.resolve?.(null);
        dialog.close(); dialog.remove(); resolve(mode === 'drop' ? firstResult || result : result);
      };
      const fail = problem => { error.hidden = false; error.textContent = problem.message + (problem.status === 412 ? ' Refresh this folder, then retry.' : ''); };
      function lock(value) {
        busy = value; dialog.setAttribute('aria-busy', String(value));
        dialog.querySelectorAll('button,input').forEach(element => { element.disabled = value; });
        if (!value) button('up').disabled = !view || view.folder.id === 'root';
        if (!value) button('select').disabled = !view || (mode === 'picker' && !selected.size);
        if (!value) bulk();
      }
      // Select mode of the management browser: the marked entries of this folder and what can be done with them.
      function bulk() {
        dialog.querySelector('.server-bulk').hidden = !multi;
        dialog.querySelector('.server-bulk-count').textContent = selected.size + ' selected';
        button('multi').textContent = multi ? 'Stop selecting' : 'Select multiple'; button('multi').setAttribute('aria-pressed', String(multi));
        if (busy) return;
        button('all').disabled = !list.querySelector('input[data-entry-select]');
        button('bulk-move').disabled = button('bulk-delete').disabled = !selected.size;
      }
      // The entry as the server has it now, with the revision a change to it must name. Every change gives
      // the workspace a new revision, so each entry of a batch is looked up again before it is touched.
      async function fresh(item, verb) {
        const source = await workspace.folder(item.parentId);
        const current = source[item.kind].find(entry => entry.id === item.id);
        if (!current || current.name !== item.name || current.parentId !== item.parentId) throw Object.assign(new Error(`This item changed on the server. Refresh this folder, then ${verb} it again.`), { status: 412 });
        return { current, etag: source.etag };
      }
      // One change per entry, in order. The first refusal stops the batch; the folder is shown as it is then,
      // and the message says how many entries were done before it.
      async function each(items, done, change) {
        let count = 0;
        try { for (const item of items) { await change(item); count++; } }
        catch (problem) {
          if (items.length > 1) problem.message = `${done} ${count} of ${items.length}. ${problem.message}`;
          await load().catch(() => {});
          throw problem;
        }
      }
      async function download(item) {
        // Saved native edits first, so the bytes are the ones the workspace shows.
        await workspace.flush();
        const response = await workspace.request('/files/' + encodeURIComponent(item.id) + '/content');
        const link = document.createElement('a'), url = URL.createObjectURL(await response.blob());
        link.href = url; link.download = item.name; link.hidden = true; dialog.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      async function run(operation, refresh = true) {
        if (busy) return;
        lock(true); error.hidden = true;
        try { const result = await operation(); if (refresh) await load(); return result; }
        catch (problem) { fail(problem); }
        finally { if (!closed) lock(false); }
      }
      async function load(id = parentId) {
        const next = await workspace.folder(id, accept);
        if (closed) return;
        parentId = id; view = next; selected.clear(); editor.replaceChildren(); list.replaceChildren();
        const nav = dialog.querySelector('nav'); nav.replaceChildren();
        next.breadcrumbs.forEach(folder => {
          const crumb = document.createElement('button'); crumb.type = 'button'; crumb.textContent = folder.id === 'root' ? 'Home' : folder.name;
          if (folder.id === id) crumb.setAttribute('aria-current', 'location');
          crumb.onclick = () => run(() => load(folder.id), false); nav.append(crumb);
        });
        const entries = [...next.folders.map(item => ({ ...item, kind: 'folders' })), ...(mode === 'destination' ? [] : next.files.map(item => ({ ...item, kind: 'files' })))];
        entries.forEach(item => {
          const row = document.createElement('div'); row.className = 'server-file-row'; row.dataset.entryId = item.id;
          const label = document.createElement((mode === 'picker' || multi) && item.kind === 'files' ? 'label' : 'div'); label.className = 'server-entry-label';
          const duplicates = item.kind === 'files' ? next.files.filter(file => file.name === item.name).sort((a, b) => a.id.localeCompare(b.id)) : [];
          const duplicate = duplicates.length > 1 ? `Duplicate ${duplicates.findIndex(file => file.id === item.id) + 1} of ${duplicates.length}` : '';
          if (multi) {
            const input = document.createElement('input'); input.type = 'checkbox'; input.dataset.entrySelect = item.id;
            input.setAttribute('aria-label', 'Select ' + item.name + (duplicate ? ' (' + duplicate.toLowerCase() + ')' : ''));
            input.onchange = () => { if (input.checked) selected.set(item.id, item); else selected.delete(item.id); bulk(); };
            label.classList.add('server-selectable'); label.append(input);
          }
          if (item.kind === 'folders') {
            const open = document.createElement('button'); open.type = 'button'; open.textContent = item.name; open.className = 'server-entry-name server-folder'; open.setAttribute('aria-label', 'Folder ' + item.name);
            open.onclick = () => run(() => load(item.id), false); label.append(open);
          } else {
            if (mode === 'picker') {
              const input = document.createElement('input'); input.type = multiple ? 'checkbox' : 'radio'; input.name = 'server-file'; input.dataset.fileId = item.id; input.setAttribute('aria-label', item.name);
              input.onchange = () => { if (!multiple) selected.clear(); if (input.checked) selected.set(item.id, item); else selected.delete(item.id); button('select').disabled = !selected.size; };
              label.classList.add('server-selectable');
              if (duplicate) input.setAttribute('aria-label', item.name + ' (' + duplicate.toLowerCase() + ')');
              label.append(input);
            }
            const name = document.createElement('span'); name.className = 'server-entry-name'; name.textContent = item.name; label.append(name);
          }
          if (duplicate) { const badge = document.createElement('small'); badge.className = 'server-duplicate'; badge.textContent = duplicate; badge.title = 'Server ID: ' + item.id; label.append(badge); }
          const detail = document.createElement('small'); detail.className = 'server-entry-meta';
          if (item.kind === 'files') {
            const units = ['bytes', 'KiB', 'MiB', 'GiB'], unit = Math.min(3, Math.floor(Math.log(Math.max(1, item.size)) / Math.log(1024)));
            const type = item.name.includes('.') ? item.name.split('.').pop().toUpperCase() : 'File';
            detail.textContent = `${(item.size / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]} · ${type}`;
          } else detail.textContent = 'Folder';
          row.append(label, detail);
          if (mode !== 'destination' && !multi) {
            const actions = document.createElement('div'); actions.className = 'server-row-actions';
            for (const action of item.kind === 'files' ? ['Download', 'Rename', 'Move', 'Delete'] : ['Rename', 'Move', 'Delete']) {
              const control = document.createElement('button'); control.type = 'button'; control.textContent = { Download: '↓', Rename: '✎', Move: '↗', Delete: '×' }[action];
              const actionLabel = action + ' ' + item.name + (duplicate ? ' (' + duplicate.toLowerCase() + ')' : ''); control.setAttribute('aria-label', actionLabel); control.title = actionLabel;
              control.onclick = () => {
                if (action === 'Rename') rename(item);
                else if (action === 'Download') run(() => download(item), false);
                else if (action === 'Move') run(() => move([item]));
                else if (confirm(`Delete "${item.name}"? This cannot be undone. Folders must be empty.`)) run(() => workspace.remove(item.kind, item.id, view.etag));
              };
              actions.append(control);
            }
            row.append(actions);
          }
          list.append(row);
        });
        if (!next.files.length && mode !== 'destination' || mode === 'destination' && !next.folders.length) { const empty = document.createElement('p'); empty.className = 'server-empty'; empty.textContent = mode === 'destination' ? 'No subfolders. You can choose this folder.' : 'No files in this folder.'; list.append(empty); }
      }
      async function move(items) {
        // Nested destination browser shares the same semantics, without
        // waiting behind its still-open parent in the external queue.
        const destination = await browse({ mode: 'destination', parentId });
        if (!destination) return;
        await each(items, 'Moved', async item => {
          const { current, etag } = await fresh(item, 'move');
          await workspace.mutate(item.kind, item.id, { parentId: destination.folder.id, name: current.name }, etag);
        });
      }
      function rename(item) {
        editor.replaceChildren();
        const form = document.createElement('form'), label = document.createElement('label'), input = document.createElement('input'), apply = document.createElement('button');
        label.textContent = 'New name '; input.value = item.name; input.required = true; label.append(input); apply.textContent = 'Apply rename'; form.append(label, apply); editor.append(form); input.focus();
        form.onsubmit = event => { event.preventDefault(); run(async () => { await workspace.mutate(item.kind, item.id, { parentId: item.parentId, name: input.value }, view.etag); editor.replaceChildren(); }); };
      }
      function rememberNames() {
        if (batches[0]) batches[0].names = [...staged.querySelectorAll('input')].map(input => input.value);
      }
      function addFiles(files) {
        rememberNames();
        if (!batches.length || busy) batches.push({ files: [...files], names: files.map(file => file.name) });
        else { batches[0].files.push(...files); batches[0].names.push(...files.map(file => file.name)); }
        stage();
      }
      function stage() {
        staged.hidden = !batches.length;
        const names = staged.querySelector('div'); names.replaceChildren();
        batches[0]?.files.forEach((file, i) => {
          const label = document.createElement('label'), input = document.createElement('input');
          label.textContent = 'Upload filename ' + (i + 1); input.value = batches[0].names[i]; input.required = true; input.disabled = busy; label.append(input); names.append(label);
        });
        dialog.querySelector('.server-queued')?.remove();
        if (batches.length > 1) {
          const queued = document.createElement('section'); queued.className = 'server-queued'; queued.setAttribute('aria-label', 'Queued uploads');
          const heading = document.createElement('h3'); heading.textContent = 'Next uploads'; queued.append(heading);
          batches.slice(1).forEach(batch => { const entry = document.createElement('p'); entry.textContent = batch.names.join(', '); queued.append(entry); });
          staged.after(queued);
        }
      }
      dialog.querySelector('.server-file-hint').textContent = mode === 'drop' ? 'Choose a destination and filenames. Nothing uploads or opens until you confirm.' : mode === 'manage' ? 'Organize server files. Uploads here do not open in OrcaSlicer.' : accept ? 'Allowed: ' + accept : 'Choose files stored on the server.';
      dialog.querySelector('.server-new-folder').onsubmit = event => {
        event.preventDefault(); const input = event.target.elements.folder;
        run(async () => { await workspace.mutate('folders', null, { parentId, name: input.value }, view.etag); input.value = ''; });
      };
      button('up').onclick = () => run(() => load(view.folder.parentId), false);
      button('refresh').onclick = () => run(() => load(), false);
      button('upload').hidden = mode === 'destination' || mode === 'drop';
      button('multi').hidden = mode !== 'manage';
      button('multi').onclick = () => { multi = !multi; editor.replaceChildren(); run(() => load(), false); };
      button('all').onclick = () => {
        const inputs = [...list.querySelectorAll('input[data-entry-select]')], every = inputs.every(input => input.checked);
        inputs.forEach(input => { input.checked = !every; input.onchange(); });
      };
      button('bulk-move').onclick = () => run(() => move([...selected.values()]));
      button('bulk-delete').onclick = () => {
        // Files first: a marked folder that only holds marked files is empty by the time it is deleted.
        const items = [...selected.values()].sort((a, b) => (a.kind === 'folders') - (b.kind === 'folders'));
        if (!confirm(`Delete ${items.length} ${items.length === 1 ? 'item' : 'items'}? This cannot be undone. Folders must be empty.`)) return;
        run(() => each(items, 'Deleted', async item => { await workspace.remove(item.kind, item.id, (await fresh(item, 'delete')).etag); }));
      };
      button('upload').onclick = () => uploadInput.click();
      uploadInput.onchange = () => { if (uploadInput.files.length) addFiles([...uploadInput.files]); uploadInput.value = ''; };
      button('commit').textContent = mode === 'drop' ? 'Upload and open' : 'Upload files';
      button('commit').onclick = async () => {
        let committed;
        rememberNames(); const batch = batches[0];
        if (!batch) return;
        await run(async () => {
          committed = await workspace.upload(batch.files, { parentId, etag: view.etag, names: batch.names });
          if (mode === 'drop' && !batch.resolve) firstResult = committed;
          batches.shift(); batch.resolve?.(committed); stage();
        });
        if (committed && mode === 'drop' && !batches.length) finish(firstResult);
      };
      button('select').hidden = mode === 'manage' || mode === 'drop';
      button('select').onclick = () => { if (view && mode === 'destination') finish(view); else if (selected.size) finish([...selected.values()]); };
      button('cancel').onclick = () => finish(null);
      button('close').onclick = () => finish(null);
      uploadInput.addEventListener('cancel', event => event.stopPropagation());
      dialog.addEventListener('cancel', event => {
        if (event.target !== dialog) return;
        event.preventDefault(); event.stopPropagation(); finish(null);
      });
      document.body.append(dialog); dialog.showModal(); stage(); run(() => load(), false);
    });
  }
  const filesButton = document.createElement('button'); filesButton.id = 'server-files'; filesButton.textContent = 'Files'; filesButton.disabled = !workspace.hydrated;
  filesButton.onclick = () => workspace.browse({ mode: 'manage' });
  document.querySelector('#server-workspace .server-workspace-actions').append(filesButton);
})();
