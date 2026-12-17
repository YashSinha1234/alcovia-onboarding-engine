# Run guide: from nothing to a running demo

Works on Windows, macOS and Linux. Needs **Node.js 22.13 or newer** (https://nodejs.org, choose LTS). No database, API key or paid service is required.

## 1. Get the code
```
git clone https://github.com/YOURNAME/alcovia-onboarding-engine.git
cd alcovia-onboarding-engine
```
(or unzip the project and `cd` into the folder that contains `package.json`).

## 2. Install, test, start
```
node -v          # must be v22.13 or higher
npm install
npm test         # expect: # pass 19   # fail 0
npm start        # expect: Alcovia engine on :3000
```
> **Windows PowerShell:** if `npm install` says *running scripts is disabled*, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, answer `Y`, and retry.

Open **http://localhost:3000/admin** → user `admin`, password `alcovia`.
Student app simulator: **http://localhost:3000/app** (demo OTP `123456`).

## 3. The fastest way to see everything: the Guided demo
1. Open the admin **Dashboard** tab.
2. Click **▶ Run steps 1–8 automatically** (or click the steps one by one and read each description).
3. Watch the stage board, live activity feed and funnel update. Then open **Outbox**, **Notification history** and click the student for the full audit trail.
4. Optional: step **9** takes WhatsApp down and creates a trial student, so you can see 3 failed tries and the automatic SMS fallback in the student's "Attempts" column. Step **10** restores it.

## 4. Doing it by hand (what a reviewer or the video shows)
| # | Do this | You should see |
|---|---|---|
| 1 | Top bar: set date today, hour `17`, minute `30`, **Set (IST)** | System time 5:30 PM IST |
| 2 | Pipeline → *Simulate Razorpay payment*, tick **duplicate webhooks**, send | `started`, `duplicate_ignored`, `duplicate_ignored`; one student |
| 3 | **Outbox** → open the `/f/...` link in the parent's WhatsApp/email message | Parent form (screenshot 13) |
| 4 | Click **+4h** | Time 9:30 PM; reminder is *queued* and *held*, scheduled 8:00 AM |
| 5 | Click **⏭ next event** | 8:00 AM; reminder sent to parent and CRO |
| 6 | Fill the parent form (add student number `9000012345`, tick consent), submit | Stage → *Awaiting app install*; app link sent to parent and student |
| 7 | `/app` → number `9000012345` → **Get OTP** → code `123456` | Stage → *Awaiting first login* → *In-app questions* |
| 8 | Answer questions; try **No** to the exam question | No exam questions or exam content, ever |
| 9 | Student drawer → **+ Mentor session**, then **+1h** | Missed-session messages to student, parent, CRO |
| 10 | Config → tick "whatsapp gateway down", grant a trial | Retries, then SMS fallback; **Needs attention** shows failures |

**Magic test values** (mock gateway): phone ending `0000` = invalid number · `1111` = not on WhatsApp · `2222` = async delivery failure · email `@bounce.test` = bounces.

## 5. Scripted run in the terminal
With the server running, in a second terminal: `npm run demo`. It plays the whole journey over HTTP and prints each step (sample output: [DEMO_RUN_OUTPUT.txt](DEMO_RUN_OUTPUT.txt)).

## 6. Reset to a clean state
Stop the app (Ctrl + C), delete the `data` folder, start again, **or** Dashboard → step *0. Clean slate*.

## 7. Configuration (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `ADMIN_USER` / `ADMIN_PASSWORD` | admin / alcovia | Admin login (change when hosting) |
| `RAZORPAY_WEBHOOK_SECRET` | demo_webhook_secret | HMAC secret for webhook signatures |
| `DB_PATH` | ./data/app.db | SQLite file |
| `BASE_URL` | auto | Public URL used inside message links |
| `TIME_TRAVEL` | on | `0` disables the fast-forward clock |
| `ALLOW_RESET` | on | `0` disables the reset button |

Example (PowerShell): `$env:PORT=3001; npm start`.

## 8. Hosting for free
See [DEPLOY_GUIDE.md](DEPLOY_GUIDE.md) (GitHub + Render free web service). Caveat: Render's free tier sleeps after 15 min idle and its disk is ephemeral, so the database resets; fine for a demo.

## 9. Screenshots
| | |
|---|---|
| Dashboard before | ![](screenshots/01-dashboard-empty.png) |
| Dashboard after the guided demo | ![](screenshots/02-dashboard-after-demo.png) |
| Gateway outage and fallback | ![](screenshots/03-dashboard-outage.png) |
| Pipeline | ![](screenshots/04-pipeline.png) |
| Needs attention | ![](screenshots/05-needs-attention.png) |
| Notification history | ![](screenshots/06-notification-history.png) |
| Outbox (mock gateway) | ![](screenshots/07-outbox.png) |
| Config + CRO team | ![](screenshots/08-config.png) |
| Templates | ![](screenshots/09-templates.png) |
| Question tree editor | ![](screenshots/10-question-tree.png) |
| Metrics | ![](screenshots/11-metrics.png) |
| Student drawer (journey + attempts) | ![](screenshots/12-student-drawer.png) |
| Parent form | ![](screenshots/13-parent-form.png) |
| Link already used | ![](screenshots/15-link-used.png) |
| Student app login | ![](screenshots/16-app-login.png) |
| Adaptive question | ![](screenshots/17-app-exam-question.png) |

## 10. Troubleshooting
| Problem | Fix |
|---|---|
| `No such built-in module: node:sqlite` | Node is older than 22.13; install the current LTS |
| Port 3000 busy | `PORT=3001 npm start` (PowerShell: `$env:PORT=3001; npm start`) |
| Browser repeatedly asks for a login | `admin` / `alcovia` |
| "Nothing happens" in the demo | Time is virtual; use +4h / ⏭ next event / the guided demo |
| Parent link says expired | It is single-use and expires in 72 h; student drawer → *Resend current step* |
