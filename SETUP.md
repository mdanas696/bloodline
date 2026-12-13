# SavePulse: back-end setup

The site runs entirely on Vercel's free plan, at **https://savepulse-app.vercel.app**. You don't need a domain.

| Part | What it is | Cost |
|---|---|---|
| Website + API | Vercel Hobby (the `api/` folder becomes serverless functions) | Free (non-commercial use) |
| Database | Neon Postgres, connected through Vercel → Storage | Free plan: 0.5 GB, enough for tens of thousands of donors |
| Email | Your Gmail through SMTP with an app password | Free, a few hundred emails a day |
| Reminders | Vercel Cron, once a day at 08:00 IST | Free |

---

## One-time setup (about 15 minutes)

### 1. Add the database
1. Open vercel.com → project **bloodline** → **Storage** → **Create Database** → **Neon**.
2. Pick the **Free** plan and the region **AWS Asia Pacific (Singapore)**. The website's functions also run in Singapore (`vercel.json` → `regions: sin1`), so they sit close to the database.
3. Connect it to the **bloodline** project for all environments. This adds `DATABASE_URL` on its own.

The tables are created by themselves on the first visit after deploying. There is nothing to run.

### 2. Make a Gmail app password
Use a separate Gmail for the site if you can, for example a new "savepulse alerts" address. That keeps your personal inbox out of it.
1. In that Google account, turn on **2-Step Verification** (Security page).
2. Open **myaccount.google.com/apppasswords**, create one called "SavePulse" and copy the 16-character password.

### 3. Add the settings in Vercel
Go to project → **Settings → Environment Variables** and add these for Production (and Preview if you use it):

| Name | Value |
|---|---|
| `ADMIN_PASSWORD` | A long password for `/admin`, which you choose |
| `SMTP_USER` | The Gmail address |
| `SMTP_PASS` | The 16-character app password |
| `ADMIN_EMAIL` | Where new blood and camp requests should go (can be the same Gmail) |
| `CRON_SECRET` | Any long random text. This turns on the daily reminder emails |
| `SITE_URL` | `https://savepulse-app.vercel.app` |

### 4. Deploy
From this folder:
```
npx vercel@latest deploy --prod --yes
```
Changes to the settings only apply after a new deploy.

### 5. Check it
1. Open `/admin`, log in, and check that the yellow "Email is not set up" banner is gone.
2. Sign up on `/join` with your own email. The code should arrive within a minute (check spam the first time).
3. In admin → **Slots**, add a real slot. Open `/book` and book it.

---

## Running it day to day (`/admin`)

- **Requests:** new blood requests arrive as *pending* and you also get an email. Call the hospital to confirm, then set the status to **open**. That emails matching donors in that city who are able to give (up to 60 per send; "Alert more donors" sends the next batch). Set it to **fulfilled** when they have enough units.
- **Slots:** add times at blood banks or camps with a number of seats. "Repeat" makes the same slot for several days. On the day, open **Who's coming** and mark each donor **attended** or **no show**. "Attended" adds the donation to the donor's history, starts their 90 or 120-day wait and gives them a certificate.
- **Donors:** search, and add a walk-in donation for someone who gave without booking.
- **Camps:** call the organisation and move the status along: new → contacted → scheduled → done.
- **Overview:** totals, blood groups, cities, and CSV downloads for Excel or Google Sheets.

Automatic emails: a login code, booking confirmation, a reminder before a slot, "you can give again" when the wait is over, alerts to donors, a note to the family when a donor offers help, and a copy of every request or camp form.

---

## Testing on your Mac

```
npm install
npm run dev        # http://localhost:8820 , admin password: local-admin
npm test           # 16 end-to-end checks on a throwaway database
```
With no `DATABASE_URL`, it uses a local database in `.data/`. With no Gmail settings, emails print in the terminal and the login code shows on the page, marked as test mode.

## Files
- `api/auth.js`: sign-up, email code, login, logout
- `api/donor.js`: dashboard, profile, booking, "I can help", delete account
- `api/public.js`: live numbers, open slots and requests, the blood-request and camp forms
- `api/admin.js`: everything behind `/admin`, including CSV export
- `api/certificate.js`: printable certificate
- `api/cron.js`: daily reminders
- `api/_lib/`: database, tables, login cookies, email, rules (eligibility, blood-group matching, rate limits)
- `join.html` (sign up), `login.html` (log in), `account.html` (overview), `book.html`, `help-requests.html`, `history.html`, `profile.html` (one page per account feature, sharing `js/account.js`), `request.html`, `camp.html`, `admin.html`, `privacy.html`, plus `css/app.css` and `js/app.js`

## Limits to know
- Vercel Hobby is for **non-commercial** use. If SavePulse earns money, move to Pro ($20 a month).
- Gmail sends a few hundred emails a day. If alerts grow beyond that, switch to a provider such as Resend or Brevo (this needs a domain) by changing `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and `SMTP_PASS`. No code changes.
- SMS or WhatsApp alerts are not included. In India they need DLT registration and paid credits.
- The privacy page is a plain-language starting point, not legal advice. Have someone check it against the DPDP Act before a big launch.

## Built for crowds and crashes (13 Dec 2026)

| What can go wrong | What the back end does |
|---|---|
| Thousands of visitors at once | Each database call is one HTTPS request to Neon, so there is no connection limit to run out of. Stats, slots and the request list are cached at Vercel's edge (15–60 s) and served stale if the API errors. |
| Crowd racing for the last seats | `sp_book()` in Postgres books in one transaction. It locks the donor row and takes a seat with a conditional update, so a slot never goes over capacity and a donor never holds two bookings. |
| Double taps, retries, dropped connections | Forms carry a `client_key`, so a request sent twice is saved once and emailed once. Book, cancel, respond and status changes are safe to repeat. Forms ignore a second tap while the first is sending. |
| Database blip or Neon waking up | Each query has a 9 s limit. Short failures are retried 3 times with backoff. |
| Database down | A circuit breaker answers `503` + `Retry-After` within about 2 s, then in about 1 ms while it is open. Pages still load. The browser retries reads and safe writes with backoff and shows "Reconnecting…". |
| Mail server slow or down | Hard 8–15 s timeouts. A failed login-code email clears the code so "Send code" works again at once. One failed alert batch does not stop the others. |
| Flood from one address | An in-memory burst shield (60 requests per 10 s per IP) answers `429` before anything touches the database. The stricter per-action limits are stored in the database. |
| Junk or hostile input | Every field is validated. Bad JSON, arrays, huge text and SQL strings get a 4xx answer, never a 500, and never a stack trace or SQL. |
| Seat counter drift | The daily cron runs `sp_reconcile_seats()`, which recounts every seat from the real bookings. |
| Two cold starts migrating at once | Migration statements are idempotent, and the races between them are retried. |

Uptime check: `GET /api/public?action=health` → 200 `{ ok, db_ms, email, admin }`, or 503 if the database is down. Free monitors such as UptimeRobot can ping it.

```
npm test          # 16 functional checks
npm run stress    # 12 crowd + crash checks: 80-donor seat race, 1,000 parallel reads, 600 junk requests,
                  # 30 % random database failures, then database fully down
```
