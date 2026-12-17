// Helpers behind the admin "Guided demo" panel and the dashboard. They call the SAME business functions the real
// endpoints use (completeForm, appLogin, submitAnswer...), so the demo exercises the real code paths, not fakes.
import { q, tx } from '../db.js';
import { resetClock, now } from '../clock.js';
import { seed } from '../seed.js';
import * as P from './pipeline.js';
import { resolve } from './tree.js';
import { stageOf, stageEnteredAt } from './stages.js';
import { hashToken } from './notify.js';

export function resetAll() {
  if (process.env.ALLOW_RESET === '0') throw Object.assign(new Error('reset disabled'), { status: 403 });
  tx(() => {
    for (const t of ['students', 'trigger_events', 'tokens', 'notifications', 'attempts', 'provider_log', 'student_events', 'answers', 'app_sessions', 'study_logs', 'sessions', 'system_log'])
      q.run(`DELETE FROM ${t}`);
  });
  resetClock();
  seed();
}

const latestToken = (studentId, kind) => {
  const rows = q.all("SELECT body FROM notifications WHERE student_id=? AND body LIKE ? ORDER BY id DESC", studentId, kind === 'form' ? '%/f/%' : '%/d/%');
  for (const r of rows) {
    const m = r.body.match(kind === 'form' ? /\/f\/([\w-]+)/ : /\/d\/([\w-]+)/);
    if (m && P.lookupToken(m[1], kind)) return m[1];
  }
  return null;
};

/** Pretend to be the parent: open the emailed link and submit the form. */
export function parentSubmitsForm(studentId) {
  const s = P.getStudent(studentId);
  const token = latestToken(studentId, 'form');
  if (!token) return { ok: false, error: 'no valid form link (already submitted or expired)' };
  const studentPhone = s.student_phone ? null : '97' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
  const r = P.completeForm(token, { parentName: s.parent_name, grade: '10', studentPhone, language: 'English', contactTime: 'Evening', consent: true });
  return { ...r, studentPhone: P.getStudent(studentId).student_phone };
}

/** Pretend to be the student: open the installed app (OTP request) and log in. */
export function studentLogsIn(studentId) {
  const s = P.getStudent(studentId);
  const phone = s.student_phone || s.parent_phone;
  const a = P.appOtpRequest(phone);
  if (!a.ok) return a;
  const l = P.appLogin(phone, '123456');
  return { ok: l.ok, phone };
}

/** Answer the whole question tree like a student would. examPrep: 'yes' | 'no'. */
export function studentAnswersAll(studentId, examPrep = 'no') {
  const picked = [];
  for (let i = 0; i < 30; i++) {
    const st = P.onboardingState(studentId);
    if (st.done || !st.question) break;
    const raw = P.getTree().questions.find((x) => x.id === st.question.id);
    let v;
    if (raw.id === 'exam_prep') v = examPrep;
    else if (raw.id === 'interests') v = ['business', 'design'];
    else if (raw.id === 'business_idea') v = 'yes';
    else if (raw.type === 'text') v = 'Eco-friendly notebooks from recycled paper';
    else if (raw.type === 'multi') v = [raw.options[0].value];
    else v = raw.options[raw.id === 'grade' ? 2 : 0].value;
    const r = P.submitAnswer(studentId, raw.id, v);
    picked.push({ q: raw.text, a: v });
    if (!r.ok) return { ok: false, error: r.error, picked };
  }
  const st = P.onboardingState(studentId);
  return { ok: st.done, picked, contentShown: st.content.map((c) => c.title), blockedTags: st.blocked };
}

const LABEL = {
  triggered: (d) => `Entered pipeline via ${d.source}`,
  trigger_attached: () => 'Second trigger attached to existing student (no restart)',
  notification_queued: (d) => `Queued ${d.kind} for ${d.role}${d.heldForQuietHours ? ' (held for quiet hours)' : ''}`,
  notification_cancelled: (d) => `Cancelled #${d.id}: ${d.reason}`,
  channel_fallback: (d) => `Fallback ${d.from} → ${d.to} (${d.why})`,
  send_retry_scheduled: (d) => `Retry #${d.attemptNo} on ${d.channel} in ${d.inMin} min`,
  notification_dead: (d) => `All channels failed for ${d.kind}: ${d.error}`,
  reminder_scheduled: (d) => `Reminder ${d.n} scheduled`,
  escalated: (d) => `Escalated to ${d.to} after ${d.reminders} reminders`,
  followups_exhausted: () => 'Automation stopped: needs a human',
  form_completed: () => 'Parent completed onboarding form',
  apk_link_clicked: () => 'App download link clicked',
  app_installed: () => 'App opened for the first time (installed)',
  first_login: () => 'Student logged in for the first time',
  answers_pruned: (d) => `Answers pruned after change: ${d.pruned.join(', ')}`,
  onboarding_completed: () => 'Student finished in-app onboarding',
  study_log_submitted: () => 'Study log submitted',
  session_scheduled: (d) => `Session scheduled: ${d.title}`,
  session_missed: (d) => `Missed session: ${d.title}`,
  session_attended: () => 'Attended session',
  inactivity_escalated: () => 'Inactivity escalated to CRO',
  automation_paused: () => 'Automation paused by admin',
  automation_resumed: () => 'Automation resumed by admin',
  manual_resend: (d) => `Admin resent current step (${d.queued} messages)`,
  contact_updated: () => 'Contact details updated',
};
const ICON = { triggered: '🚀', form_completed: '📝', app_installed: '📲', first_login: '🔑', onboarding_completed: '🎉', escalated: '🚨', notification_dead: '❌', channel_fallback: '🔀', send_retry_scheduled: '🔁', session_missed: '⏰', notification_cancelled: '🛑', followups_exhausted: '🧍' };

export function dashboard() {
  const t = now();
  const students = q.all('SELECT * FROM students ORDER BY id DESC');
  const stages = ['AWAITING_PARENT_FORM', 'AWAITING_APP_INSTALL', 'AWAITING_FIRST_LOGIN', 'ONBOARDING_QUESTIONS', 'ACTIVE'];
  const board = Object.fromEntries(stages.map((s) => [s, []]));
  for (const s of students) {
    const st = stageOf(s);
    board[st].push({ id: s.id, name: s.name, stuckMs: t - stageEnteredAt(s), reminders: s.fu_count, paused: !!s.paused, escalated: !!s.escalated_at, exhausted: !!s.fu_exhausted_at, source: s.trigger_source });
  }
  const feed = q.all(`SELECT e.at, e.type, e.detail, e.student_id, s.name FROM student_events e JOIN students s ON s.id=e.student_id
                      WHERE e.type != 'notification_queued' OR json_extract(e.detail,'$.heldForQuietHours')=1 ORDER BY e.id DESC LIMIT 40`)
    .map((e) => { const d = e.detail ? JSON.parse(e.detail) : {}; return { at: e.at, studentId: e.student_id, student: e.name, icon: ICON[e.type] || '•', text: (LABEL[e.type] || (() => e.type))(d) }; });
  const upcoming = q.all(`SELECT n.id, n.kind, n.role, n.send_at, n.created_at, s.name FROM notifications n JOIN students s ON s.id=n.student_id
                          WHERE n.status='queued' AND n.send_at > ? ORDER BY n.send_at LIMIT 10`, t)
    .map((n) => ({ ...n, held: n.send_at - t > 0 }));
  const count = (sql, ...p) => q.get(sql, ...p).c;
  const dayAgo = t - 86400000;
  return {
    kpis: {
      total: students.length, active: students.filter((s) => s.onboarding_completed_at).length,
      needsAttention: count("SELECT COUNT(*) c FROM notifications WHERE status='dead' AND resolved_at IS NULL") + students.filter((s) => s.escalated_at || s.fu_exhausted_at).length,
      delivered24h: count("SELECT COUNT(*) c FROM notifications WHERE status='delivered' AND delivered_at>=?", dayAgo),
      queued: count("SELECT COUNT(*) c FROM notifications WHERE status='queued'"), 
      heldQuiet: count("SELECT COUNT(*) c FROM notifications WHERE status='queued' AND send_at>?", t),
      duplicates: count('SELECT COUNT(*) c FROM (SELECT dedupe_key FROM notifications GROUP BY dedupe_key HAVING COUNT(*)>1)'),
      triggersIgnored: count("SELECT COUNT(*) c FROM trigger_events WHERE student_id IS NULL"),
    },
    board, feed, upcoming,
  };
}
