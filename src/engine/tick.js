// The heartbeat. Idempotent: safe to run every second, or twice, or after a crash.
import { q } from '../db.js';
import { now } from '../clock.js';
import { tickFollowups } from './followups.js';
import { tickMonitoring } from './monitor.js';
import { dispatchDue, processReceipts, releaseStaleLocks } from './dispatcher.js';

let running = false;

function step(name, fn) {
  try { return fn(); } catch (e) {
    // Nothing fails silently: loop errors land in system_log and show up in the admin "needs attention" list.
    q.run('INSERT INTO system_log(at,level,message) VALUES(?,?,?)', now(), 'error', `${name}: ${e.stack || e.message}`);
    console.error(`[tick:${name}]`, e);
    return 0;
  }
}

export function runTick() {
  if (running) return null;
  running = true;
  try {
    const out = {};
    out.released = step('releaseStaleLocks', releaseStaleLocks);
    out.receipts = step('receipts', processReceipts);
    out.followups = step('followups', tickFollowups);
    out.monitoring = step('monitoring', tickMonitoring);
    out.sent = step('dispatch', dispatchDue);
    out.receipts2 = step('receipts', processReceipts);
    return out;
  } finally { running = false; }
}

/** For the demo "jump to next event" button: the earliest thing the system is waiting for. */
export function nextEventAt() {
  const t = now();
  const a = q.get("SELECT MIN(MAX(send_at, COALESCE(next_attempt_at,0))) v FROM notifications WHERE status='queued'")?.v;
  const b = q.get('SELECT MIN(fu_next_at) v FROM students WHERE paused=0 AND fu_next_at IS NOT NULL')?.v;
  const c = q.get("SELECT MIN(receipt_due_at) v FROM notifications WHERE status='sent'")?.v;
  const cands = [a, b, c].filter((x) => x && x > t);
  return cands.length ? Math.min(...cands) : null;
}
