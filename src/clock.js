// Virtual clock + timezone helpers.
// All timestamps are UTC epoch ms. IST logic is pure arithmetic on a fixed offset, so the result never
// depends on the server's TZ environment variable (non-negotiable #3). IST has no DST, so a fixed offset is exact.
import { q } from './db.js';

const HOUR = 3600_000, DAY = 86_400_000;
export { HOUR, DAY };
export const MIN = 60_000;

let offsetMs = null;

function loadOffset() {
  if (offsetMs === null) {
    const r = q.get("SELECT value FROM settings WHERE key='clock_offset_ms'");
    offsetMs = r ? Number(JSON.parse(r.value)) : 0;
  }
  return offsetMs;
}
export function resetClockCache() { offsetMs = null; }

export const timeTravelEnabled = () => process.env.TIME_TRAVEL !== '0';

/** The system's "now". Real time + a persisted offset the admin can move forward to fast-forward the demo. */
export function now() { return Date.now() + loadOffset(); }

function saveOffset(v) {
  offsetMs = v;
  q.run("INSERT INTO settings(key,value) VALUES('clock_offset_ms',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(v));
}
export function setNow(ts) { if (!timeTravelEnabled()) throw new Error('time travel disabled'); saveOffset(ts - Date.now()); }
export function advance(ms) { setNow(now() + ms); }
export function resetClock() { saveOffset(0); }

// ---- IST (or any fixed-offset zone) helpers -------------------------------------------------------------------
export const DEFAULT_TZ_MIN = 330;

/** Local wall-clock parts for ts in the zone with the given offset (minutes east of UTC). */
export function parts(ts, tzMin = DEFAULT_TZ_MIN) {
  const d = new Date(ts + tzMin * MIN);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hour: d.getUTCHours(), min: d.getUTCMinutes(),
    day: d.toISOString().slice(0, 10),
  };
}
export const istDay = (ts, tzMin = DEFAULT_TZ_MIN) => parts(ts, tzMin).day;

/** Epoch ms for a local wall-clock time, e.g. localToTs('2026-12-14', 17, 0). */
export function localToTs(day, hour = 0, min = 0, tzMin = DEFAULT_TZ_MIN) {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d, hour, min) - tzMin * MIN;
}

export function fmt(ts, tzMin = DEFAULT_TZ_MIN) {
  if (ts == null) return '';
  const p = parts(ts, tzMin);
  const mon = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][p.m - 1];
  const h12 = ((p.hour + 11) % 12) + 1;
  return `${String(p.d).padStart(2, '0')} ${mon} ${h12}:${String(p.min).padStart(2, '0')} ${p.hour < 12 ? 'AM' : 'PM'} IST`;
}

/**
 * Quiet hours: notifications are allowed only in [startHour, endHour) local time.
 * Returns ts itself if allowed, otherwise the NEXT allowed instant (never skipped, never sent at night).
 *   due 10 PM  -> 8 AM next day        due 3 AM -> 8 AM same day        due 8:00 sharp -> 8:00
 */
export function nextAllowed(ts, { startHour = 8, endHour = 20, tzOffsetMin = DEFAULT_TZ_MIN } = {}) {
  const off = tzOffsetMin * MIN;
  const local = ts + off;
  const dayStart = Math.floor(local / DAY) * DAY;
  const h = (local - dayStart) / HOUR;
  if (h >= startHour && h < endHour) return ts;
  if (h < startHour) return dayStart + startHour * HOUR - off;
  return dayStart + DAY + startHour * HOUR - off;
}
export const isQuiet = (ts, cfg) => nextAllowed(ts, cfg) !== ts;
