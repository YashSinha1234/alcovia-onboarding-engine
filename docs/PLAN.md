# Plan & reasoning — Alcovia Zero-Touch Onboarding Engine

> Interview-prep notes (the brief says "no separate design doc", so the formal write-up is DESIGN_DOC.md; this is the speaking-notes version).

## 0. The one-paragraph design
Every student is a row of **facts** (timestamps: paid, form done, app opened, first login, onboarded). The **stage is derived** from those facts, never stored. Every action the system takes is a row in a **transactional outbox** (`notifications`) written in the *same DB transaction* as the fact that caused it, with a UNIQUE `dedupe_key`. A 2-second **tick** moves timers (reminders, monitoring) and a **dispatcher** drains the outbox with retries, channel fallback and an idempotency key at the gateway. Because state lives in the DB and every effect is deduped, restarts, retries and double-clicks are harmless. The admin panel is a read/write view over the same tables, and every tunable (interval, quiet hours, max reminders, templates, question tree) is a DB setting.

## 1. Requirement → mechanism map
| Brief | Mechanism | Where |
|---|---|---|
| Two triggers behave the same, never twice | One `startStudent()`; `trigger_events.key` PRIMARY KEY (`payment:<id>`, trial key); students UNIQUE on parent-phone+name. `payment.captured` and `order.paid` both fire for one Razorpay payment, so both map to the same key | `pipeline.js` |
| Unique, secure, expiring link | 256-bit random token, only SHA-256 stored, TTL (default 72h), single-use (revoked on submit), scoped to one student, identical 404 for unknown/expired/used, rate limited | `notify.js`, `server.js` |
| Reminders every 4h + quiet hours 8–8 IST | `fu_next_at` column; `nextAllowed()` pure IST arithmetic (fixed +05:30, independent of server TZ). Due 10 PM → 8 AM next day, never skipped | `clock.js`, `followups.js` |
| No burst after 8 AM | Next reminder = **actual send time + interval**, not due time + interval | `followups.js` |
| Stale reminder never sent | `guard_stage`: dispatcher cancels at send time if student has moved on (parent submits at 11 PM, 8 AM reminder is cancelled) | `dispatcher.js` |
| Escalation | After `maxReminders` (6): one alert to CRO lead with delivery context → 2 slow parent-only nudges (24h) → stop + "gave up" flag in Needs attention | `followups.js` |
| Form submit notifies immediately | We host the form, so submit *is* the event (no polling). Signed `/webhooks/form` exists for Typeform/Tally | `server.js` |
| Installed / first login | App-reported facts: first OTP request from a known number = installed; OTP verified = first login. APK link click is tracked as a weak intent signal | `pipeline.js` |
| Adaptive questions, no contradictions | Pure resolver over answers; tags `sets/blocks`; blocked tag ⇒ never shown; edits prune stale answers; admin Save runs static analysis over all answer paths | `tree.js` |
| Editable without deploy | question tree, templates, config in DB, validated on save | `server.js` |
| Nothing fails silently | attempts logged per channel; transient → backoff (1/5/15 min) → fallback channel; permanent (invalid number) → immediate fallback; chain exhausted → `dead` + CRO told + Needs-attention; async bounces handled; loop exceptions go to `system_log` and the admin | `dispatcher.js`, `admin.js` |
| Idempotent & restart-safe | outbox rows + stable idempotency key `n<id>:<channel>:<attempt>`; rows stuck in `sending` are released after a lock timeout; tested by crashing between "gateway accepted" and "DB recorded" | `engine.test.js` |
| Stage always correct | derived function; no `stage` column | `stages.js` |
| Fast-forward time | persisted clock offset; +1h/+4h/⏭ next event/set IST time | `clock.js` |

## 2. Key decisions and the logic behind them
1. **Single process + SQLite + DB timers, not Redis/BullMQ/Temporal.** At Alcovia's scale (hundreds–low thousands of students) a queue system is more moving parts than value; the correctness comes from transactional outbox + dedupe keys, not from the queue tech. The migration to Postgres (`FOR UPDATE SKIP LOCKED`) is mechanical because claiming is already a conditional UPDATE.
2. **Derived stage.** Storing `stage` invites drift (a crash between "set stage" and "send message"). Facts are append-only truths; stage is a function. The admin panel calls the same function.
3. **Outbox in the same transaction as the fact.** Either "form completed AND app link queued AND timer reset" or nothing. This is why no student can be "lost" on restart.
4. **At-least-once + idempotent gateway key = effectively once.** Exactly-once delivery doesn't exist; I say so in the video. Residual risk: a real vendor that ignores idempotency keys (Twilio doesn't dedupe natively) could double-send in the crash window. Mitigation in production: send via vendor-side dedupe (client reference) or check delivery log before retry.
5. **Quiet hours enforced twice:** when scheduling (`send_at = nextAllowed(due)`) and again at send time (retries/clock jumps can't leak night messages).
6. **Why 6 reminders?** 4h interval inside a 12h window ≈ 3 waking reminders/day, so 6 ≈ 2 days. By then the cause is no longer forgetfulness (wrong number, wrong person, lost interest) and a *call* from the CRO converts better than a 7th SMS. Beyond that, WhatsApp/SMS fatigue risks blocks and sender reputation. Paid students are higher-value: if you want, lower `maxReminders` for payment-triggered students (small v2 change). Everything is configurable.
7. **CRO reminded every time (as specified) but not after escalation**, to avoid training the CRO to ignore the channel.
8. **Channel policy:** parent phone WhatsApp → SMS fallback (+ email on reminders 1, 4, 7); CRO WhatsApp → email. Config-editable.

## 3. LLM: where and where not
**Rule-based (deliberately):** branching/"what next", contradiction guard, quiet hours, who gets notified, escalation, stage. These must be deterministic, auditable and editable by ops; a wrong LLM call here would show an exam question to a non-exam kid or message a parent at night.
**LLM (v2, behind rules):** (a) classify *free-text* answers (e.g. "describe your idea") into tags from a closed vocabulary, validated against allowed tags, never able to remove a block; (b) personalise nudge wording within a template's constraints; (c) summarise context for CRO escalation ("what happened with this student" in 3 lines); (d) draft new question-tree variants for admins to review. Pattern: LLM proposes, rules dispose.

## 4. What I left out of v1 (say this confidently)
Real vendor adapters (interface is `send()/receipt()` in `providers/mock.js`) · Postgres/multi-instance · per-parent quiet hours/timezones · DLT/WhatsApp-template approval workflow · sibling disambiguation at login · real OTP · admin roles/audit UI (audit events are recorded) · email unsubscribe/consent preferences · LLM features · per-stage templates by language.

## 5. Metrics that say it's working
Funnel conversion & median time per step (paid→form, form→install, install→first login, login→onboarded) · % onboarded within 48h · reminders-before-completion (median) and which reminder # converts · delivery success per channel, fallback rate, dead-letter count (should be ~0 and trending down) · escalation/give-up rate · "stuck > 24h" count · Stage 6: % students with ≥5 logs/week, missed-session rate, 7-day reactivation after nudge · guardrails: opt-out/complaint rate, duplicate-message count (must be 0).

## 6. What breaks first at 10,000 students
1. SQLite single writer / single process tick → move to Postgres + `SKIP LOCKED`, several workers. 2. Tick scanning `students` for Stage 6 every 2s → index on `next_check_at`, or event-driven checks. 3. Gateway rate limits & cost: batch sends, per-vendor token bucket, priority queue (payment links before nudges). 4. Admin pipeline query returning all students → pagination/search. 5. 8 AM thundering herd: queued reminders all release at 8:00 → jitter send_at across 8:00–8:30. 6. Template/link storage growth: prune `provider_log`/events.

## 7. Free tooling & hosting (no cost)
- **Build/run:** Node 22, Express, built-in SQLite — no paid services, no API keys needed. Everything is mocked/sandboxed as the brief allows.
- **Code:** GitHub free repo (private or public — make it accessible to the reviewer).
- **Hosting (optional per brief):** Render **Free web service**. Caveats (verified): spins down after 15 min idle (~1 min cold start) and its filesystem is ephemeral, so SQLite data resets on restart/spin-down — fine for a seeded demo, say so in README. `render.yaml` included; set `ADMIN_PASSWORD`. Alternative: don't host, run locally and screen-record; hosting is "if you have one".
- **Video:** Loom's free Starter plan caps recordings at **5 min / 25 videos** (verified), but the brief asks for a 10–15 min Loom *in two parts* → record **two Looms of ≤5 min each plus an optional third** (Part 1 demo, Part 2 reasoning), or record the full 12–15 min with **OBS Studio** (free, no limit) and upload to YouTube *Unlisted* / Google Drive "anyone with link". Check the submission form accepts non-Loom links; if it must be Loom, use the two/three-clip approach.
- **Payments sandbox:** Razorpay test mode is free, but I'm simulating signed webhooks (same HMAC scheme), which is more reproducible for a reviewer.

## 8. Timeline (about 10–12 h if rebuilding by hand)
2h scaffold/schema/clock/outbox · 2h trigger+form+follow-ups · 1.5h dispatcher/retry/fallback/receipts · 1.5h question tree + validator · 1.5h admin UI · 1h Stage 6 · 1.5h tests · 1h README/video. (This repo is the finished result: know every file.)

## 9. Interview prep: likely live changes
- *"WhatsApp-first with email fallback"* → pure config: set `channels.parentPhone` to `["whatsapp","email"]` (Config tab). `addressFor()` already resolves the `email` channel to the parent's email, and the fallback/retry/audit path is the same as WhatsApp→SMS.
- *"Quiet hours per parent"* → add `quiet_tz/start/end` columns on `students`, pass to `nextAllowed(...)` in `enqueue` and `claim` (both already take a quiet-config object).
- *"Different reminder policy for paid vs trial"* → read `trigger_source` in `tickFollowups` for `maxReminders`.
- *"Add a stage"* → add a fact column, one line in `stageOf`, one entry in `stageFollowups` + templates.
- *Crash safety questions* → walk through `restart-safety` test.

## 10. Honest limitations to volunteer
Exactly-once is impossible; I do at-least-once with idempotency keys. Mock provider can't prove vendor behaviour. Admin outbox shows tokens in message bodies (mask in prod). Basic-auth admin is demo-grade. The 2s tick is fine at this scale but is polling; a Postgres `LISTEN/NOTIFY` or queue is the next step.
