// Repository layer: unified data access on top of either the Mongoose (MongoDB)
// adapter or the JSON fallback store, plus populate/paginate helpers.
const env = require('../config/env');

let store = null;
let mode = 'json';
let connectionError = null;

async function initStore() {
  if (env.MONGO_URI && !process.env.SMS_FORCE_JSON) {
    try {
      const { createMongoStore } = require('./mongoStore');
      const mongo = createMongoStore();
      await mongo.connect(env.MONGO_URI);
      store = mongo;
      mode = 'mongodb';
      console.log('[sms] Connected to MongoDB via Mongoose');
      return store;
    } catch (err) {
      connectionError = err.message;
      console.error(`[sms] MongoDB connection failed (${err.message}). Falling back to the JSON file store.`);
    }
  }
  const { createJsonStore } = require('./jsonStore');
  store = createJsonStore({ dataDir: env.DATA_DIR });
  mode = 'json';
  console.log(`[sms] Using JSON file store at ${store.dataFile}`);
  return store;
}

function getStore() {
  if (!store) throw new Error('Store not initialised. Call initStore() first.');
  return store;
}

const DEFAULT_SELECT_OMIT = ['password'];

function pickFields(doc, select) {
  if (!doc) return null;
  if (!select) {
    const out = { ...doc };
    for (const key of DEFAULT_SELECT_OMIT) delete out[key];
    return out;
  }
  const fields = Array.isArray(select) ? select : String(select).split(/\s+/).filter(Boolean);
  const out = { _id: doc._id };
  for (const f of fields) if (doc[f] !== undefined) out[f] = doc[f];
  return out;
}

const insert = (coll, doc) => getStore().insert(coll, doc);
const insertMany = (coll, docs) => getStore().insertMany(coll, docs);
const find = (coll, filter, opts) => getStore().find(coll, filter, opts);
const findOne = (coll, filter, opts) => getStore().findOne(coll, filter, opts);
const findById = (coll, id, opts) => getStore().findById(coll, id, opts);
const updateById = (coll, id, patch) => getStore().updateById(coll, id, patch);
const updateMany = (coll, filter, patch) => getStore().updateMany(coll, filter, patch);
const findOneAndUpdate = (coll, filter, patch) => getStore().findOneAndUpdate(coll, filter, patch);
const deleteById = (coll, id) => getStore().deleteById(coll, id);
const deleteMany = (coll, filter) => getStore().deleteMany(coll, filter);
const count = (coll, filter) => getStore().count(coll, filter);
const distinct = (coll, field, filter) => getStore().distinct(coll, field, filter);

/**
 * Replaces reference ids with the referenced document.
 * specs: { fieldName: 'collection' | { collection, select } }
 * When the field name does not end with "Id", the original id is kept as `${field}Id`.
 */
async function populate(docs, specs) {
  if (!docs || !specs) return docs;
  const list = Array.isArray(docs) ? docs : [docs];
  for (const [field, rawSpec] of Object.entries(specs)) {
    const spec = typeof rawSpec === 'string' ? { collection: rawSpec } : rawSpec;
    const ids = Array.from(
      new Set(
        list
          .map((doc) => (doc ? doc[field] : null))
          .filter((v) => typeof v === 'string' && v.length > 0)
      )
    );
    if (!ids.length) continue;
    const refs = await getStore().find(spec.collection, { _id: { $in: ids } });
    const map = new Map(refs.map((r) => [String(r._id), r]));
    for (const doc of list) {
      if (!doc || typeof doc[field] !== 'string') continue;
      const ref = map.get(String(doc[field]));
      if (field.endsWith('Id')) {
        // `departmentId` keeps its id; the populated document is exposed as `department`.
        doc[field.slice(0, -2)] = ref ? pickFields(ref, spec.select) : null;
      } else {
        doc[`${field}Id`] = doc[field];
        doc[field] = ref ? pickFields(ref, spec.select) : null;
      }
    }
  }
  return docs;
}

async function paginate(coll, filter, { page = 1, limit = 10, sort = { createdAt: -1 }, populate: specs, select } = {}) {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(200, Math.max(1, Number(limit) || 10));
  const [items, total] = await Promise.all([
    getStore().find(coll, filter, { sort, skip: (p - 1) * l, limit: l }),
    getStore().count(coll, filter),
  ]);
  let shaped = items;
  if (select) {
    shaped = items.map((doc) => pickFields(doc, select));
    // put _id back as first key is irrelevant for JSON
  }
  if (specs) await populate(shaped, specs);
  return {
    items: shaped,
    total,
    page: p,
    limit: l,
    pages: Math.max(1, Math.ceil(total / l)),
  };
}

async function ping() {
  return getStore().ping();
}

function storeInfo() {
  return {
    mode,
    mongodbConfigured: Boolean(env.MONGO_URI),
    connectionError,
    dataFile: getStore().dataFile || null,
  };
}

module.exports = {
  initStore,
  getStore,
  storeInfo,
  ping,
  insert,
  insertMany,
  find,
  findOne,
  findById,
  updateById,
  updateMany,
  findOneAndUpdate,
  deleteById,
  deleteMany,
  count,
  distinct,
  populate,
  paginate,
  pickFields,
};
