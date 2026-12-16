// Generates real Mongoose models from backend/models/schemaDefs.js.
// Only loaded when MONGODB_URI is configured (see backend/db/mongoStore.js).
const mongoose = require('mongoose');
const { genId } = require('../utils/helpers');
const { collections } = require('./schemaDefs');

function toSchemaType(spec) {
  if (typeof spec === 'string') spec = { type: spec };
  switch (spec.type) {
    case 'String':
      return String;
    case 'Number':
      return Number;
    case 'Boolean':
      return Boolean;
    case 'Date':
      return Date;
    case 'Array':
      return [spec.of ? toSchemaType(spec.of) : mongoose.Schema.Types.Mixed];
    case 'Object':
    case 'Mixed':
    default:
      return mongoose.Schema.Types.Mixed;
  }
}

function buildField(spec) {
  if (typeof spec === 'string') spec = { type: spec };
  if (spec.type === 'Array') {
    const out = { type: [spec.of ? toSchemaType(spec.of) : mongoose.Schema.Types.Mixed] };
    if (spec.default !== undefined) out.default = typeof spec.default === 'function' ? spec.default : () => spec.default;
    return out;
  }
  if (spec.type === 'Object' || spec.type === 'Mixed') {
    return { type: mongoose.Schema.Types.Mixed, default: spec.default !== undefined ? spec.default : {} };
  }
  const out = { type: toSchemaType(spec) };
  if (spec.required) out.required = true;
  if (spec.unique) out.unique = true;
  if (spec.enum) out.enum = spec.enum;
  if (spec.default !== undefined) out.default = spec.default;
  if (spec.min !== undefined) out.min = spec.min;
  if (spec.max !== undefined) out.max = spec.max;
  if (spec.maxLength !== undefined) out.maxlength = spec.maxLength;
  return out;
}

const models = {};

function registerModels() {
  for (const [name, def] of Object.entries(collections)) {
    if (models[name]) continue;
    const fields = { _id: { type: String, default: () => genId() } };
    for (const [field, spec] of Object.entries(def.fields)) fields[field] = buildField(spec);
    const schema = new mongoose.Schema(fields, {
      timestamps: true,
      versionKey: false,
      minimize: false,
      strict: true,
      id: false,
    });
    for (const index of def.indexes || []) schema.index(index);
    models[name] = mongoose.model(name, schema, name);
  }
  return models;
}

module.exports = { models, registerModels, collectionNames: Object.keys(collections) };
