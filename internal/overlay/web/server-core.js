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
      this.bindings = {}; this.contentTags = new Map(); this.contents = new Map(); this.outputs = [];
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
      } catch (error) {
        this.error = error;
        this.status('error', error.status === 412 ? 'Server conflict. Pending edits kept in this tab. Reload only after preserving your work.' : `Server save failed. Pending edits kept: ${error.message}`);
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
    async upload(files) {
      const form = new FormData();
      for (const file of files) form.append('files', file, file.name);
      const response = await this.request('/files', { method: 'POST', body: form });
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
      return selected.map(({file, bytes}) => new File([bytes], file.runtimeName, { type: types[file.name.split('.').pop().toLowerCase()] || 'application/octet-stream' }));
    }
    output(path, bytes) {
      const id = this.bindings[path];
      // Aliases can revert bytes while a newer version still awaits its ACK.
      const latest = this.outputs.findLast(output => output.path === path || (id && this.bindings[output.path] === id));
      if (equalBytes(latest ? latest.bytes : this.contents.get(id), bytes)) return;
      this.outputs.push({ path, bytes: bytes.slice() });
      this.changed();
    }
    async saveOutput({ path, bytes }) {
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
    }
  }
  function equalBytes(a, b) { return a && a.length === b.length && a.every((byte, i) => byte === b[i]); }
  class ImportQueue {
    constructor({upload, canImport, invoke}) {
      this.upload = upload; this.canImport = canImport; this.invoke = invoke;
      this.queue = []; this.armed = null; this.claimed = null; this.blocked = false;
    }
    get length() { return this.queue.length; }
    async enqueue(files) {
      const slot = { files: null };
      this.queue.push(slot);
      try { slot.files = await this.upload(files); }
      catch (error) { this.queue.splice(this.queue.indexOf(slot), 1); this.pump(); throw error; }
      this.pump(); return slot.files;
    }
    pump() {
      if (this.blocked || this.armed || this.claimed || !this.queue[0]?.files || !this.canImport()) return;
      this.armed = this.queue[0];
      try { this.invoke(); } catch (error) { this.armed = null; throw error; }
    }
    claim(accept, multiple) {
      const slot = this.armed;
      if (!slot) return null;
      this.armed = null;
      if ((!multiple && slot.files.length > 1) || !slot.files.every(file => matchesAccept(file, accept))) {
        // An unrelated/incompatible picker cannot consume this committed batch.
        // Keep it pending, but never repeatedly reopen a cancelled dialog.
        this.blocked = true; return null;
      }
      this.claimed = slot;
      let complete = false;
      return { files: slot.files, complete: () => {
        if (complete) return; complete = true;
        this.queue.splice(this.queue.indexOf(slot), 1); this.claimed = null;
      } };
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
