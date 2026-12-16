// JSON-file fallback store. Implements the same repository contract as mongoStore
// so the whole application runs without an external database (demo/preview mode).
// Data is cached in memory and flushed atomically to DATA_DIR/store.json.
const fs = require('fs');
const path = require('path');
const { genId } = require('../utils/helpers');

const parseDate = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

const isDateLike = (v) => v instanceof Date || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T|\s)/.test(v));

const looseEq = (a, b) => {
  if (a === b) return true;
  if (a === undefined || a === null || b === undefined || b === null) return false;
  if (typeof a === 'object' || typeof b === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch (_) {
      return false;
    }
  }
  if (isDateLike(a) && isDateLike(b) && !Number.isNaN(parseDate(a)) && !Number.isNaN(parseDate(b))) {
    return parseDate(a) === parseDate(b);
  }
  return String(a) === String(b);
};

const compare = (a, b) => {
  if (a === undefined || a === null) return b === undefined || b === null ? 0 : -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (isDateLike(a) && isDateLike(b)) return parseDate(a) - parseDate(b);
  const an = Number(a);
  const bn = Number(b);
  if (!Number.isNaN(an) && !Number.isNaN(bn) && typeof a !== 'boolean' && typeof b !== 'boolean' && String(a).trim() !== '' && String(b).trim() !== '' && /^\d+$/.test(String(a)) && /^\d+$/.test(String(b))) {
    return an - bn;
  }
  return String(a).localeCompare(String(b));
};

function matchValue(value, cond) {
  if (cond instanceof RegExp) return cond.test(String(value ?? ''));
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
    for (const [op, arg] of Object.entries(cond)) {
      switch (op) {
        case '$in':
          if (Array.isArray(value)) {
            if (!value.some((v) => arg.some((a) => looseEq(v, a)))) return false;
          } else if (!arg.some((a) => looseEq(value, a))) return false;
          break;
        case '$nin':
          if (Array.isArray(value)) {
            if (value.some((v) => arg.some((a) => looseEq(v, a)))) return false;
          } else if (arg.some((a) => looseEq(value, a))) return false;
          break;
        case '$ne':
          if (Array.isArray(value) ? value.some((v) => looseEq(v, arg)) : looseEq(value, arg)) return false;
          break;
        case '$gt':
          if (!(compare(value, arg) > 0)) return false;
          break;
        case '$gte':
          if (!(compare(value, arg) >= 0)) return false;
          break;
        case '$lt':
          if (!(compare(value, arg) < 0)) return false;
          break;
        case '$lte':
          if (!(compare(value, arg) <= 0)) return false;
          break;
        case '$regex': {
          const re = arg instanceof RegExp ? arg : new RegExp(String(arg), cond.$options || '');
          if (Array.isArray(value)) {
            if (!value.some((v) => re.test(String(v ?? '')))) return false;
          } else if (!re.test(String(value ?? ''))) return false;
          break;
        }
        case '$options':
          break;
        case '$exists':
          if ((value !== undefined && value !== null) !== Boolean(arg)) return false;
          break;
        case '$size':
          if (!Array.isArray(value) || value.length !== arg) return false;
          break;
        case '$all':
          if (!Array.isArray(value) || !arg.every((a) => value.some((v) => looseEq(v, a)))) return false;
          break;
        case '$not':
          if (matchValue(value, arg)) return false;
          break;
        case '$elemMatch':
          if (!Array.isArray(value) || !value.some((v) => matchFilter(v, arg))) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  }
  if (Array.isArray(value)) return value.some((v) => looseEq(v, cond));
  return looseEq(value, cond);
}

function matchFilter(doc, filter) {
  if (!filter || typeof filter !== 'object') return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(cond) || !cond.some((f) => matchFilter(doc, f))) return false;
      continue;
    }
    if (key === '$and') {
      if (!Array.isArray(cond) || !cond.every((f) => matchFilter(doc, f))) return false;
      continue;
    }
    if (key === '$nor') {
      if (Array.isArray(cond) && cond.some((f) => matchFilter(doc, f))) return false;
      continue;
    }
    const value = doc ? doc[key] : undefined;
    if (!matchValue(value, cond)) return false;
  }
  return true;
}

const deepClone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const toStorable = (value) => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toStorable);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = toStorable(v);
    }
    return out;
  }
  return value;
};

function applyUpdate(doc, patch) {
  if (!patch || typeof patch !== 'object') return doc;
  for (const [key, value] of Object.entries(patch)) {
    if (key === '$set') {
      for (const [k, v] of Object.entries(value)) doc[k] = toStorable(v);
    } else if (key === '$unset') {
      for (const k of Object.keys(value)) delete doc[k];
    } else if (key === '$inc') {
      for (const [k, v] of Object.entries(value)) doc[k] = Number(doc[k] || 0) + Number(v);
    } else if (key === '$push') {
      for (const [k, v] of Object.entries(value)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        if (v && typeof v === 'object' && v.$each) doc[k].push(...v.$each.map(toStorable));
        else doc[k].push(toStorable(v));
      }
    } else if (key === '$pull') {
      for (const [k, v] of Object.entries(value)) {
        if (!Array.isArray(doc[k])) continue;
        doc[k] = doc[k].filter((item) => !(matchValue(item, v) || looseEq(item, v)));
      }
    } else if (key === '$addToSet') {
      for (const [k, v] of Object.entries(value)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        const exists = doc[k].some((item) => looseEq(item, v));
        if (!exists) doc[k].push(toStorable(v));
      }
    } else {
      doc[key] = toStorable(value);
    }
  }
  return doc;
}

function sortDocs(list, sort) {
  if (!sort) return list;
  const entries = Object.entries(sort);
  if (!entries.length) return list;
  return [...list].sort((a, b) => {
    for (const [field, dir] of entries) {
      const cmp = compare(a[field], b[field]);
      if (cmp !== 0) return dir === -1 ? -cmp : cmp;
    }
    return 0;
  });
}

function createJsonStore({ dataDir }) {
  const { collections } = require('../models/schemaDefs');
  const dbFile = path.join(dataDir, 'store.json');
  let db = {};
  let writeTimer = null;
  let writing = null;
  const pending = { dirty: false };

  function load() {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(dbFile)) {
      try {
        const raw = fs.readFileSync(dbFile, 'utf8');
        db = raw.trim() ? JSON.parse(raw) : {};
      } catch (err) {
        console.error('[sms] Failed to parse JSON store, starting fresh:', err.message);
        db = {};
      }
    }
    for (const name of Object.keys(collections)) {
      if (!Array.isArray(db[name])) db[name] = [];
    }
  }

  load();

  function persist() {
    const payload = JSON.stringify(db);
    const tmp = `${dbFile}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, dbFile);
  }

  function schedulePersist() {
    pending.dirty = true;
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      if (!pending.dirty) return;
      pending.dirty = false;
      try {
        persist();
      } catch (err) {
        console.error('[sms] JSON store write failed:', err.message);
      }
    }, 60);
    if (typeof writeTimer.unref === 'function') writeTimer.unref();
  }

  function flush() {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    pending.dirty = false;
    try {
      persist();
    } catch (err) {
      console.error('[sms] JSON store flush failed:', err.message);
    }
    return true;
  }

  function collection(name) {
    if (!db[name]) db[name] = [];
    return db[name];
  }

  function uniqueChecks(name, doc, ignoreId) {
    const def = collections[name];
    if (!def) return;
    for (const [field, spec] of Object.entries(def.fields)) {
      if (typeof spec === 'object' && spec.unique) {
        const value = doc[field];
        if (value === undefined || value === null) continue;
        const clash = db[name].some((row) => row._id !== ignoreId && String(row[field]).toLowerCase() === String(value).toLowerCase());
        if (clash) {
          const err = new Error(`Duplicate value for unique field ${field}`);
          err.code = 11000;
          err.status = 409;
          throw err;
        }
      }
    }
  }

  return {
    mode: 'json',
    dataFile: dbFile,

    async connect() {
      return true;
    },

    async ping() {
      return true;
    },

    async insert(name, doc) {
      const now = new Date().toISOString();
      const record = toStorable({ ...doc });
      if (!record._id) record._id = genId();
      if (!record.createdAt) record.createdAt = now;
      record.updatedAt = now;
      uniqueChecks(name, record);
      collection(name).push(record);
      schedulePersist();
      return deepClone(record);
    },

    async insertMany(name, docs) {
      if (!docs.length) return [];
      const out = [];
      const now = new Date().toISOString();
      for (const doc of docs) {
        const record = toStorable({ ...doc });
        if (!record._id) record._id = genId();
        if (!record.createdAt) record.createdAt = now;
        record.updatedAt = now;
        uniqueChecks(name, record);
        collection(name).push(record);
        out.push(deepClone(record));
      }
      schedulePersist();
      return out;
    },

    async find(name, filter = {}, opts = {}) {
      let rows = collection(name).filter((doc) => matchFilter(doc, filter));
      if (opts.sort) rows = sortDocs(rows, opts.sort);
      if (opts.skip) rows = rows.slice(opts.skip);
      if (opts.limit) rows = rows.slice(0, opts.limit);
      return rows.map(deepClone);
    },

    async findOne(name, filter = {}, opts = {}) {
      let rows = collection(name).filter((doc) => matchFilter(doc, filter));
      if (opts.sort) rows = sortDocs(rows, opts.sort);
      const doc = rows[0];
      return doc ? deepClone(doc) : null;
    },

    async findById(name, id, opts = {}) {
      if (!id) return null;
      const doc = collection(name).find((row) => row._id === String(id));
      return doc ? deepClone(doc) : null;
    },

    async updateById(name, id, patch) {
      const rows = collection(name);
      const idx = rows.findIndex((row) => row._id === String(id));
      if (idx === -1) return null;
      const updated = applyUpdate(deepClone(rows[idx]), patch);
      updated.updatedAt = new Date().toISOString();
      uniqueChecks(name, updated, String(id));
      rows[idx] = updated;
      schedulePersist();
      return deepClone(updated);
    },

    async updateMany(name, filter, patch) {
      let modified = 0;
      let matched = 0;
      const rows = collection(name);
      for (let i = 0; i < rows.length; i += 1) {
        if (!matchFilter(rows[i], filter)) continue;
        matched += 1;
        const updated = applyUpdate(deepClone(rows[i]), patch);
        updated.updatedAt = new Date().toISOString();
        rows[i] = updated;
        modified += 1;
      }
      if (modified) schedulePersist();
      return { modified, matched };
    },

    async findOneAndUpdate(name, filter, patch) {
      const rows = collection(name);
      const idx = rows.findIndex((row) => matchFilter(row, filter));
      if (idx === -1) return null;
      const updated = applyUpdate(deepClone(rows[idx]), patch);
      updated.updatedAt = new Date().toISOString();
      rows[idx] = updated;
      schedulePersist();
      return deepClone(updated);
    },

    async deleteById(name, id) {
      const rows = collection(name);
      const idx = rows.findIndex((row) => row._id === String(id));
      if (idx === -1) return 0;
      rows.splice(idx, 1);
      schedulePersist();
      return 1;
    },

    async deleteMany(name, filter) {
      const rows = collection(name);
      const before = rows.length;
      const remaining = rows.filter((doc) => !matchFilter(doc, filter || {}));
      const removed = before - remaining.length;
      db[name] = remaining;
      if (removed) schedulePersist();
      return removed;
    },

    async count(name, filter = {}) {
      return collection(name).filter((doc) => matchFilter(doc, filter)).length;
    },

    async distinct(name, field, filter = {}) {
      const values = collection(name)
        .filter((doc) => matchFilter(doc, filter))
        .map((doc) => doc[field])
        .filter((v) => v !== undefined && v !== null);
      const seen = [];
      for (const v of values) if (!seen.some((s) => looseEq(s, v))) seen.push(v);
      return seen;
    },

    // Snapshot helpers used by the backup module.
    snapshot() {
      return deepClone(db);
    },
    async replaceAll(snapshot) {
      const next = {};
      for (const name of Object.keys(collections)) {
        next[name] = Array.isArray(snapshot[name]) ? snapshot[name].map((d) => toStorable(d)) : [];
      }
      db = next;
      flush();
      return true;
    },
    flush,
    matchFilter,
  };
}

module.exports = { createJsonStore, matchFilter, applyUpdate };
