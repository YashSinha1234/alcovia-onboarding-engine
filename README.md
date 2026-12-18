# Alcovia Zero-Touch Onboarding Engine

**Run:** Node ≥ 22.13 · `npm install && npm start` → http://localhost:3000/admin (`admin` / `alcovia`) · student app `/app` (OTP `123456`).
**Fastest tour:** Admin → **Dashboard** → "Run steps 1–8 automatically". `npm test` = 19 tests · `npm run demo` = scripted run.
**Time travel:** header bar (+1h / +4h / ⏭ next event / set IST time) to see 4-hour reminders and the 8 AM quiet-hours push.

**Stack:** Node + Express + SQLite (`node:sqlite`, no native deps), vanilla-JS admin panel, 2 s tick loop. Razorpay HMAC check is real; SMS/WhatsApp/email are mocked (Outbox tab).

**Assumptions:** payment details arrive in Razorpay `notes` · "installed" = first OTP request from the app, "first login" = OTP verified (a sideloaded APK is invisible before it runs) · quiet hours (8 AM–8 PM IST, fixed +05:30) apply to *every* message incl. the first link (toggle in Config) · 6 reminders at 4 h (≈2 days), then escalate to the CRO lead, 2 slow parent-only nudges, then stop and flag · siblings sharing a parent number need distinct student numbers to log in · free hosts wipe the SQLite file on restart (demo data only).

| | |
|---|---|
| Full run guide + screenshots | [docs/RUN_GUIDE.md](docs/RUN_GUIDE.md) |
| Design doc (architecture, ER, flows, logic) | [docs/DESIGN_DOC.md](docs/DESIGN_DOC.md) · [PDF](docs/DESIGN_DOC.pdf) |
| Demo video, Part 1 & 2 | **https://drive.google.com/file/d/18-Jr70H9TGUMwaWFsreyWQeeaRhfMjPl/view?usp=sharing** |
| Hosted demo (optional) | **https://alcovia-onboarding-engine.onrender.com/** (`/admin`) |
