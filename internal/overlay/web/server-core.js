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
  function nameExtension(name) { return /\.(?:gcode\.(?:3mf|gz)|[^.]*)$/i.exec(name)?.[0] || ''; }
  function readableName(name, suffix = '') {
    const extension = nameExtension(name), encoder = new TextEncoder();
    let stem = name.slice(0, name.length - extension.length);
    // Keep an existing disambiguator when native export replaces its extension
    // with a longer one. Only the generated readable stem may be shortened.
    let tail = / \(\d+\)$/.exec(stem)?.[0] || '';
    // User text can resemble a suffix of arbitrary length. It must not consume
    // the whole budget when the immutable native extension is restored.
    if (encoder.encode(tail + suffix + extension).length > 240) tail = '';
    stem = stem.slice(0, stem.length - tail.length); suffix = tail + suffix;
    const budget = 240 - encoder.encode(suffix + extension).length;
    let fitted = '', size = 0;
    for (const letter of stem) {
      size += encoder.encode(letter).length;
      if (size > budget) break;
      fitted += letter;
    }
    return fitted + suffix + extension;
  }
  function matchesAccept(file, accept) {
    if (!accept || accept === '*/*') return true;
    const name = (file.runtimeName || file.name).toLowerCase(), type = file.type || types[name.split('.').pop()] || 'application/octet-stream';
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
      this.catalog = new Map(); this.pathAliases = new Map(); this.nativeNames = new Map();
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
      const downloads = new Map();
      const contents = await Promise.all(Object.entries(snapshot.fileBindings).map(async ([path, id]) => {
        // All aliases must hydrate from the same exact content revision, even
        // when another device saves while startup requests are in flight.
        if (!downloads.has(id)) downloads.set(id, (async () => {
          const r = await this.request('/files/' + encodeURIComponent(id) + '/content');
          return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('ETag') };
        })());
        return { path, id, ...await downloads.get(id) };
      }));
      // Retain every legacy alias. New aliases move identity into a private
      // directory so the native application's basename is the display name.
      this.bindings = { ...snapshot.fileBindings };
      if (contents.length) {
        await this.list();
        for (const content of [...contents]) {
          const file = this.catalog.get(content.id);
          if (!file) throw new Error('Bound server file is missing');
          const path = this.nativePath(file);
          this.pathAliases.set(content.path, path);
          if (!this.bindings[path]) {
            this.bindings[path] = file.id;
            contents.push({ ...content, path }); this.needsMigration = true;
          }
        }
      }
      // All requests must succeed before applying any state or releasing startup.
      await restore(snapshot, contents);
      for (const key of Object.keys(this.storage)) this.storage.removeItem(key);
      for (const [key, value] of Object.entries(snapshot.storage)) this.storage.setItem(key, value);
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
      // API display-name filters cannot describe an extension-changing rename.
      // Native type is the immutable runtime extension, also for MIME wildcards.
      const response = await this.request('/files');
      const files = (await response.json()).files;
      for (const file of files) this.catalog.set(file.id, file);
      return files.filter(file => matchesAccept(file, accept));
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
      await this.flush();
      // Refresh provenance as well as display names. Another device may have
      // renamed/moved a record since this tab hydrated its bindings.
      const current = new Map((await this.list()).map(file => [file.id, file]));
      const versions = new Map(this.contentTags);
      const selected = await Promise.all(files.map(async selection => {
        const file = current.get(selection.id);
        if (!file) throw new Error('Selected server file is missing or deleted');
        const response = await this.request('/files/' + encodeURIComponent(file.id) + '/content');
        const bytes = await response.arrayBuffer();
        return { file, bytes, etag: response.headers.get('ETag') };
      }));
      // Do not install a fetched revision over a newer local native write.
      if (selected.some(({file}) => this.contentTags.get(file.id) !== versions.get(file.id)) ||
          this.outputs.some(output => selected.some(({file}) => this.bindings[output.path] === file.id))) {
        await this.flush(); return this.select(files);
      }
      for (const selection of selected) {
        const {file, etag, bytes} = selection;
        this.catalog.set(file.id, file);
        selection.path = this.nativePath(file);
        this.bindings[selection.path] = file.id;
        this.contentTags.set(file.id, etag);
        this.contents.set(file.id, new Uint8Array(bytes));
        this.syncAliases?.(file.id, new Uint8Array(bytes));
      }
      if (selected.length) { this.changed(); await this.flush(); }
      // Binding acknowledgement can also drain native writes. Revalidate at
      // this last await before handing immutable File bytes to the picker.
      if (selected.some(({file, etag, path}) => this.contentTags.get(file.id) !== etag || this.nativePath(file) !== path)) return this.select(files);
      return selected.map(({file, bytes, path}) => {
        const selected = new File([bytes], path.split('/').pop(), { type: types[file.runtimeName.split('.').pop().toLowerCase()] || 'application/octet-stream' });
        Object.defineProperty(selected, 'serverPath', { value: path });
        return selected;
      });
    }
    nativeName(file, seen = new Set()) {
      const extension = name => /\.[^.]*$/.exec(name)?.[0] || '';
      const stem = name => name.slice(0, name.length - extension(name).length);
      let name = file.name;
      // An ID-shaped user filename alone is never migration evidence. Only a
      // historical output binding AND an exact known runtime stem qualify.
      const readableAlias = 'Uploads/.server/' + file.id + '/' + name;
      if (!seen.has(file.id) && this.bindings[readableAlias] !== file.id && this.bindings['Downloads/' + name] === file.id) {
        seen.add(file.id);
        const source = [...this.catalog.values()].find(source => source.id !== file.id &&
          this.bindings['Uploads/' + source.runtimeName] === source.id && stem(source.runtimeName) === stem(name));
        if (source) name = stem(this.nativeName(source, seen)) + extension(name);
      }
      const type = extension(file.runtimeName);
      // runtimeName's type survives an extension-changing display rename.
      return readableName(stem(name) + type);
    }
    nativePath(file) {
      const desired = this.nativeName(file);
      const stem = name => name.replace(/\.[^.]*$/, '');
      const directory = 'Uploads/.server/' + file.id + '/';
      const reserved = name => Object.entries(this.bindings).some(([path, id]) =>
        (id !== file.id || path.startsWith('Downloads/')) && stem(path.split('/').pop()) === stem(name));
      const cached = this.nativeNames.get(file.id);
      if (cached?.desired === desired && !reserved(cached.name)) return directory + cached.name;
      // Reuse persisted readable aliases after reload; display rename creates a
      // new alias without destroying the paths already stored in native recents.
      const aliases = Object.keys(this.bindings).filter(path => path.startsWith(directory));
      const existing = aliases.map(path => path.slice(directory.length)).find(name => {
        const base = name.slice(0, name.length - nameExtension(name).length);
        const suffix = / \(\d+\)$/.exec(base)?.[0];
        return (name === desired || suffix && name === readableName(desired, suffix)) && !reserved(name);
      });
      let name = existing || desired, count = 1;
      while (reserved(name)) {
        name = readableName(desired, ' (' + (++count) + ')');
      }
      this.nativeNames.set(file.id, { desired, name });
      return directory + name;
    }
    output(path, bytes) {
      const id = this.bindings[path];
      // Aliases can revert bytes while a newer version still awaits its ACK.
      const latest = this.outputs.findLast(output => output.path === path || (id && this.bindings[output.path] === id));
      if (equalBytes(latest ? latest.bytes : this.contents.get(id), bytes)) return;
      this.outputs.push({ path, bytes: bytes.slice() });
      this.changed();
      if (id) this.syncAliases?.(id, bytes);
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
        // Native formats can replace or append suffixes, including on legacy
        // paths. Adapt only new server display metadata; bind the exact FS path
        // below so later native Save always targets this same canonical file.
        [metadata] = await this.upload([new File([bytes], readableName(path.split('/').pop()))]);
        id = metadata.id;
        this.contentTags.set(id, '"sha256-' + metadata.sha256 + '"');
        // Record that this output already used a readable native basename.
        // Without provenance a deliberate ID-shaped user name could resemble
        // the historical generated-prefix bug on the next hydration.
        this.bindings['Uploads/.server/' + id + '/' + path.split('/').pop()] = id;
      }
      this.bindings[path] = id;
      this.contents.set(id, bytes.slice());
      // An older ACK must not replace bytes from a newer queued local save.
      const latest = this.outputs.findLast(output => this.bindings[output.path] === id);
      this.syncAliases?.(id, latest ? latest.bytes : bytes);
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
  // A draft is the program's own backup folder of an unsaved project as one body:
  // a 4-byte little-endian header length, a JSON header naming every file and its
  // size, then the files' bytes in that order.
  function draftPath(path) {
    return typeof path === 'string' && path !== '' && !path.includes('\\') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
  }
  function packDraft(files) {
    for (const file of files) if (!draftPath(file.path)) throw new Error('Invalid draft path');
    const header = new TextEncoder().encode(JSON.stringify({ version: 1, files: files.map(file => ({ path: file.path, size: file.bytes.length })) }));
    const packed = new Uint8Array(4 + header.length + files.reduce((sum, file) => sum + file.bytes.length, 0));
    new DataView(packed.buffer).setUint32(0, header.length, true);
    packed.set(header, 4);
    let at = 4 + header.length;
    for (const file of files) { packed.set(file.bytes, at); at += file.bytes.length; }
    return packed;
  }
  function unpackDraft(packed) {
    const invalid = () => new Error('Invalid draft');
    if (!(packed instanceof Uint8Array) || packed.length < 4) throw invalid();
    const length = new DataView(packed.buffer, packed.byteOffset, 4).getUint32(0, true);
    if (length > packed.length - 4) throw invalid();
    let header;
    try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packed.subarray(4, 4 + length))); } catch (_) { throw invalid(); }
    if (!header || header.version !== 1 || !Array.isArray(header.files)) throw invalid();
    let at = 4 + length;
    const seen = new Set(), files = [];
    for (const file of header.files) {
      if (!file || !draftPath(file.path) || seen.has(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > packed.length - at) throw invalid();
      seen.add(file.path);
      files.push({ path: file.path, bytes: packed.slice(at, at + file.size) });
      at += file.size;
    }
    if (at !== packed.length) throw invalid();
    return files;
  }
  const api = { Workspace, ImportQueue, memoryStorage, matchesAccept, packDraft, unpackDraft };
  root.OrcaServerCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
