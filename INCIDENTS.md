# Incidents

## Problem 4: Sales manager can see leads belonging to the Accounts team

- **How it was found:** Checked `server/lib/access.js` and the lead routes in `server/app.js`. Reproduced with two tests in `test/leads.test.js`: a sales manager received both `Accounts Lead` and `Sales Lead` from `GET /api/leads`, and received `200 OK` (instead of `404`) from `GET /api/leads/:id` for an Accounts team lead.
- **Cause:**
  1. `leadScope(user)` in `server/lib/access.js` grouped `manager` with `admin` (`user.role === 'admin' || user.role === 'manager'`) and returned `{ where: '1 = 1', params: [] }`, ignoring `user.team`.
  2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` fetched leads strictly by `id` without applying `leadScope(req.user)`, allowing any signed-in user to read or add notes to another team's lead by ID.
- **Fix:**
  - Updated `leadScope(user)` in `server/lib/access.js` so `manager` is scoped to `{ where: 'leads.team = ?', params: [user.team] }`.
  - Applied `leadScope(req.user)` in the SQL `WHERE` clause for both `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`, returning `404` for out-of-scope IDs so cross-team lead IDs are not leaked.
- **Verification:** Added `manager only sees leads from their own team in list` and `manager cannot view or note a lead from another team by id` in `test/leads.test.js`. Both failed before the fix and pass after (`npm test`: 6/6 passing).


## Problem 5: Notes show up empty after the latest database migration

- **How it was found:** Inspected `server/migrations/003_notes_content.sql` and `GET /api/leads/:id` in `server/app.js`. Reproduced with a test that migrates through `002`, inserts a note into `body`, then runs remaining migrations — `notes.content` remained `null`. Also noticed `server/seed.js` only inserts into `body` after running migrations.
- **Cause:** `003_notes_content.sql` added `content TEXT` (initially `NULL` for all existing rows) and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matched zero rows. `GET /api/leads/:id` reads `notes.content AS text`, so every pre-existing note appeared empty. Because `003` has already run in production, it cannot be edited.
- **Fix:**
  - Added a new migration `server/migrations/004_backfill_notes_content.sql` containing `UPDATE notes SET content = body WHERE content IS NULL;` (safe and idempotent).
  - Updated `server/seed.js` so seeded notes populate both `body` and `content`.
- **Verification:** `existing notes are preserved after running all migrations` in `test/leads.test.js` failed (`null !== 'Original note body'`) before the fix and passes after (`npm test`: 7/7 passing).

## Problem 6: Duplicate leads and duplicate thank-you emails

- **How it was found:** Checked `server/migrations/001_init.sql`, `web/src/EnquiryForm.jsx`, and `POST /api/leads` in `server/app.js`. The form already sends a UUID `submission_id`, but the server never enforced uniqueness and sent the email before inserting into the database. Reproduced with two concurrent `POST /api/leads` requests sharing the same `submission_id` — two leads (`id` `1` and `2`) and two emails were created.
- **Cause:**
  1. `leads.submission_id` had no `UNIQUE` constraint or index in the database.
  2. `POST /api/leads` called `await mailer.send(...)` before inserting into `leads`, so even if an insert failed or collided, the email was already sent.
- **Fix:**
  - Added migration `server/migrations/005_unique_submission_id.sql` creating a partial unique index `idx_leads_submission_id` on `leads (submission_id) WHERE submission_id IS NOT NULL` (works atomically across concurrent requests and multiple server instances).
  - Updated `POST /api/leads` in `server/app.js` to normalize blank `submission_id` to `null`, insert first with `INSERT OR IGNORE`, return `200 { id: existing.id, duplicate: true }` without emailing when `result.changes === 0`, and only send the thank-you email when `result.changes === 1`.
- **Verification:** `concurrent duplicate submissions create one lead and send one email` in `test/leads.test.js` failed before the fix (`1 !== 2`) and passes after (`npm test`: 8/8 passing).

## Problem 1: Late-night leads missing from the next morning's summary

- **How it was found:** Reviewed `digestWindow` in `server/lib/digest.js` and noticed `start` had no timezone offset while `end` explicitly had `+05:30`. Reproduced by invoking `digestWindow` in a Node subprocess with `TZ=UTC` (simulating AWS Lambda), where `start` evaluated to `2026-12-22T00:00:00.000Z` instead of `2026-12-21T18:30:00.000Z`.
- **Cause:** `new Date(\`${ymd}T00:00:00\`)` assumes the server's local timezone is IST. On a UTC runtime (such as AWS Lambda, even in `ap-south-1`), it parses as 00:00 UTC (05:30 AM IST), dropping all leads created between 00:00 IST and 05:29:59 IST (18:30Z–23:59Z).
- **Fix:** Added the explicit `+05:30` offset to `start` in `server/lib/digest.js` (`new Date(\`${ymd}T00:00:00.000+05:30\`)`) and updated the comment.
- **Verification:** `digestWindow covers full IST day even when server TZ is UTC` in `test/leads.test.js` failed before the fix and passes after (`npm test`: 9/9 passing).

## Problem 2: "Leads today" counter drops back to zero on the live site

- **How it was found:** Checked `GET /api/stats` and `POST /api/leads` in `server/app.js` alongside the README production notes (multiple AWS Lambda instances that freeze/shut down). Reproduced by inserting a lead from today into a shared DB and calling `GET /api/stats` on a fresh `createApp` instance — it returned `0`.
- **Cause:** `leadsToday` and `counterDay` were stored in process memory inside `createApp`. On AWS Lambda, cold starts, restarts, and requests routed to different server instances each have their own counter initialized to `0`. Additionally, `clock().toDateString()` used the server's local timezone rather than IST.
- **Fix:** Removed the in-memory `leadsToday` / `counterDay` variables in `server/app.js` and computed `leadsToday` directly from SQLite in `GET /api/stats` using explicit IST day boundaries (`+05:30`).
- **Verification:** `leadsToday reflects database count across separate server instances` in `test/leads.test.js` failed (`0 !== 1`) before the fix and passes after (`npm test`: 10/10 passing).

## Problem 3: Leads list takes several seconds to load with a few hundred leads

- **How it was found:** Inspected `GET /api/leads` in `server/app.js` alongside the README production note (~10 ms network round trip per SQL query). Reproduced with a test wrapping `db.prepare` to count queries for 20 leads: it executed **32 queries** (1 auth + 1 leads + 10 owners + 20 note counts). At 400 leads, that grows to up to 801 queries (~8 seconds).
- **Cause:** N+1 query pattern — `leads.map(...)` executed separate `SELECT name FROM users` and `SELECT COUNT(*) FROM notes` queries for every lead row returned.
- **Fix:** Replaced the per-row query loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users` and a `LEFT JOIN` aggregated subquery (`SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id`) with `COALESCE(..., 0)`.
- **Verification:** `GET /api/leads avoids N+1 queries and returns owner_name and notes_count` in `test/leads.test.js` failed (`32` queries) before the fix and passes after (`npm test`: 11/11 passing, 2 queries total including `requireUser`).
