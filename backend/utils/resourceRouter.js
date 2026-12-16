// Generic CRUD router factory: every simple collection in SMS is exposed through
// the same validated, RBAC-protected, audited endpoints.
const express = require('express');
const db = require('../db');
const ApiError = require('./apiError');
const { authenticate, requirePermission } = require('../middleware/auth');
const { validatePayload } = require('./validate');
const { parsePagination, parseSort, escapeRegex, stripOperators, trimStrings, toISODate } = require('./helpers');
const { logAudit } = require('../services/audit');

const RESERVED = ['_id', 'createdAt', 'updatedAt', '__v'];

function cleanBody(body) {
  const cleaned = stripOperators(trimStrings(body && typeof body === 'object' ? body : {}));
  for (const key of RESERVED) delete cleaned[key];
  return cleaned;
}

function createResourceRouter(config) {
  const {
    collection,
    resource = collection,
    readPerms = null,
    writePerms = null,
    deletePerms = writePerms,
    rules = {},
    populate = null,
    searchFields = [],
    numericFilters = [],
    booleanFilters = [],
    allowedFilters = [],
    dateField = null,
    sortFields = [],
    defaultSort = { createdAt: -1 },
    scope = null,
    unique = [],
    beforeCreate = null,
    beforeUpdate = null,
    beforeDelete = null,
    afterCreate = null,
    afterUpdate = null,
    afterDelete = null,
    formatDoc = null,
    enforceActive = null,
  } = config;

  const router = express.Router();
  const readGuard = readPerms && readPerms.length ? requirePermission(...readPerms) : (req, res, next) => next();
  const writeGuard = writePerms && writePerms.length ? requirePermission(...writePerms) : (req, res, next) => next(ApiError.forbidden());
  const deleteGuard = deletePerms && deletePerms.length ? requirePermission(...deletePerms) : (req, res, next) => next(ApiError.forbidden());

  const shape = (req, doc) => (formatDoc ? formatDoc(req, doc) : doc);

  async function checkUnique(data, ignoreId = null) {
    for (const spec of unique) {
      const fields = Array.isArray(spec.fields) ? spec.fields : [spec.fields];
      if (fields.some((f) => data[f] === undefined || data[f] === null || data[f] === '')) continue;
      const filter = {};
      for (const f of fields) filter[f] = data[f];
      const rows = await db.find(collection, filter, { limit: 5 });
      const clash = rows.find((r) => String(r._id) !== String(ignoreId));
      if (clash) {
        throw ApiError.conflict(spec.message || `${fields.join(', ')} must be unique`);
      }
    }
  }

  router.get('/', authenticate, readGuard, async (req, res, next) => {
    try {
      const { page, limit } = parsePagination(req.query);
      const filter = {};
      for (const key of allowedFilters) {
        const raw = req.query[key];
        if (raw === undefined || raw === '') continue;
        if (numericFilters.includes(key)) filter[key] = Number(raw);
        else if (booleanFilters.includes(key)) filter[key] = raw === 'true' || raw === '1';
        else filter[key] = String(raw);
      }
      if (scope) Object.assign(filter, (await scope(req)) || {});
      if (dateField && (req.query.from || req.query.to)) {
        const range = {};
        if (req.query.from) range.$gte = toISODate(req.query.from);
        if (req.query.to) range.$lte = `${toISODate(req.query.to)}T23:59:59.999Z`;
        filter[dateField] = range;
      }
      const q = String(req.query.q || req.query.search || '').trim();
      if (q && searchFields.length) {
        const rx = escapeRegex(q);
        filter.$or = searchFields.map((f) => ({ [f]: { $regex: rx, $options: 'i' } }));
      }
      let sort = defaultSort;
      if (req.query.sort) {
        const parsed = parseSort(req.query.sort, defaultSort);
        sort = {};
        for (const key of Object.keys(parsed)) {
          if (sortFields.includes(key) || key === 'createdAt' || key === 'updatedAt') sort[key] = parsed[key];
        }
        if (!Object.keys(sort).length) sort = defaultSort;
      }
      const result = await db.paginate(collection, filter, { page, limit, sort, populate });
      result.items = result.items.map((doc) => shape(req, doc));
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', authenticate, readGuard, async (req, res, next) => {
    try {
      const doc = await db.findById(collection, req.params.id);
      if (!doc) throw ApiError.notFound();
      if (scope) {
        const scoped = (await scope(req)) || {};
        const matches = Object.entries(scoped).every(([k, v]) => String(doc[k]) === String(v));
        if (!matches) throw ApiError.notFound();
      }
      if (populate) await db.populate(doc, populate);
      res.json({ success: true, data: shape(req, doc) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', authenticate, writeGuard, async (req, res, next) => {
    try {
      const raw = cleanBody(req.body);
      let data = Object.keys(rules).length ? validatePayload(rules, raw) : raw;
      if (enforceActive) {
        const msg = await enforceActive(req, data, null);
        if (msg) throw ApiError.badRequest(msg);
      }
      await checkUnique(data);
      if (beforeCreate) data = (await beforeCreate(req, data)) || data;
      const doc = await db.insert(collection, data);
      if (populate) await db.populate(doc, populate);
      await logAudit(req, { action: 'create', resource, resourceId: doc._id, description: `Created ${resource}`, meta: data });
      if (afterCreate) await afterCreate(req, doc, raw);
      res.status(201).json({ success: true, data: shape(req, doc) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', authenticate, writeGuard, async (req, res, next) => {
    try {
      const existing = await db.findById(collection, req.params.id);
      if (!existing) throw ApiError.notFound();
      const raw = cleanBody(req.body);
      let data = Object.keys(rules).length ? validatePayload(rules, raw, { partial: true }) : raw;
      if (!Object.keys(data).length) throw ApiError.badRequest('No fields provided to update');
      if (enforceActive) {
        const msg = await enforceActive(req, { ...existing, ...data }, existing);
        if (msg) throw ApiError.badRequest(msg);
      }
      const merged = { ...existing, ...data };
      await checkUnique(merged, existing._id);
      if (beforeUpdate) data = (await beforeUpdate(req, existing, data)) || data;
      const updated = await db.updateById(collection, existing._id, data);
      if (!updated) throw ApiError.notFound();
      if (populate) await db.populate(updated, populate);
      await logAudit(req, { action: 'update', resource, resourceId: updated._id, description: `Updated ${resource}`, meta: data });
      if (afterUpdate) await afterUpdate(req, updated, existing);
      res.json({ success: true, data: shape(req, updated) });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', authenticate, deleteGuard, async (req, res, next) => {
    try {
      const existing = await db.findById(collection, req.params.id);
      if (!existing) throw ApiError.notFound();
      if (beforeDelete) await beforeDelete(req, existing);
      await db.deleteById(collection, existing._id);
      await logAudit(req, { action: 'delete', resource, resourceId: existing._id, description: `Deleted ${resource}` });
      if (afterDelete) await afterDelete(req, existing);
      res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createResourceRouter, cleanBody };
