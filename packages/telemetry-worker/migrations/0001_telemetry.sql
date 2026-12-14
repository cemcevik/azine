-- The telemetry Worker's D1 database. Applied by
-- `wrangler d1 migrations apply` (the Worker's deploy) and by the Worker's
-- tests before they start it. Nothing here holds an IP, a hash of one or
-- a salt: the daily-users count is kept by the DailyUsers Durable Object
-- until its window ends, and only the number lands here.

-- Raw validated events, kept 30 days (the cron's retention), then deleted
-- once their day is rolled up. Keyed by day first, so a day's events are
-- one range of the table: reading or deleting a day scans that day alone,
-- with no index to write beside each row (D1 counts an index entry as a
-- second row written).
CREATE TABLE events (
  day TEXT NOT NULL,           -- the UTC day the Worker received it, YYYY-MM-DD
  id INTEGER NOT NULL,         -- random, to keep a day's rows apart
  dev INTEGER NOT NULL,        -- 1 for a test event: a version before 0.1.0, or a prerelease
  command TEXT NOT NULL,       -- '' for an INTERNAL_ERROR event, which names none
  caller TEXT NOT NULL,        -- '' likewise
  body TEXT NOT NULL,          -- the event as the shared schema parsed it, JSON
  PRIMARY KEY (day, id)
) WITHOUT ROWID;

-- Daily counts per field and value, kept indefinitely: what the summary
-- reads. One row per day, dev or not, command, caller, field and value;
-- `field` '' with `value` '' counts the events themselves. `events` is how
-- many events had the value; `total` sums a number field (`durationMs`,
-- `phaseSeconds.build`, `created.<kind>`), whose `value` is ''.
CREATE TABLE daily_counts (
  day TEXT NOT NULL,
  dev INTEGER NOT NULL,
  command TEXT NOT NULL,
  caller TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  events INTEGER NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY (day, dev, command, caller, field, value)
) WITHOUT ROWID;

-- The days whose events are in daily_counts, oldest first and without gaps.
CREATE TABLE rolled_days (day TEXT PRIMARY KEY) WITHOUT ROWID;

-- Distinct machines per salt window (a day by default): written by the
-- DailyUsers Durable Object when the window ends, after which its salt and
-- hashes are deleted. `users` counts machines that sent an event from a
-- public release (0.1.0 or later, no prerelease), `users_with_dev` those
-- that sent any.
CREATE TABLE daily_users (
  window_start TEXT PRIMARY KEY, -- ISO 8601, UTC
  window_seconds INTEGER NOT NULL,
  users INTEGER NOT NULL,
  users_with_dev INTEGER NOT NULL
) WITHOUT ROWID;
