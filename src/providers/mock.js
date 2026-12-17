// Mock gateway standing in for Razorpay-adjacent messaging vendors (MSG91/Gupshup/Twilio/Resend).
// It behaves like a real one: idempotency keys, permanent vs transient failures, async delivery receipts/bounces.
// Accepted messages are written to provider_log = the "outbox" the admin can inspect.
//
// Magic values for demos/tests:
//   phone ending 0000  -> invalid number (permanent)       phone ending 1111 + whatsapp -> not on WhatsApp (permanent)
//   phone ending 2222  -> accepted, then delivery fails asynchronously
//   email @bounce.test -> accepted, then bounces            email without "@" -> invalid address (permanent)
import { q } from '../db.js';
import { now } from '../clock.js';
import { getConfig } from '../config.js';

const PHONE = /^\+\d{11,14}$/;

export function send({ channel, to, subject, body, idempotencyKey }) {
  // 1) Idempotency: same key => same answer, no second message. This is what makes crash-after-send safe.
  const prior = q.get('SELECT * FROM provider_log WHERE idempotency_key=?', idempotencyKey);
  if (prior) return { ok: true, providerId: prior.provider_id, deduped: true };

  const cfg = getConfig().mock;
  if ((cfg.outages || []).includes(channel))
    return { ok: false, permanent: false, code: 'provider_unavailable', error: `${channel} gateway returned 503` };
  if (cfg.transientFailureRate > 0 && Math.random() < cfg.transientFailureRate)
    return { ok: false, permanent: false, code: 'timeout', error: 'gateway timeout' };

  if (channel === 'email') {
    if (!to || !to.includes('@') || to.endsWith('@fail.test'))
      return { ok: false, permanent: true, code: 'invalid_email', error: 'invalid email address' };
  } else {
    if (!to || !PHONE.test(to) || to.endsWith('0000'))
      return { ok: false, permanent: true, code: 'invalid_number', error: `invalid phone number ${to}` };
    if (channel === 'whatsapp' && to.endsWith('1111'))
      return { ok: false, permanent: true, code: 'not_on_whatsapp', error: 'recipient not registered on WhatsApp' };
  }
  const providerId = `${channel.slice(0, 3)}_${Math.random().toString(36).slice(2, 10)}`;
  let outcome = 'delivered';
  if (channel === 'email' && to.endsWith('@bounce.test')) outcome = 'bounced';
  if (channel !== 'email' && to.endsWith('2222')) outcome = 'failed_delivery';
  q.run(
    'INSERT INTO provider_log(idempotency_key,provider_id,channel,address,subject,body,created_at,receipt_outcome) VALUES(?,?,?,?,?,?,?,?)',
    idempotencyKey, providerId, channel, to, subject || null, body, now(), outcome,
  );
  return { ok: true, providerId, receiptInMs: cfg.receiptDelaySeconds * 1000 };
}

/** Delivery receipt, normally a vendor webhook. Here: polled from the mock log when it becomes due. */
export function receipt(providerId) {
  const r = q.get('SELECT receipt_outcome FROM provider_log WHERE provider_id=?', providerId);
  return r?.receipt_outcome || 'delivered';
}
