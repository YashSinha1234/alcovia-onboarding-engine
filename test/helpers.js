import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, q } from '../src/db.js';
import { resetClockCache, setNow, advance, localToTs, now, MIN, HOUR } from '../src/clock.js';
import { seed } from '../src/seed.js';
import { runTick } from '../src/engine/tick.js';
import { setSetting, getConfig } from '../src/config.js';

export function fresh(file = ':memory:', at = ['2026-12-14', 17, 30]) {
  openDb(file); resetClockCache(); seed();
  if (at) setNow(localToTs(...at));
}
export function tmpDbFile() { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'alc-')), 'db.sqlite'); }
export function reopen(file) { openDb(file); resetClockCache(); }
export const cfg = (patch) => { const c = getConfig(); setSetting('config', { ...c, ...patch }); };
/** advance virtual time in small steps, ticking each step (like the real loop would) */
export function run(minutes, step = 5) {
  for (let m = 0; m < minutes; m += step) { advance(Math.min(step, minutes - m) * MIN); runTick(); }
}
export const outbox = () => q.all('SELECT * FROM provider_log ORDER BY rowid');
export const notifs = (where = '1=1', ...p) => q.all(`SELECT * FROM notifications WHERE ${where} ORDER BY id`, ...p);
export const lastLink = (kind = 'parent_link', pre = '/f/') => {
  const m = q.all('SELECT body FROM notifications WHERE kind=? ORDER BY id DESC', kind).map((r) => r.body).join(' ').match(new RegExp(pre.replace('/', '\\/') + '([\\w-]+)'));
  return m && m[1];
};
export { now, HOUR, MIN, localToTs, q };
