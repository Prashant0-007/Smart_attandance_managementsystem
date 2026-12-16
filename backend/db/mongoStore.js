// MongoDB (Mongoose) adapter implementing the same repository contract as jsonStore.
const mongoose = require('mongoose');

const normalizeFilter = (filter) => {
  if (!filter) return {};
  return filter;
};

const toPlain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

function createMongoStore() {
  const { models, registerModels } = require('../models');

  const model = (name) => {
    registerModels();
    if (!models[name]) throw new Error(`Unknown collection: ${name}`);
    return models[name];
  };

  return {
    mode: 'mongodb',

    async connect(uri) {
      registerModels();
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
      return true;
    },

    async ping() {
      if (mongoose.connection.readyState !== 1) return false;
      try {
        await mongoose.connection.db.admin().ping();
        return true;
      } catch (_) {
        return false;
      }
    },

    async insert(name, doc) {
      const created = await model(name).create(doc);
      return toPlain(created);
    },

    async insertMany(name, docs) {
      if (!docs.length) return [];
      const created = await model(name).insertMany(docs, { ordered: false });
      return created.map(toPlain);
    },

    async find(name, filter = {}, opts = {}) {
      let q = model(name).find(normalizeFilter(filter));
      if (opts.sort) q = q.sort(opts.sort);
      if (opts.skip) q = q.skip(opts.skip);
      if (opts.limit) q = q.limit(opts.limit);
      if (opts.select) q = q.select(opts.select);
      return (await q.lean()).map((d) => ({ ...d, _id: String(d._id) }));
    },

    async findOne(name, filter = {}, opts = {}) {
      let q = model(name).findOne(normalizeFilter(filter));
      if (opts.select) q = q.select(opts.select);
      if (opts.sort) q = q.sort(opts.sort);
      const doc = await q.lean();
      return doc ? { ...doc, _id: String(doc._id) } : null;
    },

    async findById(name, id, opts = {}) {
      if (!id) return null;
      return this.findOne(name, { _id: id }, opts);
    },

    async updateById(name, id, patch) {
      if (!id) return null;
      const doc = await model(name).findByIdAndUpdate(id, patch, { new: true, runValidators: true }).lean();
      return doc ? { ...doc, _id: String(doc._id) } : null;
    },

    async updateMany(name, filter, patch) {
      const res = await model(name).updateMany(filter || {}, patch, { runValidators: false });
      return { modified: res.modifiedCount || 0, matched: res.matchedCount || 0 };
    },

    async findOneAndUpdate(name, filter, patch) {
      const doc = await model(name).findOneAndUpdate(filter, patch, { new: true }).lean();
      return doc ? { ...doc, _id: String(doc._id) } : null;
    },

    async deleteById(name, id) {
      const res = await model(name).findByIdAndDelete(id);
      return res ? 1 : 0;
    },

    async deleteMany(name, filter) {
      const res = await model(name).deleteMany(filter || {});
      return res.deletedCount || 0;
    },

    async count(name, filter = {}) {
      return model(name).countDocuments(filter || {});
    },

    async distinct(name, field, filter = {}) {
      return model(name).distinct(field, filter || {});
    },
  };
}

module.exports = { createMongoStore };
