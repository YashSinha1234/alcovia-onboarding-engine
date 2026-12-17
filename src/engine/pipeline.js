// Business actions. Each mutating function is ONE transaction that records the fact, queues every consequence
// (notifications, follow-up timers) and writes an audit event. A crash can therefore never leave a half-done step:
// either the student has advanced AND their messages are queued, or nothing happened.
import { q, tx } from '../db.js';
import { now, HOUR, nextAllowed, istDay } from '../clock.js';
import { getConfig, getSetting } from '../config.js';
import { stageOf } from './stages.js';
import { enqueue, mintToken, revokeTokens, hashToken, logEvent, baseUrl, croOf } from './notify.js';
import { DEFAULT_TREE, resolve, publicQuestion } from './tree.js';
import crypto from 'node:crypto';

export const normPhone = (p) => {
  if (!p) return null;
  let d = String(p).replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d ? '+' + d : null;
};
const normEmail = (e) => (e ? String(e).trim().toLowerCase() : null);
const studentKey = (phone, name) => `${phone}|${String(name).trim().toLowerCase().replace(/\s+/g, ' ')}`;

export const getStudent = (id) => q.get('SELECT * FROM students WHERE id=?', id);
export const getTree = () => getSetting('question_tree', DEFAULT_TREE);

function assignCro() {
  // least-loaded non-lead CRO (simple, fair, explainable)
  return q.get(`SELECT c.id FROM cros c WHERE c.is_lead=0
                ORDER BY (SELECT COUNT(*) FROM students s WHERE s.cro_id=c.id AND s.onboarding_completed_at IS NULL), c.id LIMIT 1`)?.id
    ?? q.get('SELECT id FROM cros ORDER BY id LIMIT 1')?.id;
}

/** (Re)arm the follow-up timer for whatever stage the student is currently waiting in. */
export function resetFollowup(id) {
  const s = getStudent(id);
  const cfg = getConfig();
  const stage = stageOf(s);
  if (cfg.stageFollowups[stage]) {
    q.run('UPDATE students SET fu_stage=?, fu_count=0, fu_next_at=?, escalated_at=NULL, fu_exhausted_at=NULL WHERE id=?',
      stage, now() + cfg.followup.intervalHours * HOUR, id);
  } else {
    q.run('UPDATE students SET fu_stage=NULL, fu_count=0, fu_next_at=NULL WHERE id=?', id);
  }
}

// ================================================================= Stage 1: trigger
/**
 * Single entry for BOTH paths (payment webhook, admin trial). `eventKey` makes the trigger idempotent:
 *   payment -> "payment:<razorpay payment id>"  (payment.captured AND order.paid share it)
 *   trial   -> "trial:<student_key>"            (double click = same key)
 */
export function startStudent({ source, eventKey, name, parentName, parentPhone, parentEmail, studentPhone, payload }) {
  const pp = normPhone(parentPhone);
  if (!name?.trim() || !pp || pp.length < 12) throw Object.assign(new Error('student name and a valid parent phone are required'), { status: 400 });
  const key = studentKey(pp, name);
  const cfg = getConfig();
  return tx(() => {
    const t = now();
    const ev = q.run('INSERT OR IGNORE INTO trigger_events(key,source,payload,received_at) VALUES(?,?,?,?)', eventKey || `${source}:${key}`, source, JSON.stringify(payload || {}), t);
    if (ev.changes === 0) {
      const prior = q.get('SELECT student_id FROM trigger_events WHERE key=?', eventKey || `${source}:${key}`);
      return { status: 'duplicate_ignored', studentId: prior?.student_id ?? null };
    }
    const existing = q.get('SELECT * FROM students WHERE student_key=?', key);
    if (existing) { // e.g. trial student later pays: attach, do NOT restart onboarding
      q.run('UPDATE trigger_events SET student_id=? WHERE key=?', existing.id, eventKey || `${source}:${key}`);
      if (source === 'payment' && !existing.paid_at) q.run('UPDATE students SET paid_at=? WHERE id=?', t, existing.id);
      logEvent(existing.id, 'trigger_attached', { source, note: 'student already in pipeline; onboarding not restarted' });
      return { status: 'attached_to_existing', studentId: existing.id };
    }
    const croId = assignCro();
    const r = q.run(`INSERT INTO students(student_key,name,parent_name,parent_phone,parent_email,student_phone,cro_id,trigger_source,created_at,paid_at)
                     VALUES(?,?,?,?,?,?,?,?,?,?)`,
      key, name.trim(), parentName?.trim() || null, pp, normEmail(parentEmail), normPhone(studentPhone), croId, source, t, source === 'payment' ? t : null);
    const id = Number(r.lastInsertRowid);
    q.run('UPDATE trigger_events SET student_id=? WHERE key=?', id, eventKey || `${source}:${key}`);
    logEvent(id, 'triggered', { source, eventKey });
    const s = getStudent(id);
    const token = mintToken(id, 'form', cfg.tokens.ttlHours);
    const link = `${baseUrl()}/f/${token}`;
    const stage = 'AWAITING_PARENT_FORM';
    enqueue({ student: s, role: 'parent', kind: 'parent_link', dedupeKey: `link:${id}:phone`, vars: { link }, guardStage: stage, initial: true });
    enqueue({ student: s, role: 'parent_email', kind: 'parent_link', dedupeKey: `link:${id}:email`, vars: { link }, guardStage: stage, initial: true });
    enqueue({ student: s, role: 'cro', kind: 'cro_new_student', dedupeKey: `crotrig:${id}`, initial: true });
    resetFollowup(id);
    return { status: 'started', studentId: id };
  });
}

// ================================================================= Stage 2/3 helper: token lookup
export function lookupToken(token, kind) {
  if (!token || token.length < 20) return null;
  const row = q.get('SELECT * FROM tokens WHERE hash=?', hashToken(token));
  if (!row || row.kind !== kind || row.revoked_at || row.expires_at < now()) return null;
  return row;
}

// ================================================================= Stage 4: form completed -> app link
export function completeForm(token, data) {
  return tx(() => {
    const row = lookupToken(token, 'form');
    if (!row) return { ok: false, error: 'invalid_or_expired' };
    const s = getStudent(row.student_id);
    if (s.form_completed_at) return { ok: true, already: true };
    if (!data.consent) return { ok: false, error: 'consent_required' };
    const t = now();
    const sp = normPhone(data.studentPhone);
    q.run('UPDATE students SET form_completed_at=?, form_data=?, student_phone=COALESCE(?,student_phone), parent_name=COALESCE(?,parent_name) WHERE id=?',
      t, JSON.stringify({ grade: data.grade, language: data.language, contactTime: data.contactTime }), sp, data.parentName?.trim() || null, s.id);
    revokeTokens(s.id, 'form');
    logEvent(s.id, 'form_completed', { studentPhoneGiven: !!sp });
    const fresh = getStudent(s.id);
    const cfg = getConfig();
    const dl = mintToken(s.id, 'download', cfg.tokens.ttlHours * 4);
    const apk = `${baseUrl()}/d/${dl}`;
    const stage = 'AWAITING_APP_INSTALL';
    enqueue({ student: fresh, role: 'parent', kind: 'app_link_parent', dedupeKey: `app:${s.id}:parent`, vars: { apk }, guardStage: stage, initial: true });
    enqueue({ student: fresh, role: 'parent_email', kind: 'app_link_parent', dedupeKey: `app:${s.id}:parent_email`, vars: { apk }, guardStage: stage, initial: true });
    enqueue({ student: fresh, role: 'student', kind: 'app_link_student', dedupeKey: `app:${s.id}:student`, vars: { apk }, guardStage: stage, initial: true });
    enqueue({ student: fresh, role: 'cro', kind: 'cro_form_done', dedupeKey: `croform:${s.id}`, initial: true });
    resetFollowup(s.id);
    return { ok: true };
  });
}

/** Tokenized download link: records the click (a weak "intent" signal) and redirects to the APK. */
export function downloadRedirect(token) {
  const row = lookupToken(token, 'download');
  if (!row) return null;
  const s = getStudent(row.student_id);
  if (!s.apk_clicked_at) { q.run('UPDATE students SET apk_clicked_at=? WHERE id=?', now(), s.id); logEvent(s.id, 'apk_link_clicked'); }
  return getConfig().app.apkUrl;
}

// ================================================================= "installed" / "first login" detection
// A sideloaded APK can't be observed by the server before it runs. So:
//   app_installed_at = first time the installed app calls us (OTP request from a known phone number)
//   first_login_at   = first successful login
// Both are facts reported by the app itself, so there is no polling and no guessing.
function findByPhone(phone) {
  const p = normPhone(phone);
  return q.get('SELECT * FROM students WHERE student_phone=? AND form_completed_at IS NOT NULL ORDER BY id LIMIT 1', p)
    || q.get('SELECT * FROM students WHERE parent_phone=? AND student_phone IS NULL AND form_completed_at IS NOT NULL ORDER BY id LIMIT 1', p);
}
export function appOtpRequest(phone) {
  return tx(() => {
    const s = findByPhone(phone);
    if (!s) return { ok: false, error: 'unknown_number' };
    if (!s.app_installed_at) {
      q.run('UPDATE students SET app_installed_at=?, last_active_at=? WHERE id=?', now(), now(), s.id);
      logEvent(s.id, 'app_installed', { signal: 'first_otp_request' });
      resetFollowup(s.id);
    }
    return { ok: true };
  });
}
export function appLogin(phone, otp) {
  return tx(() => {
    const s = findByPhone(phone);
    if (!s || otp !== getConfig().app.demoOtp) return { ok: false, error: 'invalid_credentials' };
    const t = now();
    if (!s.first_login_at) {
      q.run('UPDATE students SET first_login_at=?, app_installed_at=COALESCE(app_installed_at,?), last_active_at=? WHERE id=?', t, t, t, s.id);
      logEvent(s.id, 'first_login');
      resetFollowup(s.id);
    } else q.run('UPDATE students SET last_active_at=? WHERE id=?', t, s.id);
    const token = crypto.randomBytes(24).toString('base64url');
    q.run('INSERT INTO app_sessions(token,student_id,created_at) VALUES(?,?,?)', token, s.id, t);
    return { ok: true, token, student: { name: s.name } };
  });
}
export const sessionStudent = (token) => {
  const r = token && q.get('SELECT student_id FROM app_sessions WHERE token=?', token);
  return r ? getStudent(r.student_id) : null;
};

// ================================================================= Stage 5: adaptive onboarding
export function getAnswers(studentId) {
  const raw = {};
  for (const r of q.all('SELECT question_id,value FROM answers WHERE student_id=?', studentId)) raw[r.question_id] = JSON.parse(r.value);
  return raw;
}
export function onboardingState(studentId) {
  const r = resolve(getTree(), getAnswers(studentId));
  return { done: r.done, question: publicQuestion(r.next), content: r.content, answers: r.valid, answered: r.answered, blocked: r.blocked };
}
export function submitAnswer(studentId, questionId, value) {
  return tx(() => {
    const s = getStudent(studentId);
    if (s.onboarding_completed_at) return { ok: false, error: 'already_completed' };
    const tree = getTree();
    const raw = getAnswers(studentId);
    const before = resolve(tree, raw);
    // Only a currently-visible question may be answered (the next one, or an earlier visible one being edited).
    const target = tree.questions.find((x) => x.id === questionId);
    if (!target || !(questionId in before.valid || before.next?.id === questionId)) return { ok: false, error: 'question_not_available' };
    q.run('INSERT INTO answers(student_id,question_id,value,answered_at) VALUES(?,?,?,?) ON CONFLICT(student_id,question_id) DO UPDATE SET value=excluded.value, answered_at=excluded.answered_at',
      studentId, questionId, JSON.stringify(value), now());
    raw[questionId] = value;
    const after = resolve(tree, raw);
    if (!(questionId in after.valid)) { // invalid value for this question
      q.run('DELETE FROM answers WHERE student_id=? AND question_id=?', studentId, questionId);
      return { ok: false, error: 'invalid_answer' };
    }
    for (const id of after.prune) { q.run('DELETE FROM answers WHERE student_id=? AND question_id=?', studentId, id); }
    if (after.prune.length) logEvent(studentId, 'answers_pruned', { because: questionId, pruned: after.prune });
    q.run('UPDATE students SET last_active_at=? WHERE id=?', now(), studentId);
    if (after.done) {
      q.run('UPDATE students SET onboarding_completed_at=? WHERE id=?', now(), studentId);
      logEvent(studentId, 'onboarding_completed', { path: after.path, tags: after.sets });
      resetFollowup(studentId);
      enqueue({ student: getStudent(studentId), role: 'cro', kind: 'onboarding_done_cro', dedupeKey: `crodone:${studentId}`, initial: true });
    }
    return { ok: true, pruned: after.prune };
  });
}

// ================================================================= Stage 6 inputs
export function recordStudyLog(studentId, day = istDay(now())) {
  q.run('INSERT OR IGNORE INTO study_logs(student_id,day,created_at) VALUES(?,?,?)', studentId, day, now());
  q.run('UPDATE students SET last_active_at=? WHERE id=?', now(), studentId);
  logEvent(studentId, 'study_log_submitted', { day });
}
export function addSession(studentId, title, scheduledAt) {
  const r = q.run('INSERT INTO sessions(student_id,title,scheduled_at) VALUES(?,?,?)', studentId, title, scheduledAt);
  logEvent(studentId, 'session_scheduled', { title, scheduledAt });
  return Number(r.lastInsertRowid);
}
export function joinSession(sessionId) {
  const r = q.run("UPDATE sessions SET status='attended' WHERE id=? AND status='scheduled'", sessionId);
  const s = q.get('SELECT * FROM sessions WHERE id=?', sessionId);
  if (r.changes && s) { q.run('UPDATE students SET last_active_at=? WHERE id=?', now(), s.student_id); logEvent(s.student_id, 'session_attended', { sessionId }); }
  return Number(r.changes) === 1;
}

// ================================================================= admin overrides
export function setPaused(id, paused, actor = 'admin') {
  tx(() => {
    q.run('UPDATE students SET paused=?, paused_at=? WHERE id=?', paused ? 1 : 0, paused ? now() : null, id);
    if (!paused) { // resume: restart the timer from now rather than firing a burst of overdue reminders
      const s = getStudent(id);
      if (s.fu_stage && !s.fu_exhausted_at) q.run('UPDATE students SET fu_next_at=? WHERE id=?', now() + getConfig().followup.intervalHours * HOUR, id);
    }
    logEvent(id, paused ? 'automation_paused' : 'automation_resumed', { actor });
  });
}

/** Manual override: re-send the current step's message(s) now. Not the normal path; fully audited. */
export function resendStep(id, { force = false, actor = 'admin' } = {}) {
  return tx(() => {
    const s = getStudent(id);
    const stage = stageOf(s);
    const cfg = getConfig();
    const tag = `${now()}:${crypto.randomBytes(3).toString('hex')}`;
    const mk = (role, kind, vars) => enqueue({ student: s, role, kind, dedupeKey: `manual:${id}:${role}:${kind}:${tag}`, vars, guardStage: stage, manual: true, force });
    let n = 0;
    if (stage === 'AWAITING_PARENT_FORM') {
      revokeTokens(id, 'form');
      const link = `${baseUrl()}/f/${mintToken(id, 'form', cfg.tokens.ttlHours)}`;
      n += [mk('parent', 'parent_link', { link }), mk('parent_email', 'parent_link', { link })].filter(Boolean).length;
    } else if (['AWAITING_APP_INSTALL', 'AWAITING_FIRST_LOGIN', 'ONBOARDING_QUESTIONS'].includes(stage)) {
      const apk = `${baseUrl()}/d/${mintToken(id, 'download', cfg.tokens.ttlHours * 4)}`;
      n += [mk('parent', 'app_link_parent', { apk }), mk('student', 'app_link_student', { apk })].filter(Boolean).length;
    } else return { queued: 0, note: 'student is ACTIVE; nothing to resend' };
    logEvent(id, 'manual_resend', { actor, stage, force, queued: n });
    return { queued: n };
  });
}

export function updateContact(id, { parentPhone, parentEmail, studentPhone, parentName }) {
  tx(() => {
    const s = getStudent(id);
    q.run('UPDATE students SET parent_phone=?, parent_email=?, student_phone=?, parent_name=? WHERE id=?',
      parentPhone ? normPhone(parentPhone) : s.parent_phone, parentEmail !== undefined ? normEmail(parentEmail) : s.parent_email,
      studentPhone !== undefined ? normPhone(studentPhone) : s.student_phone, parentName ?? s.parent_name, id);
    logEvent(id, 'contact_updated', { parentPhone, parentEmail, studentPhone });
  });
}

export { nextAllowed, croOf };
