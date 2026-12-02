/* ============================================================
   VISIONMATE AI — storage.js  (the "memory")

   Everything is stored on the phone in IndexedDB:
     kv        settings and small values
     events    history of what VisionMate saw, said and warned about
     places    saved places (name + GPS)
     contacts  emergency contacts
     sessions  one record per guidance session (for statistics)

   Nothing is sent to any server.
   ============================================================ */
(function () {
  'use strict';
  const VM = (window.VM = window.VM || {});

  const NAME = 'VisionMateDB';
  const VERSION = 1;
  const MAX_EVENTS = 3000;

  let db = null;
  let opening = null;
  let memory = {};            // fallback when IndexedDB is unavailable (private mode)
  const buffer = [];          // events waiting to be written
  let flushTimer = null;
  let lastPrune = 0;

  function open() {
    if (db) return Promise.resolve(db);
    if (opening) return opening;
    opening = new Promise((resolve) => {
      if (!('indexedDB' in window)) { resolve(null); return; }
      let req;
      try { req = indexedDB.open(NAME, VERSION); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('events')) {
          const s = d.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
          s.createIndex('t', 't');
          s.createIndex('kind', 'kind');
        }
        if (!d.objectStoreNames.contains('places')) d.createObjectStore('places', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('contacts')) d.createObjectStore('contacts', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
      };
      req.onsuccess = () => {
        db = req.result;
        db.onversionchange = () => { db.close(); db = null; opening = null; };
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return opening;
  }

  /* run one request inside a transaction and resolve with its result */
  function run(store, mode, fn) {
    return open().then((d) => {
      if (!d) return undefined;
      return new Promise((resolve, reject) => {
        let out;
        const t = d.transaction(store, mode);
        const os = t.objectStore(store);
        const r = fn(os);
        if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    });
  }

  /* ---------- key / value ---------- */
  async function kvGet(key, fallback) {
    try {
      const v = await run('kv', 'readonly', (s) => s.get(key));
      if (v !== undefined) return v;
    } catch (e) { /* ignore */ }
    return memory[key] !== undefined ? memory[key] : fallback;
  }

  async function kvSet(key, value) {
    memory[key] = value;
    try { await run('kv', 'readwrite', (s) => s.put(value, key)); } catch (e) { /* ignore */ }
  }

  /* ---------- simple stores ---------- */
  async function all(store) {
    try { return (await run(store, 'readonly', (s) => s.getAll())) || []; } catch (e) { return []; }
  }
  async function add(store, obj) {
    try { return await run(store, 'readwrite', (s) => s.add(obj)); } catch (e) { return null; }
  }
  async function put(store, obj) {
    try { return await run(store, 'readwrite', (s) => s.put(obj)); } catch (e) { return null; }
  }
  async function del(store, id) {
    try { await run(store, 'readwrite', (s) => s.delete(id)); } catch (e) { /* ignore */ }
  }
  async function clear(store) {
    try { await run(store, 'readwrite', (s) => s.clear()); } catch (e) { /* ignore */ }
  }
  async function count(store) {
    try { return (await run(store, 'readonly', (s) => s.count())) || 0; } catch (e) { return 0; }
  }

  /* ---------- events (history) ---------- */
  function log(evt) {
    evt.t = evt.t || Date.now();
    buffer.push(evt);
    if (buffer.length >= 25) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 2500);
  }

  async function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!buffer.length) return;
    const items = buffer.splice(0, buffer.length);
    try {
      await run('events', 'readwrite', (s) => { items.forEach((e) => s.add(e)); return null; });
    } catch (e) { /* ignore */ }
    if (Date.now() - lastPrune > 60000) { lastPrune = Date.now(); prune(); }
  }

  async function prune() {
    try {
      const n = await count('events');
      if (n <= MAX_EVENTS) return;
      let toDelete = n - MAX_EVENTS;
      const d = await open();
      if (!d) return;
      await new Promise((resolve) => {
        const t = d.transaction('events', 'readwrite');
        const req = t.objectStore('events').index('t').openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (c && toDelete > 0) { c.delete(); toDelete--; c.continue(); }
        };
        t.oncomplete = resolve;
        t.onerror = resolve;
        t.onabort = resolve;
      });
    } catch (e) { /* ignore */ }
  }

  /* newest first; kinds = array of kinds or null for all */
  async function recent(limit, kinds) {
    await flush();
    const d = await open();
    if (!d) return [];
    return new Promise((resolve) => {
      const out = [];
      const t = d.transaction('events', 'readonly');
      const req = t.objectStore('events').index('t').openCursor(null, 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (c && out.length < limit) {
          if (!kinds || kinds.indexOf(c.value.kind) >= 0) out.push(c.value);
          c.continue();
        }
      };
      t.oncomplete = () => resolve(out);
      t.onerror = () => resolve(out);
      t.onabort = () => resolve(out);
    });
  }

  /* statistics for the History screen */
  async function stats() {
    await flush();
    const events = await all('events');
    const sessions = await all('sessions');
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const t0 = todayStart.getTime();
    const s = {
      events: events.length,
      today: { warnings: 0, objects: 0, readings: 0, minutes: 0 },
      total: { warnings: 0, objects: 0, readings: 0, minutes: 0, sessions: sessions.length },
      top: [],
      byHour: new Array(24).fill(0)
    };
    const cls = {};
    events.forEach((e) => {
      const isToday = e.t >= t0;
      if (e.kind === 'warning') { s.total.warnings++; if (isToday) s.today.warnings++; }
      if (e.kind === 'object') {
        s.total.objects++; if (isToday) s.today.objects++;
        if (e.cls) cls[e.cls] = (cls[e.cls] || 0) + 1;
        s.byHour[new Date(e.t).getHours()]++;
      }
      if (e.kind === 'ocr') { s.total.readings++; if (isToday) s.today.readings++; }
    });
    sessions.forEach((x) => {
      const m = ((x.end || x.start) - x.start) / 60000;
      s.total.minutes += m;
      if (x.start >= t0) s.today.minutes += m;
    });
    s.today.minutes = Math.round(s.today.minutes);
    s.total.minutes = Math.round(s.total.minutes);
    s.top = Object.keys(cls).map((k) => ({ cls: k, n: cls[k] })).sort((a, b) => b.n - a.n).slice(0, 5);
    return s;
  }

  /* ---------- sessions ---------- */
  async function startSession() {
    const id = await add('sessions', { start: Date.now(), end: Date.now() });
    return id;
  }
  async function endSession(id) {
    if (id == null) return;
    try {
      await run('sessions', 'readwrite', (s) => {
        const g = s.get(id);
        g.onsuccess = () => { if (g.result) { g.result.end = Date.now(); s.put(g.result); } };
        return null;
      });
    } catch (e) { /* ignore */ }
  }

  /* ---------- backup ---------- */
  async function exportAll() {
    await flush();
    return {
      app: 'VisionMate AI',
      exported: new Date().toISOString(),
      settings: await kvGet('settings', {}),
      places: await all('places'),
      contacts: await all('contacts'),
      sessions: await all('sessions'),
      events: await all('events')
    };
  }

  async function wipeHistory() {
    buffer.length = 0;
    await clear('events');
    await clear('sessions');
  }

  async function persist() {
    try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch (e) { /* ignore */ }
    return false;
  }

  window.addEventListener('pagehide', () => { flush(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });

  VM.DB = { open, kvGet, kvSet, all, add, put, del, clear, count, log, flush, recent, stats, startSession, endSession, exportAll, wipeHistory, persist };
})();