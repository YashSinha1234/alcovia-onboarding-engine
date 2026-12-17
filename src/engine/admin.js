// Read models for the admin panel: pipeline, needs-attention, student detail, metrics.
import { q } from '../db.js';
import { now, HOUR, DAY } from '../clock.js';
import { getConfig } from '../config.js';
import { stageOf, stageEnteredAt, STAGES } from './stages.js';

export function pipeline() {
  const t = now();
  const rows = q.all('SELECT s.*, c.name cro_name FROM students s LEFT JOIN cros c ON c.id=s.cro_id ORDER BY s.id DESC');
  const students = rows.map((s) => {
    const stage = stageOf(s);
    const since = stageEnteredAt(s);
    const last = q.get('SELECT status, kind FROM notifications WHERE student_id=? ORDER BY id DESC LIMIT 1', s.id);
    const pendingHeld = q.get("SELECT MIN(send_at) v FROM notifications WHERE student_id=? AND status='queued' AND send_at>?", s.id, t)?.v;
    return {
      id: s.id, name: s.name, parentPhone: s.parent_phone, source: s.trigger_source, cro: s.cro_name, stage,
      stageSince: since, stuckMs: t - since, paused: !!s.paused, escalated: !!s.escalated_at, exhausted: !!s.fu_exhausted_at,
      reminders: s.fu_count, nextFollowupAt: s.fu_next_at, lastNotification: last ? `${last.kind}: ${last.status}` : null, nextSendAt: pendingHeld || null,
    };
  });
  const counts = Object.fromEntries(STAGES.map((st) => [st, 0]));
  for (const s of students) counts[s.stage]++;
  return { counts, students };
}

export function needsAttention() {
  const t = now();
  const cfg = getConfig();
  const items = [];
  // 1. dead notifications (all channels failed / bounced)
  for (const n of q.all("SELECT n.*, s.name sname FROM notifications n JOIN students s ON s.id=n.student_id WHERE n.status='dead' AND n.resolved_at IS NULL ORDER BY n.id DESC LIMIT 200"))
    items.push({ type: n.last_error_code === 'bounced' ? 'bounced_email' : ['invalid_number', 'invalid_email'].includes(n.last_error_code) ? 'invalid_contact' : 'failed_send',
      severity: 'high', studentId: n.student_id, student: n.sname, notificationId: n.id, at: n.created_at,
      detail: `${n.kind} to ${n.role}: ${n.last_error || n.last_error_code}`, canResolve: true });
  // 2. sends currently retrying
  for (const n of q.all("SELECT n.*, s.name sname FROM notifications n JOIN students s ON s.id=n.student_id WHERE n.status='queued' AND n.ch_attempts>0 ORDER BY n.id DESC LIMIT 100"))
    items.push({ type: 'retrying', severity: 'low', studentId: n.student_id, student: n.sname, notificationId: n.id, at: n.created_at,
      detail: `${n.kind} to ${n.role}: attempt ${n.ch_attempts} failed (${n.last_error_code}), retrying` });
  // 3. invalid numbers still current on the student record
  for (const a of q.all(`SELECT a.address, a.channel, a.code, n.student_id, n.role, s.name sname, s.parent_phone, s.parent_email, s.student_phone, MAX(a.at) at
                         FROM attempts a JOIN notifications n ON n.id=a.notification_id JOIN students s ON s.id=n.student_id
                         WHERE a.code IN ('invalid_number','invalid_email') GROUP BY n.student_id, a.address`)) {
    const current = [a.parent_phone, a.parent_email, a.student_phone];
    if (current.includes(a.address)) items.push({ type: 'invalid_contact', severity: 'high', studentId: a.student_id, student: a.sname, at: a.at, detail: `${a.address} is invalid (${a.code}); fix it via "Edit contact"` });
  }
  // 4. students stuck / escalated / automation gave up
  for (const s of q.all('SELECT * FROM students')) {
    const stage = stageOf(s);
    if (stage === 'ACTIVE') {
      const last = s.last_active_at || s.onboarding_completed_at;
      if (t - last >= cfg.monitoring.inactivityDays * DAY) items.push({ type: 'inactive', severity: 'medium', studentId: s.id, student: s.name, at: last, detail: `inactive ${Math.floor((t - last) / DAY)}d` });
      continue;
    }
    const since = stageEnteredAt(s);
    if (s.fu_exhausted_at) items.push({ type: 'automation_gave_up', severity: 'high', studentId: s.id, student: s.name, at: s.fu_exhausted_at, detail: `${stage}: all reminders sent, still no progress. Needs a human.` });
    else if (s.escalated_at) items.push({ type: 'escalated', severity: 'high', studentId: s.id, student: s.name, at: s.escalated_at, detail: `${stage}: escalated to CRO lead after ${cfg.followup.maxReminders} reminders` });
    else if (t - since >= cfg.followup.stuckAfterHours * HOUR) items.push({ type: 'stuck', severity: 'medium', studentId: s.id, student: s.name, at: since, detail: `${stage} for ${Math.floor((t - since) / HOUR)}h` });
    if (s.paused) items.push({ type: 'paused', severity: 'low', studentId: s.id, student: s.name, at: s.paused_at, detail: 'automation paused' });
  }
  // 5. engine errors
  for (const e of q.all('SELECT * FROM system_log WHERE acknowledged_at IS NULL ORDER BY id DESC LIMIT 20'))
    items.push({ type: 'system_error', severity: 'high', at: e.at, detail: e.message.slice(0, 300), logId: e.id, canResolve: true });
  const rank = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.at || 0) - (a.at || 0));
  return items;
}

export function studentDetail(id) {
  const s = q.get('SELECT s.*, c.name cro_name FROM students s LEFT JOIN cros c ON c.id=s.cro_id WHERE s.id=?', id);
  if (!s) return null;
  const notifications = q.all('SELECT * FROM notifications WHERE student_id=? ORDER BY id DESC', id).map((n) => ({
    ...n, chain: JSON.parse(n.chain), channel: JSON.parse(n.chain)[n.chain_idx],
    attempts: q.all('SELECT channel,address,attempt_no,at,outcome,code,error FROM attempts WHERE notification_id=? ORDER BY id', n.id),
  }));
  return {
    student: { ...s, stage: stageOf(s), stageSince: stageEnteredAt(s), form_data: s.form_data && JSON.parse(s.form_data) },
    notifications,
    events: q.all('SELECT at,type,detail FROM student_events WHERE student_id=? ORDER BY id DESC LIMIT 100', id).map((e) => ({ ...e, detail: e.detail && JSON.parse(e.detail) })),
    sessions: q.all('SELECT * FROM sessions WHERE student_id=? ORDER BY scheduled_at', id),
    answers: q.all('SELECT question_id, value FROM answers WHERE student_id=?', id).map((a) => ({ id: a.question_id, value: JSON.parse(a.value) })),
  };
}

export function notificationFeed(limit = 200) {
  return q.all(`SELECT n.id,n.student_id,s.name student,n.role,n.kind,n.status,n.chain,n.chain_idx,n.send_at,n.sent_at,n.delivered_at,n.last_error_code,n.created_at,n.subject
                FROM notifications n JOIN students s ON s.id=n.student_id ORDER BY n.id DESC LIMIT ?`, limit)
    .map((n) => ({ ...n, channel: JSON.parse(n.chain)[n.chain_idx], chain: JSON.parse(n.chain) }));
}

export function outbox(limit = 100) {
  return q.all('SELECT * FROM provider_log ORDER BY created_at DESC, rowid DESC LIMIT ?', limit);
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
export function metrics() {
  const S = q.all('SELECT * FROM students');
  const n = S.length;
  const c = (f) => S.filter((s) => s[f]).length;
  const gaps = (a, b) => S.filter((s) => s[a] && s[b]).map((s) => s[b] - s[a]);
  const delivery = q.all("SELECT chain, chain_idx, status, COUNT(*) c FROM notifications WHERE status IN ('delivered','dead','sent') GROUP BY chain, chain_idx, status");
  const byCh = {};
  for (const r of delivery) { const ch = JSON.parse(r.chain)[r.chain_idx]; (byCh[ch] ||= { delivered: 0, dead: 0, pending: 0 }); byCh[ch][r.status === 'delivered' ? 'delivered' : r.status === 'dead' ? 'dead' : 'pending'] += r.c; }
  const fallbacks = q.get("SELECT COUNT(*) c FROM student_events WHERE type='channel_fallback'").c;
  const remindersToForm = S.filter((s) => s.form_completed_at).map((s) => q.get("SELECT COUNT(*) c FROM notifications WHERE student_id=? AND kind LIKE 'reminder_form%' AND role='parent'", s.id).c);
  return {
    funnel: [
      { step: 'Triggered (paid/trial)', n },
      { step: 'Parent form completed', n: c('form_completed_at') },
      { step: 'App installed (first open)', n: c('app_installed_at') },
      { step: 'First login', n: c('first_login_at') },
      { step: 'Onboarding complete', n: c('onboarding_completed_at') },
    ],
    medianMinutes: {
      triggerToForm: median(gaps('created_at', 'form_completed_at').map((x) => Math.round(x / 60000))),
      formToInstall: median(gaps('form_completed_at', 'app_installed_at').map((x) => Math.round(x / 60000))),
      loginToOnboarded: median(gaps('first_login_at', 'onboarding_completed_at').map((x) => Math.round(x / 60000))),
      triggerToActive: median(gaps('created_at', 'onboarding_completed_at').map((x) => Math.round(x / 60000))),
    },
    medianRemindersBeforeForm: median(remindersToForm),
    escalated: c('escalated_at'), gaveUp: c('fu_exhausted_at'),
    deliveryByChannel: byCh, fallbacksUsed: fallbacks,
    deadLetters: q.get("SELECT COUNT(*) c FROM notifications WHERE status='dead' AND resolved_at IS NULL").c,
    activeStudents: S.filter((s) => s.onboarding_completed_at).length,
  };
}
