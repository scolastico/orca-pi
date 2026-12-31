/* Automatic copies of a project that was never saved.
 *
 * The program backs an edited project up into a folder of its own
 * (/tmp/orcaslicer_model/<day>/<time>) and offers to restore that folder when it
 * starts and finds one. That folder lives in memory and is gone on a reload.
 * This module keeps a copy of it on the server as a draft: not a workspace
 * file, shown in no list, addressed by a random id that it puts in the page
 * address (#draft=<id>). After a reload the draft is put back before the
 * program starts, and the program's own restore question does the rest.
 *
 * A project with a server identity (#project=<id>) is not drafted: its saved
 * file is what a reload opens. */
(function () {
  'use strict';
  const workspace = Module.serverWorkspace, { packDraft, unpackDraft } = OrcaServerCore;
  const BACKUPS = '/tmp/orcaslicer_model', CONF = '/home/web_user/.OrcaSlicer/OrcaSlicer.conf';
  const PERIOD = 15000, QUIET = 2000;
  const fragment = () => new URLSearchParams(location.hash.slice(1));
  let id = fragment().get('draft');
  let linked = false, folder = null, changed = false, touchedAt = 0, seenDirty = false, busy = null;
  function address(value) {
    const next = fragment();
    if (value) next.set('draft', value); else next.delete('draft');
    const hash = next.toString();
    // Same-document only, as for the project identity: a navigation would
    // trigger the program's pending-work guard.
    History.prototype.replaceState.call(history, history.state, '', location.pathname + location.search + (hash ? '#' + hash : ''));
  }
  if (id && /^d_[a-f0-9]{32}$/.test(id)) linked = true;
  else { if (id !== null) address(null); id = null; }
  function newId() {
    return 'd_' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  const draftUrl = () => '/drafts/' + encodeURIComponent(id);
  // The folder the program will look into when it starts: its own setting.
  function expectedFolder() {
    try {
      const text = new TextDecoder().decode(Module.FS.readFile(CONF)).replace(/\n#[^\n]*\n?$/, '');
      const path = JSON.parse(text).app?.last_backup_path;
      if (typeof path === 'string' && path.startsWith(BACKUPS + '/') && !path.split('/').includes('..')) return path.replace(/\/+$/, '');
    } catch (_) { /* no setting yet: nothing can be offered */ }
    return null;
  }
  async function restore() {
    if (!linked || fragment().get('project')) return;
    let files;
    try {
      const response = await workspace.request(draftUrl());
      files = unpackDraft(new Uint8Array(await response.arrayBuffer()));
    } catch (problem) {
      // Gone (given up in another tab, or expired) or unreadable: the link leads nowhere.
      if (problem.status === 404 || problem.status === 400 || /^Invalid draft/.test(problem.message)) { linked = false; id = null; address(null); }
      else console.warn('Draft could not be loaded: ' + problem.message);
      return;
    }
    const target = expectedFolder();
    if (!target) return;
    for (const file of files) {
      const path = target + '/' + file.path;
      Module.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      Module.FS.writeFile(path, file.bytes);
    }
  }
  // Put the draft back after the workspace (and with it the program's settings)
  // is in place and before the program starts.
  const hydrate = workspace.hydrate.bind(workspace);
  workspace.hydrate = given => hydrate(async (snapshot, contents) => { await given(snapshot, contents); await restore(); });
  function touched(path) {
    if (typeof path !== 'string' || !path.startsWith(BACKUPS + '/')) return;
    const parts = path.slice(BACKUPS.length + 1).split('/');
    if (parts.length < 3) return;
    folder = BACKUPS + '/' + parts[0] + '/' + parts[1]; changed = true; touchedAt = Date.now();
  }
  Module.preRun.push(function () {
    const FS = Module.FS, close = FS.close, rename = FS.rename, unlink = FS.unlink;
    FS.close = function (stream) {
      const path = stream.path, wrote = (stream.flags & 3) !== 0;
      const result = close.apply(this, arguments);
      if (wrote) touched(path);
      return result;
    };
    FS.rename = function (from, to) { const result = rename.apply(this, arguments); touched(to); return result; };
    FS.unlink = function (path) { const result = unlink.apply(this, arguments); touched(path); return result; };
  });
  function collect(root) {
    const FS = Module.FS, files = [];
    (function walk(path) {
      let stat;
      try { stat = FS.lstat(path); } catch (_) { return; }
      if (FS.isLink(stat.mode)) return;
      if (FS.isDir(stat.mode)) { for (const name of FS.readdir(path)) if (name !== '.' && name !== '..') walk(path + '/' + name); }
      else if (FS.isFile(stat.mode)) files.push({ path: path.slice(root.length + 1), bytes: FS.readFile(path) });
    })(root);
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }
  async function forget() {
    const gone = draftUrl();
    linked = false; id = null; address(null);
    await workspace.request(gone, { method: 'DELETE' });
  }
  async function step() {
    if (!workspace.hydrated || !workspace.nativeReady) return;
    if (workspace.projectId || fragment().get('project')) {
      // Saved under a server identity (or opening one): the draft is superseded.
      seenDirty = false;
      if (linked) await forget();
      return;
    }
    if (!document.title.startsWith('*')) {
      // Unchanged or emptied. A draft that this tab only loaded stays until the
      // person answered the program's restore question and changed something.
      if (seenDirty && linked) await forget();
      seenDirty = false;
      return;
    }
    seenDirty = true;
    // Wait until the program finished writing its backup.
    if (!changed || !folder || Date.now() - touchedAt < QUIET) return;
    const files = collect(folder);
    if (!files.some(file => file.path === '.3mf')) return;
    changed = false;
    if (!id) id = newId();
    try {
      await workspace.request(draftUrl(), { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: packDraft(files) });
    } catch (problem) { changed = true; throw problem; }
    linked = true; address(id);
  }
  function tick() {
    if (!busy) busy = step().catch(problem => console.warn('Draft could not be saved: ' + problem.message)).finally(() => { busy = null; });
    return busy;
  }
  setInterval(tick, PERIOD);
  // Saving or emptying the project shows in the title at once.
  new MutationObserver(tick).observe(document.querySelector('title'), { childList: true, characterData: true, subtree: true });
  workspace.draft = { tick, get id() { return linked ? id : null; } };
})();
