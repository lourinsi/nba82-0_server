-- Persist authoritative multiplayer state metadata and prepare bearer-token hashing.
ALTER TABLE "multiplayer_lobbies"
ADD COLUMN "state_version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "last_activity_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "abandoned_at" TIMESTAMP(3);

ALTER TABLE "multiplayer_participants"
ADD COLUMN "participant_token_hash" BYTEA;

ALTER TABLE "multiplayer_games"
ADD COLUMN "initial_participant_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "roster_size" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN "total_rounds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "state_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "multiplayer_rounds"
ADD COLUMN "award_reason" TEXT;

ALTER TABLE "multiplayer_roster_picks"
ADD COLUMN "award_reason" TEXT;

-- PostgreSQL provides sha256(bytea) without requiring pgcrypto. Existing browser
-- sessions continue to work because they retain the raw token and the server now
-- hashes the supplied value before comparison.
UPDATE "multiplayer_participants"
SET "participant_token_hash" = sha256(convert_to("session_token", 'UTF8'))
WHERE "session_token" IS NOT NULL
  AND "participant_token_hash" IS NULL;

-- Keep successfully backfilled raw credentials during the rolling-deployment
-- window so an older backend instance can still authenticate. The new backend
-- writes only hashes and lazily clears a legacy value after successful auth.
-- Run `npm run multiplayer:tokens:backfill -- --clear-legacy` only after every
-- old backend instance has been replaced.

UPDATE "multiplayer_lobbies"
SET "last_activity_at" = "updated_at";

UPDATE "multiplayer_games" AS game
SET "initial_participant_count" = participant_counts."participant_count"
FROM (
  SELECT "lobby_id", COUNT(*)::INTEGER AS "participant_count"
  FROM "multiplayer_participants"
  GROUP BY "lobby_id"
) AS participant_counts
WHERE participant_counts."lobby_id" = game."lobby_id";

UPDATE "multiplayer_games"
SET "roster_size" = 5,
    "total_rounds" = CASE
      WHEN "pool_size" > 0 THEN "pool_size"
      WHEN jsonb_typeof("pool") = 'array' THEN jsonb_array_length("pool")
      WHEN "initial_participant_count" > 0 THEN "initial_participant_count" * 5
      ELSE 0
    END;

UPDATE "multiplayer_rounds"
SET "award_reason" = CASE
  WHEN "winner_participant_id" IS NULL AND "resolved_at" IS NOT NULL THEN 'skipped'
  WHEN "winner_participant_id" IS NOT NULL AND "no_bid" THEN 'richest_no_bid'
  WHEN "winner_participant_id" IS NOT NULL THEN 'highest_bid'
  ELSE NULL
END;

UPDATE "multiplayer_roster_picks" AS pick
SET "award_reason" = round."award_reason"
FROM "multiplayer_rounds" AS round
WHERE round."id" = pick."round_id";

CREATE UNIQUE INDEX "multiplayer_participants_participant_token_hash_key"
ON "multiplayer_participants"("participant_token_hash");

CREATE INDEX "multiplayer_lobbies_status_last_activity_at_idx"
ON "multiplayer_lobbies"("status", "last_activity_at");

CREATE INDEX "multiplayer_lobbies_status_abandoned_at_idx"
ON "multiplayer_lobbies"("status", "abandoned_at");

CREATE INDEX "multiplayer_games_status_updated_at_idx"
ON "multiplayer_games"("status", "updated_at");
