import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, tmpDbFile, reopen, cfg, run, outbox, notifs, lastLink, now, HOUR, MIN, localToTs, q } from './helpers.js';
import { nextAllowed, parts, fmt, setNow, advance } from '../src/clock.js';
import * as P from '../src/engine/pipeline.js';
import { runTick } from '../src/engine/tick.js';
import { sendOne, setProvider, releaseStaleLocks } from '../src/engine/dispatcher.js';
import * as mock from '../src/providers/mock.js';
import { stageOf } from '../src/engine/stages.js';
import { getConfig } from '../src/config.js';
import { resolve, validateTree, DEFAULT_TREE } from '../src/engine/tree.js';
import { needsAttention } from '../src/engine/admin.js';

const kid = (o = {}) => ({ source: 'trial', name: 'Aarav Mehta', parentName: 'Neha Mehta', parentPhone: '9876543210', parentEmail: 'neha@example.com', ...o });
const q1 = { startHour: 8, endHour: 20, tzOffsetMin: 330 };
const ist = (day, h, m = 0) => localToTs(day, h, m);

test('quiet hours: pushed to 8 AM IST, never skipped, independent of server TZ', () => {
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(nextAllowed(ist('2026-12-14', 22), q1), ist('2026-12-15', 8));
  assert.equal(nextAllowed(ist('2026-12-14', 3), q1), ist('2026-12-14', 8));
  assert.equal(nextAllowed(ist('2026-12-14', 8), q1), ist('2026-12-14', 8));
  assert.equal(nextAllowed(ist('2026-12-14', 19, 59), q1), ist('2026-12-14', 19, 59));
  assert.equal(nextAllowed(ist('2026-12-14', 20), q1), ist('2026-12-15', 8));
});

test('Stage 1: duplicate webhooks, event-pair, retries and double-click start onboarding exactly once', () => {
  fresh();
  const a = P.startStudent(kid({ source: 'payment', eventKey: 'payment:pay_1' }));
  const b = P.startStudent(kid({ source: 'payment', eventKey: 'payment:pay_1' }));          // retry
  const c = P.startStudent(kid({ source: 'trial' }));                                        // admin also grants trial to same kid
  const d = P.startStudent(kid({ source: 'trial' }));                                        // double click
  assert.equal(a.status, 'started'); assert.equal(b.status, 'duplicate_ignored');
  assert.equal(c.status, 'attached_to_existing'); assert.equal(d.status, 'duplicate_ignored');
  assert.equal(q.get('SELECT COUNT(*) c FROM students').c, 1);
  assert.equal(notifs("kind='parent_link'").length, 2);     // phone + email, once
  assert.equal(notifs("kind='cro_new_student'").length, 1);
});

test('payment and trial paths behave identically after the trigger', () => {
  fresh();
  const a = P.startStudent(kid({ source: 'payment', eventKey: 'payment:p9', name: 'A One' }));
  const b = P.startStudent(kid({ source: 'trial', name: 'B Two', parentPhone: '9123456780' }));
  const kinds = (id) => notifs('student_id=?', id).map((n) => `${n.kind}/${n.role}`).sort().join();
  assert.equal(kinds(a.studentId), kinds(b.studentId));
});

test('reminder due at 9:30 PM is held to 8:00 AM, sent then, and cadence continues from the real send time', () => {
  fresh(':memory:', ['2026-12-14', 17, 30]);
  const { studentId } = P.startStudent(kid());
  runTick();
  assert.ok(notifs("kind='parent_link'").every((n) => n.status === 'delivered' || n.status === 'sent'));
  run(4 * 60);                                                                               // -> 21:30
  const rem = notifs("kind='reminder_form_parent' AND role='parent'");
  assert.equal(rem.length, 1);
  assert.equal(rem[0].status, 'queued', 'must not go out at night');
  assert.equal(rem[0].send_at, ist('2026-12-15', 8));
  assert.equal(outbox().filter((o) => o.body.includes('reminder')).length, 0);
  run(10 * 60 + 35);                                                                         // -> past 8 AM
  assert.equal(notifs("kind='reminder_form_parent' AND role='parent'")[0].status, 'delivered');
  assert.equal(notifs("kind='reminder_form_cro'").length >= 1, true, 'CRO is reminded too');
  assert.equal(q.get('SELECT fu_next_at v FROM students WHERE id=?', studentId).v, ist('2026-12-15', 12));
});

test('reminder queued overnight is cancelled if the parent completes the form before 8 AM', () => {
  fresh(':memory:', ['2026-12-14', 17, 30]);
  P.startStudent(kid()); runTick();
  run(4 * 60);
  const token = lastLink('parent_link');
  setNow(ist('2026-12-14', 23)); runTick();
  assert.equal(P.completeForm(token, { consent: true, studentPhone: '9000012345' }).ok, true);
  run(12 * 60);
  const rem = notifs("kind='reminder_form_parent' AND role='parent'")[0];
  assert.equal(rem.status, 'cancelled'); assert.equal(rem.cancel_reason, 'student_moved_on');
  assert.equal(outbox().filter((o) => o.body.includes('gentle reminder')).length, 0);
});

test('Stage 4: form submit queues app link to parent AND student; double submit is a no-op; link then dead', () => {
  fresh(); const { studentId } = P.startStudent(kid()); runTick();
  const token = lastLink();
  assert.equal(P.completeForm(token, { consent: false }).error, 'consent_required');
  assert.equal(P.completeForm(token, { consent: true, studentPhone: '9000012345' }).ok, true);
  assert.equal(P.completeForm(token, { consent: true }).ok, false, 'token revoked after use');
  runTick();
  assert.equal(stageOf(P.getStudent(studentId)), 'AWAITING_APP_INSTALL');
  const apk = outbox().filter((o) => o.body.includes('/d/'));
  assert.ok(apk.some((o) => o.address === '+919876543210') && apk.some((o) => o.address === '+919000012345'));
  assert.equal(notifs("kind='app_link_student'").length, 1);
});

test('secure links: unguessable, expiring, scoped to one student, unknown token reveals nothing', () => {
  fresh(); P.startStudent(kid()); P.startStudent(kid({ name: 'Other Kid', parentPhone: '9123456780' })); runTick();
  const t1 = lastLink();
  assert.equal(P.lookupToken('x'.repeat(43), 'form'), null);
  assert.equal(P.lookupToken(t1, 'download'), null, 'wrong kind');
  assert.ok(t1.length >= 43);
  assert.equal(q.get('SELECT COUNT(*) c FROM tokens WHERE hash=?', t1).c, 0, 'raw token is never stored');
  advance(73 * HOUR);
  assert.equal(P.lookupToken(t1, 'form'), null, 'expired');
});

test('Stage 4 detection: first OTP request = installed, login = first login; follow-ups continue until then', () => {
  fresh(); const { studentId } = P.startStudent(kid()); runTick();
  P.completeForm(lastLink(), { consent: true, studentPhone: '9000012345' });
  run(4 * 60 + 5);
  assert.ok(notifs("kind='reminder_app_student'").length >= 1 && notifs("kind='reminder_app_parent'").length >= 1);
  assert.equal(P.appOtpRequest('9000012345').ok, true);
  assert.equal(stageOf(P.getStudent(studentId)), 'AWAITING_FIRST_LOGIN');
  assert.equal(P.appLogin('9000012345', '000000').ok, false);
  assert.equal(P.appLogin('9000012345', '123456').ok, true);
  assert.equal(stageOf(P.getStudent(studentId)), 'ONBOARDING_QUESTIONS');
});

test('restart-safety: crash after provider accepted but before DB record => no duplicate message', () => {
  const file = tmpDbFile();
  fresh(file); P.startStudent(kid());
  const id = notifs("role='parent'")[0].id;
  setProvider({ send(a) { mock.send(a); const e = new Error('boom'); e.simulatedCrash = true; throw e; }, receipt: mock.receipt });
  assert.throws(() => sendOne(id), /boom/);
  assert.equal(q.get('SELECT status s FROM notifications WHERE id=?', id).s, 'sending');
  setProvider(null);
  reopen(file);                                                                                // "server restart"
  advance(3 * MIN);
  assert.equal(releaseStaleLocks(), 1);
  runTick();
  assert.equal(outbox().filter((o) => o.address === '+919876543210' && o.body.includes('/f/')).length, 1, 'provider saw the idempotency key twice but sent once');
  assert.notEqual(q.get('SELECT status s FROM notifications WHERE id=?', id).s, 'queued');
});

test('restart-safety: due reminders survive a restart and fire once', () => {
  const file = tmpDbFile();
  fresh(file); P.startStudent(kid()); runTick();
  advance(4 * HOUR + MIN);
  reopen(file); runTick(); runTick(); reopen(file); runTick();
  assert.equal(notifs("kind='reminder_form_parent' AND role='parent'").length, 1);
});

test('retries with backoff, then channel fallback (WhatsApp down -> SMS), all visible in attempts', () => {
  fresh(); cfg({ mock: { ...getConfig().mock, outages: ['whatsapp'] } });
  P.startStudent(kid()); run(60, 1);
  const n = notifs("role='parent' AND kind='parent_link'")[0];
  const att = q.all('SELECT channel,outcome FROM attempts WHERE notification_id=? ORDER BY id', n.id).map((a) => `${a.channel}:${a.outcome}`);
  assert.deepEqual(att, ['whatsapp:transient_failure', 'whatsapp:transient_failure', 'whatsapp:transient_failure', 'sms:accepted']);
  assert.ok(['sent', 'delivered'].includes(n.status));
  assert.equal(outbox().filter((o) => o.channel === 'sms').length >= 1, true);
});

test('permanent failures skip retries; fully unreachable parent => dead + CRO told + shows in needs-attention', () => {
  fresh(); P.startStudent(kid({ parentPhone: '9876500000', parentEmail: 'x@fail.test' })); run(10, 1);
  const dead = notifs("status='dead'");
  assert.ok(dead.length >= 2);
  assert.equal(q.get("SELECT COUNT(*) c FROM attempts WHERE outcome='transient_failure'").c, 0);
  assert.ok(notifs("kind='parent_unreachable_cro'").length >= 1);
  assert.ok(needsAttention().some((i) => i.type === 'invalid_contact'));
});

test('async bounce is surfaced (not lost)', () => {
  fresh(); P.startStudent(kid({ parentEmail: 'x@bounce.test' })); run(5, 1);
  const em = notifs("role='parent_email'")[0];
  assert.equal(em.status, 'dead'); assert.equal(em.last_error_code, 'bounced');
  assert.ok(needsAttention().some((i) => i.type === 'bounced_email'));
});

test('escalation: after N reminders the lead is told ONCE, then slow parent-only nudges, then automation stops and flags', () => {
  fresh(); cfg({ followup: { ...getConfig().followup, maxReminders: 2, postEscalationMax: 1 } });
  const { studentId } = P.startStudent(kid()); runTick();
  run(24 * 60 * 6, 30);
  assert.equal(notifs("kind='reminder_form_parent' AND role='parent'").length, 3, '2 normal + 1 post-escalation');
  assert.equal(notifs("kind='escalation_lead'").length, 1);
  assert.equal(notifs("kind='reminder_form_cro'").length, 2, 'CRO not spammed after escalation');
  assert.ok(P.getStudent(studentId).fu_exhausted_at);
  assert.ok(needsAttention().some((i) => i.type === 'automation_gave_up'));
});

test('pause holds everything; resume does not burst', () => {
  fresh(); const { studentId } = P.startStudent(kid()); runTick();
  P.setPaused(studentId, true);
  run(12 * 60, 30);
  assert.equal(notifs("kind LIKE 'reminder%'").length, 0);
  P.setPaused(studentId, false); runTick();
  assert.equal(notifs("kind LIKE 'reminder%'").length, 0, 'timer restarts from resume');
});

test('Stage 5: "not preparing for an exam" never sees exam questions/content; editing an answer prunes stale ones', () => {
  fresh(); const { studentId } = P.startStudent(kid()); runTick();
  P.completeForm(lastLink(), { consent: true, studentPhone: '9000012345' });
  P.appLogin('9000012345', '123456');
  const ans = (id, v) => assert.equal(P.submitAnswer(studentId, id, v).ok, true);
  ans('grade', '10'); ans('exam_prep', 'yes');
  assert.equal(P.onboardingState(studentId).question.id, 'exam_which');
  assert.ok(P.onboardingState(studentId).content.some((c) => c.id === 'exam_plan'));
  ans('exam_which', 'JEE');
  assert.equal(P.submitAnswer(studentId, 'exam_prep', 'no').pruned.join(), 'exam_which');       // change mind
  const st = P.onboardingState(studentId);
  assert.ok(!st.content.some((c) => c.id === 'exam_plan') && st.content.some((c) => c.id === 'beyond_syllabus'));
  assert.equal(st.question.id, 'interests');
  assert.equal(P.submitAnswer(studentId, 'exam_hours', '4p').ok, false, 'cannot answer a hidden question');
  ans('interests', ['business', 'tech']); ans('business_idea', 'yes'); ans('business_pitch', 'Reusable bottles');
  ans('study_hours', '1_2'); ans('mentor_goal', 'career');
  assert.equal(stageOf(P.getStudent(studentId)), 'ACTIVE');
  assert.ok(notifs("kind='onboarding_done_cro'").length === 1);
});

test('tree validation rejects forward references and unprotected blocks; static analysis finds unreachable questions', () => {
  assert.ok(validateTree(DEFAULT_TREE).ok);
  const bad = structuredClone(DEFAULT_TREE); bad.questions.find((x) => x.id === 'exam_which').show_if = { q: 'study_hours', eq: 'lt1' };
  assert.ok(validateTree(bad).errors.some((e) => /comes later/.test(e)));
  const bad2 = structuredClone(DEFAULT_TREE); bad2.questions.find((x) => x.id === 'exam_prep').order = 45;
  assert.ok(validateTree(bad2).errors.length > 0);
  const un = structuredClone(DEFAULT_TREE); un.questions.push({ id: 'ghost', order: 95, type: 'single', text: 'x', show_if: { q: 'grade', eq: 'nope' }, options: [{ value: 'a', label: 'a' }] });
  assert.ok(validateTree(un).warnings.some((w) => /ghost/.test(w)));
  // exhaustive: on every complete path no blocked tag is ever shown
  assert.equal(validateTree(DEFAULT_TREE).stats.pathsExplored > 10, true);
});

test('Stage 6: study-log nudge (student then parent, quiet-hours aware), missed session fan-out, inactivity escalation', () => {
  fresh(':memory:', ['2026-12-14', 9, 0]);
  const { studentId } = P.startStudent(kid()); runTick();
  P.completeForm(lastLink(), { consent: true, studentPhone: '9000012345' });
  P.appLogin('9000012345', '123456');
  for (const [id, v] of [['grade', '9'], ['exam_prep', 'no'], ['interests', ['tech']], ['study_hours', '2p'], ['mentor_goal', 'skills']]) P.submitAnswer(studentId, id, v);
  assert.equal(stageOf(P.getStudent(studentId)), 'ACTIVE');
  P.addSession(studentId, 'Mentor 1:1', now() + 30 * MIN);
  run(60 * 9, 15);                                                                              // -> ~18:00 same day
  assert.equal(notifs("kind='log_nudge_student'").length, 1);
  assert.equal(notifs("kind='session_missed_cro'").length, 1);
  assert.equal(notifs("kind LIKE 'session_missed%'").length, 3);
  run(60 * 2, 15);                                                                              // parent nudge at 19:00
  assert.equal(notifs("kind='log_nudge_parent'").length, 1);
  run(24 * 60 * 4, 60);
  assert.ok(notifs("kind='inactivity_cro'").length >= 1);
  assert.equal(notifs("kind='log_nudge_student'").length >= 3, true);
  const dups = q.all('SELECT dedupe_key, COUNT(*) c FROM notifications GROUP BY dedupe_key HAVING c>1');
  assert.equal(dups.length, 0);
});

test('config is live: changing interval and quiet hours changes behaviour without code', () => {
  fresh(':memory:', ['2026-12-14', 10, 0]);
  cfg({ followup: { ...getConfig().followup, intervalHours: 1 }, quiet: { ...getConfig().quiet, startHour: 9, endHour: 11 } });
  P.startStudent(kid()); runTick();
  run(60, 5);
  const r = notifs("kind='reminder_form_parent' AND role='parent'");
  assert.equal(r.length, 1);
  assert.equal(r[0].send_at, ist('2026-12-15', 9), '11:00 is outside the 9-11 window -> next day 9 AM');
});
