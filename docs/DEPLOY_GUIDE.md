# Complete guide: update the local project → push to GitHub (first time) → host on Render → record the video

Written for **Windows PowerShell** and for someone who has not used these tools before. Lines starting with `>` are things you type; press Enter after each. Replace `YOURNAME` with your GitHub username. Do the parts **in order**.

**Short answer to "should I record the video after deploying?"**
**Record the main video on your own computer (localhost), not on Render.** Reasons: Render's free service sleeps after 15 minutes idle and takes about a minute to wake, its disk is wiped on restart (your demo data disappears mid-recording), and a laptop is faster and can't fail on camera. Then deploy to Render so reviewers get a live link, and check that link works (Part 5). If you want to show the hosted version, add a 20-second clip at the end of the video opening the Render URL. Order of work: **update locally → test → push to GitHub → deploy to Render → check Render → record the video locally → add the video links to README → push again.**

---
## PART 1: Update the project on your computer (nothing is on GitHub yet, so this is simple)

### 1.1 Stop the old app
Click the PowerShell window where it says `Alcovia engine on :3000` and press **Ctrl + C**. (If you closed it, skip this.)

### 1.2 Download the new zip
Download the latest `alcovia-engine.zip` (the file I sent last). Assume it's in `C:\Users\HP-PC\Downloads`.

### 1.3 Keep the old folder as a backup and extract the new one
Open a **new** PowerShell window:
```
> cd C:\Projects
> Rename-Item alcovia-engine alcovia-engine-old
> Expand-Archive -Path "$HOME\Downloads\alcovia-engine.zip" -DestinationPath C:\Projects
> cd C:\Projects\alcovia-engine
> dir
```
You should see `docs`, `public`, `scripts`, `src`, `test`, `package.json`, `README.md`, `Dockerfile`, `render.yaml`. Now confirm the hidden `.gitignore` exists:
```
> dir -Force .gitignore
```
It must list one file. (It tells Git not to upload `node_modules` and `data`.)
*If Expand-Archive says the folder already exists, you did not rename the old one; repeat 1.3 from the `Rename-Item` line.*

### 1.4 Install and test
```
> npm install
> npm test
```
Expect `# pass 19` and `# fail 0`.

### 1.5 Run and look at the new features
```
> npm start
```
Open http://localhost:3000/admin (`admin` / `alcovia`). You should now see a **Dashboard** tab first, with a **Guided demo** on the left. Click **▶ Run steps 1–8 automatically**, watch it work, then click the **0. Clean slate** step's **Run again** button to reset. Press **Ctrl + C** in PowerShell to stop the app when done.
Once you're happy, you may delete the backup: `> Remove-Item -Recurse -Force C:\Projects\alcovia-engine-old`.

---
## PART 2: Put the project on GitHub (first time)

### 2.1 Account and empty repository
1. Sign in at https://github.com (create a free account if needed).
2. **+** (top right) → **New repository**.
3. Repository name: `alcovia-onboarding-engine`.
4. Visibility: **Public** is simplest for reviewers. If you choose **Private**, you must add the reviewer later (Settings → Collaborators) or ask the recruiter how they want access.
5. Leave **Add a README / .gitignore / license all unticked.** → **Create repository**. Keep that page open.

### 2.2 Tell Git who you are (once per computer)
```
> git config --global user.name "Yash Sinha"
> git config --global user.email "your-github-email@example.com"
```

### 2.3 Upload (run inside `C:\Projects\alcovia-engine`)
```
> cd C:\Projects\alcovia-engine
> git init
> git add .
> git status
```
`git status` lists what will be uploaded. Check that you do **not** see `node_modules` or `data`. You should see `src/`, `public/`, `docs/`, `test/`, `package.json`, etc.
```
> git commit -m "Alcovia onboarding engine: Stages 1-6, admin panel, docs"
> git branch -M main
> git remote add origin https://github.com/YOURNAME/alcovia-onboarding-engine.git
> git push -u origin main
```
A browser window opens asking you to sign in to GitHub: approve it. (If the terminal asks for a password instead, create a **Personal access token**: GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token → tick `repo` → paste it as the password.)

### 2.4 Check
Refresh the repository page. You should see the files and the README with the project description. Click `docs` to see the design document and guides. The `docs/DESIGN_DOC.md` diagrams render automatically on GitHub.

> If you see `error: remote origin already exists`: `> git remote set-url origin https://github.com/YOURNAME/alcovia-onboarding-engine.git` then `> git push -u origin main`.

---
## PART 3: Host on Render (free, temporary)

**Know before you start:** the free plan sleeps after 15 min of no visits (first visit afterwards takes ~1 min) and the database is wiped when it sleeps or restarts. That is fine: the app re-creates itself on every start, and you can rebuild demo data in 1 minute with the Dashboard. If Render asks for a payment card at sign-up, skip hosting; the brief says a hosted link is only "if you have one".

### 3.1 Create the service
1. Go to https://render.com → **Get Started** → **Sign up with GitHub** → authorize Render.
2. In GitHub's authorization screen allow access to your `alcovia-onboarding-engine` repository (Only select repositories → choose it). This also works for private repos.
3. Render dashboard → **New +** → **Blueprint** → choose your repo → Render reads `render.yaml` → **Apply**.
   *Alternative if Blueprint is unavailable:* **New + → Web Service** → pick the repo → Runtime **Node** → Build Command `npm install` → Start Command `npm start` → Instance type **Free** → Environment: add `NODE_VERSION` = `22.13.0` and `ADMIN_PASSWORD` = a password you choose → **Create Web Service**.
4. Wait 2–4 minutes until the log shows **Live** (it ends with `Alcovia engine on :10000` or similar).

### 3.2 Find your URL and password
- URL shown at the top of the service page, like `https://alcovia-onboarding-engine.onrender.com`.
- Password: service → **Environment** → `ADMIN_PASSWORD` (click the eye icon). With a Blueprint it was auto-generated. To set your own, edit the value and **Save** (it redeploys).
- Username is always `admin`.

### 3.3 Check it works (Part 5 has the full checklist)
Open `https://YOUR-URL/healthz`; you should see `{"ok":true,...}`. Then `https://YOUR-URL/admin`, log in, **Dashboard → Run steps 1–8 automatically**.

---
## PART 4: Add the live links to the README and push again
After the video is recorded and uploaded (Part 6), edit `README.md` in the project (Notepad is fine): replace the three `**PASTE LINK HERE**` lines with the real links, then:
```
> cd C:\Projects\alcovia-engine
> git add .
> git commit -m "Add demo video and live links"
> git push
```
Render redeploys automatically after each push (about 2 minutes). **Do not put the admin password in the public README**; put it in the submission form notes instead.

Any later code change uses the same three commands (`git add .`, `git commit -m "..."`, `git push`).

---
## PART 5: Check the hosted version (5 minutes)
1. Open `/admin` ~2 minutes before you need it (wakes the service).
2. Dashboard → **Run steps 1–8 automatically** → watch the board fill up.
3. **Outbox** tab → click a `/f/...` link → the parent form opens on the **Render** domain (not localhost). This proves links are built from the live URL.
4. `/app` → works on your phone too (use the student's number and OTP `123456`).
5. If something looks empty later, the service slept and the data reset: Dashboard → **0. Clean slate**, then run the steps again.

---
## PART 6: Recording the video
**Plan:** record **locally** (`npm start`, http://localhost:3000/admin). Follow `docs/VIDEO_GUIDE.md` (timed narration script).
1. `> cd C:\Projects\alcovia-engine`, `> Remove-Item -Recurse -Force data`, `> npm start` (fresh data).
2. Do a dry run of the Guided demo, press **0. Clean slate**, then record.
3. **Recording tool (free):** Loom Starter limits each recording to 5 minutes, so record **3 clips** (Part 1 demo, Part 2a architecture + reliability, Part 2b decision model + product + metrics) and share each link. Or use **OBS Studio** (no limit) and upload to **YouTube (Unlisted)** or Google Drive ("anyone with the link"). Confirm with the recruiter that a non-Loom link is acceptable if you use OBS.
4. Optional closing clip (20 s): open the Render URL, say "this is also running live here", show the Dashboard. Wake it first!
5. Put the links in README (Part 4) and in the submission form. Open every link in an **incognito window** to confirm a stranger can view it.

---
## PART 7: Submit
Fill the Google form from the email with: **GitHub repo URL**, **hosted URL** (+ admin username/password in the notes), **video link(s)**. The deadline in the email (15 Dec, 8 PM IST) has passed, so also reply to Nikita explaining the delay and asking whether a late submission is still accepted.

---
## Troubleshooting
| Problem | Fix |
|---|---|
| `Expand-Archive` says path exists | Rename or delete the old `alcovia-engine` folder first (1.3) |
| `npm.ps1 cannot be loaded` | `> Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` then `Y` |
| `node:sqlite` error | Node older than 22.13: install current LTS from nodejs.org |
| `git add .` shows `node_modules` | `.gitignore` is missing: re-extract the zip (hidden file), or create `.gitignore` containing two lines: `node_modules` and `data` |
| Push rejected / remote exists | `> git remote set-url origin https://github.com/YOURNAME/alcovia-onboarding-engine.git` then `> git push -u origin main` |
| Render build fails | Service → **Logs**; usually set `NODE_VERSION` = `22.13.0` |
| Render page spins a minute | Free service waking up; normal |
| Data vanished on Render | Normal on free tier; Dashboard → Clean slate → rerun |
| Render links in messages show `localhost` | Make sure you're on the Render URL; links use `RENDER_EXTERNAL_URL`, which Render sets automatically |
