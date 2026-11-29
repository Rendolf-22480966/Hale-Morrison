# Hale Morrison Rechtsanwälte

Website and small web service for a **fictional** German law firm, built as a portfolio project.

## What's inside

| File | What it does |
|---|---|
| `index.html` | The whole front end: pages, routing, people directory, service pages, contact form |
| `img/` | Photos, headshots, logo and watermark |
| `admin.html` | Journal admin dashboard, served at `/admin` |
| `data/articles.json` | Journal articles (the publishing database) |
| `data/subscribers.json` | Newsletter sign-ups (personal data, never commit) |
| `uploads/` | Cover images uploaded through the admin |
| `server.js` | Node.js web server with a news API: serves the site and `/api/news` |
| `.env` | Your private settings (API key). **Never share or commit this file.** |
| `.env.example` | Template showing which settings `.env` needs |

## Run it

Requires **Node.js 18.11 or newer** (`node -v` to check). No `npm install` needed: the server uses only Node's built-in modules.

```bash
npm run dev     # starts the server and restarts it when you save a file
```

Then open **http://localhost:3000**.

## Live legal news

`GET /api/news` returns the latest law and court headlines from **The Guardian Open Platform**:

- The API key stays on the server (read from `.env`) and is never sent to the browser.
- Results are cached for 30 minutes to stay well inside the free rate limit.
- Two queries are merged and de-duplicated: the Guardian *Law* section, plus court rulings involving Germany and the EU.
- Each headline is tagged **Courts**, **Regulation**, **Germany & EU** or **Legal news**.
- If the feed is unavailable, the API returns `503` and the site falls back to the firm's own insights.

To set it up, get a free key at <https://open-platform.theguardian.com/access/> and paste it into `.env`:

```
GUARDIAN_API_KEY=your-key-here
```

## Journal publishing (admin)

Add a password of at least 8 characters to `.env`, then restart the server:

```
ADMIN_PASSWORD=choose-a-strong-password
```

Open **http://localhost:3000/admin** to:

- write articles with a live preview (`## ` starts a sub-heading, blank lines separate paragraphs)
- upload cover images (JPG, PNG or WebP, up to 5 MB; file contents are checked, not just the name)
- choose a category and an author from the firm's lawyers
- save as **draft**, **schedule** for a future date and time, or **publish now**
- feature one article at the top of the journal
- view and copy newsletter subscribers as CSV

Scheduled articles go live automatically when their date passes: the public API only returns articles whose publish date has been reached.

The seven articles included are **illustrative samples** written for this demo, and they're marked as such on the site. Legal content should be reviewed by a qualified lawyer before publication.

## Security notes

- Only `index.html`, the two hero photos and `img/` are served. Requests for `.env`, `server.js` or anything else return 404, including `../` path tricks.
- All headline text is escaped before display, so content from the feed can never run as code.
- External links open with `rel="noopener noreferrer"`.
- Admin login uses a constant-time password check, locks out for 5 minutes after 5 failed attempts, and issues an `HttpOnly`, `SameSite=Strict` session cookie that expires after 8 hours.
- Every admin write request needs a custom header as well as the cookie, which blocks cross-site form attacks.
- Article fields are length-limited and validated on the server, and request bodies are size-limited (200 KB JSON, 5 MB images).
- Data files are written atomically, so a crash can't leave a half-written file.

## Endpoints

| Method | Path | Response |
|---|---|---|
| GET | `/api/health` | `{ ok, newsKey }`: is the server up, and is a key configured |
| GET | `/api/articles` | Published articles (no body text) |
| GET | `/api/articles/:slug` | One published article with body |
| POST | `/api/subscribe` | `{ email }` adds a newsletter subscriber |
| POST | `/api/admin/login` · `/logout` | Admin session |
| GET/POST | `/api/admin/articles` | List all, or create |
| GET/PUT/DELETE | `/api/admin/articles/:id` | Read, update, delete |
| POST | `/api/admin/upload` | Upload a cover image (raw image body) |
| GET | `/api/admin/subscribers` | Newsletter list |
| GET | `/api/news` | `{ items: [{ title, url, date, summary, source, category }], updated, cached }` |


## Consultation enquiries

Every consultation request from the Contact form is:
1. emailed to the firm (`ENQUIRY_TO`, by default halemorrison2@gmail.com) through Resend's email API — press **Reply** in Gmail to answer the client directly;
2. saved and listed in the admin dashboard under **Consultation enquiries**, where you can mark it handled.

Spam protection: a hidden honeypot field, a minimum fill-in time, and at most 5 enquiries per hour per connection.

## Going live on Render (free)

1. Push this folder to a GitHub repository (do **not** upload `.env`).
2. On render.com choose **New → Blueprint**, pick the repository; `render.yaml` sets everything up.
3. Enter your secret values when Render asks: `GUARDIAN_API_KEY`, `ADMIN_PASSWORD`, `RESEND_API_KEY`.
4. Open the address Render gives you (e.g. `https://hale-morrison.onrender.com`) on any phone or computer.

Notes: free Render services sleep after about 15 minutes without visitors, so open the site a few minutes before a demo. Free services block Gmail's SMTP ports, which is why email goes through Resend's HTTPS API. Data saved on the live server (enquiries, new articles, subscribers) can reset when the service restarts; the emails stay in Gmail.


## Security

- Secrets (`GUARDIAN_API_KEY`, `ADMIN_PASSWORD`, `RESEND_API_KEY`) live only in `.env` (your computer) or Render's Environment settings. They are never sent to the browser, never logged, and `.env` is excluded from Git by `.gitignore`.
- The server only serves the website files and images on an allow-list; `.env`, `server.js`, `data/` and any hidden file always return 404.
- Security headers on every response: Content-Security-Policy, X-Frame-Options (no framing), nosniff, Referrer-Policy, Permissions-Policy, and HSTS when served over HTTPS.
- Forms accept JSON from this website only (cross-site posts are refused) with small size limits.
- Email limits: 5 enquiries per hour per connection, 3 per day per email address, 20 per hour and 80 per day in total (Resend's free plan allows 100/day). Bots are filtered by a hidden honeypot field and a minimum fill-in time.
- Admin: password compared in constant time, 5 wrong attempts → 5-minute lockout, HttpOnly + SameSite=Strict session cookie (Secure on HTTPS), 8-hour sessions, every change requires a custom header.
- Image uploads: JPG/PNG/WebP only, checked by file signature, max 5 MB, random file names.
- In the admin, **Consultation enquiries → Send test email** shows exactly why email delivery fails, if it does.
