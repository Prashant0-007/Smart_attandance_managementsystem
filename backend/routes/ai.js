// AI academic assistant: configurable OpenAI-compatible LLM, grounded only in the
// authenticated user's own records + public college information.
const express = require('express');
const axios = require('axios');
const db = require('../db');
const env = require('../config/env');
const ApiError = require('../utils/apiError');
const { asyncHandler, round, percentage } = require('../utils/helpers');
const { validatePayload, str, num, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { getSettings } = require('../services/settings');
const { logAudit } = require('../services/audit');

const router = express.Router();
router.use(authenticate);

const MAX_MESSAGES = 20;

/* --------------------------------- LLM plumbing --------------------------------- */

async function callLLM(messages, { temperature = 0.4, maxTokens = 900, json = false } = {}) {
  if (!env.aiConfigured) {
    throw new ApiError(503, 'AI assistant is not configured. Set LLM_API_KEY (or OPENAI_API_KEY) to enable it.');
  }
  try {
    const res = await axios.post(
      env.LLM_API_URL,
      {
        model: env.LLM_MODEL,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
      },
      {
        headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
        timeout: 45000,
      }
    );
    const content = res.data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty response from LLM');
    return String(content).trim();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const status = err.response?.status;
    const detail = err.response?.data?.error?.message || err.message;
    console.error('[sms] LLM call failed:', status || '', detail);
    if (status === 401 || status === 403) throw new ApiError(502, 'AI provider rejected the configured API key. Check Settings → Environment variables (LLM_API_KEY).');
    if (status === 429) throw new ApiError(429, 'AI provider rate limit or quota reached. Please try again later.');
    throw new ApiError(502, `AI provider is unavailable: ${String(detail).slice(0, 160)}`);
  }
}

function stripCodeFence(text) {
  return String(text)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

/* -------------------- authorised context retrieval for grounding -------------------- */

async function buildUserContext(req) {
  const settings = await getSettings();
  const lines = [];
  lines.push(`Institution: ${settings.name} (${settings.code}). Tagline: ${settings.tagline}.`);
  lines.push(`User: ${req.user.name}, role: ${req.user.role}. Today is ${new Date().toISOString().slice(0, 10)}.`);

  const notices = await db.find('notices', { status: 'published' }, { limit: 8, sort: { publishedAt: -1, createdAt: -1 } });
  if (notices.length) {
    lines.push('Recent college notices:');
    for (const n of notices) lines.push(`- ${n.title} (${String(n.publishedAt || n.createdAt).slice(0, 10)}): ${String(n.content || '').slice(0, 220)}`);
  }

  if (req.user.role === 'student') {
    const { student } = await getProfile(req);
    if (student) {
      lines.push(`Student profile: ${student.name}, ID ${student.studentId}, semester ${student.semester}, section ${student.section || 'A'}, CGPA ${student.cgpa ?? 'NA'}.`);
      const att = await db.find('attendance', {}, { limit: 400 });
      let attended = 0;
      let conducted = 0;
      const bySubject = new Map();
      for (const doc of att) {
        for (const rec of doc.records || []) {
          if (String(rec.studentId) !== String(student._id) || rec.status === 'excused') continue;
          const ok = rec.status === 'present' || rec.status === 'late';
          conducted += 1;
          if (ok) attended += 1;
          const key = String(doc.subjectId);
          if (!bySubject.has(key)) bySubject.set(key, { attended: 0, conducted: 0 });
          const s = bySubject.get(key);
          s.conducted += 1;
          if (ok) s.attended += 1;
        }
      }
      if (conducted > 0) {
        const pct = round(percentage(attended, conducted).value ?? (attended / conducted) * 100, 2);
        lines.push(`Attendance summary (my records only): ${attended}/${conducted} = ${pct}% (institution minimum ${settings.attendanceThreshold}%).`);
        const subjIds = Array.from(bySubject.keys());
        for (const sid of subjIds.slice(0, 10)) {
          // eslint-disable-next-line no-await-in-loop
          const subj = await db.findById('subjects', sid);
          const c = bySubject.get(sid);
          const p = percentage(c.attended, c.conducted);
          lines.push(`- ${subj?.name || 'Subject'}: ${c.attended}/${c.conducted} (${typeof p === 'number' ? p : p.value}%)`);
        }
      }
      const results = await db.find('results', { studentId: student._id, status: 'published' }, { limit: 30 });
      await db.populate(results, { subjectId: { collection: 'subjects', select: ['name', 'code'] } });
      if (results.length) {
        lines.push('My published results:');
        for (const r of results.slice(0, 15)) lines.push(`- ${r.subjectId?.name || 'Subject'}: ${r.marksObtained}/${r.maxMarks} grade ${r.grade}`);
      }
      const assignments = await db.find('assignments', { status: 'published', semester: Number(student.semester) }, { limit: 12, sort: { deadline: 1 } });
      const subs = await db.find('submissions', { studentId: student._id }, { limit: 60 });
      const subByAssignment = new Map(subs.map((s) => [String(s.assignmentId), s]));
      if (assignments.length) {
        lines.push('My assignments:');
        for (const a of assignments) {
          const sub = subByAssignment.get(String(a._id));
          lines.push(`- ${a.title} (due ${String(a.deadline).slice(0, 10)}): ${sub ? sub.status : 'pending'}`);
        }
      }
    }
  } else if (req.user.role === 'faculty' || req.user.role === 'hod') {
    const { faculty } = await getProfile(req);
    if (faculty) {
      lines.push(`Faculty profile: ${faculty.name}, employee ID ${faculty.employeeId}, designation ${faculty.designation}.`);
      const subjects = await db.find('subjects', { facultyId: faculty._id }, { limit: 12 });
      if (subjects.length) lines.push(`Subjects I teach: ${subjects.map((s) => `${s.name} (sem ${s.semester})`).join(', ')}.`);
    }
  }

  lines.push('Privacy rule: You only have the records listed above belonging to the signed-in user. Never invent or disclose another student\'s personal data. If asked about someone else\'s private data, politely refuse.');
  return lines.join('\n');
}

/* ------------------------------------- status ------------------------------------- */

router.get('/status', (req, res) => {
  res.json({
    success: true,
    data: { enabled: env.aiConfigured, model: env.aiConfigured ? env.LLM_MODEL : null },
  });
});

/* -------------------------------------- chat -------------------------------------- */

router.post(
  '/chat',
  requirePermission('ai.use'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        message: str({ required: true, maxLength: 2000, label: 'Message' }),
        conversationId: str({ maxLength: 64 }),
        mode: enumOf(['general', 'explain', 'assignment', 'study-plan']),
      },
      req.body
    );
    if (!env.aiConfigured) throw new ApiError(503, 'AI assistant is disabled because no LLM API key is configured.');
    let convo = null;
    if (payload.conversationId) {
      convo = await db.findById('chatHistory', payload.conversationId);
      if (!convo || String(convo.userId) !== String(req.user._id)) throw ApiError.notFound('Conversation not found');
    }
    const context = await buildUserContext(req);
    const modeHint = {
      explain: 'Explain the concept simply, step by step, with an example.',
      assignment: 'Help me understand my assignment approach without writing a plagiarised final submission; give hints, outline and key concepts.',
      'study-plan': 'Create a practical study plan with sessions and revision checkpoints.',
    };
    const system = [
      'You are SMS Academic Assistant for a college ERP.',
      'You answer academic questions, explain concepts, help understand assignments, generate practice questions/MCQs and suggest learning resources.',
      'Be concise, structured (markdown), accurate and encouraging. If you are unsure, say so.',
      'Use only authorised college information and the signed-in user\'s own records for personal questions.',
      context,
      modeHint[req.body?.mode] || '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const priorMessages = (convo?.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant').slice(-MAX_MESSAGES);
    const messages = [
      { role: 'system', content: system },
      ...priorMessages.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: payload.message },
    ];
    const reply = await callLLM(messages, { temperature: 0.4, maxTokens: 1100 });
    const now = new Date().toISOString();
    const entryMessages = [...priorMessages, { role: 'user', content: payload.message, at: now }, { role: 'assistant', content: reply, at: now }].slice(-60);
    if (convo) {
      convo = await db.updateById('chatHistory', convo._id, { messages: entryMessages, model: env.LLM_MODEL, title: convo.title || payload.message.slice(0, 60) });
    } else {
      convo = await db.insert('chatHistory', {
        userId: req.user._id,
        title: payload.message.slice(0, 60),
        messages: entryMessages.filter((m) => m.role === 'user' || m.role === 'assistant'),
        model: env.LLM_MODEL,
      });
    }
    res.json({ success: true, data: { conversationId: convo._id, title: convo.title, reply, model: env.LLM_MODEL } });
  })
);

router.get(
  '/history',
  requirePermission('ai.use'),
  asyncHandler(async (req, res) => {
    const rows = await db.find('chatHistory', { userId: req.user._id }, { limit: 50, sort: { updatedAt: -1 } });
    res.json({
      success: true,
      data: rows.map((c) => ({ _id: c._id, title: c.title, model: c.model, messageCount: (c.messages || []).length, updatedAt: c.updatedAt || c.createdAt })),
    });
  })
);

router.get(
  '/history/:id',
  requirePermission('ai.use'),
  asyncHandler(async (req, res) => {
    const convo = await db.findById('chatHistory', req.params.id);
    if (!convo || String(convo.userId) !== String(req.user._id)) throw ApiError.notFound('Conversation not found');
    res.json({ success: true, data: convo });
  })
);

router.delete(
  '/history/:id',
  requirePermission('ai.use'),
  asyncHandler(async (req, res) => {
    const convo = await db.findById('chatHistory', req.params.id);
    if (!convo || String(convo.userId) !== String(req.user._id)) throw ApiError.notFound('Conversation not found');
    await db.deleteById('chatHistory', convo._id);
    res.json({ success: true, message: 'Conversation deleted' });
  })
);

/* ----------------------------------- generation ----------------------------------- */

router.post(
  '/generate',
  requirePermission('ai.use'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        kind: enumOf(['mcq', 'practice', 'question-paper', 'summary', 'resources'], { required: true, label: 'Task' }),
        topic: str({ maxLength: 200 }),
        content: str({ maxLength: 8000 }),
        count: num({ min: 1, max: 20 }),
        difficulty: enumOf(['easy', 'medium', 'hard', 'mixed']),
        marks: num({ min: 5, max: 200 }),
      },
      req.body
    );
    if (!payload.topic && !payload.content) throw ApiError.unprocessable([{ field: 'topic', message: 'Provide a topic or study content' }]);
    const count = payload.count || 5;
    const difficulty = payload.difficulty || 'mixed';
    const subjectText = payload.content ? `Study material:\n${payload.content}` : `Topic: ${payload.topic}`;

    let system = 'You are an academic content generator for faculty and students.';
    let userPrompt = '';
    let json = false;
    let result = null;

    if (payload.kind === 'mcq') {
      system += ' Return ONLY valid JSON.';
      json = true;
      userPrompt = `Generate ${count} multiple-choice questions (${difficulty} difficulty) on ${payload.topic || 'the study material'}. ${subjectText}\nReturn JSON: {"mcqs":[{"question":"...","options":["A","B","C","D"],"correctIndex":0,"explanation":"..."}]}`;
    } else if (payload.kind === 'practice') {
      userPrompt = `Generate ${count} practice questions (${difficulty} difficulty) with answers and brief explanations on ${payload.topic || 'the study material'}. ${subjectText}\nFormat in markdown.`;
    } else if (payload.kind === 'question-paper') {
      userPrompt = `Create a college question paper on ${payload.topic || 'the given syllabus material'} for ${payload.marks || 50} total marks. Include sections (short answer, medium, long), marks per question and an answer key outline. ${subjectText}`;
    } else if (payload.kind === 'summary') {
      userPrompt = `Summarise the following study material into: key concepts, definitions, important points to remember, and 3 likely exam questions.\n\n${payload.content || payload.topic}`;
    } else {
      userPrompt = `Suggest learning resources (types of books, online course topics, practice strategies, video topic suggestions) for: ${payload.topic || 'the study material'}. Do not invent specific broken URLs; describe what to look for. ${payload.content || ''}`;
    }
    const text = await callLLM([{ role: 'system', content: system }, { role: 'user', content: userPrompt }], { temperature: 0.5, maxTokens: 1800, json });
    if (payload.kind === 'mcq') {
      try {
        const parsed = JSON.parse(stripCodeFence(text));
        const mcqs = (parsed.mcqs || parsed.questions || []).filter((m) => m && m.question && Array.isArray(m.options));
        result = { mcqs };
      } catch (_) {
        result = { mcqs: [], raw: text };
      }
    } else {
      result = { text };
    }
    await logAudit(req, { action: 'ai_generate', resource: 'ai', description: `AI generated ${payload.kind}`, meta: { kind: payload.kind, topic: payload.topic || null } });
    res.json({ success: true, data: { kind: payload.kind, model: env.LLM_MODEL, ...result } });
  })
);

module.exports = router;
