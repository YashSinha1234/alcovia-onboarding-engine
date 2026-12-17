// End-to-end scenario over HTTP against a running server (the same story as the Loom demo).
//   PORT=3000 npm start   (in another terminal)   then   npm run demo
const BASE = process.env.BASE || `http://localhost:${process.env.PORT || 3000}`;
const AUTH = 'Basic ' + Buffer.from(`${process.env.ADMIN_USER || 'admin'}:${process.env.ADMIN_PASSWORD || 'alcovia'}`).toString('base64');
const adm = async (p, method = 'GET', body) => (await fetch(`${BASE}/api/admin${p}`, { method, headers: { authorization: AUTH, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
const app = async (p, method = 'GET', body, tok) => (await fetch(`${BASE}/api/app${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok || ''}` }, body: body && JSON.stringify(body) })).json();
const say = (m) => console.log('\n▶ ' + m);
const stageOf = async (id) => (await adm('/pipeline')).students.find((s) => s.id === id)?.stage;
const phone = '98' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
const sphone = '97' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');

say('Set system clock to 5:30 PM IST (so the 4h reminder lands at 9:30 PM = quiet hours)');
const day = (await adm('/clock')).nowText; // just to show it works
const d = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
console.log((await adm('/clock', 'POST', { setIst: { day: d, hour: 17, min: 30 } })).nowText);

say('Razorpay webhook (+ duplicate/retry/order.paid deliveries)');
const pay = await adm('/simulate/payment', 'POST', { name: 'Aarav Mehta', parentName: 'Neha Mehta', parentPhone: phone, parentEmail: 'neha@example.com', duplicate: true });
console.log(pay.results.map((r) => `${r.event}: ${r.status}`).join('\n'));
const id = pay.results[0].studentId;
console.log('stage:', await stageOf(id));

say('Outbox: parent link (WhatsApp+email) and CRO notification');
let ob = (await adm('/outbox')).items;
console.log(ob.map((m) => `${m.channel} -> ${m.address}: ${m.body.slice(0, 80)}…`).join('\n'));
const link = ob.find((m) => m.body.includes('/f/')).body.match(/https?:\/\/\S+\/f\/[\w-]+/)[0];

say('+4h => reminder is DUE at 9:30 PM but must be held until 8:00 AM');
await adm('/clock', 'POST', { advanceMinutes: 240 });
let h = (await adm(`/students/${id}`)).notifications.find((n) => n.kind === 'reminder_form_parent' && n.role === 'parent');
console.log(`reminder #${h.id}: status=${h.status}, scheduled for ${new Date(h.send_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`);

say('Jump to next event (8:00 AM) => reminder goes out');
await adm('/clock', 'POST', { nextEvent: true });
h = (await adm(`/students/${id}`)).notifications.find((n) => n.id === h.id);
console.log('status:', h.status);

say('Parent opens the link and submits the form (+ student phone)');
const tok = link.split('/f/')[1];
console.log(await (await fetch(`${BASE}/f/${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parentName: 'Neha Mehta', grade: '10', studentPhone: sphone, language: 'English', contactTime: 'Evening', consent: true }) })).json());
console.log('second submit:', await (await fetch(`${BASE}/f/${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ consent: true }) })).json());
console.log('stage:', await stageOf(id));
ob = (await adm('/outbox')).items;
console.log('APK links sent to:', ob.filter((m) => m.body.includes('/d/')).map((m) => `${m.channel}:${m.address}`).join(', '));

say('Student opens the app (OTP request = installed) and logs in');
await app('/otp', 'POST', { phone: sphone });
console.log('stage after app open:', await stageOf(id));
const login = await app('/login', 'POST', { phone: sphone, otp: '123456' });
console.log('stage after login:', await stageOf(id));

say('Adaptive questions: student says NOT preparing for an exam');
const tk = login.token;
for (const [qid, v] of [['grade', '10'], ['exam_prep', 'no'], ['interests', ['business', 'design']], ['business_idea', 'yes'], ['business_pitch', 'Eco-friendly notebooks'], ['study_hours', 'lt1'], ['mentor_goal', 'accountability']]) {
  const st = (await app('/onboarding', 'GET', null, tk));
  console.log(`  asked: "${st.question?.text}"  -> ${JSON.stringify(v)}`);
  const r = await app('/onboarding/answer', 'POST', { questionId: qid, value: v }, tk);
  if (!r.ok) console.log('  !!', r);
}
const fin = await app('/onboarding', 'GET', null, tk);
console.log('content shown:', fin.content.map((c) => c.title).join(' | '));
console.log('exam content shown?', fin.content.some((c) => /exam/i.test(c.title)));
console.log('stage:', await stageOf(id));

say('Stage 6: schedule a mentor session, skip it, jump ahead');
await adm('/sessions', 'POST', { studentId: id, title: 'Mentor 1:1', inMinutes: 20 });
await adm('/clock', 'POST', { advanceMinutes: 60 });
const det = await adm(`/students/${id}`);
console.log(det.notifications.filter((n) => /session_missed|log_nudge/.test(n.kind)).map((n) => `${n.kind}/${n.role}: ${n.status}`).join('\n') || '(none yet)');

say('Needs attention list'); console.log((await adm('/attention')).items.map((i) => `${i.severity} ${i.type}: ${i.detail}`).join('\n') || 'all clear');
say('Funnel'); console.log((await adm('/metrics')).funnel.map((f) => `${f.step}: ${f.n}`).join('\n'));
await adm('/clock', 'POST', { reset: true });
console.log('\n✔ demo complete (clock reset to real time)');
