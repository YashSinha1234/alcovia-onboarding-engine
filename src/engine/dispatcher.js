// Outbox dispatcher: claim -> call provider (with idempotency key) -> record outcome.
// Guarantees: at-least-once attempts + provider-side idempotency key = no duplicate messages, even across crashes.
import { q, tx } from '../db.js';
import { now, nextAllowed, MIN } from '../clock.js';
import { getConfig } from '../config.js';
import * as mock from '../providers/mock.js';
import { stageOf } from './stages.js';
import { addressFor, croOf, enqueue, logEvent } from './notify.js';

let provider = mock; // swappable in tests (e.g. to simulate a crash between "sent" and "recorded")
export const setProvider = (p) => { provider = p || mock; };

const parseChain = (n) => JSON.parse(n.chain);

function cancel(n, reason) {
  q.run("UPDATE notifications SET status='cancelled', cancel_reason=? WHERE id=?", reason, n.id);
  logEvent(n.student_id, 'notification_cancelled', { id: n.id, reason });
}

/** Phase 1 (in a tx): decide whether to send now, and claim the row so no other worker can. */
function claim(id) {
  return tx(() => {
    const t = now();
    const cfg = getConfig();
    const n = q.get('SELECT * FROM notifications WHERE id=?', id);
    if (!n || n.status !== 'queued') return null;
    const s = q.get('SELECT * FROM students WHERE id=?', n.student_id);
    if (n.guard_stage && stageOf(s) !== n.guard_stage) { cancel(n, 'student_moved_on'); return null; }
    if (s.paused && !n.manual) return null; // held while automation is paused; resumes untouched
    if (!n.manual && !n.dedupe_key.startsWith('force:')) {
      const allowed = nextAllowed(t, cfg.quiet);
      if (allowed !== t) { // clock jumped / retry landed in quiet hours -> push to 8 AM, never send at night
        q.run('UPDATE notifications SET send_at=? WHERE id=?', allowed, id);
        return null;
      }
    }
    const lock = q.run("UPDATE notifications SET status='sending', locked_until=? WHERE id=? AND status='queued'", t + cfg.retry.lockSeconds * 1000, id);
    if (lock.changes !== 1) return null;
    return { n, s };
  });
}

function nextChannel(n, why) {
  // returns true if moved to a fallback channel, false if the chain is exhausted
  const chain = parseChain(n);
  if (n.chain_idx + 1 < chain.length) {
    q.run("UPDATE notifications SET chain_idx=chain_idx+1, ch_attempts=0, status='queued', next_attempt_at=?, locked_until=NULL WHERE id=?", now(), n.id);
    logEvent(n.student_id, 'channel_fallback', { id: n.id, from: chain[n.chain_idx], to: chain[n.chain_idx + 1], why });
    return true;
  }
  return false;
}

function markDead(n, code, error) {
  q.run("UPDATE notifications SET status='dead', last_error=?, last_error_code=?, locked_until=NULL WHERE id=?", error, code, n.id);
  logEvent(n.student_id, 'notification_dead', { id: n.id, kind: n.kind, code, error });
  // Nothing fails silently: if the PARENT could not be reached with something important, tell the CRO to call.
  if (['parent', 'parent_email'].includes(n.role) && n.kind !== 'parent_unreachable_cro') {
    const s = q.get('SELECT * FROM students WHERE id=?', n.student_id);
    enqueue({ student: s, role: 'cro', kind: 'parent_unreachable_cro', dedupeKey: `unreach:${s.id}:${n.role}:${n.kind}:${n.dedupe_key}`,
      vars: { kind: n.kind, error }, initial: true });
  }
}

/** Phase 3 (in a tx): persist what happened. */
function record(n, chan, address, res) {
  tx(() => {
    const t = now();
    const cfg = getConfig();
    const attemptNo = n.ch_attempts + 1;
    q.run('INSERT INTO attempts(notification_id,channel,address,attempt_no,at,outcome,code,error,provider_id) VALUES(?,?,?,?,?,?,?,?,?)',
      n.id, chan, address, attemptNo, t, res.ok ? 'accepted' : (res.permanent ? 'permanent_failure' : 'transient_failure'), res.code || null, res.error || null, res.providerId || null);
    if (res.ok) {
      q.run("UPDATE notifications SET status='sent', provider_id=?, sent_at=?, receipt_due_at=?, ch_attempts=?, locked_until=NULL, last_error=NULL, last_error_code=NULL WHERE id=?",
        res.providerId, t, t + (res.receiptInMs ?? 0), attemptNo, n.id);
      return;
    }
    q.run('UPDATE notifications SET last_error=?, last_error_code=?, ch_attempts=? WHERE id=?', res.error, res.code, attemptNo, n.id);
    if (res.permanent) { if (!nextChannel(n, res.code)) markDead(n, res.code, res.error); return; }
    if (attemptNo >= cfg.retry.attemptsPerChannel) { if (!nextChannel(n, `${res.code} x${attemptNo}`)) markDead(n, res.code, res.error); return; }
    const back = cfg.retry.backoffMinutes[Math.min(attemptNo - 1, cfg.retry.backoffMinutes.length - 1)] * MIN;
    q.run("UPDATE notifications SET status='queued', next_attempt_at=?, send_at=MAX(send_at,?), locked_until=NULL WHERE id=?", t + back, t + back, n.id);
    logEvent(n.student_id, 'send_retry_scheduled', { id: n.id, channel: chan, attemptNo, inMin: back / MIN });
  });
}

export function sendOne(id) {
  const c = claim(id);
  if (!c) return false;
  const { n, s } = c;
  const chain = parseChain(n);
  const chan = chain[n.chain_idx];
  const cro = croOf(s, n.role === 'lead' ? 'lead' : 'cro');
  const address = addressFor(s, cro, n.role, chan);
  // Key is stable until an attempt is *recorded*; after a crash the retry re-uses it and the provider dedupes.
  const idempotencyKey = `n${n.id}:${chan}:${n.ch_attempts + 1}`;
  let res;
  try {
    res = provider.send({ channel: chan, to: address, subject: n.subject, body: n.body, idempotencyKey });
  } catch (e) {
    if (e && e.simulatedCrash) throw e; // tests: process "dies" here, row stays 'sending'
    res = { ok: false, permanent: false, code: 'exception', error: String(e.message || e) };
  }
  record(n, chan, address, res);
  return true;
}

/** Crash recovery: rows stuck in 'sending' past their lock go back to the queue (same idempotency key on retry). */
export function releaseStaleLocks() {
  const r = q.run("UPDATE notifications SET status='queued', locked_until=NULL WHERE status='sending' AND locked_until < ?", now());
  return Number(r.changes);
}

export function processReceipts() {
  const t = now();
  const due = q.all("SELECT * FROM notifications WHERE status='sent' AND receipt_due_at <= ?", t);
  for (const n of due) tx(() => {
    const outcome = provider.receipt(n.provider_id);
    if (outcome === 'delivered') {
      q.run("UPDATE notifications SET status='delivered', delivered_at=? WHERE id=? AND status='sent'", t, n.id);
      return;
    }
    const chain = parseChain(n);
    const code = outcome === 'bounced' ? 'bounced' : 'delivery_failed';
    const error = outcome === 'bounced' ? 'email bounced' : 'carrier reported delivery failure';
    const s = q.get('SELECT * FROM students WHERE id=?', n.student_id);
    const cro = croOf(s, n.role === 'lead' ? 'lead' : 'cro');
    q.run('INSERT INTO attempts(notification_id,channel,address,attempt_no,at,outcome,code,error,provider_id) VALUES(?,?,?,?,?,?,?,?,?)',
      n.id, chain[n.chain_idx], addressFor(s, cro, n.role, chain[n.chain_idx]), n.ch_attempts, t, code, code, error, n.provider_id);
    q.run("UPDATE notifications SET last_error=?, last_error_code=?, status='queued' WHERE id=?", error, code, n.id);
    const fresh = q.get('SELECT * FROM notifications WHERE id=?', n.id);
    if (!nextChannel(fresh, code)) markDead(fresh, code, error);
  });
}

export function dispatchDue() {
  const t = now();
  const ids = q.all("SELECT id FROM notifications WHERE status='queued' AND send_at <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY send_at, id LIMIT 200", t, t);
  let sent = 0;
  for (const { id } of ids) if (sendOne(id)) sent++;
  return sent;
}
