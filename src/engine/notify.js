// enqueue(): the ONLY way anything gets sent. It writes an outbox row (in the caller's transaction),
// renders the template, resolves quiet hours, and dedupes via a UNIQUE key.
import crypto from 'node:crypto';
import { q } from '../db.js';
import { now, nextAllowed, HOUR } from '../clock.js';
import { getConfig, getTemplates } from '../config.js';
import { stageOf, stageEnteredAt, humanDuration } from './stages.js';

export const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

export function logEvent(studentId, type, detail = null) {
  q.run('INSERT INTO student_events(student_id,at,type,detail) VALUES(?,?,?,?)', studentId, now(), type, detail && JSON.stringify(detail));
}

/** Mint a unique, unguessable (256-bit) expiring token. Only its hash is stored. */
export function mintToken(studentId, kind, ttlHours) {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  q.run('INSERT INTO tokens(hash,student_id,kind,expires_at,created_at) VALUES(?,?,?,?,?)',
    hashToken(token), studentId, kind, t + ttlHours * HOUR, t);
  return token;
}
export function revokeTokens(studentId, kind) {
  q.run('UPDATE tokens SET revoked_at=? WHERE student_id=? AND kind=? AND revoked_at IS NULL', now(), studentId, kind);
}
export const baseUrl = () => process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 3000}`;

function render(tpl, vars) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? ''));
}

function chainFor(role, cfg) {
  if (role === 'parent') return cfg.channels.parentPhone;
  if (role === 'parent_email') return ['email'];
  if (role === 'student') return cfg.channels.studentPhone;
  if (role === 'lead') return cfg.channels.lead;
  return cfg.channels.cro;
}

export function addressFor(student, cro, role, channel) {
  if (role === 'parent' || role === 'parent_email') return channel === 'email' ? student.parent_email : student.parent_phone;
  if (role === 'student') return student.student_phone;
  const c = cro; // cro | lead
  return channel === 'email' ? c?.email : c?.phone;
}

export function croOf(student, role = 'cro') {
  if (role === 'lead') return q.get('SELECT * FROM cros WHERE is_lead=1 ORDER BY id LIMIT 1');
  return q.get('SELECT * FROM cros WHERE id=?', student.cro_id);
}

export function baseVars(student) {
  const cfg = getConfig();
  const stage = stageOf(student);
  const cro = q.get('SELECT * FROM cros WHERE id=?', student.cro_id);
  return {
    student: student.name, parent: student.parent_name || 'there', parentPhone: student.parent_phone,
    parentEmail: student.parent_email || '', cro: cro?.name || 'your CRO',
    apk: '', link: '', ttl: cfg.tokens.ttlHours, source: student.trigger_source,
    stage, stuck: humanDuration(now() - stageEnteredAt(student)),
  };
}

/**
 * @param o {student, role, kind, dedupeKey, vars?, guardStage?, dueAt?, manual?, force?, initial?}
 * @returns notification id, or null if skipped (no address / duplicate).
 */
export function enqueue(o) {
  const cfg = getConfig();
  const { student, role, kind } = o;
  if (role === 'student' && !student.student_phone) return null;
  if (role === 'parent_email' && !student.parent_email) return null;
  const tpl = getTemplates()[kind];
  if (!tpl) throw new Error(`unknown template ${kind}`);
  const vars = { ...baseVars(student), ...(o.vars || {}) };
  const t = now();
  const due = o.dueAt ?? t;
  const bypass = o.force || (o.initial && !cfg.quiet.applyToInitial);
  const sendAt = bypass ? due : nextAllowed(due, cfg.quiet);
  const res = q.run(
    `INSERT OR IGNORE INTO notifications(student_id,role,kind,dedupe_key,subject,body,chain,status,guard_stage,manual,created_at,send_at)
     VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)`,
    student.id, role, kind, o.dedupeKey, render(tpl.subject, vars), render(tpl.body, vars),
    JSON.stringify(chainFor(role, cfg)), o.guardStage || null, o.manual ? 1 : 0, t, sendAt,
  );
  if (res.changes === 0) return null; // duplicate trigger -> silently idempotent
  const id = Number(res.lastInsertRowid);
  logEvent(student.id, 'notification_queued', { id, kind, role, sendAt, heldForQuietHours: sendAt > due });
  return id;
}
