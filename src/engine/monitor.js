// Stage 6: ongoing monitoring for ACTIVE students. Pure rules over facts; every action is a deduped notification,
// so running the check every few seconds (or twice after a restart) can never double-send.
import { q, tx } from '../db.js';
import { now, HOUR, MIN, DAY, istDay, localToTs, fmt } from '../clock.js';
import { getConfig } from '../config.js';
import { stageOf, humanDuration } from './stages.js';
import { enqueue, logEvent } from './notify.js';

export function tickMonitoring() {
  const cfg = getConfig();
  const m = cfg.monitoring;
  if (!m.enabled) return 0;
  const t = now();
  let n = 0;
  const students = q.all('SELECT * FROM students WHERE onboarding_completed_at IS NOT NULL AND paused=0');
  for (const s of students) tx(() => {
    if (stageOf(s) !== 'ACTIVE') return;
    const today = istDay(t, cfg.quiet.tzOffsetMin);
    const hasLog = (day) => !!q.get('SELECT 1 FROM study_logs WHERE student_id=? AND day=?', s.id, day);

    // 1) daily study log: student nudge at deadline, parent nudge a couple of hours later if still missing
    const deadline = localToTs(today, m.logDeadlineHour, 0, cfg.quiet.tzOffsetMin);
    if (s.onboarding_completed_at < deadline && !hasLog(today)) {
      if (t >= deadline && enqueue({ student: s, role: 'student', kind: 'log_nudge_student', dedupeKey: `lognudge:s:${s.id}:${today}`, dueAt: deadline })) n++;
      const pd = deadline + m.parentNudgeDelayHours * HOUR;
      if (t >= pd && enqueue({ student: s, role: 'parent', kind: 'log_nudge_parent', dedupeKey: `lognudge:p:${s.id}:${today}`, dueAt: pd })) n++;
    }

    // 2) sessions: upcoming reminder, then missed
    for (const ss of q.all("SELECT * FROM sessions WHERE student_id=? AND status='scheduled'", s.id)) {
      const vars = { title: ss.title, time: fmt(ss.scheduled_at, cfg.quiet.tzOffsetMin) };
      if (t >= ss.scheduled_at + m.sessionGraceMinutes * MIN) {
        q.run("UPDATE sessions SET status='missed' WHERE id=? AND status='scheduled'", ss.id);
        logEvent(s.id, 'session_missed', { sessionId: ss.id, title: ss.title });
        for (const role of ['student', 'parent', 'cro'])
          if (enqueue({ student: s, role, kind: `session_missed_${role}`, dedupeKey: `missed:${ss.id}:${role}`, vars })) n++;
      } else if (t >= ss.scheduled_at - m.upcomingReminderMinutes * MIN) {
        for (const role of ['student', 'parent'])
          if (enqueue({ student: s, role, kind: `session_upcoming_${role}`, dedupeKey: `upcoming:${ss.id}:${role}`, vars, dueAt: ss.scheduled_at - m.upcomingReminderMinutes * MIN })) n++;
      }
    }

    // 3) repeated inactivity -> escalate to CRO with context (once per cooldown window)
    const last = s.last_active_at || s.onboarding_completed_at;
    if (t - last >= m.inactivityDays * DAY) {
      const window = Math.floor(t / (m.inactivityCooldownDays * DAY));
      const missedSessions = q.get("SELECT COUNT(*) c FROM sessions WHERE student_id=? AND status='missed'", s.id).c;
      const logs7 = q.get('SELECT COUNT(*) c FROM study_logs WHERE student_id=? AND created_at>=?', s.id, t - 7 * DAY).c;
      const context = `last active ${humanDuration(t - last)} ago; ${logs7} study logs in last 7d; ${missedSessions} missed sessions; parent ${s.parent_phone}`;
      if (enqueue({ student: s, role: 'cro', kind: 'inactivity_cro', dedupeKey: `inactive:${s.id}:${window}`, vars: { days: Math.floor((t - last) / DAY), context }, initial: true })) {
        logEvent(s.id, 'inactivity_escalated', { context });
        n++;
      }
    }
  });
  return n;
}
