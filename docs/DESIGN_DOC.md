# Alcovia Zero-Touch Onboarding & Engagement Engine: Design Document

*Founding Engineer take-home. Everything needed to understand, run, defend and extend the project, from the problem to the last design trade-off.*

**Contents:** 1 Problem · 2 Goals & requirement traceability · 3 Architecture · 4 Tools & why · 5 Data model (ER) · 6 Core workflows · 7 Algorithms & key logic · 8 Reliability analysis · 9 Security · 10 Admin panel · 11 Configuration · 12 API reference · 13 Testing · 14 Metrics · 15 LLM use · 16 Scaling & roadmap · 17 Assumptions & v1 cuts · 18 Repository map · 19 Glossary

---
## 1. Problem statement

Alcovia runs a program for teens. Every student involves **three people**: the *student*, their *parent*, and a *Customer Relations Officer (CRO)*. Today, moving a student from "paid" to "actively using the app", and then keeping them engaged, relies on people chasing each other by hand: sending forms, reminding parents, sharing APK links, checking who logged in, nudging missed study logs.

**The ask:** design and build an engine that runs this end to end with *zero manual touch*, with an **admin panel** as the single place to configure, watch and step in.

**What makes it hard** is not the happy path. It is that the system sends messages to real people on a schedule, so it must be:

| Hard property | Why it matters |
|---|---|
| **Idempotent** | Webhooks are retried, admins double-click. One student must never be onboarded twice or messaged twice. |
| **Restart-safe** | A server restart mid-flow must lose no student and send no duplicate. |
| **Timezone-correct** | Nothing may be sent to a parent at 3 AM, regardless of where the server runs. |
| **Never silent** | A failed SMS must be retried, fall back to another channel and be visible to ops. |
| **Always truthful** | The stage on the admin panel must equal reality. |
| **Secure** | Parent links are unique, expiring and expose nothing about other students. |

## 2. Goals and requirement traceability

### 2.1 The six stages and how each is implemented
| Stage | Brief | Implementation | Code |
|---|---|---|---|
| 1 Trigger | Payment webhook or admin trial; same flow; never twice | `startStudent()` for both; `trigger_events.key` PK; unique student key | `pipeline.js` |
| 2 Parent link | Unique secure link by SMS/WhatsApp + email; notify CRO | Token minted + 3 outbox rows in one transaction | `pipeline.js`, `notify.js` |
| 3 Follow-ups | Every 4h to parent + CRO; quiet hours 8–8 IST; escalation; configurable | `fu_next_at` timers, `nextAllowed()`, escalation phases, all settings in DB | `followups.js`, `clock.js` |
| 4 Form → app | Instant notification; APK link to parent+student; same follow-ups; detect install/login | Hosted form (submit *is* the event); app-reported facts; same follow-up engine | `pipeline.js` |
| 5 Adaptive onboarding | Decision model, never contradict, editable without deploy, LLM vs rules | Rule/tag resolver over a JSON tree stored in DB; static analysis on save | `tree.js` |
| 6 Monitoring | Log nudges, missed sessions, inactivity escalation | Rules over facts, each action a deduped notification | `monitor.js` |

### 2.2 Admin panel requirements
| Requirement | Where |
|---|---|
| See every student's stage and how long stuck | Dashboard board, Pipeline tab |
| Full notification history (channel, delivered/failed, when) | Notification history tab; per-student drawer with every attempt |
| Grant trials; pause/resume; manual resend | Pipeline + student drawer |
| Configure intervals, quiet hours, escalation, templates, question tree | Config, Templates, Onboarding questions tabs; CRO team editor |
| "Needs attention": failed sends, stuck students, bounces, invalid numbers | Needs attention tab (badge on the tab) |

### 2.3 The five non-negotiables
1. **Nothing fails silently** → attempts table, retry/fallback/dead chain, CRO alert, needs-attention, `system_log` for engine exceptions.
2. **Idempotent & restart-safe** → transactional outbox + UNIQUE dedupe keys + gateway idempotency keys + stale-lock release.
3. **Correct timezones** → UTC timestamps; IST by fixed-offset arithmetic, never the server's local zone.
4. **Secure links** → 256-bit random, hashed at rest, expiring, single-use, identical 404s, rate limited.
5. **Data correctness** → the stage is a pure function of recorded facts.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Outside
    RZP[Razorpay\npayment webhook]
    PAR[Parent\nbrowser]
    STU[Student app\nAPK / simulator]
    ADM[Admin\nbrowser]
    GW[SMS / WhatsApp / Email\ngateways MOCKED]
  end
  subgraph Engine["Node.js process (one deployable)"]
    API[Express API\nwebhooks · form · app · admin]
    TICK[Tick loop\nevery 2 s]
    FU[Follow-up engine]
    MON[Monitoring engine]
    TREE[Question-tree resolver]
    DISP[Dispatcher\nclaim · send · retry · fallback · receipts]
  end
  DB[(SQLite\nfacts · outbox · config)]
  RZP -->|signed webhook| API
  PAR -->|token link /f/:token| API
  STU -->|OTP, login, answers, logs| API
  ADM -->|Basic auth + JSON| API
  API <--> DB
  TICK --> FU & MON & DISP
  FU <--> DB
  MON <--> DB
  API --> TREE
  TREE <--> DB
  DISP <--> DB
  DISP -->|idempotency key| GW
  GW -->|delivery receipt / bounce| DISP
```

**Design in one paragraph.** A student is a row of **facts** (timestamps). The **stage is derived** from the facts. Every action the system takes is written as a row in a **transactional outbox** (`notifications`) inside the *same transaction* as the fact that caused it, with a UNIQUE `dedupe_key`. A **tick loop** advances timers (reminders, monitoring); a **dispatcher** drains the outbox with retries, channel fallback and gateway idempotency keys. All behaviour-changing numbers, texts and the question tree live in the database, editable from the admin panel.

### 3.1 Why this shape
| Decision | Alternative | Why this |
|---|---|---|
| One process, DB-backed timers | Redis + BullMQ, Temporal, cron per student | At hundreds–thousands of students a queue adds failure modes without adding correctness. Correctness comes from the outbox + dedupe keys, not queue tech. |
| SQLite (`node:sqlite`) | Postgres | Zero setup and zero native deps for the reviewer; claim logic is already a conditional UPDATE so the move to Postgres `SKIP LOCKED` is mechanical. |
| Derived stage | Stored `stage` column | A stored stage can drift from the facts if a crash lands between "set stage" and "send message". |
| Outbox in the same transaction | Send inline in the request | Inline sends lose messages on crash or send twice on retry. |
| Poll with a 2 s tick | Per-student timers | Timers in memory die on restart; a column (`fu_next_at`) does not. |

## 4. Tools and why (all free)
| Tool | Role | Why |
|---|---|---|
| **Node.js 22 LTS** | Runtime | Built-in SQLite, test runner, `fetch`, crypto. No build step. |
| **Express 4** | HTTP server | Only runtime dependency; familiar. |
| **SQLite via `node:sqlite`** | Database (WAL mode) | No install, one file, transactions with `BEGIN IMMEDIATE`. |
| **Vanilla HTML/CSS/JS** | Admin panel, parent form, student app simulator | No framework or build; reviewers can read it. |
| **`node:test`** | 19 tests | Built in; no dependency. |
| **HMAC-SHA256** (`crypto`) | Webhook signature (Razorpay scheme) | Real verification, constant-time compare. |
| **Mock gateway** (`providers/mock.js`) | SMS/WhatsApp/email | Brief allows mocks; supports failure injection and idempotency like a real vendor. |
| **Mermaid** | Diagrams in this doc | Renders on GitHub. |
| **Playwright + Chrome (dev only)** | Screenshots in `docs/screenshots` | Not a runtime dependency. |
| **GitHub** | Code hosting | Free. |
| **Render free web service** | Optional hosting | Free; caveat: sleeps after 15 min idle and has an ephemeral disk (data resets). |
| **OBS Studio / Loom free** | Video | Loom free is limited to 5 min per recording; OBS has no limit. |

Total cost: **₹0**. No API keys required.

## 5. Data model

```mermaid
erDiagram
  CROS ||--o{ STUDENTS : "assigned to"
  STUDENTS ||--o{ TRIGGER_EVENTS : "started by"
  STUDENTS ||--o{ TOKENS : "owns links"
  STUDENTS ||--o{ NOTIFICATIONS : "receives"
  NOTIFICATIONS ||--o{ ATTEMPTS : "tried via"
  NOTIFICATIONS ||--o| PROVIDER_LOG : "accepted as"
  STUDENTS ||--o{ STUDENT_EVENTS : "audit trail"
  STUDENTS ||--o{ ANSWERS : "answers"
  STUDENTS ||--o{ APP_SESSIONS : "logs in"
  STUDENTS ||--o{ STUDY_LOGS : "submits"
  STUDENTS ||--o{ SESSIONS : "mentor sessions"
  CROS {
    int id PK
    text name
    text phone
    text email
    int is_lead "receives escalations"
  }
  STUDENTS {
    int id PK
    text student_key UK "parent phone + name"
    text name
    text parent_phone
    text parent_email
    text student_phone
    int cro_id FK
    text trigger_source "payment|trial"
    int created_at
    int paid_at
    int form_completed_at
    int apk_clicked_at
    int app_installed_at
    int first_login_at
    int onboarding_completed_at
    int last_active_at
    int paused
    text fu_stage "stage reminders are armed for"
    int fu_count
    int fu_next_at "next reminder due"
    int escalated_at
    int fu_exhausted_at
  }
  TRIGGER_EVENTS {
    text key PK "payment:pay_id or trial:key"
    text source
    int student_id
    text payload
  }
  TOKENS {
    text hash PK "SHA-256 of token"
    int student_id
    text kind "form|download"
    int expires_at
    int revoked_at
  }
  NOTIFICATIONS {
    int id PK
    int student_id FK
    text role "parent|parent_email|student|cro|lead"
    text kind "template key"
    text dedupe_key UK
    text body
    text chain "channel fallback order"
    int chain_idx
    int ch_attempts
    text status "queued|sending|sent|delivered|dead|cancelled"
    text guard_stage
    int send_at "after quiet hours"
    int next_attempt_at
    int locked_until
    text last_error_code
  }
  ATTEMPTS {
    int id PK
    int notification_id FK
    text channel
    text address
    int attempt_no
    text outcome "accepted|transient_failure|permanent_failure|bounced"
    text code
  }
  PROVIDER_LOG {
    text idempotency_key PK
    text provider_id
    text channel
    text address
    text body
    text receipt_outcome
  }
  STUDENT_EVENTS {
    int id PK
    int student_id
    int at
    text type
    text detail
  }
  ANSWERS {
    int student_id PK
    text question_id PK
    text value
  }
  SESSIONS {
    int id PK
    int student_id
    text title
    int scheduled_at
    text status "scheduled|attended|missed"
  }
  STUDY_LOGS {
    int student_id PK
    text day PK
  }
  APP_SESSIONS {
    text token PK
    int student_id
  }
```
Plus `settings` (key → JSON: `config`, `templates`, `question_tree`, `clock_offset_ms`), `config_history` (audit of every change) and `system_log` (engine exceptions).

**Timestamps** are integer UTC epoch milliseconds everywhere.

### 5.1 The derived stage
```mermaid
stateDiagram-v2
  [*] --> AWAITING_PARENT_FORM: payment or trial
  AWAITING_PARENT_FORM --> AWAITING_APP_INSTALL: form_completed_at set
  AWAITING_APP_INSTALL --> AWAITING_FIRST_LOGIN: app_installed_at set
  AWAITING_FIRST_LOGIN --> ONBOARDING_QUESTIONS: first_login_at set
  ONBOARDING_QUESTIONS --> ACTIVE: onboarding_completed_at set
  ACTIVE --> ACTIVE: Stage 6 monitoring
```
`stageOf(student)` is the only definition. There is no `stage` column and no code anywhere writes "stage = X".

## 6. Core workflows

### 6.1 Stages 1–2: trigger and parent link
```mermaid
sequenceDiagram
  participant R as Razorpay / Admin
  participant API as Express
  participant DB as SQLite
  participant T as Tick + Dispatcher
  participant P as Parent
  R->>API: payment.captured (HMAC signed) or "Grant trial"
  API->>API: verify signature (constant time)
  API->>DB: BEGIN
  API->>DB: INSERT OR IGNORE trigger_events(key)
  alt key already exists (retry, order.paid, double click)
    API-->>R: 200 duplicate_ignored
  else new
    API->>DB: INSERT student (UNIQUE student_key)
    API->>DB: mint token (hash only), 3 outbox rows, arm follow-up timer
    API->>DB: COMMIT
    API-->>R: 200 started
  end
  T->>DB: claim queued rows whose send_at <= now
  T->>P: WhatsApp (fallback SMS) + email with /f/token
  T->>DB: record attempt, status sent, then delivered on receipt
```

### 6.2 Stage 3: reminders and quiet hours
```mermaid
flowchart TD
  A[fu_next_at <= now and not paused] --> B{stage still the one armed?}
  B -- no --> R[reset timer for new stage]
  B -- yes --> C{reminders < max?}
  C -- yes --> D[enqueue reminder for parent + CRO\nsend_at = nextAllowed due]
  D --> E[fu_next_at = send_at + interval]
  C -- no --> F{already escalated?}
  F -- no --> G[enqueue ONE escalation to CRO lead\nwith delivery context]
  G --> H[next check in 24 h]
  F -- yes --> I{post-escalation nudges left?}
  I -- yes --> J[parent-only slow reminder, every 24 h]
  I -- no --> K[stop timer, mark exhausted\nshows in Needs attention]
```
**Worked example** (payment at 5:30 PM IST, interval 4 h, max 6, quiet 8 AM–8 PM):

| Event | Due | Sent | Note |
|---|---|---|---|
| Parent link | 17:30 d1 | 17:30 d1 | inside window |
| Reminder 1 | 21:30 d1 | **08:00 d2** | held, not skipped, not sent at night |
| Reminder 2 | 12:00 d2 | 12:00 d2 | next = actual send + 4 h (no catch-up burst) |
| Reminder 3 | 16:00 d2 | 16:00 d2 | |
| Reminder 4 | 20:00 d2 | **08:00 d3** | 20:00 is outside [8, 20) |
| Reminders 5, 6 | 12:00, 16:00 d3 | same | |
| Escalation to CRO lead | 20:00 d3 | 08:00 d4 | one alert with context; then slow parent-only nudges (24 h × 2), then stop and flag |

If the parent submits the form *at any point before a queued reminder is sent*, the dispatcher cancels that reminder at send time (`guard_stage`, reason `student_moved_on`).

### 6.3 Stage 4: form → app install → first login
```mermaid
sequenceDiagram
  participant P as Parent
  participant API as Express
  participant DB as SQLite
  participant S as Student app
  P->>API: POST /f/:token (consent, student number)
  API->>DB: BEGIN: verify token, set form_completed_at, revoke form tokens
  API->>DB: enqueue app link (parent phone, parent email, student phone), CRO info, reset timers
  API->>DB: COMMIT
  Note over API,DB: Same follow-up rules continue until first login
  S->>API: POST /api/app/otp {phone}
  API->>DB: first call from a known number sets app_installed_at ("installed")
  S->>API: POST /api/app/login {phone, otp}
  API->>DB: first success sets first_login_at, in-app questions start
```
**How "installed" and "first login" are detected.** A sideloaded APK is invisible to a server until it runs. So the *app reports* facts: the first OTP request from a known number means **installed**; a verified OTP means **first login**. The tokenized download link also records `apk_clicked_at` as a weak intent signal. In production a push-token registration or Play Install Referrer could add a third signal.

### 6.4 Stage 5: adaptive onboarding
See §7.4 for the resolver. Flow: login → `GET /onboarding` returns the next question and the content cards unlocked so far → `POST /answer` → re-resolve from scratch → prune stale answers → when no question remains, set `onboarding_completed_at`, notify the CRO, stage becomes ACTIVE.

### 6.5 Stage 6: ongoing monitoring (ACTIVE students)
```mermaid
flowchart LR
  A[Tick] --> L{study log for today?}
  L -- missing, after 5 PM --> N1[nudge student]
  N1 -- still missing 2 h later --> N2[nudge parent]
  A --> S{session}
  S -- within 60 min --> U[reminder to student + parent]
  S -- 15 min past start, not joined --> M[mark missed; notify student, parent, CRO]
  A --> I{inactive >= 3 days?}
  I -- yes --> E[escalate to CRO with context\nonce per cooldown window]
```
Every action uses a date- or id-scoped dedupe key, so running the check every 2 s or twice after a restart cannot double-send.

### 6.6 Notification lifecycle (the heart of reliability)
```mermaid
stateDiagram-v2
  [*] --> queued: enqueue (send_at pushed out of quiet hours)
  queued --> cancelled: student moved on (guard_stage)
  queued --> queued: quiet hours at send time, or paused (held)
  queued --> sending: claim (conditional UPDATE + lock)
  sending --> sent: gateway accepted
  sending --> queued: transient failure (backoff 1/5/15 min)
  sending --> queued: permanent failure or retries used, next channel
  sending --> dead: no channel left
  sending --> queued: crash, lock expires, same idempotency key
  sent --> delivered: receipt ok
  sent --> queued: bounced or delivery failed, next channel
  sent --> dead: bounced and no channel left
  dead --> [*]: CRO alerted + Needs attention
  delivered --> [*]
  cancelled --> [*]
```

## 7. Algorithms and key logic

### 7.1 Quiet hours (pure, timezone-proof)
```
nextAllowed(ts, startHour=8, endHour=20, tz=+330min):
  local = ts + tz;  h = hours since local midnight
  if startHour <= h < endHour: return ts
  if h < startHour:            return today 08:00 local
  else:                        return tomorrow 08:00 local
```
IST has no DST so a fixed +05:30 offset is exact, and no `TZ` environment variable or `Intl` timezone data is involved. A test runs it with `TZ=America/Los_Angeles` to prove independence. It is applied **twice**: when scheduling, and again right before sending, so retries or a jumped clock can never leak a night message.

### 7.2 Idempotency (three independent layers)
1. **Trigger:** `trigger_events.key` is a primary key. Payment key = `payment:<razorpay payment id>`, so `payment.captured` *and* `order.paid` (Razorpay sends both) and retries all collapse. Trial key = `trial:<parent phone|name>`. If a trial student later pays, the payment is *attached* to the existing student and onboarding is **not** restarted.
2. **Outbox:** `notifications.dedupe_key` is UNIQUE; `INSERT OR IGNORE`. Key catalogue:
   `link:{id}:phone|email` · `crotrig:{id}` · `app:{id}:{role}` · `rem:{id}:{stage}:{n}:{role}` · `esc:{id}:{stage}` · `lognudge:s|p:{id}:{day}` · `missed:{session}:{role}` · `upcoming:{session}:{role}` · `inactive:{id}:{window}` · `unreach:...` · `manual:...`
3. **Gateway:** every send carries `n<notificationId>:<channel>:<attempt>`. The attempt counter only advances when an outcome is *recorded*, so after a crash the retry reuses the same key and the gateway returns the original result instead of sending again.

*Honest limit:* the system is at-least-once with idempotent effects. Exactly-once delivery does not exist. A real vendor that ignores idempotency keys could duplicate in the crash window (mitigation: vendor client-reference ids).

### 7.3 Retry, fallback, dead letter
- **Transient** (timeout, 503): retry the *same channel* after 1, 5, 15 min, up to `attemptsPerChannel` (3), then move to the next channel.
- **Permanent** (invalid number, not on WhatsApp, invalid email): skip retries, next channel immediately.
- **Async failure** (email bounce, carrier failure after "accepted"): treated like permanent; next channel.
- **Chain exhausted:** status `dead`, the CRO gets a "could not reach parent, please call" message, and it appears in Needs attention until marked handled or the bad contact is fixed.

### 7.4 The question decision model (rules, not LLM)
The tree is JSON in the database:
```json
{ "id": "exam_which", "order": 30, "type": "single", "tags": ["exam"],
  "show_if": { "q": "exam_prep", "eq": "yes" },
  "options": [ {"value":"JEE"}, {"value":"NEET"} ] }
{ "id": "exam_prep", "order": 20, "type": "single",
  "options": [ {"value":"yes","sets":["exam"]}, {"value":"no","blocks":["exam"]} ] }
```
`resolve(tree, rawAnswers)` is a **pure function** called on every request:
```
for each question in order:
   if question.tags intersect blockedTags:       skip          # rule A: hard guard
   if show_if not satisfied (or references an unanswered q): skip   # rule B
   if has a valid answer: accept it, add its sets/blocks to the tag sets
   else if no next yet:   next = this question
content cards: shown when show_if holds AND no tag is blocked
stale answers (not accepted this pass) are pruned
```
Why contradictions are impossible: **(A)** anything carrying a blocked tag is never shown even if `show_if` is sloppy; **(B)** nothing is stored as a cursor, so there is no stale position; **(C)** changing an earlier answer re-resolves and deletes answers that no longer apply; **(D)** admin "Save" runs `validateTree`: duplicate ids, forward references, blocks that can't protect (blocking question ordered after the question it should block), then a **static analysis walks every complete answer path** (bounded at 20,000) checking that no blocked-tag question or content ever appears, and warns about unreachable questions.

### 7.5 Secure links
- 32 random bytes (256 bits), base64url. Only the **SHA-256 hash** is stored.
- Expire (default 72 h), **single-use** (revoked on submit), scoped to one student, kind-checked (form vs download).
- Unknown, expired, used and revoked tokens all return the *same* 404 page, so guessing reveals nothing.
- Per-IP rate limiting on public endpoints. The form page shows only the student's name.

## 8. Reliability analysis: what happens when…
| Failure | Behaviour |
|---|---|
| Razorpay retries or sends `order.paid` after `payment.captured` | `duplicate_ignored`; one student |
| Admin double-clicks "Grant trial" | second call ignored |
| Server killed mid-send (gateway accepted, DB not updated) | Row stays `sending`; lock expires; retry uses the same idempotency key; no duplicate (tested) |
| Server down for 2 days | On boot a catch-up tick runs due timers; reminders do not burst (next = send time + interval) |
| Parent submits at 11 PM with a reminder queued for 8 AM | Reminder cancelled at send time |
| WhatsApp gateway down | 3 failed tries (1/5/15 min), then SMS; all visible in the attempts list |
| Parent number invalid | No retries; next channel; if all fail: dead, CRO alerted, Needs attention |
| Email bounces after being "accepted" | Receipt marks it bounced; fallback or dead; listed as "Bounced email" |
| Engine bug throws inside the tick | Logged to `system_log`, shown in Needs attention, other work continues |
| Admin pauses a student | Timers and queued automated messages are held; resume restarts the timer (no burst) |
| Student edits an earlier answer | Dependent answers pruned; never a contradictory question |

## 9. Security summary
HMAC-verified webhooks with constant-time comparison · hashed, expiring, single-use, scoped tokens · generic error pages · rate limiting · admin behind HTTP Basic auth (env `ADMIN_USER` / `ADMIN_PASSWORD`; demo-grade) · parameterised SQL everywhere · HTML escaping on every rendered value · tokens appear in the admin outbox (mask in production).

## 10. Admin panel map
| Tab | Purpose |
|---|---|
| **Dashboard** | Guided demo (one-click steps), KPIs, live stage board, activity feed, upcoming held sends, funnel |
| **Pipeline** | Stage counts, filterable table, grant trial, simulate payment |
| **Needs attention** | Failed sends, bounces, invalid contacts, stuck, escalated, gave-up, inactive, engine errors |
| **Notification history** | Every message: channel, status, scheduled/sent/delivered, error |
| **Outbox (mock gateway)** | What a real gateway would have sent; live links |
| **Config** | Intervals, max reminders, quiet hours, TTLs, retries, who is reminded per stage, channel order, monitoring rules, gateway-failure simulation, CRO team and lead |
| **Templates** | All message texts with variables |
| **Onboarding questions** | JSON tree editor, validate & analyse, save versions, preview |
| **Metrics** | Funnel, median step times, delivery by channel, fallbacks, dead letters |
| **Header clock** | +1h, +4h, +12h, next event, set IST time, real time (time travel) |
| **Student drawer** | Journey stepper, facts, pause/resume, resend, edit contact, every attempt, audit trail |

## 11. Configuration reference
| Setting | Default | Effect |
|---|---|---|
| `followup.intervalHours` | 4 | Reminder cadence |
| `followup.maxReminders` | 6 | Reminders before escalation (≈2 days of waking hours) |
| `followup.postEscalationMax` / `IntervalHours` | 2 / 24 | Slow parent-only nudges after escalation, then stop |
| `followup.reminderEmailEveryN` | 3 | Email on reminders 1, 4, 7… (phone every time) |
| `followup.stuckAfterHours` | 24 | "Stuck" threshold |
| `quiet.startHour` / `endHour` | 8 / 20 | Allowed sending window, IST |
| `quiet.applyToInitial` | true | Hold even the first link until 8 AM |
| `tokens.ttlHours` | 72 | Onboarding link expiry |
| `retry.attemptsPerChannel` / `backoffMinutes` | 3 / [1,5,15] | Retry policy |
| `channels.*` | WhatsApp→SMS (parent, student); WhatsApp→email (CRO) | Fallback order |
| `stageFollowups.*.recipients` | per stage | Who is reminded |
| `monitoring.*` | log due 5 PM, parent +2 h, session grace 15 min, inactivity 3 days | Stage 6 rules |
| `mock.outages`, `transientFailureRate` | none, 0 | Demo failure injection |

**Why 6 reminders?** 4 hours inside a 12-hour window gives about 3 waking reminders a day, so 6 is roughly two days. By then forgetfulness is no longer the likely cause (wrong person, wrong number, lost interest), and a *call* from the CRO converts better than a 7th SMS, while more messages risk blocks and sender-reputation damage. The CRO is reminded each time (as specified) but not after escalation, to avoid training them to ignore the channel.

## 12. API reference
**Public:** `POST /webhooks/razorpay` (HMAC) · `POST /webhooks/form` (HMAC, optional external form tool) · `GET|POST /f/:token` · `GET /d/:token` · `GET /healthz`
**Student app:** `POST /api/app/otp` · `POST /api/app/login` · `GET /api/app/onboarding` · `POST /api/app/onboarding/answer` · `GET /api/app/question/:id` · `POST /api/app/log` · `GET /api/app/sessions` · `POST /api/app/sessions/:id/join`
**Admin (Basic auth):** `GET /pipeline · /dashboard · /attention · /notifications · /outbox · /metrics · /students/:id · /config · /templates · /tree · /clock · /cros` · `POST /trials · /students/:id/pause|resume|resend|contact · /notifications/:id/resolve · /simulate/payment · /clock · /tick · /sessions · /mock · /reset · /demo/*` · `PUT /config · /templates · /tree · /cros/:id` · `POST /tree/validate|preview`

## 13. Testing
19 automated tests (`npm test`), each mapped to a requirement: quiet-hours math under a foreign `TZ` · duplicate/paired/double-click triggers · payment vs trial parity · reminder held to 8 AM and cadence · reminder cancelled when the form is submitted overnight · form → app links, double submit · token security and expiry · install/first-login detection · **crash after gateway accepted** · timers surviving restart · retry then fallback · permanent failure → dead → CRO alert · async bounce · escalation phases · pause/resume · exam/non-exam branching and pruning · tree validation & static analysis · Stage 6 nudges, missed sessions, inactivity · live config change.
Plus `npm run demo` (scripted HTTP journey) and the Dashboard guided demo (same code paths via the UI).

## 14. Metrics that say it is working
**Outcome:** funnel conversion and median time per step (paid → form → install → login → onboarded) · % onboarded within 48 h · median reminders before form completion and which reminder number converts.
**Reliability:** delivery success per channel · fallback rate · dead-letter count (target ≈ 0) · **duplicate messages (must be 0)** · escalation and "gave up" rate.
**Engagement (Stage 6):** % students with ≥ 5 logs a week · missed-session rate · 7-day reactivation after a nudge.
**Guardrails:** opt-out/complaint rate · messages per student per week.

## 15. Where an LLM would (and would not) be used
**Rule-based on purpose:** next question, contradiction guard, quiet hours, who is notified, escalation, stage. These must be deterministic, auditable, instantly editable by ops, and a wrong output has real consequences (a non-exam student shown exam prep; a parent messaged at 3 AM).
**LLM (v2), always behind rules:** classify *free-text* answers into tags from a closed vocabulary (validated, can never remove a block) · personalise nudge wording within template constraints · write a 3-line CRO summary on escalation · draft question-tree variants for an admin to review. Pattern: *the LLM proposes, the rules dispose.*

## 16. Scaling and roadmap: what breaks first at 10,000 students
1. SQLite single writer / single process → Postgres, `FOR UPDATE SKIP LOCKED`, multiple workers.
2. Monitoring scans all active students each tick → indexed `next_check_at`, or event-driven checks.
3. Vendor rate limits and cost → token bucket per vendor, priority (payment links before nudges), batching.
4. The 8 AM thundering herd (all held reminders release together) → jitter `send_at` across 8:00–8:30.
5. Admin list endpoints return everything → pagination and search.
6. Table growth (`provider_log`, events) → retention/archival.
**Roadmap:** real vendor adapters (the interface is `send()` + `receipt()`) · per-parent timezone and quiet hours · WhatsApp template approval workflow · sibling disambiguation at login · real OTP · admin roles · LLM features above.

## 17. Assumptions and v1 cuts
**Assumptions:** payments carry student/parent details in Razorpay `notes` · quiet hours apply to *all* messages including the first link (toggle) · IST is a fixed +05:30 offset · "installed" = first OTP request from the app · paid and trial students share one policy · siblings sharing a parent number need distinct student numbers to log in · the mock gateway stands in for MSG91/Gupshup/Twilio/Resend.
**Left out of v1 (deliberately):** real gateways · multi-node · per-parent timezones · DLT / WhatsApp template approval · real OTP · admin roles and audit UI (events are recorded) · unsubscribe preferences · LLM features · pagination.

## 18. Repository map
```
src/server.js            HTTP routes: webhooks, parent form, student app API, admin API
src/db.js                SQLite schema, tx() helper
src/clock.js             virtual clock + IST + nextAllowed()
src/config.js            defaults, validation, templates (all stored in DB)
src/engine/pipeline.js   triggers, form, app detection, onboarding, overrides (transactions)
src/engine/notify.js     enqueue(), tokens, templates, quiet-hours scheduling
src/engine/dispatcher.js claim/send/retry/fallback/receipts/crash recovery
src/engine/followups.js  reminders + escalation
src/engine/monitor.js    Stage 6 rules
src/engine/tree.js       decision model, validator, static analysis
src/engine/stages.js     derived stage
src/engine/admin.js      read models (pipeline, attention, metrics)
src/engine/demo.js       guided-demo helpers + dashboard read model
src/providers/mock.js    mock gateway (idempotency, failures, receipts)
public/admin.html        admin panel   public/app.html  student app simulator
test/                    19 tests      scripts/demo.js  scripted journey
docs/                    this document, run guide, video guide, screenshots
```

## 19. Glossary
**Fact:** a recorded timestamp that something happened. **Stage:** derived position in the pipeline. **Outbox:** table of messages waiting to be sent. **Dedupe key:** UNIQUE string that prevents the same message twice. **Idempotency key:** string the gateway uses to ignore a repeated send. **Guard stage:** the stage a reminder was created for; if the student has moved on it is cancelled. **Quiet hours:** the period (8 PM–8 AM IST) when nothing is sent. **Escalation:** handing a stuck student to a human. **CRO:** Customer Relations Officer. **Tick:** the 2-second heartbeat that advances timers and sends due messages.
