/* The API is the only durable user workspace. No browser storage is consulted. */
(function (root) {
  'use strict';
  function memoryStorage(changed, initial = {}) {
    const values = new Map(Object.entries(initial));
    const methods = {
      getItem: key => values.has(String(key)) ? values.get(String(key)) : null,
      setItem(key, value) {
        key = String(key); value = String(value);
        if (values.get(key) === value) return;
        values.set(key, value); changed();
      },
      removeItem(key) { if (values.delete(String(key))) changed(); },
      clear() { if (values.size) { values.clear(); changed(); } },
      key: index => [...values.keys()][Number(index)] ?? null,
    };
    return new Proxy(Object.create(null), {
      get(_, key) { if (key === 'length') return values.size; return methods[key] || values.get(key); },
      set(_, key, value) { methods.setItem(key, value); return true; },
      deleteProperty(_, key) { methods.removeItem(key); return true; },
      ownKeys: () => [...values.keys()],
      getOwnPropertyDescriptor(_, key) {
        if (values.has(key)) return { value: values.get(key), writable: true, enumerable: true, configurable: true };
      },
      has: (_, key) => key in methods || key === 'length' || values.has(key),
    });
  }
  const types = { stl: 'model/stl', obj: 'model/obj', '3mf': 'model/3mf', step: 'model/step', stp: 'model/step',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', gcode: 'text/plain' };
  function matchesAccept(file, accept) {
    if (!accept || accept === '*/*') return true;
    const name = file.name.toLowerCase(), type = file.type || types[name.split('.').pop()] || 'application/octet-stream';
    return accept.split(',').some(item => {
      item = item.trim().toLowerCase();
      return item.startsWith('.') ? name.endsWith(item) : item.endsWith('/*') ? type.startsWith(item.slice(0, -1)) : type === item;
    });
  }
  class Workspace {
    constructor({ fetch = root.fetch.bind(root), status = () => {}, base = '/api/v1' } = {}) {
      this.fetch = fetch; this.status = status; this.base = base;
      this.hydrated = false; this.revision = null; this.generation = 0; this.saved = 0;
      this.deletedPaths = new Set(); this.bindings = {}; this.contentTags = new Map(); this.contents = new Map(); this.outputs = []; this.outputAcks = [];
      this.storage = memoryStorage(() => this.changed());
      this.snapshot = () => [];
      this.error = null; this.running = null;
    }
    get pending() { return this.generation !== this.saved || this.outputs.length > 0; }
    async request(path, init) {
      const response = await this.fetch(this.base + path, init);
      if (!response.ok) {
        let message = `Server request failed (${response.status})`;
        try { message = (await response.json()).error.message || message; } catch (_) { /* Keep status on non-JSON errors. */ }
        const error = new Error(message); error.status = response.status; throw error;
      }
      return response;
    }
    async hydrate(restore) {
      const response = await this.request('/config');
      const snapshot = await response.json(), revision = response.headers.get('ETag');
      if (!revision || !Array.isArray(snapshot.files) || !snapshot.storage || !snapshot.fileBindings) throw new Error('Invalid server configuration snapshot');
      const contents = await Promise.all(Object.entries(snapshot.fileBindings).map(async ([path, id]) => {
        const r = await this.request('/files/' + encodeURIComponent(id) + '/content');
        return { path, id, bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('ETag') };
      }));
      // All requests must succeed before applying any state or releasing startup.
      await restore(snapshot, contents);
      for (const key of Object.keys(this.storage)) this.storage.removeItem(key);
      for (const [key, value] of Object.entries(snapshot.storage)) this.storage.setItem(key, value);
      this.bindings = { ...snapshot.fileBindings };
      for (const content of contents) { this.contentTags.set(content.id, content.etag); this.contents.set(content.id, content.bytes); }
      this.revision = revision; this.hydrated = true;
      this.status('saved', 'Server workspace loaded');
    }
    changed() {
      if (!this.hydrated) return;
      this.generation++;
      if (this.error) this.status('error', 'Pending edits kept: ' + this.error.message);
      else this.status('pending', 'Saving to server…');
      queueMicrotask(() => this.flush().catch(() => {}));
    }
    async flush() {
      if (this.management) { await this.management; return this.flush(); }
      if (this.running) { await this.running; return this.flush(); }
      if (this.error) throw this.error;
      if (!this.hydrated || !this.pending) return;
      this.running = this.drain();
      try { await this.running; } finally { this.running = null; }
      // Edits can land while an acknowledgement is being delivered.
      if (this.pending) return this.flush();
    }
    async drain() {
      try {
        while (this.pending) {
          while (this.outputs.length) {
            await this.saveOutput(this.outputs[0]); this.outputs.shift();
          }
          if (this.generation !== this.saved) {
            const generation = this.generation;
            const body = { files: this.snapshot(), storage: Object.fromEntries(Array.from({ length: this.storage.length }, (_, i) => { const key = this.storage.key(i); return [key, this.storage.getItem(key)]; })), fileBindings: { ...this.bindings } };
            const response = await this.request('/config', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': this.revision }, body: JSON.stringify(body) });
            const revision = response.headers.get('ETag');
            if (!revision) throw new Error('Server did not acknowledge a configuration revision');
            this.revision = revision; this.saved = generation;
          }
        }
        this.status('saved', 'Saved on server');
        for (const output of this.outputAcks.splice(0)) this.outputAcknowledged?.(output);
        this.afterFlush?.();
      } catch (error) {
        this.error = error;
        this.status('error', error.status === 412 ? 'Server conflict. Pending edits kept in this tab. Download pending files before reloading; upload preserved files in a fresh tab.' : `Server save failed. Pending edits kept: ${error.message}`);
        throw error;
      }
    }
    async retry() {
      // A stale revision must never be replaced with a fresh one behind the user's back.
      if (this.error?.status === 412) return Promise.reject(this.error);
      this.error = null; await this.flush();
      this.imports?.pump();
    }
    async list(accept = '') {
      // MIME wildcards are handled on the page; the API accepts extension filters.
      const filter = accept.split(',').every(s => s.trim().startsWith('.')) ? '?accept=' + encodeURIComponent(accept) : '';
      const response = await this.request('/files' + filter);
      return (await response.json()).files.filter(file => matchesAccept(file, accept));
    }
    async folder(id = 'root', accept = '') {
      const response = await this.request('/folders/' + encodeURIComponent(id));
      const view = await response.json();
      view.etag = response.headers.get('ETag');
      if (!view.etag) throw new Error('Server did not provide a workspace revision');
      view.files = view.files.filter(file => matchesAccept(file, accept));
      return view;
    }
    async mutate(kind, id, location, etag) {
      const response = await this.request('/' + kind + (id ? '/' + encodeURIComponent(id) : ''), {
        method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(location),
      });
      return response.json();
    }
    async remove(kind, id, etag) {
      // Let prior acknowledgements finish, then hold config writes while the
      // server atomically removes persisted bindings. New local edits stay pending.
      await this.flush();
      let release, configFailure = false;
      this.management = new Promise(resolve => { release = resolve; });
      try {
        const before = await this.request('/config');
        if (before.headers.get('ETag') !== this.revision) { configFailure = true; throw Object.assign(new Error('Server conflict. Preserve pending work before reloading.'), { status: 412 }); }
        const expected = await before.json();
        await this.request('/' + kind + '/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'If-Match': etag } });
        configFailure = true;
        if (kind === 'files') {
          const paths = Object.keys(this.bindings).filter(path => this.bindings[path] === id);
          for (const path of paths) { this.deletedPaths.add(path); delete this.bindings[path]; }
          this.removeLocalFiles?.(paths);
          for (const [path, bound] of Object.entries(expected.fileBindings)) if (bound === id) delete expected.fileBindings[path];
          this.contents.delete(id); this.contentTags.delete(id);
          this.deleted?.(id);
        }
        const after = await this.request('/config'), actual = await after.json();
        // Adopt only this delete's binding cleanup, never another device's edits.
        expected.revision = actual.revision;
        if (JSON.stringify(expected) !== JSON.stringify(actual)) throw Object.assign(new Error('Server conflict after delete. Preserve pending work before reloading.'), { status: 412 });
        this.revision = after.headers.get('ETag');
      } catch (error) {
        if (configFailure) {
          error.status = 412; this.error = error;
          this.status('error', 'Delete/config reconciliation conflict. Pending edits kept. Preserve work before reloading: ' + error.message);
        }
        throw error;
      } finally { this.management = null; release(); }
      if (this.pending) await this.flush();
    }
    async upload(files, destination) {
      const form = new FormData();
      files.forEach((file, i) => form.append('files', file, destination?.names?.[i] ?? file.name));
      const path = '/files' + (destination ? '?parentId=' + encodeURIComponent(destination.parentId) : '');
      const response = await this.request(path, { method: 'POST', body: form, ...(destination ? { headers: { 'If-Match': destination.etag } } : {}) });
      return (await response.json()).files;
    }
    async select(files) {
      const selected = await Promise.all(files.map(async file => {
        const response = await this.request('/files/' + encodeURIComponent(file.id) + '/content');
        const bytes = await response.arrayBuffer();
        return { file, bytes, etag: response.headers.get('ETag') };
      }));
      for (const {file, etag, bytes} of selected) {
        this.bindings['Uploads/' + file.runtimeName] = file.id;
        this.contentTags.set(file.id, etag);
        this.contents.set(file.id, new Uint8Array(bytes));
      }
      if (selected.length) { this.changed(); await this.flush(); }
      return selected.map(({file, bytes}) => new File([bytes], file.runtimeName, { type: types[file.runtimeName.split('.').pop().toLowerCase()] || 'application/octet-stream' }));
    }
    output(path, bytes) {
      const id = this.bindings[path];
      // Aliases can revert bytes while a newer version still awaits its ACK.
      const latest = this.outputs.findLast(output => output.path === path || (id && this.bindings[output.path] === id));
      if (equalBytes(latest ? latest.bytes : this.contents.get(id), bytes)) return;
      this.outputs.push({ path, bytes: bytes.slice() });
      this.changed();
    }
    pendingFiles() { return this.outputs.map(({ path, bytes }) => new File([bytes], path.split('/').pop())); }
    async saveOutput({ path, bytes }) {
      if (this.deletedPaths.has(path)) throw Object.assign(new Error('This server file was deleted. Use Download pending files before reloading, then upload the preserved files in a fresh tab.'), { status: 412 });
      let id = this.bindings[path];
      let metadata;
      if (equalBytes(this.contents.get(id), bytes)) return;
      if (id) {
        const tag = this.contentTags.get(id);
        if (!tag) throw new Error('Missing content revision for ' + path);
        const response = await this.request('/files/' + encodeURIComponent(id) + '/content', {
          method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'If-Match': tag }, body: bytes,
        });
        metadata = await response.json();
        this.contentTags.set(id, response.headers.get('ETag'));
      } else {
        [metadata] = await this.upload([new File([bytes], path.split('/').pop())]);
        id = metadata.id;
        this.contentTags.set(id, '"sha256-' + metadata.sha256 + '"');
      }
      this.bindings[path] = id;
      this.contents.set(id, bytes.slice());
      this.generation++;
      this.outputAcks.push({ path, id });
    }
  }
  function equalBytes(a, b) { return a && a.length === b.length && a.every((byte, i) => byte === b[i]); }
  class ImportQueue {
    constructor({upload, canImport, invoke}) {
      this.upload = upload; this.canImport = canImport; this.invoke = invoke;
      this.queue = []; this.armed = null; this.claimed = null; this.blocked = false;
    }
    get length() { return this.queue.length; }
    async enqueue(files, { committed = false, project = false } = {}) {
      const slot = { files: null, project };
      this.queue.push(slot);
      try {
        slot.files = committed ? files : await this.upload(files);
        if (!slot.files) this.queue.splice(this.queue.indexOf(slot), 1);
      }
      catch (error) { this.queue.splice(this.queue.indexOf(slot), 1); this.pump(); throw error; }
      this.pump(); return slot.files;
    }
    pump() {
      if (this.cancelledHandoff || this.blocked || this.armed || this.claimed || !this.queue[0]?.files || !this.canImport()) return;
      this.armed = this.queue[0];
      try { this.invoke(); } catch (error) { this.armed = null; throw error; }
    }
    claim(accept, multiple) {
      const slot = this.armed;
      if (!slot) return null;
      this.armed = null;
      if ((!multiple && slot.files.length > 1) || !slot.files.every(file => matchesAccept(slot.project && file.runtimeName ? { ...file, name: file.runtimeName } : file, accept))) {
        // An unrelated/incompatible picker cannot consume this committed batch.
        // Keep it pending, but never repeatedly reopen a cancelled dialog.
        this.blocked = true; return null;
      }
      this.claimed = slot;
      let complete = false;
      return { files: slot.files, project: slot.project, current: () => !slot.cancelled, complete: () => {
        if (complete) return; complete = true;
        const index = this.queue.indexOf(slot); if (index >= 0) this.queue.splice(index, 1); this.claimed = null;
      } };
    }
    cancelProjects() {
      const blockedSlot = this.blocked ? this.queue[0] : null;
      for (const slot of [...this.queue]) {
        if (!slot.project) continue;
        slot.cancelled = true;
        if (this.armed === slot) { this.armed = null; this.cancelledHandoff = true; }
        if (this.claimed !== slot) this.queue.splice(this.queue.indexOf(slot), 1);
      }
      if (blockedSlot?.project && !this.queue.includes(blockedSlot)) this.blocked = false;
    }
    takeCancelledHandoff() {
      const cancelled = !!this.cancelledHandoff; this.cancelledHandoff = false; return cancelled;
    }
    skipBlocked() {
      if (!this.blocked) return;
      this.queue.shift(); this.blocked = false; this.pump();
    }
  }
  const api = { Workspace, ImportQueue, memoryStorage, matchesAccept };
  root.OrcaServerCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
