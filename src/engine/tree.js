// Stage 5 decision model: a deterministic, data-driven question tree (admin-editable JSON, no deploy).
//
// Design rules that make contradictions impossible by construction:
//  1. The visible path is RECOMPUTED FROM SCRATCH from stored answers on every call (pure function, no stored cursor).
//  2. Answers can `sets` / `blocks` tags. Any question or content item carrying a blocked tag is never shown,
//     regardless of its show_if. (Belt and braces: even a sloppy tree edit can't show exam questions to a non-exam student.)
//  3. A question is visible only if every question its show_if references has already been answered (and is itself visible).
//  4. When an earlier answer changes, answers that are no longer visible are pruned, so no stale answer survives.
// An LLM is deliberately NOT in this loop (see PLAN.md): it may classify free text into tags offline, never gate flow.

export const DEFAULT_TREE = {
  version: 1,
  questions: [
    { id: 'grade', order: 10, type: 'single', text: 'Which grade are you in?',
      options: ['8', '9', '10', '11', '12'].map((v) => ({ value: v, label: `Grade ${v}` })) },
    { id: 'exam_prep', order: 20, type: 'single', text: 'Are you preparing for a competitive exam (JEE, NEET, Olympiads...)?',
      options: [{ value: 'yes', label: 'Yes', sets: ['exam'] }, { value: 'no', label: 'No', blocks: ['exam'] }] },
    { id: 'exam_which', order: 30, type: 'single', tags: ['exam'], show_if: { q: 'exam_prep', eq: 'yes' },
      text: 'Which exam are you targeting?',
      options: ['JEE', 'NEET', 'CUET', 'Olympiads', 'Other'].map((v) => ({ value: v, label: v })) },
    { id: 'exam_hours', order: 40, type: 'single', tags: ['exam'], show_if: { q: 'exam_prep', eq: 'yes' },
      text: 'How many hours a day do you spend on exam prep?',
      options: [{ value: 'lt1', label: 'Under 1 hour' }, { value: '1_2', label: '1-2 hours' }, { value: '2_4', label: '2-4 hours' }, { value: '4p', label: '4+ hours' }] },
    { id: 'interests', order: 50, type: 'multi', text: 'What excites you most? (pick any)',
      options: [{ value: 'business', label: 'Starting a business', sets: ['business'] }, { value: 'tech', label: 'Technology' },
        { value: 'design', label: 'Design & creativity' }, { value: 'sports', label: 'Sports & fitness' }, { value: 'impact', label: 'Social impact' }] },
    { id: 'business_idea', order: 60, type: 'single', tags: ['business'], show_if: { q: 'interests', includes: 'business' },
      text: 'Do you already have a business idea?',
      options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'Not yet' }] },
    { id: 'business_pitch', order: 70, type: 'text', tags: ['business'],
      show_if: { all: [{ q: 'interests', includes: 'business' }, { q: 'business_idea', eq: 'yes' }] },
      text: 'Describe your idea in one sentence.' },
    { id: 'study_hours', order: 80, type: 'single', text: 'How many hours do you study on a normal school day?',
      options: [{ value: 'lt1', label: 'Under 1 hour' }, { value: '1_2', label: '1-2 hours' }, { value: '2p', label: '2+ hours' }] },
    { id: 'mentor_goal', order: 90, type: 'single', text: 'What do you want most from your mentor?',
      options: [{ value: 'accountability', label: 'Keeping me accountable' }, { value: 'career', label: 'Career guidance' }, { value: 'skills', label: 'Learning new skills' }] },
  ],
  content: [
    { id: 'welcome', title: 'Welcome to Alcovia', body: 'Log your study, track your health, meet your mentor 1:1 and launch a real business.' },
    { id: 'exam_plan', tags: ['exam'], show_if: { q: 'exam_prep', eq: 'yes' }, title: 'Your exam-prep planner',
      body: 'We will build a weekly plan around your exam and track your daily practice hours.' },
    { id: 'beyond_syllabus', show_if: { q: 'exam_prep', eq: 'no' }, title: 'Build skills beyond the syllabus',
      body: 'No exam pressure: your plan focuses on projects, communication and real-world skills.' },
    { id: 'biz_kickoff', tags: ['business'], show_if: { q: 'interests', includes: 'business' }, title: 'Launch your first business',
      body: 'You will be matched with a founder mentor and a 12-week business sprint.' },
    { id: 'habit_boost', show_if: { q: 'study_hours', eq: 'lt1' }, title: 'Small-habits start',
      body: 'Start with a 25-minute daily focus block; we will grow it together.' },
  ],
};

// ---------------------------------------------------------------- conditions
export function refs(c, out = new Set()) {
  if (!c) return out;
  if (c.all) c.all.forEach((x) => refs(x, out));
  else if (c.any) c.any.forEach((x) => refs(x, out));
  else if (c.not) refs(c.not, out);
  else if (c.q) out.add(c.q);
  return out;
}
const has = (a, v) => (Array.isArray(a) ? a.includes(v) : a === v);
export function evalCond(c, A) {
  if (!c) return true;
  if (c.all) return c.all.every((x) => evalCond(x, A));
  if (c.any) return c.any.some((x) => evalCond(x, A));
  if (c.not) return !evalCond(c.not, A);
  const a = A[c.q];
  if (a === undefined) return false;
  if ('eq' in c) return has(a, c.eq);
  if ('neq' in c) return !has(a, c.neq);
  if ('in' in c) return c.in.some((v) => has(a, v));
  if ('includes' in c) return has(a, c.includes);
  return false;
}
const ready = (c, A) => [...refs(c)].every((id) => id in A);
const condOk = (c, A) => !c || (ready(c, A) && evalCond(c, A));

// ---------------------------------------------------------------- resolver
function answerValid(q, v) {
  if (q.type === 'text') return typeof v === 'string' && v.trim().length > 0 && v.length <= 500;
  const vals = (q.options || []).map((o) => o.value);
  if (q.type === 'multi') return Array.isArray(v) && v.length > 0 && v.every((x) => vals.includes(x));
  return typeof v === 'string' && vals.includes(v);
}
function optionEffects(q, v) {
  const sel = q.type === 'multi' ? v : q.type === 'single' ? [v] : [];
  const sets = [], blocks = [];
  for (const o of q.options || []) if (sel.includes(o.value)) { sets.push(...(o.sets || [])); blocks.push(...(o.blocks || [])); }
  return { sets, blocks };
}

/** @returns {{valid, prune, next, done, blocked, sets, content, answered, path}} */
export function resolve(tree, raw) {
  const qs = [...tree.questions].sort((a, b) => a.order - b.order);
  const valid = {}, blocked = new Set(), sets = new Set(), path = [];
  let next = null;
  for (const q of qs) {
    if ((q.tags || []).some((t) => blocked.has(t))) continue;          // rule 2
    if (!condOk(q.show_if, valid)) continue;                            // rule 3
    const v = raw[q.id];
    if (v !== undefined && answerValid(q, v)) {
      valid[q.id] = v; path.push(q.id);
      const e = optionEffects(q, v);
      e.blocks.forEach((t) => blocked.add(t)); e.sets.forEach((t) => sets.add(t));
    } else if (!next) next = q;
  }
  const done = !next;
  const content = (tree.content || []).filter((c) =>
    !(c.tags || []).some((t) => blocked.has(t)) && condOk(c.show_if, valid) && (!c.when_complete || done));
  const prune = Object.keys(raw).filter((id) => !(id in valid) && !(next && next.id === id));
  return { valid, prune, next, done, blocked: [...blocked], sets: [...sets], content, answered: path.length, path };
}

export const publicQuestion = (q) => q && { id: q.id, type: q.type, text: q.text, options: (q.options || []).map(({ value, label }) => ({ value, label })) };

// ---------------------------------------------------------------- validation + static analysis (admin "Save")
export function validateTree(tree) {
  const errors = [], warnings = [];
  if (!tree || !Array.isArray(tree.questions) || !tree.questions.length) return { ok: false, errors: ['questions[] is required'], warnings, stats: {} };
  const ids = new Set();
  for (const q of tree.questions) {
    if (!q.id || typeof q.id !== 'string') { errors.push('every question needs a string id'); continue; }
    if (ids.has(q.id)) errors.push(`duplicate question id "${q.id}"`);
    ids.add(q.id);
    if (typeof q.order !== 'number') errors.push(`${q.id}: order must be a number`);
    if (!['single', 'multi', 'text'].includes(q.type)) errors.push(`${q.id}: type must be single|multi|text`);
    if (q.type !== 'text' && (!Array.isArray(q.options) || q.options.length < 1)) errors.push(`${q.id}: needs options`);
    if (!q.text) errors.push(`${q.id}: needs text`);
    const vs = (q.options || []).map((o) => o.value);
    if (new Set(vs).size !== vs.length) errors.push(`${q.id}: duplicate option values`);
  }
  const byId = Object.fromEntries(tree.questions.map((q) => [q.id, q]));
  for (const q of tree.questions) {
    for (const r of refs(q.show_if)) {
      if (!byId[r]) errors.push(`${q.id}: show_if references unknown question "${r}"`);
      else if (byId[r].order >= q.order) errors.push(`${q.id}: show_if references "${r}" which comes later (order ${byId[r].order} >= ${q.order})`);
    }
    for (const o of q.options || []) for (const tag of o.blocks || [])
      for (const other of tree.questions)
        if ((other.tags || []).includes(tag) && other.order <= q.order)
          errors.push(`${q.id}: option "${o.value}" blocks tag "${tag}" but question "${other.id}" (order ${other.order}) is asked before/at the same time, so the block could not protect it`);
  }
  for (const c of tree.content || []) for (const r of refs(c.show_if)) if (!byId[r]) errors.push(`content ${c.id}: show_if references unknown question "${r}"`);
  if (errors.length) return { ok: false, errors, warnings, stats: {} };

  // Static analysis: walk every reachable answer path (bounded) and check invariants.
  const asked = new Set(); let paths = 0, maxDepth = 0, truncated = false;
  const LIMIT = 20000;
  const walk = (answers, depth) => {
    if (paths >= LIMIT) { truncated = true; return; }
    const r = resolve(tree, answers);
    for (const id of r.path) asked.add(id);
    if (r.done) {
      paths++; maxDepth = Math.max(maxDepth, r.answered);
      for (const id of r.path) if ((byId[id].tags || []).some((t) => r.blocked.includes(t))) errors.push(`INVARIANT: "${id}" shown although its tag is blocked`);
      for (const c of r.content) if ((c.tags || []).some((t) => r.blocked.includes(t))) errors.push(`INVARIANT: content "${c.id}" shown although its tag is blocked`);
      return;
    }
    asked.add(r.next.id);
    let choices;
    if (r.next.type === 'text') choices = ['x'];
    else if (r.next.type === 'multi') { const vs = r.next.options.map((o) => o.value); choices = [...vs.map((v) => [v]), vs]; }
    else choices = r.next.options.map((o) => o.value);
    for (const c of choices) walk({ ...r.valid, [r.next.id]: c }, depth + 1);
  };
  walk({}, 0);
  const unreachable = tree.questions.filter((q) => !asked.has(q.id)).map((q) => q.id);
  for (const u of unreachable) warnings.push(`question "${u}" is unreachable (no answer path shows it)`);
  return { ok: errors.length === 0, errors, warnings, stats: { questions: tree.questions.length, pathsExplored: paths, truncated, longestPath: maxDepth, unreachable } };
}
