// SQLite via Node's built-in node:sqlite (no native deps -> deploys anywhere Node 22+ runs).
// One process owns the DB; all multi-row mutations go through tx() (BEGIN IMMEDIATE).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

let db = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS config_history (id INTEGER PRIMARY KEY, at INTEGER, key TEXT, value TEXT, actor TEXT);

CREATE TABLE IF NOT EXISTS cros (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, is_lead INTEGER DEFAULT 0
);

-- Students store FACTS (timestamps). The pipeline stage is DERIVED from them (src/engine/stages.js),
-- so the stage shown in the admin panel can never drift from reality.
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  student_key TEXT NOT NULL UNIQUE,          -- normalized parent phone + student name: same kid never onboards twice
  name TEXT NOT NULL,
  parent_name TEXT, parent_phone TEXT NOT NULL, parent_email TEXT, student_phone TEXT,
  cro_id INTEGER REFERENCES cros(id),
  trigger_source TEXT NOT NULL,              -- payment | trial
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  form_completed_at INTEGER, form_data TEXT,
  apk_clicked_at INTEGER, app_installed_at INTEGER, first_login_at INTEGER,
  onboarding_completed_at INTEGER,
  last_active_at INTEGER,
  paused INTEGER NOT NULL DEFAULT 0, paused_at INTEGER,
  -- follow-up state machine (reminders for whatever stage the student is currently waiting in)
  fu_stage TEXT, fu_count INTEGER NOT NULL DEFAULT 0, fu_next_at INTEGER,
  escalated_at INTEGER, fu_exhausted_at INTEGER
);

-- Stage 1 idempotency: every external trigger has a unique key; INSERT OR IGNORE decides who wins.
CREATE TABLE IF NOT EXISTS trigger_events (
  key TEXT PRIMARY KEY, source TEXT, student_id INTEGER, payload TEXT, received_at INTEGER
);

-- Only a SHA-256 hash of the token is stored; a DB leak does not leak usable links.
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, student_id INTEGER NOT NULL, kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
);

-- Transactional outbox. Everything the system wants to say is a row here first.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL,
  role TEXT NOT NULL,                         -- parent | parent_email | student | cro | lead
  kind TEXT NOT NULL,                         -- template key
  dedupe_key TEXT NOT NULL UNIQUE,
  subject TEXT, body TEXT NOT NULL,
  chain TEXT NOT NULL,                        -- JSON channel fallback order, e.g. ["whatsapp","sms"]
  chain_idx INTEGER NOT NULL DEFAULT 0,
  ch_attempts INTEGER NOT NULL DEFAULT 0,     -- finalized attempts on the current channel
  status TEXT NOT NULL,                       -- queued | sending | sent | delivered | dead | cancelled
  guard_stage TEXT,                           -- cancel at send-time if student has moved on
  manual INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  send_at INTEGER NOT NULL,                   -- earliest send time (already pushed out of quiet hours)
  next_attempt_at INTEGER,
  locked_until INTEGER,
  provider_id TEXT, receipt_due_at INTEGER,
  sent_at INTEGER, delivered_at INTEGER,
  last_error TEXT, last_error_code TEXT, cancel_reason TEXT, resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_notif_due ON notifications(status, send_at);
CREATE INDEX IF NOT EXISTS ix_notif_student ON notifications(student_id);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY, notification_id INTEGER NOT NULL, channel TEXT, address TEXT,
  attempt_no INTEGER, at INTEGER, outcome TEXT, code TEXT, error TEXT, provider_id TEXT
);

-- "Mock provider": what a real SMS/WhatsApp/email gateway would have been asked to send (the outbox view).
CREATE TABLE IF NOT EXISTS provider_log (
  idempotency_key TEXT PRIMARY KEY, provider_id TEXT, channel TEXT, address TEXT,
  subject TEXT, body TEXT, created_at INTEGER, receipt_outcome TEXT
);

CREATE TABLE IF NOT EXISTS student_events (
  id INTEGER PRIMARY KEY, student_id INTEGER, at INTEGER, type TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS ix_events_student ON student_events(student_id, at);

CREATE TABLE IF NOT EXISTS answers (
  student_id INTEGER, question_id TEXT, value TEXT, answered_at INTEGER,
  PRIMARY KEY (student_id, question_id)
);
CREATE TABLE IF NOT EXISTS app_sessions (token TEXT PRIMARY KEY, student_id INTEGER, created_at INTEGER);

-- Stage 6 inputs (in production these come from the main Alcovia DB / app events)
CREATE TABLE IF NOT EXISTS study_logs (student_id INTEGER, day TEXT, created_at INTEGER, PRIMARY KEY (student_id, day));
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY, student_id INTEGER, title TEXT, scheduled_at INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled'   -- scheduled | attended | missed
);

CREATE TABLE IF NOT EXISTS system_log (id INTEGER PRIMARY KEY, at INTEGER, level TEXT, message TEXT, acknowledged_at INTEGER);
`;

export function openDb(file = process.env.DB_PATH || './data/app.db') {
  if (db) { try { db.close(); } catch {} }
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function getDb() {
  if (!db) openDb();
  return db;
}

export const q = {
  get: (sql, ...p) => getDb().prepare(sql).get(...p),
  all: (sql, ...p) => getDb().prepare(sql).all(...p),
  run: (sql, ...p) => getDb().prepare(sql).run(...p),
};

// Run fn inside BEGIN IMMEDIATE ... COMMIT. Nested calls join the outer transaction.
let depth = 0;
export function tx(fn) {
  const d = getDb();
  if (depth > 0) return fn();
  d.exec('BEGIN IMMEDIATE');
  depth++;
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {}
    throw e;
  } finally {
    depth--;
  }
}
