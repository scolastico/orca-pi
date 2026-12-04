/* Pinned native project signals: bound source reads, acknowledged writes and title. */
(function () {
  'use strict';
  const workspace = Module.serverWorkspace;
  const panel = document.getElementById('server-workspace');
  const notice = document.createElement('span'), retry = document.createElement('button'), clear = document.createElement('button');
  notice.id = 'server-project-status'; notice.setAttribute('role', 'alert');
  retry.textContent = 'Retry project'; clear.textContent = 'Clear project link';
  panel.querySelector('.server-workspace-statuses').append(notice);
  panel.querySelector('.server-workspace-actions').append(retry, clear);
  let id = null, activeStem = null, candidate = null, lastTitle = document.title;
  let restoring = new URLSearchParams(location.hash.slice(1)).get('project'), attempted = null, fetching = false, finishedOpen = false;
  function error(problem) {
    notice.textContent = 'Project could not open: ' + problem.message + '. Retry, choose a project in Files through native Open, or clear this link.';
    retry.hidden = clear.hidden = false;
  }
  function hideError() { notice.textContent = ''; retry.hidden = clear.hidden = true; }
  hideError();
  function identity(next, stem = null) {
    workspace.imports.cancelProjects();
    id = next; activeStem = stem; restoring = null; finishedOpen = false; candidate = null; hideError();
    const fragment = new URLSearchParams(location.hash.slice(1));
    if (id) fragment.set('project', id); else fragment.delete('project');
    const hash = fragment.toString();
    // Embedded browser hosts can wrap history.replaceState with a navigational
    // location notification. Keep project identity strictly same-document;
    // navigation would trigger the native pending-work beforeunload guard.
    History.prototype.replaceState.call(history, history.state, '', location.pathname + location.search + (hash ? '#' + hash : ''));
  }
  function stem(path) { return path.split('/').pop().replace(/\.3mf$/i, ''); }
  function titleMatches(name) {
    const title = document.title.replace(/^\*/, '');
    // The pinned program emits both forms. Match a known basename before
    // interpreting its optional application suffix, which can be user text too.
    return title === name || title === name + ' - OrcaSlicer';
  }
  function recentProject(path) {
    try {
      const config = JSON.parse(new TextDecoder().decode(Module.FS.readFile('/home/web_user/.OrcaSlicer/OrcaSlicer.conf')));
      return Object.values(config.recent_projects || {}).includes('/home/web_user/' + path);
    } catch (_) { return false; }
  }
  workspace.projectSettled = () => {
    if (!workspace.nativeReady || workspace.nativeBlocked() || workspace.pending || workspace.error) return;
    const title = document.title;
    if (candidate && titleMatches(stem(candidate.path)) && (!candidate.source || recentProject(candidate.path))) {
      identity(candidate.id, stem(candidate.path));
    } else if (title !== lastTitle && id && !titleMatches(activeStem)) {
      // A different native project, including Untitled, invalidates the old URL.
      identity(null);
    }
    lastTitle = title;
    if (restoring && finishedOpen) error(new Error('Native Open did not confirm this project; inspect or dismiss its native error dialog'));
  };
  workspace.projectReadClosed = path => {
    const relative = path.startsWith('/home/web_user/') ? path.slice('/home/web_user/'.length) : '';
    const bound = workspace.bindings[relative];
    if (bound && /\.3mf$/i.test(relative)) candidate = { id: bound, path: relative, source: true };
  };
  workspace.afterFlush = () => workspace.projectSettled();
  workspace.outputAcknowledged = output => {
    if (!/\.3mf$/i.test(output.path)) return;
    candidate = output; workspace.projectSettled();
  };
  workspace.deleted = deleted => { if (id === deleted || restoring === deleted) identity(null); };
  workspace.projectOpenFailed = problem => { if (restoring) error(problem); };
  workspace.projectOpenFinished = () => { finishedOpen = true; workspace.projectSettled(); };
  const titleChanges = new MutationObserver(() => workspace.projectSettled());
  titleChanges.observe(document.querySelector('title'), { childList: true, characterData: true, subtree: true });
  async function restore() {
    if (!workspace.nativeReady || !workspace.hydrated || !restoring || attempted === restoring || fetching) return;
    const target = restoring; attempted = target; fetching = true; finishedOpen = false;
    try {
      const files = await workspace.list();
      const file = files.find(file => file.id === target);
      if (!file) throw new Error('This saved project is missing or deleted');
      if (!/\.3mf$/i.test(file.runtimeName)) throw new Error('This file is not a native project');
      if (target !== restoring) return;
      await workspace.imports.enqueue([file], { committed: true, project: true });
    } catch (problem) { if (target === restoring) error(problem); }
    finally { fetching = false; if (restoring !== target) restore(); }
  }
  workspace.projectNativeReady = restore;
  retry.onclick = () => { workspace.imports.cancelProjects(); attempted = null; restore(); };
  clear.onclick = () => identity(null);
  window.addEventListener('hashchange', () => {
    const target = new URLSearchParams(location.hash.slice(1)).get('project');
    if (target === restoring) return;
    workspace.imports.cancelProjects(); candidate = null; restoring = null; attempted = null;
    if (target === id) { hideError(); return; }
    restoring = target;
    if (target) restore(); else identity(null);
  });
  Object.defineProperty(workspace, 'projectId', { get: () => id });
})();
