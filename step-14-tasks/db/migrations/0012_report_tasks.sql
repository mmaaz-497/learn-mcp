-- Step 14, migration 12: SALES REPORTS AS MCP TASKS.
--
-- Step 13's report covered one calendar year. Step 14 lets a report cover a
-- range of months (up to 24), and a range longer than a year must be
-- confirmed by the person who asked for it before the Workflow reads it. The
-- row is still the proof that a report (and so its Workflow instance and its
-- task handle) belongs to a company: tasks/get, tasks/update and tasks/cancel
-- all look the id up here first, under row-level security.
--
-- New columns:
--   period_start, period_end  the months covered: start inclusive, end
--                             exclusive (2025-07-01 to 2027-01-01 is
--                             July 2025 to December 2026).
--   order_count               counted before the pages are read, so the
--                             confirmation can say how big the report is and
--                             progress can say "200 of 244 orders".
--   orders_read               progress: orders read so far.
--   cancel_reason             why a report was cancelled, in words the user
--                             can read.
--
-- `status` gains two values:
--   running -> awaiting_confirmation -> running   (the starter said yes)
--                                    \-> cancelled (no, no answer, or removed)
--   running -> cancelled                          (tasks/cancel)
-- The rest of step 13's one-way flow is unchanged.

ALTER TABLE sales.reports
  ADD COLUMN period_start  date,
  ADD COLUMN period_end    date,
  ADD COLUMN order_count   integer CHECK (order_count IS NULL OR order_count >= 0),
  ADD COLUMN orders_read   integer NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  ADD COLUMN cancel_reason text CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 500);

-- Step 13's reports covered exactly their year.
UPDATE sales.reports
   SET period_start = make_date(year, 1, 1), period_end = make_date(year + 1, 1, 1)
 WHERE period_start IS NULL;

ALTER TABLE sales.reports
  ALTER COLUMN period_start SET NOT NULL,
  ALTER COLUMN period_end   SET NOT NULL,
  -- A range can cross a year, so `year` no longer describes every report.
  -- Kept for step 13's tools, which still start one-year reports.
  ALTER COLUMN year DROP NOT NULL,
  ADD CONSTRAINT reports_period_check CHECK (
    period_start < period_end
    AND extract(day FROM period_start) = 1
    AND extract(day FROM period_end) = 1
    AND period_end <= period_start + interval '24 months'
  );

ALTER TABLE sales.reports DROP CONSTRAINT reports_status_check;
ALTER TABLE sales.reports ADD CONSTRAINT reports_status_check CHECK (
  status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
);
