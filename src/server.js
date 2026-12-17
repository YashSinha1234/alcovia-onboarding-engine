import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, q } from './db.js';
import { seed } from './seed.js';
import { now, setNow, advance, resetClock, fmt, timeTravelEnabled, localToTs } from './clock.js';
import { getConfig, setSetting, getTemplates, DEFAULT_TEMPLATES, validateConfig, DEFAULTS } from './config.js';
import * as P from './engine/pipeline.js';
import * as A from './engine/admin.js';
import { validateTree, publicQuestion } from './engine/tree.js';
import { resolve as resolveTree } from './engine/tree.js';
import { runTick, nextEventAt } from './engine/tick.js';
import { stageOf } from './engine/stages.js';
import { logEvent } from './engine/notify.js';
import * as D from './engine/demo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, '..', 'public');
const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'demo_webhook_secret';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || 'alcovia';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  const ok = (res, data = {}) => res.json({ ok: true, ...data });
  const wrap = (fn) => (req, res) => { try { fn(req, res); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); if (!e.status) console.error(e); } };

  // ---- tiny in-memory rate limiter for public endpoints (token guessing / abuse)
  const hits = new Map();
  const limit = (max, windowMs = 60_000) => (req, res, next) => {
    const k = `${req.ip}:${req.path.split('/')[1]}`; const t = Date.now();
    const arr = (hits.get(k) || []).filter((x) => t - x < windowMs); arr.push(t); hits.set(k, arr);
    if (arr.length > max) return res.status(429).send('Too many requests');
    next();
  };

  // ====================================================== Stage 1: payment webhook (raw body for HMAC)
  app.post('/webhooks/razorpay', express.raw({ type: '*/*', limit: '1mb' }), wrap((req, res) => {
    const raw = req.body.toString('utf8');
    const sig = req.get('x-razorpay-signature') || '';
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return res.status(401).json({ ok: false, error: 'bad signature' });
    const body = JSON.parse(raw);
    if (!['payment.captured', 'order.paid'].includes(body.event)) return ok(res, { ignored: body.event });
    const pay = body.payload?.payment?.entity;
    if (!pay?.id) return res.status(400).json({ ok: false, error: 'no payment entity' });
    const n = pay.notes || {};
    // payment.captured and order.paid both fire for one payment; both map to the same key => one onboarding.
    const r = P.startStudent({ source: 'payment', eventKey: `payment:${pay.id}`, name: n.student_name, parentName: n.parent_name,
      parentPhone: n.parent_phone || pay.contact, parentEmail: n.parent_email || pay.email, studentPhone: n.student_phone, payload: body });
    runTick(); // react immediately; the periodic tick would also catch it
    ok(res, r);
  }));

  const json = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.path.startsWith('/webhooks/') ? next() : json(req, res, next))); // webhooks need the raw body for HMAC
  app.use(express.urlencoded({ extended: false }));

  // ====================================================== Stage 2/4: parent form (public, token-scoped)
  const page = (title, body) => `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f7f9;margin:0;padding:24px}main{max-width:460px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 1px 4px #0001}
label{display:block;margin:14px 0 4px;font-weight:600;font-size:14px}input,select{width:100%;padding:10px;border:1px solid #ccd;border-radius:8px;font-size:15px;box-sizing:border-box}
button{margin-top:18px;width:100%;padding:12px;background:#4f46e5;color:#fff;border:0;border-radius:8px;font-size:16px;cursor:pointer}.m{color:#666;font-size:13px}.err{color:#b91c1c}</style></head><body><main>${body}</main></body></html>`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  app.get('/f/:token', limit(30), (req, res) => {
    const row = P.lookupToken(req.params.token, 'form');
    // same response for unknown / expired / used / revoked: nothing to learn by guessing
    if (!row) return res.status(404).send(page('Link expired', '<h2>This link is invalid or has expired</h2><p class=m>Please contact your Alcovia Customer Relations Officer for a new link.</p>'));
    const s = P.getStudent(row.student_id);
    if (s.form_completed_at) return res.send(page('Done', '<h2>Already submitted</h2><p>Thank you! The app link has been sent.</p>'));
    res.send(page('Alcovia onboarding', `<h2>Welcome to Alcovia</h2><p class=m>Onboarding for <b>${esc(s.name)}</b></p>
<form id=f><label>Your name</label><input name=parentName value="${esc(s.parent_name)}" required>
<label>${esc(s.name)}'s grade</label><select name=grade><option>8</option><option>9</option><option>10</option><option>11</option><option>12</option></select>
<label>${esc(s.name)}'s mobile number (optional, we will send the app link)</label><input name=studentPhone inputmode=tel placeholder="98XXXXXXXX">
<label>Preferred language</label><select name=language><option>English</option><option>Hindi</option></select>
<label>Best time to contact you</label><select name=contactTime><option>Morning</option><option>Afternoon</option><option>Evening</option></select>
<label style="font-weight:400"><input type=checkbox name=consent style="width:auto"> I consent to Alcovia contacting me and my child about the program.</label>
<button>Submit</button><p id=msg class=err></p></form>
<script>document.getElementById('f').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));d.consent=!!d.consent;
const r=await fetch('/f/${esc(req.params.token)}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});const j=await r.json();
if(j.ok){document.querySelector('main').innerHTML='<h2>Thank you!</h2><p>We have sent the Alcovia app download link to your phone. You can close this page.</p>'}else document.getElementById('msg').textContent=j.error==='consent_required'?'Please tick the consent box.':'This link is invalid or has expired.'}</script>`));
  });
  app.post('/f/:token', limit(20), wrap((req, res) => {
    const r = P.completeForm(req.params.token, req.body || {});
    if (r.ok) runTick();
    res.status(r.ok ? 200 : r.error === 'consent_required' ? 400 : 404).json(r);
  }));
  // Optional: external form tools (Typeform/Tally) can call this signed webhook instead of our hosted form.
  app.post('/webhooks/form', express.raw({ type: '*/*' }), wrap((req, res) => {
    const raw = req.body.toString('utf8');
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
    if (req.get('x-signature') !== expected) return res.status(401).json({ ok: false });
    const b = JSON.parse(raw);
    const r = P.completeForm(b.token, { ...b, consent: true });
    if (r.ok) runTick();
    res.json(r);
  }));
  app.get('/d/:token', limit(60), (req, res) => {
    const url = P.downloadRedirect(req.params.token);
    if (!url) return res.status(404).send(page('Link expired', '<h2>This link has expired</h2>'));
    res.redirect(url);
  });

  // ====================================================== Student app (simulator talks to these exactly like the APK would)
  const appAuth = (req, res, next) => {
    const s = P.sessionStudent((req.get('authorization') || '').replace(/^Bearer /, ''));
    if (!s) return res.status(401).json({ ok: false, error: 'unauthorized' });
    req.student = s; next();
  };
  app.post('/api/app/otp', limit(20), wrap((req, res) => { const r = P.appOtpRequest(req.body.phone); if (r.ok) runTick(); res.json(r); }));
  app.post('/api/app/login', limit(20), wrap((req, res) => { const r = P.appLogin(req.body.phone, req.body.otp); if (r.ok) runTick(); res.status(r.ok ? 200 : 401).json(r); }));
  app.get('/api/app/onboarding', appAuth, wrap((req, res) => ok(res, { ...P.onboardingState(req.student.id), stage: stageOf(P.getStudent(req.student.id)) })));
  app.post('/api/app/onboarding/answer', appAuth, wrap((req, res) => {
    const r = P.submitAnswer(req.student.id, req.body.questionId, req.body.value);
    if (r.ok) runTick();
    res.status(r.ok ? 200 : 400).json({ ...r, state: P.onboardingState(req.student.id) });
  }));
  app.get('/api/app/question/:id', appAuth, wrap((req, res) => { const t = P.getTree().questions.find((x) => x.id === req.params.id); const st = P.onboardingState(req.student.id); if (!t || !(req.params.id in st.answers)) return res.status(404).json({ ok: false }); ok(res, { question: publicQuestion(t) }); }));
  app.post('/api/app/log', appAuth, wrap((req, res) => { P.recordStudyLog(req.student.id); ok(res); }));
  app.get('/api/app/sessions', appAuth, wrap((req, res) => ok(res, { sessions: q.all('SELECT * FROM sessions WHERE student_id=? ORDER BY scheduled_at', req.student.id) })));
  app.post('/api/app/sessions/:id/join', appAuth, wrap((req, res) => ok(res, { joined: P.joinSession(Number(req.params.id)) })));

  // ====================================================== Admin
  const auth = (req, res, next) => {
    const h = req.get('authorization') || '';
    const [u, p] = Buffer.from(h.replace(/^Basic /, ''), 'base64').toString().split(':');
    const good = (a, b) => a && b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    if (good(u, ADMIN_USER) && good(p, ADMIN_PASS)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Alcovia admin"').status(401).send('Auth required');
  };
  app.get('/admin', auth, (_, res) => res.sendFile(path.join(PUB, 'admin.html')));
  const admin = express.Router();
  admin.use(auth);
  app.use('/api/admin', admin);

  admin.get('/pipeline', wrap((_, res) => ok(res, A.pipeline())));
  admin.get('/attention', wrap((_, res) => ok(res, { items: A.needsAttention() })));
  admin.get('/notifications', wrap((_, res) => ok(res, { items: A.notificationFeed() })));
  admin.get('/outbox', wrap((_, res) => ok(res, { items: A.outbox() })));
  admin.get('/metrics', wrap((_, res) => ok(res, A.metrics())));
  admin.get('/students/:id', wrap((req, res) => { const d = A.studentDetail(Number(req.params.id)); d ? ok(res, d) : res.status(404).json({ ok: false }); }));
  admin.post('/students/:id/pause', wrap((req, res) => { P.setPaused(Number(req.params.id), true); ok(res); }));
  admin.post('/students/:id/resume', wrap((req, res) => { P.setPaused(Number(req.params.id), false); runTick(); ok(res); }));
  admin.post('/students/:id/resend', wrap((req, res) => { const r = P.resendStep(Number(req.params.id), { force: !!req.body.force }); runTick(); ok(res, r); }));
  admin.post('/students/:id/contact', wrap((req, res) => { P.updateContact(Number(req.params.id), req.body); ok(res); }));
  admin.post('/notifications/:id/resolve', wrap((req, res) => { q.run('UPDATE notifications SET resolved_at=? WHERE id=?', now(), Number(req.params.id)); ok(res); }));
  admin.post('/system-log/:id/ack', wrap((req, res) => { q.run('UPDATE system_log SET acknowledged_at=? WHERE id=?', now(), Number(req.params.id)); ok(res); }));

  admin.post('/trials', wrap((req, res) => {
    const b = req.body;
    const r = P.startStudent({ source: 'trial', eventKey: null, ...b, payload: { by: 'admin' } });
    runTick(); ok(res, r);
  }));
  // Demo helper: produces a correctly SIGNED Razorpay-style webhook and posts it to our own endpoint.
  admin.post('/simulate/payment', wrap(async (req, res) => {
    const b = req.body;
    const id = b.paymentId || `pay_${crypto.randomBytes(5).toString('hex')}`;
    const mk = (event) => JSON.stringify({ event, payload: { payment: { entity: { id, amount: 4999900, currency: 'INR', contact: b.parentPhone, email: b.parentEmail,
      notes: { student_name: b.name, parent_name: b.parentName, parent_phone: b.parentPhone, parent_email: b.parentEmail, student_phone: b.studentPhone } } } } });
    const results = [];
    for (const ev of b.duplicate ? ['payment.captured', 'order.paid', 'payment.captured'] : ['payment.captured']) {
      const raw = mk(ev);
      const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
      const r = await fetch(`http://127.0.0.1:${PORT}/webhooks/razorpay`, { method: 'POST', headers: { 'x-razorpay-signature': sig, 'content-type': 'application/json' }, body: raw });
      results.push({ event: ev, ...(await r.json()) });
    }
    ok(res, { paymentId: id, results });
  }));

  // ---- config / templates / question tree (no deploy needed)
  admin.get('/config', wrap((_, res) => ok(res, { config: getConfig(), defaults: DEFAULTS })));
  admin.put('/config', wrap((req, res) => {
    const errs = validateConfig(req.body);
    if (errs.length) return res.status(400).json({ ok: false, error: errs.join('; ') });
    setSetting('config', req.body, 'admin'); ok(res);
  }));
  admin.get('/templates', wrap((_, res) => ok(res, { templates: getTemplates(), defaults: DEFAULT_TEMPLATES })));
  admin.put('/templates', wrap((req, res) => {
    for (const [k, v] of Object.entries(req.body)) if (!v || typeof v.body !== 'string' || !v.body.trim()) return res.status(400).json({ ok: false, error: `template ${k} needs a body` });
    setSetting('templates', req.body, 'admin'); ok(res);
  }));
  admin.get('/tree', wrap((_, res) => ok(res, { tree: P.getTree() })));
  admin.post('/tree/validate', wrap((req, res) => ok(res, validateTree(req.body))));
  admin.put('/tree', wrap((req, res) => {
    const v = validateTree(req.body);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.errors.join('; '), validation: v });
    setSetting('question_tree', { ...req.body, version: (P.getTree().version || 0) + 1 }, 'admin'); ok(res, { validation: v });
  }));
  admin.post('/tree/preview', wrap((req, res) => { const r = resolveTree(req.body.tree || P.getTree(), req.body.answers || {}); ok(res, { next: r.next, done: r.done, content: r.content, blocked: r.blocked, path: r.path }); }));


  // ---- dashboard + guided demo (call the same business functions as the real endpoints)
  admin.get('/dashboard', wrap((_, res) => ok(res, D.dashboard())));
  admin.post('/reset', wrap((_, res) => { D.resetAll(); ok(res); }));
  admin.post('/demo/parent-submit', wrap((req, res) => { const r = D.parentSubmitsForm(Number(req.body.studentId)); runTick(); res.json(r); }));
  admin.post('/demo/student-login', wrap((req, res) => { const r = D.studentLogsIn(Number(req.body.studentId)); runTick(); res.json(r); }));
  admin.post('/demo/student-answers', wrap((req, res) => { const r = D.studentAnswersAll(Number(req.body.studentId), req.body.examPrep || 'no'); runTick(); res.json(r); }));
  admin.post('/demo/student-log', wrap((req, res) => { P.recordStudyLog(Number(req.body.studentId)); ok(res); }));
  admin.get('/cros', wrap((_, res) => ok(res, { cros: q.all('SELECT * FROM cros ORDER BY id') })));
  admin.put('/cros/:id', wrap((req, res) => {
    const b = req.body; const id = Number(req.params.id);
    const cur = q.get('SELECT is_lead FROM cros WHERE id=?', id);
    if (cur?.is_lead && !b.isLead) return res.status(400).json({ ok: false, error: 'There must always be one lead: mark another CRO as lead instead.' });
    if (b.isLead) q.run('UPDATE cros SET is_lead=0');
    q.run('UPDATE cros SET name=?, phone=?, email=?, is_lead=? WHERE id=?', b.name, P.normPhone(b.phone), b.email, b.isLead ? 1 : 0, id);
    logEvent(0, 'cro_updated', { id }); ok(res);
  }));

  // ---- demo controls
  admin.get('/clock', wrap((_, res) => ok(res, { now: now(), nowText: fmt(now()), real: Date.now(), enabled: timeTravelEnabled(), nextEventAt: nextEventAt(), nextEventText: fmt(nextEventAt()) })));
  admin.post('/clock', wrap((req, res) => {
    const b = req.body;
    if (b.reset) resetClock();
    else if (b.nextEvent) { const t = nextEventAt(); if (t) setNow(t); }
    else if (b.setIst) setNow(localToTs(b.setIst.day, b.setIst.hour, b.setIst.min || 0));
    else if (b.advanceMinutes) advance(b.advanceMinutes * 60000);
    const out = runTick();
    ok(res, { now: now(), nowText: fmt(now()), tick: out });
  }));
  admin.post('/tick', wrap((_, res) => ok(res, { tick: runTick() })));
  admin.post('/sessions', wrap((req, res) => { ok(res, { id: P.addSession(Number(req.body.studentId), req.body.title || 'Mentor session', now() + (req.body.inMinutes ?? 60) * 60000) }); }));
  admin.post('/mock', wrap((req, res) => { const c = getConfig(); setSetting('config', { ...c, mock: { ...c.mock, ...req.body } }, 'admin'); ok(res); }));

  app.use(express.static(PUB, { index: false, extensions: ['html'] }));
  app.get('/', (_, res) => res.redirect('/admin'));
  app.get('/healthz', (_, res) => res.json({ ok: true, now: fmt(now()) }));
  return app;
}

export function startServer() {
  openDb();
  seed();
  const app = buildApp();
  runTick(); // catch-up after a restart: due reminders / stale locks are handled before anything else
  setInterval(() => runTick(), 2000);
  return app.listen(PORT, () => console.log(`Alcovia engine on :${PORT}  (admin: /admin  user=${ADMIN_USER})`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) startServer();
