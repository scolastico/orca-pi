/* One server browser for native selection, management and staged drop uploads. */
(function () {
  'use strict';
  const workspace = Module.serverWorkspace;
  let chain = Promise.resolve(), pending = 0;
  Object.defineProperty(workspace, 'browsing', { get: () => pending > 0 });
  workspace.browse = options => {
    pending++;
    const result = chain.then(() => browse(options)).finally(() => { pending--; workspace.browserClosed?.(); });
    chain = result.catch(() => {});
    return result;
  };
  function browse({ mode = 'picker', accept = '', multiple = false, files = [], parentId = 'root' } = {}) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.dataset.serverControl = '';
      dialog.setAttribute('aria-label', mode === 'destination' ? 'Choose destination folder' : 'Server files');
      dialog.innerHTML = `<h2>${mode === 'destination' ? 'Choose destination folder' : 'Server files'}</h2>
        <p class="server-file-hint"></p><p class="server-browser-error" role="alert" hidden></p>
        <nav aria-label="Folder breadcrumbs"></nav>
        <div class="server-browser-toolbar"><button type="button" data-action="up">Up</button><button type="button" data-action="refresh">Refresh</button><button type="button" data-action="upload">Upload</button></div>
        <form class="server-new-folder"><label>Folder name <input name="folder" required></label><button>Create folder</button></form>
        <div class="server-editor"></div><div class="server-file-list" role="group" aria-label="Available files"></div>
        <section class="server-staged" hidden><h3>Files to upload</h3><div></div><button type="button" data-action="commit"></button></section>
        <input type="file" multiple hidden data-server-upload>
        <footer><button type="button" data-action="cancel">${mode === 'manage' ? 'Close' : 'Cancel'}</button><button type="button" data-action="select">${mode === 'destination' ? 'Move here' : 'Open selected'}</button></footer>`;
      const list = dialog.querySelector('.server-file-list'), error = dialog.querySelector('[role=alert]');
      const editor = dialog.querySelector('.server-editor'), staged = dialog.querySelector('.server-staged');
      const uploadInput = dialog.querySelector('input[type=file]'), selected = new Map();
      let view = null, busy = false, closed = false, stagedFiles = [...files];
      const button = action => dialog.querySelector(`[data-action="${action}"]`);
      const finish = result => { if (busy) return; closed = true; dialog.close(); dialog.remove(); resolve(result); };
      const fail = problem => { error.hidden = false; error.textContent = problem.message + (problem.status === 412 ? ' Refresh this folder, then retry.' : ''); };
      function lock(value) {
        busy = value; dialog.setAttribute('aria-busy', String(value));
        dialog.querySelectorAll('button,input').forEach(element => { element.disabled = value; });
        if (!value) button('up').disabled = !view || view.folder.id === 'root';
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
          crumb.onclick = () => run(() => load(folder.id), false); nav.append(crumb);
        });
        const entries = [...next.folders.map(item => ({ ...item, kind: 'folders' })), ...(mode === 'destination' ? [] : next.files.map(item => ({ ...item, kind: 'files' })))];
        entries.forEach(item => {
          const row = document.createElement('div'); row.className = 'server-file-row'; row.dataset.entryId = item.id;
          const label = document.createElement('label');
          if (item.kind === 'folders') {
            const open = document.createElement('button'); open.type = 'button'; open.textContent = item.name; open.setAttribute('aria-label', 'Folder ' + item.name);
            open.onclick = () => run(() => load(item.id), false); label.append(open);
          } else {
            if (mode === 'picker') {
              const input = document.createElement('input'); input.type = multiple ? 'checkbox' : 'radio'; input.name = 'server-file'; input.dataset.fileId = item.id; input.setAttribute('aria-label', item.name);
              input.onchange = () => { if (!multiple) selected.clear(); if (input.checked) selected.set(item.id, item); else selected.delete(item.id); };
              label.append(input);
            }
            const name = document.createElement('span'); name.textContent = item.name; label.append(name);
          }
          const detail = document.createElement('small'); detail.textContent = (item.kind === 'files' ? item.size + ' bytes · ' : '') + item.id;
          label.append(detail); row.append(label);
          if (mode !== 'destination') {
            for (const action of ['Rename', 'Move', 'Delete']) {
              const control = document.createElement('button'); control.type = 'button'; control.textContent = action; control.setAttribute('aria-label', action + ' ' + item.name);
              control.onclick = () => {
                if (action === 'Rename') rename(item);
                else if (action === 'Move') run(async () => {
                  // Nested destination browser shares the same semantics, without
                  // waiting behind its still-open parent in the external queue.
                  const destination = await browse({ mode: 'destination', parentId });
                  if (destination) {
                    const source = await workspace.folder(item.parentId);
                    const current = source[item.kind].find(entry => entry.id === item.id);
                    if (!current || current.name !== item.name || current.parentId !== item.parentId) throw Object.assign(new Error('This item changed on the server. Refresh this folder, then move it again.'), { status: 412 });
                    await workspace.mutate(item.kind, item.id, { parentId: destination.folder.id, name: current.name }, source.etag);
                  }
                });
                else if (confirm(`Delete "${item.name}"? This cannot be undone. Folders must be empty.`)) run(() => workspace.remove(item.kind, item.id, view.etag));
              };
              row.append(control);
            }
          }
          list.append(row);
        });
        if (!next.files.length && mode !== 'destination') { const empty = document.createElement('p'); empty.textContent = 'No files in this folder.'; list.append(empty); }
      }
      function rename(item) {
        editor.replaceChildren();
        const form = document.createElement('form'), label = document.createElement('label'), input = document.createElement('input'), apply = document.createElement('button');
        label.textContent = 'New name '; input.value = item.name; input.required = true; label.append(input); apply.textContent = 'Apply rename'; form.append(label, apply); editor.append(form); input.focus();
        form.onsubmit = event => { event.preventDefault(); run(async () => { await workspace.mutate(item.kind, item.id, { parentId: item.parentId, name: input.value }, view.etag); editor.replaceChildren(); }); };
      }
      function stage() {
        staged.hidden = !stagedFiles.length;
        const names = staged.querySelector('div'); names.replaceChildren();
        stagedFiles.forEach((file, i) => {
          const label = document.createElement('label'), input = document.createElement('input');
          label.textContent = 'Upload filename ' + (i + 1); input.value = file.name; input.required = true; label.append(input); names.append(label);
        });
      }
      dialog.querySelector('.server-file-hint').textContent = mode === 'drop' ? 'Choose a destination and filenames. Nothing uploads or opens until you confirm.' : mode === 'manage' ? 'Organize server files. Uploads here do not open in OrcaSlicer.' : accept ? 'Allowed: ' + accept : 'Choose files stored on the server.';
      dialog.querySelector('.server-new-folder').onsubmit = event => {
        event.preventDefault(); const input = event.target.elements.folder;
        run(async () => { await workspace.mutate('folders', null, { parentId, name: input.value }, view.etag); input.value = ''; });
      };
      button('up').onclick = () => run(() => load(view.folder.parentId), false);
      button('refresh').onclick = () => run(() => load(), false);
      button('upload').hidden = mode === 'destination' || mode === 'drop';
      button('upload').onclick = () => uploadInput.click();
      uploadInput.onchange = () => { stagedFiles = [...uploadInput.files]; stage(); uploadInput.value = ''; };
      button('commit').textContent = mode === 'drop' ? 'Upload and open' : 'Upload files';
      button('commit').onclick = async () => {
        let committed;
        await run(async () => {
          const names = [...staged.querySelectorAll('input')].map(input => input.value);
          committed = await workspace.upload(stagedFiles, { parentId, etag: view.etag, names });
          stagedFiles = []; stage();
        });
        if (committed && mode === 'drop') finish(committed);
      };
      button('select').hidden = mode === 'manage' || mode === 'drop';
      button('select').onclick = () => { if (view && mode === 'destination') finish(view); else if (selected.size) finish([...selected.values()]); };
      button('cancel').onclick = () => finish(null);
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
      document.body.append(dialog); dialog.showModal(); stage(); run(() => load(), false);
    });
  }
  const filesButton = document.createElement('button'); filesButton.id = 'server-files'; filesButton.textContent = 'Files'; filesButton.disabled = !workspace.hydrated;
  filesButton.onclick = () => workspace.browse({ mode: 'manage' });
  document.getElementById('server-workspace').append(filesButton);
})();
