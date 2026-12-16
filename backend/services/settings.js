// Institution settings & configurable grading engine.
const db = require('../db');
const { round } = require('../utils/helpers');

const DEFAULT_GRADING_SCALE = [
  { min: 90, grade: 'A+', points: 10, description: 'Outstanding' },
  { min: 80, grade: 'A', points: 9, description: 'Excellent' },
  { min: 70, grade: 'B+', points: 8, description: 'Very Good' },
  { min: 60, grade: 'B', points: 7, description: 'Good' },
  { min: 50, grade: 'C', points: 6, description: 'Average' },
  { min: 40, grade: 'D', points: 5, description: 'Pass' },
  { min: 0, grade: 'F', points: 0, description: 'Fail' },
];

const DEFAULT_SETTINGS = {
  key: 'institution',
  name: 'Smart Management System',
  code: 'SMS',
  tagline: 'Smarter Campus. Better Management. Brighter Future.',
  address: 'Smart Campus, Knowledge City',
  phone: '+91 00000 00000',
  email: 'admin@sms.edu',
  website: 'https://sms.edu',
  academicYearId: null,
  attendanceThreshold: 75,
  riskThresholds: { attendanceMin: 75, marksMin: 40, assignmentCompletionMin: 60 },
  gradingScale: DEFAULT_GRADING_SCALE,
  passPercentage: 40,
  finePerDay: 2,
  libraryLoanDays: 14,
  maxBooksPerUser: 3,
  lateSubmissionPenaltyPerDay: 0,
  allowSelfRegistration: true,
  maxSemesters: 8,
};

let cache = { doc: null, at: 0 };
const TTL_MS = 3000;

async function getSettings({ fresh = false } = {}) {
  if (!fresh && cache.doc && Date.now() - cache.at < TTL_MS) return cache.doc;
  let doc = await db.findOne('institutionSettings', { key: 'institution' });
  if (!doc) {
    doc = await db.insert('institutionSettings', { ...DEFAULT_SETTINGS });
  }
  if (!Array.isArray(doc.gradingScale) || !doc.gradingScale.length) doc.gradingScale = DEFAULT_GRADING_SCALE;
  if (!doc.riskThresholds) doc.riskThresholds = DEFAULT_SETTINGS.riskThresholds;
  cache = { doc, at: Date.now() };
  return doc;
}

async function updateSettings(patch) {
  const current = await getSettings({ fresh: true });
  const updated = await db.updateById('institutionSettings', current._id, patch);
  cache = { doc: null, at: 0 };
  return getSettings({ fresh: true });
}

function invalidateSettingsCache() {
  cache = { doc: null, at: 0 };
}

/**
 * Configurable grading: converts marks to a grade using the institution's scale
 * (no university scheme is hardcoded).
 */
function gradeFor(percentage, settings = {}) {
  const scale = (Array.isArray(settings.gradingScale) && settings.gradingScale.length ? settings.gradingScale : DEFAULT_GRADING_SCALE)
    .map((r) => ({ ...r, min: Number(r.min), points: Number(r.points) }))
    .sort((a, b) => b.min - a.min);
  const pct = round(Number(percentage) || 0, 2);
  const passPct = Number(settings.passPercentage ?? 40);
  const band = scale.find((r) => pct >= r.min) || scale[scale.length - 1];
  const passed = pct >= passPct;
  return {
    grade: passed ? band.grade : 'F',
    gradePoint: passed ? band.points : 0,
    description: passed ? band.description || '' : 'Fail',
    passed,
    percentage: pct,
  };
}

module.exports = { getSettings, updateSettings, invalidateSettingsCache, gradeFor, DEFAULT_GRADING_SCALE, DEFAULT_SETTINGS };
