BEGIN;

-- AddColumns
ALTER TABLE "multiplayer_participants"
ADD COLUMN "session_token" TEXT,
ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "left_at" TIMESTAMP(3);

ALTER TABLE "multiplayer_games"
ADD COLUMN "pool_size" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "multiplayer_rounds"
ADD COLUMN "player_snapshot" JSONB;

ALTER TABLE "multiplayer_roster_picks"
ADD COLUMN "player_snapshot" JSONB;

-- Build connected identity groups per lobby. This handles transitive collisions,
-- such as one duplicate sharing a user ID and another sharing a client ID.
CREATE TEMP TABLE "_participant_identity_map" ON COMMIT DROP AS
WITH RECURSIVE
"identity_edges" AS (
    SELECT participant."id" AS "source_id", participant."id" AS "target_id"
    FROM "multiplayer_participants" AS participant

    UNION

    SELECT first_participant."id" AS "source_id", second_participant."id" AS "target_id"
    FROM "multiplayer_participants" AS first_participant
    INNER JOIN "multiplayer_participants" AS second_participant
        ON second_participant."lobby_id" = first_participant."lobby_id"
       AND second_participant."id" <> first_participant."id"
       AND (
            (
                first_participant."client_id" IS NOT NULL
                AND second_participant."client_id" = first_participant."client_id"
            )
            OR
            (
                first_participant."user_id" IS NOT NULL
                AND second_participant."user_id" = first_participant."user_id"
            )
       )
),
"identity_reach" AS (
    SELECT edge."source_id", edge."target_id"
    FROM "identity_edges" AS edge

    UNION

    SELECT reach."source_id", edge."target_id"
    FROM "identity_reach" AS reach
    INNER JOIN "identity_edges" AS edge
        ON edge."source_id" = reach."target_id"
),
"identity_components" AS (
    SELECT reach."source_id" AS "participant_id", MIN(reach."target_id") AS "component_id"
    FROM "identity_reach" AS reach
    GROUP BY reach."source_id"
),
"ranked_participants" AS (
    SELECT
        participant."id" AS "participant_id",
        FIRST_VALUE(participant."id") OVER (
            PARTITION BY participant."lobby_id", component."component_id"
            ORDER BY participant."is_host" DESC, participant."joined_at" ASC, participant."id" ASC
        ) AS "canonical_id"
    FROM "multiplayer_participants" AS participant
    INNER JOIN "identity_components" AS component
        ON component."participant_id" = participant."id"
)
SELECT ranked."participant_id", ranked."canonical_id"
FROM "ranked_participants" AS ranked;

-- Merge the best available identity fields and retain host/earliest-join state on
-- the canonical row before historical references are remapped.
WITH "merged_participants" AS (
    SELECT
        identity_map."canonical_id",
        (
            ARRAY_AGG(
                participant."client_id"
                ORDER BY (participant."id" = identity_map."canonical_id") DESC,
                         participant."joined_at" ASC,
                         participant."id" ASC
            ) FILTER (WHERE participant."client_id" IS NOT NULL)
        )[1] AS "client_id",
        (
            ARRAY_AGG(
                participant."user_id"
                ORDER BY (participant."id" = identity_map."canonical_id") DESC,
                         participant."joined_at" ASC,
                         participant."id" ASC
            ) FILTER (WHERE participant."user_id" IS NOT NULL)
        )[1] AS "user_id",
        BOOL_OR(participant."is_host") AS "is_host",
        BOOL_OR(participant."is_active") AS "is_active",
        MIN(participant."joined_at") AS "joined_at",
        CASE
            WHEN BOOL_OR(participant."is_active") THEN NULL
            ELSE MAX(participant."left_at")
        END AS "left_at"
    FROM "_participant_identity_map" AS identity_map
    INNER JOIN "multiplayer_participants" AS participant
        ON participant."id" = identity_map."participant_id"
    GROUP BY identity_map."canonical_id"
)
UPDATE "multiplayer_participants" AS canonical
SET
    "client_id" = merged."client_id",
    "user_id" = merged."user_id",
    "is_host" = merged."is_host",
    "is_active" = merged."is_active",
    "joined_at" = merged."joined_at",
    "left_at" = merged."left_at"
FROM "merged_participants" AS merged
WHERE canonical."id" = merged."canonical_id";

-- If duplicate identities both submitted in one round, retain the bid matching
-- the stored winner/amount when possible; otherwise retain the earliest bid.
WITH "ranked_bids" AS (
    SELECT
        bid."id",
        ROW_NUMBER() OVER (
            PARTITION BY bid."round_id", participant_map."canonical_id"
            ORDER BY
                CASE
                    WHEN winner_map."canonical_id" = participant_map."canonical_id"
                     AND round."winning_bid" = bid."amount"
                    THEN 0
                    ELSE 1
                END,
                bid."created_at" ASC,
                bid."id" ASC
        ) AS "row_number"
    FROM "multiplayer_bids" AS bid
    INNER JOIN "_participant_identity_map" AS participant_map
        ON participant_map."participant_id" = bid."participant_id"
    LEFT JOIN "multiplayer_rounds" AS round
        ON round."id" = bid."round_id"
    LEFT JOIN "_participant_identity_map" AS winner_map
        ON winner_map."participant_id" = round."winner_participant_id"
)
DELETE FROM "multiplayer_bids" AS bid
USING "ranked_bids" AS ranked
WHERE bid."id" = ranked."id"
  AND ranked."row_number" > 1;

UPDATE "multiplayer_bids" AS bid
SET "participant_id" = identity_map."canonical_id"
FROM "_participant_identity_map" AS identity_map
WHERE bid."participant_id" = identity_map."participant_id"
  AND identity_map."participant_id" <> identity_map."canonical_id";

UPDATE "multiplayer_rounds" AS round
SET "winner_participant_id" = identity_map."canonical_id"
FROM "_participant_identity_map" AS identity_map
WHERE round."winner_participant_id" = identity_map."participant_id"
  AND identity_map."participant_id" <> identity_map."canonical_id";

UPDATE "multiplayer_roster_picks" AS roster_pick
SET "participant_id" = identity_map."canonical_id"
FROM "_participant_identity_map" AS identity_map
WHERE roster_pick."participant_id" = identity_map."participant_id"
  AND identity_map."participant_id" <> identity_map."canonical_id";

DELETE FROM "multiplayer_participants" AS participant
USING "_participant_identity_map" AS identity_map
WHERE participant."id" = identity_map."participant_id"
  AND identity_map."participant_id" <> identity_map."canonical_id";

-- Normalize legacy host state to exactly one deterministic host per non-empty
-- lobby, preferring an existing host and then the oldest participant.
WITH "ranked_hosts" AS (
    SELECT
        participant."id",
        ROW_NUMBER() OVER (
            PARTITION BY participant."lobby_id"
            ORDER BY
                participant."is_host" DESC,
                participant."is_active" DESC,
                participant."joined_at" ASC,
                participant."id" ASC
        ) AS "host_rank"
    FROM "multiplayer_participants" AS participant
)
UPDATE "multiplayer_participants" AS participant
SET "is_host" = (ranked."host_rank" = 1)
FROM "ranked_hosts" AS ranked
WHERE participant."id" = ranked."id";

UPDATE "multiplayer_lobbies" AS lobby
SET "host_user_id" = COALESCE(host_participant."user_id", host_participant."client_id")
FROM "multiplayer_participants" AS host_participant
WHERE host_participant."lobby_id" = lobby."id"
  AND host_participant."is_host" = true;

UPDATE "multiplayer_lobbies" AS lobby
SET "host_user_id" = NULL
WHERE NOT EXISTS (
    SELECT 1
    FROM "multiplayer_participants" AS participant
    WHERE participant."lobby_id" = lobby."id"
);

-- Backfill opaque credentials. Modern PostgreSQL provides gen_random_uuid(); a
-- deterministic-ID-plus-random fallback keeps older installations deployable.
DO $migration$
BEGIN
    BEGIN
        EXECUTE $sql$
            UPDATE "multiplayer_participants"
            SET "session_token" =
                'legacy_' ||
                REPLACE(gen_random_uuid()::text, '-', '') ||
                REPLACE(gen_random_uuid()::text, '-', '')
            WHERE "session_token" IS NULL
        $sql$;
    EXCEPTION WHEN undefined_function THEN
        UPDATE "multiplayer_participants"
        SET "session_token" =
            'legacy_' ||
            MD5("id" || ':' || clock_timestamp()::text || ':' || random()::text) ||
            MD5(random()::text || ':' || "id" || ':' || clock_timestamp()::text)
        WHERE "session_token" IS NULL;
    END;
END
$migration$;

-- Persist cheap pool metadata and per-round/per-pick snapshots so polling and
-- results do not need to repeatedly deserialize the complete draft pool.
UPDATE "multiplayer_games" AS game
SET "pool_size" = CASE
    WHEN jsonb_typeof(game."pool") = 'array' THEN jsonb_array_length(game."pool")
    ELSE 0
END;

UPDATE "multiplayer_rounds" AS round
SET "player_snapshot" = (
    SELECT jsonb_strip_nulls(
        jsonb_build_object(
            'playerName', pool_item."value" -> 'playerName',
            'playerImageUrl', pool_item."value" -> 'playerImageUrl',
            'playerSeasonId', pool_item."value" -> 'playerSeasonId',
            'team', pool_item."value" -> 'team',
            'primaryPosition', pool_item."value" -> 'primaryPosition',
            'eligiblePositions', pool_item."value" -> 'eligiblePositions',
            'era', pool_item."value" -> 'era',
            'eraLabel', pool_item."value" -> 'eraLabel',
            'possibleSeasonLabels', pool_item."value" -> 'possibleSeasonLabels',
            'possibleYearRange', pool_item."value" -> 'possibleYearRange',
            'cardSeasonLabel', pool_item."value" -> 'cardSeasonLabel',
            'seasonLabel', pool_item."value" -> 'seasonLabel',
            'rawStats', pool_item."value" -> 'rawStats',
            'truePrice', pool_item."value" -> 'truePrice',
            'baseScore', pool_item."value" -> 'baseScore',
            'finalScore', pool_item."value" -> 'finalScore',
            'statMode', pool_item."value" -> 'statMode',
            'statModeLabel', pool_item."value" -> 'statModeLabel'
        )
    )
    FROM "multiplayer_games" AS game
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE
            WHEN jsonb_typeof(game."pool") = 'array' THEN game."pool"
            ELSE '[]'::jsonb
        END
    ) WITH ORDINALITY AS pool_item("value", "ordinality")
    WHERE game."id" = round."game_id"
      AND (
          pool_item."value" ->> 'playerSeasonId' = round."player_season_id"
          OR pool_item."ordinality" = round."round_index" + 1
      )
    ORDER BY
        CASE
            WHEN pool_item."value" ->> 'playerSeasonId' = round."player_season_id" THEN 0
            ELSE 1
        END,
        pool_item."ordinality" ASC
    LIMIT 1
)
WHERE round."player_snapshot" IS NULL;

UPDATE "multiplayer_roster_picks" AS roster_pick
SET "player_snapshot" = COALESCE(
    round."player_snapshot",
    jsonb_build_object('playerSeasonId', roster_pick."player_season_id")
)
FROM "multiplayer_rounds" AS round
WHERE round."id" = roster_pick."round_id"
  AND roster_pick."player_snapshot" IS NULL;

-- Replace lookup-only indexes with constraints/indexes that match the actual
-- per-lobby identity and deterministic participant-order queries.
DROP INDEX IF EXISTS "multiplayer_participants_client_id_idx";
DROP INDEX IF EXISTS "multiplayer_participants_lobby_id_idx";

CREATE UNIQUE INDEX "multiplayer_participants_session_token_key"
ON "multiplayer_participants"("session_token");

CREATE UNIQUE INDEX "multiplayer_participants_lobby_id_client_id_key"
ON "multiplayer_participants"("lobby_id", "client_id");

CREATE UNIQUE INDEX "multiplayer_participants_lobby_id_user_id_key"
ON "multiplayer_participants"("lobby_id", "user_id");

CREATE INDEX "multiplayer_participants_lobby_id_joined_at_id_idx"
ON "multiplayer_participants"("lobby_id", "joined_at", "id");

CREATE INDEX "multiplayer_participants_lobby_id_is_active_idx"
ON "multiplayer_participants"("lobby_id", "is_active");

CREATE UNIQUE INDEX "multiplayer_participants_one_host_per_lobby_key"
ON "multiplayer_participants"("lobby_id")
WHERE "is_host" = true;

COMMIT;
