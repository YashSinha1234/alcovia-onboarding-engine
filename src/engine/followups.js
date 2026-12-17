// Stage 3/4 follow-ups: reminders every N hours (config), escalation after M reminders (config).
// Restart-safe because the timer is a column (fu_next_at) and every reminder has a UNIQUE dedupe key.
import { q, tx } from '../db.js';
import { now, HOUR, nextAllowed } from '../clock.js';
import { getConfig } from '../config.js';
import { stageOf, stageEnteredAt, humanDuration } from './stages.js';
import { enqueue, mintToken, baseUrl, logEvent, croOf } from './notify.js';
import { resetFollowup } from './pipeline.js';

const KIND = {
  AWAITING_PARENT_FORM: { parent: 'reminder_form_parent', cro: 'reminder_form_cro' },
  AWAITING_APP_INSTALL: { parent: 'reminder_app_parent', student: 'reminder_app_student', cro: 'reminder_app_cro' },
  AWAITING_FIRST_LOGIN: { parent: 'reminder_app_parent', student: 'reminder_app_student', cro: 'reminder_app_cro' },
  ONBOARDING_QUESTIONS: { student: 'reminder_questions_student' },
};

function deliveryContext(studentId, since) {
  const rows = q.all('SELECT status, COUNT(*) c FROM notifications WHERE student_id=? AND created_at>=? GROUP BY status', studentId, since);
  return rows.map((r) => `${r.c} ${r.status}`).join(', ') || 'none';
}

function remind(s, stage, n, phase2, due) {
  const cfg = getConfig();
  const roles = cfg.stageFollowups[stage].recipients.filter((r) => !(phase2 && r === 'cro'));
  const vars = { n };
  if (roles.includes('parent')) {
    if (stage === 'AWAITING_PARENT_FORM') vars.link = `${baseUrl()}/f/${mintToken(s.id, 'form', cfg.tokens.ttlHours)}`;
    else vars.apk = `${baseUrl()}/d/${mintToken(s.id, 'download', cfg.tokens.ttlHours * 4)}`;
  }
  if (roles.includes('student') && stage !== 'AWAITING_PARENT_FORM' && stage !== 'ONBOARDING_QUESTIONS') vars.apk = vars.apk || `${baseUrl()}/d/${mintToken(s.id, 'download', cfg.tokens.ttlHours * 4)}`;
  let sendAt = due;
  for (const role of roles) {
    const kind = KIND[stage][role];
    const id = enqueue({ student: s, role, kind, dedupeKey: `rem:${s.id}:${stage}:${n}:${role}`, vars, guardStage: stage, dueAt: due });
    if (id) sendAt = q.get('SELECT send_at FROM notifications WHERE id=?', id).send_at;
    // email copy to parent on a slower cadence to avoid inbox spam
    if (role === 'parent' && (n - 1) % cfg.followup.reminderEmailEveryN === 0)
      enqueue({ student: s, role: 'parent_email', kind, dedupeKey: `rem:${s.id}:${stage}:${n}:parent_email`, vars, guardStage: stage, dueAt: due });
  }
  return sendAt;
}

function escalate(s, stage, n) {
  const lead = croOf(s, 'lead');
  const since = stageEnteredAt(s);
  enqueue({ student: s, role: 'lead', kind: 'escalation_lead', dedupeKey: `esc:${s.id}:${stage}`,
    vars: { n, context: deliveryContext(s.id, since) }, initial: true });
  q.run('UPDATE students SET escalated_at=? WHERE id=?', now(), s.id);
  logEvent(s.id, 'escalated', { stage, reminders: n, to: lead?.name });
}

export function tickFollowups() {
  const t = now();
  const cfg = getConfig();
  const f = cfg.followup;
  const due = q.all('SELECT id FROM students WHERE paused=0 AND fu_next_at IS NOT NULL AND fu_next_at<=? ORDER BY fu_next_at LIMIT 500', t);
  let acted = 0;
  for (const { id } of due) tx(() => {
    const s = q.get('SELECT * FROM students WHERE id=?', id);
    if (!s || s.paused || !s.fu_next_at || s.fu_next_at > t) return;
    const stage = stageOf(s);
    if (stage !== s.fu_stage || !cfg.stageFollowups[stage]) { resetFollowup(id); return; } // reconcile drift defensively
    const dueAt = s.fu_next_at;
    const interval = f.intervalHours * HOUR;
    if (s.fu_count < f.maxReminders) {
      const n = s.fu_count + 1;
      const sendAt = remind(s, stage, n, false, dueAt);
      // next one is a full interval after the ACTUAL send time, so a 10 PM-due reminder sent at 8 AM
      // doesn't trigger a burst of "catch-up" reminders.
      q.run('UPDATE students SET fu_count=?, fu_next_at=? WHERE id=?', n, Math.max(sendAt, dueAt) + interval, id);
      logEvent(id, 'reminder_scheduled', { stage, n, due: dueAt, sendAt });
      acted++;
      return;
    }
    if (!s.escalated_at) { // reminders exhausted -> hand to a human (and slow down)
      escalate(s, stage, s.fu_count);
      q.run('UPDATE students SET fu_next_at=? WHERE id=?', t + f.postEscalationIntervalHours * HOUR, id);
      acted++;
      return;
    }
    if (s.fu_count < f.maxReminders + f.postEscalationMax) {
      const n = s.fu_count + 1;
      const sendAt = remind(s, stage, n, true, dueAt);
      q.run('UPDATE students SET fu_count=?, fu_next_at=? WHERE id=?', n, Math.max(sendAt, dueAt) + f.postEscalationIntervalHours * HOUR, id);
      logEvent(id, 'reminder_scheduled', { stage, n, phase: 'post-escalation', sendAt });
      acted++;
      return;
    }
    q.run('UPDATE students SET fu_next_at=NULL, fu_exhausted_at=? WHERE id=?', t, id); // stop automation, stay visible
    logEvent(id, 'followups_exhausted', { stage });
    acted++;
  });
  return acted;
}
export { nextAllowed };
