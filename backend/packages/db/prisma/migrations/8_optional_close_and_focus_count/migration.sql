-- A sitting may have no automatic closing window. In that case it remains
-- available after starts_at until an administrator explicitly closes it.
ALTER TABLE "sittings" ALTER COLUMN "ends_at" DROP NOT NULL;

-- Keep the temporal invariant when a closing window is supplied.
ALTER TABLE "sittings" DROP CONSTRAINT IF EXISTS "sittings_window_check";
ALTER TABLE "sittings"
  ADD CONSTRAINT "sittings_window_check"
  CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at");

-- Focus-loss strikes belong to the attempt, not to a browser tab. This lets a
-- reload or a return to the exam resume with the same server-side count.
ALTER TABLE "attempts" ADD COLUMN "tab_switch_count" INTEGER NOT NULL DEFAULT 0;

-- Preserve the completed attempt and its evidence when an administrator grants
-- one retake. The start flows consume this marker on the latest attempt only.
ALTER TABLE "attempts" ADD COLUMN "retake_granted_at" TIMESTAMPTZ(3);

-- Older clients stored focus-loss strikes in event/flag payloads. Preserve the
-- greatest recorded count instead of resetting every historical attempt to 0.
-- If no numeric count exists, use the number of focus-loss events as a fallback.
WITH "focus_counts" AS (
  SELECT
    a."id",
    COALESCE(
      (
        SELECT MAX(n."value")
        FROM (
          SELECT (e."payload"->>'count')::integer AS "value"
          FROM "attempt_events" AS e
          WHERE e."attempt_id" = a."id"
            AND e."type" = 'TAB_SWITCH'
            AND e."payload"->>'count' ~ '^[0-9]+$'
          UNION ALL
          SELECT (f."details"->>'switchCount')::integer AS "value"
          FROM "flags" AS f
          WHERE f."attempt_id" = a."id"
            AND f."rule_key" = 'TAB_SWITCH'
            AND f."details"->>'switchCount' ~ '^[0-9]+$'
        ) AS n
      ),
      (
        SELECT COUNT(*)::integer
        FROM "attempt_events" AS e
        WHERE e."attempt_id" = a."id"
          AND e."type" = 'TAB_SWITCH'
          AND (
            e."payload"->>'count' IS NULL
            OR e."payload"->>'count' !~ '^[0-9]+$'
          )
      ),
      0
    ) AS "count"
  FROM "attempts" AS a
)
UPDATE "attempts" AS a
SET "tab_switch_count" = f."count"
FROM "focus_counts" AS f
WHERE f."id" = a."id";

-- Older rows predate persisted attempt deadlines. Reconstruct the original
-- timer instead of letting a null value disable expiry. A blank sitting close
-- is open-ended; a finite close still caps the candidate timer.
UPDATE "attempts" AS a
SET "deadline_at" = LEAST(
  COALESCE(a."started_at", CURRENT_TIMESTAMP) + (s."duration_min" * INTERVAL '1 minute'),
  COALESCE(s."ends_at", 'infinity'::timestamptz),
  CASE
    WHEN s."is_public" OR e."audience" = 'PUBLIC'
      THEN COALESCE(e."public_closes_at", 'infinity'::timestamptz)
    ELSE 'infinity'::timestamptz
  END
)
FROM "sittings" AS s
JOIN "exams" AS e ON e."id" = s."exam_id"
WHERE s."id" = a."sitting_id"
  AND a."deadline_at" IS NULL;
