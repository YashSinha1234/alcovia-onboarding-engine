# Video guide: what to record, how, and what to say

The brief wants **one video, 10–15 minutes, in two parts**: **Part 1 Demo** (a student from payment to onboarded, *including a reminder that falls in quiet hours and is pushed to 8 AM*) and **Part 2 Reasoning** (architecture and why, how duplicates and silent failures are stopped, how the question model works, what was left out, which metrics matter). Honest and clear beats polished.

## A. Recording options (free)
| Option | Limit | How |
|---|---|---|
| **Loom Starter** | 5 min per recording, 25 videos | Record **3 clips**: Part 1 (≤5), Part 2a (≤5), Part 2b (≤5). Share each with "anyone with the link". |
| **OBS Studio** | none | Display Capture + mic → Start Recording → upload to YouTube (Unlisted) or Google Drive (anyone with link). One 12–14 min file. |
Check with the recruiter that a non-Loom link is acceptable if you use OBS.

## B. Before you hit record (15 minutes)
1. Fresh state: stop the app, delete `data`, `npm start`. (Or Dashboard → *0. Clean slate*.)
2. Two windows: admin on the left (browser zoom 110–125%), `/app` in a narrow window on the right.
3. Close chat apps/notifications, silence your phone.
4. Do one dry run of the Guided demo, then reset again.
5. Open [DESIGN_DOC.pdf](DESIGN_DOC.pdf) at the architecture diagram and the notification-lifecycle diagram for Part 2.
6. Have a glass of water. Speak slower than feels natural.

## C. Part 1: Demo (≈6–7 min, narration)
> Say the words in quotes roughly; do not read robotically.

**0:00 Intro (20 s).** "Hi, I'm Yash. This is my take-home: a zero-touch onboarding and engagement engine. A student enters on payment or an admin trial, the parent gets a secure form link, then the app link, then adaptive in-app questions, then ongoing nudges, with nothing manual. In the next minutes I'll show one student end to end, then explain the design."
**0:20 Orientation (30 s).** Show the Dashboard: "Left is a guided demo that calls the same code as production. Right: live stage board, activity feed, KPIs. Payments, SMS, WhatsApp and email are mocked; the outbox tab shows what would have been sent. The clock at the top is virtual so I can fast-forward."
**0:50 Set the time.** Top bar → 17:30 → Set. "I'm setting the clock to 5:30 PM IST, so the 4-hour reminder will be due at 9:30 PM, which is quiet hours."
**1:10 Stage 1: payment + duplicates.** Pipeline → Simulate payment, tick duplicates. Point at the toast. "One signed Razorpay webhook plus the `order.paid` event Razorpay also sends and a retry. Result: one `started`, two `duplicate_ignored`. A database primary key on the payment id makes this impossible to get wrong. A trial granted twice behaves the same."
**2:00 Stage 2.** Outbox. "WhatsApp and email to the parent with a unique link, plus a CRO notification. The link is 256 bits random, only its hash is stored, it expires in 72 hours and is single use." Open the link: "The parent sees only the student's name."
**2:40 Stage 3: quiet hours (the key moment).** Click **+4h**. Show Notification history: "9:30 PM. The reminder exists but is *queued*, scheduled for 8:00 AM tomorrow. Not skipped, not sent at night." Show Outbox has nothing new. Click **⏭ next event**: "8:00 AM, now it goes to the parent and CRO." Mention: "next reminder is 4 hours after the *actual* send, so there is no catch-up burst."
**3:40 Stage 4.** Submit the parent form with a student number. "The submit *is* the event, no polling. The app link goes to the parent and the student; the stage moved; the same reminder rules continue until first login." Open `/app`: enter the number, Get OTP, login 123456. "How do we know it's installed? A sideloaded APK is invisible to a server until it runs, so the app reports: first OTP request equals installed, verified OTP equals first login."
**4:40 Stage 5.** Answer questions, **No** to exam. "No exam question and no exam content, ever." Click "change" on an earlier answer to show pruning. Show the question-tree editor quickly: "ops can edit this without a deploy."
**5:40 Stage 6.** Student drawer → add mentor session, **+1h**. "Missed session: student, parent and CRO are notified. Study-log nudges at 5 PM, parent at 7 PM; inactivity escalates to the CRO with context."
**6:20 Failure handling (optional 40 s).** Dashboard step 9. "WhatsApp is down: three failed tries with backoff, then automatic SMS fallback, every attempt visible. If every channel fails, the CRO is told to call and it shows in Needs attention."
**6:50 Close Part 1.** "That's the full journey. Next, how it works and why."

## D. Part 2: Reasoning (≈6–8 min)
**1. Architecture (1.5 min).** Show the architecture diagram. "One Node process, SQLite, a 2-second tick. A student is a set of *facts*, timestamps. The *stage is derived* from the facts, so the admin panel cannot disagree with reality. Everything the system wants to say is a row in an outbox written in the *same transaction* as the fact that caused it. Why not Redis or Temporal? At this scale a queue adds failure modes without adding correctness; correctness comes from the outbox and unique keys. At 10x it's Postgres with `SKIP LOCKED`."
**2. No duplicates, no silent failures (2 min).** Show the notification-lifecycle diagram. "Three layers of idempotency: trigger key, a UNIQUE dedupe key per message, and an idempotency key sent to the gateway. If the server dies after the gateway accepted but before we recorded it, the row is released after a lock timeout and retried with the same key, so the gateway doesn't send twice. I have a test that kills it at exactly that point. To be honest, it's at-least-once with idempotent effects; exactly-once doesn't exist. Failures: transient means backoff, then channel fallback; permanent such as an invalid number skips retries; all channels failed means dead letter, CRO told, Needs attention. Even engine exceptions are logged and shown."
**3. Quiet hours and reminders (45 s).** "Pure IST arithmetic, independent of server timezone, applied when scheduling and again at send time. A reminder is cancelled at send time if the student already moved on."
**4. Question decision model (1.5 min).** "A rule engine over a JSON tree stored in the database. Answers set or block tags. Anything carrying a blocked tag is never shown, even if a rule is sloppy. The path is recomputed from answers every time, so there's no stale cursor; editing an answer prunes the dependent ones. On Save the tree is validated and a static analysis walks every answer path. *Where would I use an LLM?* To classify free-text answers into a closed set of tags, personalise copy and summarise a stuck student for the CRO, always behind the rules. *Where not?* Branching, quiet hours, escalation: they must be deterministic, auditable and editable."
**5. Product judgment (1 min).** "Six reminders at four hours is about two days of waking hours; after that it's usually the wrong number or lost interest, so a CRO call beats a seventh SMS. The CRO is reminded each time as specified, but not after escalation, so they don't learn to ignore it. Then two slow parent-only nudges, then the automation stops and flags the student. All of that is configurable."
**6. Left out of v1 + metrics (1 min).** "Real gateways, Postgres, per-parent timezones, WhatsApp template approval, real OTP, sibling login, LLM features. Metrics: funnel conversion and time per step, delivery success per channel, fallback rate, dead letters, duplicate messages which must be zero, escalation rate, and for Stage 6 weekly log rate and missed-session rate."
**7. 10,000 students (30 s).** "SQLite's single writer, the monitoring scan, vendor rate limits, the 8 AM herd (add jitter), admin pagination."
**8. Close (10 s).** "Thanks for watching; happy to go deeper in the interview."

## E. Tips
- If you stumble, keep going; clarity matters more than perfection.
- Say what is mocked, out loud. Say what you would do next. That is judgment.
- Keep Part 1 moving: use the Guided demo buttons rather than typing.
- Total target: 12–14 minutes. Under 10 is also fine if it covers every required item.

## F. Checklist: did the video cover everything the brief lists?
- [ ] Student from payment to onboarded
- [ ] A reminder falling in quiet hours pushed to 8 AM
- [ ] Architecture and why
- [ ] How duplicate and silently-failed messages are stopped
- [ ] How the question decision model works (and LLM vs rules)
- [ ] What was left out of v1
- [ ] Which metrics show it's working
