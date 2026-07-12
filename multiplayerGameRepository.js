"use strict";

const path = require("path");
const { getPrismaClient } = require("./db");
const { readJson, readPlayers } = require("./playerRepository");
const { seasonEndYear, seasonEra } = require("./seasonEras");
const { LOBBY_STATUSES, normalizeLobbyCode } = require("./multiplayerLobbyRepository");
const { addMetric, observeDuration, observeMultiplayerEvent, safeIdentifier } = require("./multiplayerObservability");
const { authenticateParticipantToken } = require("./multiplayerParticipantToken");
const {
  STAT_MODE_LABELS,
  calculatePlayerSeasonScore,
  normalizeStatMode,
  playerAccoladeScoreForSelection,
  rounded,
} = require("./multiplayerGameScoring");

const LEAGUE_AVERAGES_PATH = path.join(__dirname, "data", "historical_league_averages.json");
const GAME_STATUSES = Object.freeze({
  ACTIVE: "active",
  COMPLETED: "completed",
});
const ROUND_STATUSES = Object.freeze({
  BIDDING: "bidding",
  COMPLETED: "completed",
  REVEALED: "revealed",
});
const POOL_SOURCES = Object.freeze(["top100", "award", "activeStar", "wildcard"]);
const NBA_CDN_HEADSHOT_BASE_URL = "https://cdn.nba.com/headshots/nba/latest/260x190";
const SERIALIZABLE_TRANSACTION_OPTIONS = Object.freeze({
  isolationLevel: "Serializable",
  maxWait: 5000,
  timeout: 10000,
});
const SERIALIZABLE_TRANSACTION_ATTEMPTS = 4;
const MULTIPLAYER_ROSTER_SIZE = 5;
const MULTIPLAYER_FAST_FORWARD_CONFIG = Object.freeze({
  assignmentPrice: 1,
  enabled: process.env.MULTIPLAYER_FAST_FORWARD_ENABLED !== "false",
  revealDurationMs: Math.max(250, Number(process.env.MULTIPLAYER_FAST_FORWARD_REVEAL_MS || 1500)),
});

let leagueAveragesPromise = null;

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;

  return error;
}

function getPrismaForMultiplayerGame() {
  try {
    return getPrismaClient({ required: true });
  } catch {
    throw httpError(503, "Database is required for multiplayer games.");
  }
}

function transactionCanRetry(error) {
  const codes = [error?.code, error?.meta?.code, error?.cause?.code, error?.cause?.cause?.code];

  return codes.some((code) => code === "P2034" || code === "40001" || code === "40P01");
}

async function withSerializableTransaction(prisma, operation) {
  let lastError;

  for (let attempt = 0; attempt < SERIALIZABLE_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(operation, SERIALIZABLE_TRANSACTION_OPTIONS);
    } catch (error) {
      lastError = error;

      if (!transactionCanRetry(error) || attempt === SERIALIZABLE_TRANSACTION_ATTEMPTS - 1) {
        throw error;
      }

      observeMultiplayerEvent("transaction_retry", { attempt: attempt + 2 });

      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }

  throw lastError;
}

function multiplayerDiagnostic(event, details = {}) {
  observeMultiplayerEvent(event.replaceAll("-", "_"), details, { diagnosticOnly: true });
}

function numericValue(value, fallback = null) {
  const numeric = Number(value);

  return Number.isFinite(numeric) ? numeric : fallback;
}

function positiveInteger(value, fallback, { min = 1, max = 1000 } = {}) {
  const numeric = Number(value);

  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function bool(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeGameSettings(settings) {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const multiplayer = source.multiplayer && typeof source.multiplayer === "object" ? source.multiplayer : {};
  const bidTimerSeconds = positiveInteger(
    source.bidTimerSeconds ?? multiplayer.bidTimerSeconds,
    20,
    { min: 3, max: 120 },
  );
  const revealDurationSeconds = positiveInteger(
    source.revealDurationSeconds ?? multiplayer.revealDurationSeconds,
    4,
    { min: 1, max: 30 },
  );
  const minimumBid = positiveInteger(source.minimumBid ?? source.minimumOffer, 1, { min: 1, max: 10000 });
  const bidIncrement = positiveInteger(source.bidIncrement ?? source.offerIncrement, 1, { min: 1, max: 10000 });

  return {
    ...source,
    allowBidUpdates: bool(source.allowBidUpdates ?? multiplayer.allowBidUpdates, false),
    bidIncrement,
    bidTimerSeconds,
    gameMode: "multiplayer",
    highestBidWins: true,
    minimumBid,
    multiplayer: {
      ...multiplayer,
      bidTimerSeconds,
      allowBidUpdates: bool(source.allowBidUpdates ?? multiplayer.allowBidUpdates, false),
      highestBidWins: true,
      noMarketRange: true,
      revealAllBidsAfterRound: bool(source.revealAllBidsAfterRound ?? multiplayer.revealAllBidsAfterRound),
      revealDurationSeconds,
    },
    noMarketRange: true,
    poolSize: positiveInteger(source.poolSize, 30, { min: 5, max: 250 }),
    revealDurationSeconds,
    revealAllBidsAfterRound: bool(source.revealAllBidsAfterRound ?? multiplayer.revealAllBidsAfterRound),
    revealTruePrice: bool(source.revealTruePrice),
    revealTrueSeason: bool(source.revealTrueSeason),
    rosterSize: MULTIPLAYER_ROSTER_SIZE,
    salaryCap: positiveInteger(source.salaryCap, 1000, { min: 1, max: 100000 }),
    scoreToPriceMultiplier: numericValue(source.scoreToPriceMultiplier, 1) || 1,
    seasonPool: normalizeSeasonPool(source.seasonPool),
    statMode: normalizeStatMode(source.statMode),
  };
}

function normalizeSeasonPool(value) {
  const seasonPool = String(value || "");
  const allowed = new Set([
    "all-time",
    "current",
    "2020s",
    "2010s",
    "2000s",
    "1990s",
    "1980s",
    "1970s",
    "1960s",
    "1950s",
    "custom",
  ]);

  return allowed.has(seasonPool) ? seasonPool : "all-time";
}

function mysterySeasonPoolRange(settings) {
  if (settings.seasonPool === "all-time") {
    return null;
  }

  if (settings.seasonPool === "current") {
    return { endYear: 2026, startYear: 2026 };
  }

  if (settings.seasonPool === "custom") {
    return {
      endYear: positiveInteger(settings.customEndYear, 2009, { min: 1949, max: 2026 }),
      startYear: positiveInteger(settings.customStartYear, 2000, { min: 1949, max: 2026 }),
    };
  }

  const startYear = Number(settings.seasonPool.slice(0, 4));

  return {
    endYear: Math.min(startYear + 9, 2026),
    startYear,
  };
}

function careerSeasonInMysteryPool(season, settings) {
  const range = mysterySeasonPoolRange(settings);

  if (!range) {
    return true;
  }

  const endYear = seasonEndYear(season?.season);

  return typeof endYear === "number" && endYear >= range.startYear && endYear <= range.endYear;
}

function canonicalEra(era) {
  return era === "40's" || era === "50's" ? "60's" : era;
}

function eraForCareerSeason(season) {
  return canonicalEra(seasonEra(season?.season) || String(season?.era || ""));
}

function seasonLabel(season) {
  return String(season?.season || "").trim() || "Unknown season";
}

function cardSeasonLabel(season) {
  return String(seasonEndYear(season?.season) ?? seasonLabel(season));
}

function fullEraLabel(era) {
  const canonical = canonicalEra(era);
  const decade = Number(String(canonical).slice(0, 2));

  if (Number.isNaN(decade)) {
    return canonical;
  }

  return `${decade >= 40 ? 1900 + decade : 2000 + decade}s`;
}

function seasonIdentity(player, selection, season, index) {
  return [
    player.id,
    selection.team,
    canonicalEra(selection.era),
    String(season?.season ?? "season"),
    String(index),
  ].join(":");
}

function teamEraStintKey(playerId, team, era) {
  return `${playerId}:${team}:${canonicalEra(era)}`;
}

function possibleYearRange(seasons) {
  const years = seasons
    .map((season) => season.seasonEndYear)
    .filter((year) => typeof year === "number" && Number.isFinite(year));

  if (!years.length) {
    return "Unknown";
  }

  const min = Math.min(...years);
  const max = Math.max(...years);

  return min === max ? String(min) : `${min}-${max}`;
}

function uniqueValues(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function positionInfoForPlayer(player, season) {
  const seasonPositions = Array.isArray(season?.positions) ? season.positions : [];
  const playerPositions = Array.isArray(player?.positions) ? player.positions : [];
  const primaryPosition = String(season?.primary_position || player?.primary_position || playerPositions[0] || "").trim() || null;
  const eligiblePositions = uniqueValues([...seasonPositions, ...playerPositions, primaryPosition]).map(String);

  return {
    eligiblePositions: eligiblePositions.length ? eligiblePositions : ["PG", "SG", "SF", "PF", "C"],
    primaryPosition,
  };
}

function getPlayerImageUrl(player) {
  const id = String(player?.nba_stats_id || "").trim();

  return id ? `${NBA_CDN_HEADSHOT_BASE_URL}/${encodeURIComponent(id)}.png` : null;
}

function calculateSeasonReservePrice(score, settings) {
  return Math.max(0, Math.round(score * settings.scoreToPriceMultiplier));
}

async function readLeagueAverages() {
  if (!leagueAveragesPromise) {
    leagueAveragesPromise = readJson(LEAGUE_AVERAGES_PATH).catch((error) => {
      leagueAveragesPromise = null;
      throw error;
    });
  }

  return leagueAveragesPromise;
}

function scoreCandidateSeason({ index, player, season, selection, settings, statsEngineConfig }) {
  const statScore = calculatePlayerSeasonScore({
    playerSeason: season,
    statMode: settings.statMode,
    statsEngineConfig,
  });

  if (statScore.score === null) {
    return null;
  }

  const accoladeScore = playerAccoladeScoreForSelection(player, selection);
  const statScoreOnly = statScore.totalScore;
  const score = rounded(statScoreOnly + accoladeScore, 2);
  const positionInfo = positionInfoForPlayer(player, season);

  return {
    accoladeScore,
    cardSeasonLabel: cardSeasonLabel(season),
    eligiblePositions: positionInfo.eligiblePositions,
    primaryPosition: positionInfo.primaryPosition,
    rawStats: {
      apg: statScore.displayStats.assists,
      mpg: statScore.displayStats.mpg,
      ppg: statScore.displayStats.points,
      rpg: statScore.displayStats.rebounds,
      tsStarPct: statScore.displayStats.tsHybrid,
      weightedWs48: statScore.displayStats.ws48,
    },
    reservePrice: calculateSeasonReservePrice(score, settings),
    score,
    seasonEndYear: seasonEndYear(season?.season),
    seasonId: seasonIdentity(player, selection, season, index),
    seasonLabel: seasonLabel(season),
    sourceSeason: season,
    statScore,
    statScoreOnly,
  };
}

function playerIsTop100(player) {
  const rank = Number(player?.goat_rank || 0);
  const goatScore = Number(player?.goat_score || 0);

  return (rank >= 1 && rank <= 100) || goatScore > 0;
}

function playerIsCurrentlyActive(player) {
  if (typeof player?.is_active === "boolean") {
    return player.is_active;
  }

  if (typeof player?.active === "boolean") {
    return player.active;
  }

  const currentTeam = String(player?.current_team || "").trim().toLowerCase();

  return Boolean(currentTeam && currentTeam !== "retired" && currentTeam !== "none" && currentTeam !== "n/a");
}

function buildCandidateStints(players, settings, statsEngineConfig) {
  const candidates = [];

  for (const player of players) {
    if (!player?.id || !player?.name || !Array.isArray(player.career_seasons)) {
      continue;
    }

    const groupedSelections = new Map();

    for (const season of player.career_seasons) {
      const team = String(season?.team || "").trim();
      const era = eraForCareerSeason(season);

      if (!team || !era || !careerSeasonInMysteryPool(season, settings)) {
        continue;
      }

      groupedSelections.set(teamEraStintKey(player.id, team, era), { team, era });
    }

    for (const [stintKey, selection] of groupedSelections.entries()) {
      const eligibleSeasons = player.career_seasons
        .filter(
          (season) =>
            season?.team === selection.team &&
            eraForCareerSeason(season) === canonicalEra(selection.era) &&
            careerSeasonInMysteryPool(season, settings),
        )
        .map((season, index) =>
          scoreCandidateSeason({
            index,
            player,
            season,
            selection,
            settings,
            statsEngineConfig,
          }),
        )
        .filter(Boolean)
        .sort((first, second) => {
          const firstYear = first.seasonEndYear ?? 0;
          const secondYear = second.seasonEndYear ?? 0;

          return firstYear - secondYear || first.seasonLabel.localeCompare(second.seasonLabel);
        });

      if (!eligibleSeasons.length) {
        continue;
      }

      const hiddenSeason = weightedRandomItem(eligibleSeasons, (season) => Math.max(1, season.score));
      const eligiblePositions = uniqueValues(eligibleSeasons.flatMap((season) => season.eligiblePositions));
      const primaryPosition = eligibleSeasons.find((season) => season.primaryPosition)?.primaryPosition ?? null;
      const sourceTags = {
        activeStar: playerIsCurrentlyActive(player),
        award: eligibleSeasons.some((season) => season.accoladeScore > 0),
        top100: playerIsTop100(player),
        wildcard: true,
      };

      candidates.push({
        active: sourceTags.activeStar,
        accoladeScore: Math.max(...eligibleSeasons.map((season) => season.accoladeScore)),
        averageScore: eligibleSeasons.reduce((sum, season) => sum + season.score, 0) / eligibleSeasons.length,
        cardSeasonLabel: hiddenSeason.cardSeasonLabel,
        eligiblePositions,
        era: selection.era,
        eraLabel: fullEraLabel(selection.era),
        hiddenSeason,
        playerId: player.id,
        playerImageUrl: getPlayerImageUrl(player),
        playerName: player.name,
        possibleSeasonLabels: eligibleSeasons.map((season) => season.seasonLabel),
        possibleYearRange: possibleYearRange(eligibleSeasons),
        primaryPosition,
        score: hiddenSeason.score,
        sourceTags,
        statMode: settings.statMode,
        statModeLabel: STAT_MODE_LABELS[settings.statMode],
        stintKey,
        team: selection.team,
      });
    }
  }

  return candidates;
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function weightedRandomItem(items, weightForItem) {
  const weights = items.map((item) => Math.max(0, Number(weightForItem(item) || 0)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  if (total <= 0) {
    return randomItem(items);
  }

  let cursor = Math.random() * total;

  for (let index = 0; index < items.length; index += 1) {
    cursor -= weights[index];

    if (cursor <= 0) {
      return items[index];
    }
  }

  return items[items.length - 1];
}

function weightedRandomPoolSource(settings, availableCandidates) {
  const sources = POOL_SOURCES.filter((source) =>
    availableCandidates.some((candidate) => candidate.sourceTags[source]),
  );
  const weights = sources.map((source) => Math.max(0, Number(settings[source] || 0)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  if (!sources.length) {
    return "wildcard";
  }

  if (total <= 0) {
    return "wildcard";
  }

  let cursor = Math.random() * total;

  for (let index = 0; index < sources.length; index += 1) {
    cursor -= weights[index];

    if (cursor <= 0) {
      return sources[index];
    }
  }

  return sources[sources.length - 1];
}

function poolItemFromCandidate(candidate, poolIndex) {
  const hiddenSeason = candidate.hiddenSeason;

  return {
    baseScore: hiddenSeason.score,
    cardSeasonLabel: hiddenSeason.cardSeasonLabel,
    eligiblePositions: candidate.eligiblePositions,
    era: candidate.era,
    eraLabel: candidate.eraLabel,
    finalScore: hiddenSeason.score,
    playerImageUrl: candidate.playerImageUrl,
    playerName: candidate.playerName,
    playerSeasonId: hiddenSeason.seasonId,
    poolIndex,
    possibleSeasonLabels: candidate.possibleSeasonLabels,
    possibleYearRange: candidate.possibleYearRange,
    primaryPosition: candidate.primaryPosition,
    rawStats: hiddenSeason.rawStats,
    seasonLabel: hiddenSeason.seasonLabel,
    statMode: candidate.statMode,
    statModeLabel: candidate.statModeLabel,
    team: candidate.team,
    truePrice: hiddenSeason.reservePrice,
  };
}

function playerSnapshotFromPoolItem(player) {
  if (!player || typeof player !== "object" || Array.isArray(player)) {
    return null;
  }

  return {
    baseScore: Number(player.baseScore || 0),
    cardSeasonLabel: player.cardSeasonLabel ?? null,
    eligiblePositions: Array.isArray(player.eligiblePositions) ? player.eligiblePositions : [],
    era: player.era ?? null,
    eraLabel: player.eraLabel ?? null,
    finalScore: Number(player.finalScore ?? player.baseScore ?? 0),
    playerImageUrl: player.playerImageUrl ?? null,
    playerName: player.playerName ?? "Unknown Player",
    playerSeasonId: player.playerSeasonId,
    possibleSeasonLabels: Array.isArray(player.possibleSeasonLabels) ? player.possibleSeasonLabels : [],
    possibleYearRange: player.possibleYearRange ?? "Unknown",
    primaryPosition: player.primaryPosition ?? null,
    rawStats: player.rawStats && typeof player.rawStats === "object" ? player.rawStats : {},
    seasonLabel: player.seasonLabel ?? null,
    statMode: player.statMode ?? null,
    statModeLabel: player.statModeLabel ?? null,
    team: player.team ?? null,
    truePrice: numericValue(player.truePrice, null),
  };
}

function parsePlayerSnapshot(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? playerSnapshotFromPoolItem(value)
    : null;
}

async function generateMultiplayerDraftPool(settings) {
  const [players, leagueAverages] = await Promise.all([readPlayers(), readLeagueAverages().catch(() => ({}))]);
  const statsEngineConfig = { leagueAverages };
  const candidates = buildCandidateStints(players, settings, statsEngineConfig);
  const selected = [];
  const usedPlayerIds = new Set();
  const usedStintKeys = new Set();

  while (selected.length < settings.poolSize) {
    const availableCandidates = candidates.filter(
      (candidate) =>
        !usedStintKeys.has(candidate.stintKey) &&
        (settings.allowDuplicatePlayers || !usedPlayerIds.has(candidate.playerId)),
    );

    if (!availableCandidates.length) {
      break;
    }

    const source = weightedRandomPoolSource(settings, availableCandidates);
    const sourceCandidates = availableCandidates.filter((candidate) => candidate.sourceTags[source]);
    const candidate = weightedRandomItem(
      sourceCandidates.length ? sourceCandidates : availableCandidates,
      (item) => Math.max(1, item.score),
    );

    selected.push(candidate);
    usedPlayerIds.add(candidate.playerId);
    usedStintKeys.add(candidate.stintKey);
  }

  return selected.map(poolItemFromCandidate);
}

const lobbyParticipantInclude = {
  participants: {
    orderBy: { joinedAt: "asc" },
    select: {
      id: true,
      isActive: true,
      isHost: true,
      joinedAt: true,
      name: true,
      participantTokenHash: true,
      sessionToken: true,
    },
  },
};

function lobbyGameInclude() {
  return {
    ...lobbyParticipantInclude,
    game: {
      select: {
        currentRoundIndex: true,
        id: true,
        lobbyId: true,
        poolSize: true,
        initialParticipantCount: true,
        rosterSize: true,
        settings: true,
        stateVersion: true,
        status: true,
        totalRounds: true,
      },
    },
  };
}

function serializeParticipant(participant) {
  return {
    id: participant.id,
    isActive: participant.isActive !== false,
    isHost: participant.isHost,
    joinedAt: participant.joinedAt,
    name: participant.name,
  };
}

async function participantForCredentials(tx, participants, credentials = {}) {
  return authenticateParticipantToken(tx, participants, credentials);
}

async function viewerParticipantForCredentials(tx, participants, credentials = {}) {
  const id = String(credentials.participantId || "").trim();
  const token = String(credentials.participantToken || "").trim();

  if (!id && !token) {
    return null;
  }

  const participant = await participantForCredentials(tx, participants, credentials);

  if (!participant) {
    throw httpError(403, "Participant credentials are invalid for this lobby.");
  }

  return participant;
}

async function requireParticipant(tx, participants, credentials, { requireActive = true } = {}) {
  const participant = await participantForCredentials(tx, participants, credentials);

  if (!participant) {
    throw httpError(403, "Participant credentials are invalid for this lobby.");
  }

  if (requireActive && participant.isActive === false) {
    throw httpError(409, "Participant is no longer active in this lobby.");
  }

  return participant;
}

function serializeLobby(lobby) {
  return {
    code: lobby.code,
    id: lobby.id,
    settings: lobby.settings,
    stateVersion: lobby.stateVersion,
    status: lobby.status,
  };
}

function serializeRound(round) {
  if (!round) {
    return null;
  }

  const awardReason = round.awardReason || (round.noBid
    ? round.winnerParticipantId
      ? "richest_no_bid"
      : "skipped"
    : round.winnerParticipantId
      ? "highest_bid"
      : null);

  return {
    awardReason,
    bidEndsAt: round.bidEndsAt,
    id: round.id,
    noBid: round.noBid,
    revealEndsAt: round.revealEndsAt,
    roundIndex: round.roundIndex,
    status: round.status,
    winnerParticipantId: round.winnerParticipantId,
    winningBid: round.winningBid,
  };
}

function serializeBid(bid, { revealAmount = false, viewerParticipantId = null } = {}) {
  const isOwnSubmission = Boolean(viewerParticipantId && bid.participantId === viewerParticipantId);
  const canShowAmount = revealAmount || isOwnSubmission;

  return {
    amount: canShowAmount ? bid.amount : null,
    hasSubmittedBid: true,
    isOwnSubmission,
    isPass: canShowAmount ? bid.amount <= 0 : null,
    participantId: bid.participantId,
  };
}

function serializeGame(game) {
  if (!game) {
    return null;
  }

  return {
    currentRoundIndex: game.currentRoundIndex,
    id: game.id,
    poolSize: Number(game.poolSize || 0),
    rosterSize: Number(game.rosterSize || normalizeGameSettings(game.settings).rosterSize),
    settings: game.settings,
    stateVersion: Number(game.stateVersion || 1),
    status: game.status,
    totalRounds: effectiveTotalRounds(game),
  };
}

function serializeResultsGame(game) {
  return {
    currentRoundIndex: game.currentRoundIndex,
    id: game.id,
    poolSize: Number(game.poolSize || 0),
    rosterSize: Number(game.rosterSize || MULTIPLAYER_ROSTER_SIZE),
    status: game.status,
    totalRounds: effectiveTotalRounds(game),
  };
}

function serializeResultsLobby(lobby) {
  return {
    code: lobby.code,
    id: lobby.id,
    status: lobby.status,
  };
}

function serializeCurrentPlayer(snapshot, settings) {
  if (!snapshot) {
    return null;
  }

  const player = {
    playerImageUrl: snapshot.playerImageUrl,
    playerName: snapshot.playerName,
    possibleYearRange: snapshot.possibleYearRange,
    rawStats: snapshot.rawStats,
    seasonLabel: settings.revealTrueSeason ? snapshot.seasonLabel : null,
    team: snapshot.team,
    truePrice: settings.revealTruePrice ? snapshot.truePrice : null,
  };

  return player;
}

async function findLobbyByCodeOrId(tx, codeOrId, include = lobbyGameInclude()) {
  const normalizedCode = normalizeLobbyCode(codeOrId);
  const trimmed = String(codeOrId || "").trim();

  if (!normalizedCode && !trimmed) {
    return null;
  }

  return tx.multiplayerLobby.findFirst({
    include,
    where: {
      OR: [
        { code: normalizedCode },
        { id: trimmed },
      ],
    },
  });
}

function parsePool(game) {
  return Array.isArray(game?.pool) ? game.pool : [];
}

function effectiveTotalRounds(game, participantCount = 0) {
  const storedTotalRounds = Number(game?.totalRounds || 0);

  if (storedTotalRounds > 0) return storedTotalRounds;

  const storedPoolSize = Number(game?.poolSize || 0);

  if (storedPoolSize > 0) return storedPoolSize;

  const poolLength = parsePool(game).length;

  if (poolLength > 0) return poolLength;

  const initialParticipantCount = Number(game?.initialParticipantCount || participantCount || 0);

  return initialParticipantCount > 0 ? initialParticipantCount * MULTIPLAYER_ROSTER_SIZE : 0;
}

function poolItemForRound(game, round) {
  const pool = parsePool(game);

  return pool.find((item) => item.playerSeasonId === round?.playerSeasonId) ?? pool[round?.roundIndex] ?? null;
}

function addSeconds(date, seconds) {
  return new Date(date.getTime() + seconds * 1000);
}

function addMilliseconds(date, milliseconds) {
  return new Date(date.getTime() + milliseconds);
}

function bidOrder(first, second) {
  return (
    second.amount - first.amount ||
    new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime() ||
    String(first.id).localeCompare(String(second.id))
  );
}

function roundAwardReason(round) {
  if (!round) {
    return null;
  }

  if (round.awardReason) {
    return round.awardReason;
  }

  if (round.noBid) {
    return round.winnerParticipantId ? "richest_no_bid" : "skipped";
  }

  return round.winnerParticipantId ? "highest_bid" : null;
}

function getIncompleteEligibleParticipants({ participants, rosterPicks, rosterSize, salaryCap }) {
  const settings = { rosterSize, salaryCap };
  const stats = rosterStatsForParticipants(participants, rosterPicks, settings);

  return (participants || []).filter((participant) => {
    const participantStats = stats.get(participant.id);

    return participant.isActive !== false &&
      participantStats &&
      participantStats.count < rosterSize &&
      participantStats.remainingBudget >= MULTIPLAYER_FAST_FORWARD_CONFIG.assignmentPrice;
  });
}

function soleIncompleteFastForwardParticipant(participants, rosterPicks, settings) {
  if (!MULTIPLAYER_FAST_FORWARD_CONFIG.enabled) return null;

  const rosterStats = rosterStatsForParticipants(participants, rosterPicks, settings);
  const incompleteEligible = getIncompleteEligibleParticipants({
    participants,
    rosterPicks,
    rosterSize: settings.rosterSize,
    salaryCap: settings.salaryCap,
  });

  if (incompleteEligible.length !== 1) return null;

  const soleParticipant = incompleteEligible[0];
  const everyOtherParticipantIsFull = (participants || []).every(
    (participant) =>
      participant.id === soleParticipant.id ||
      (rosterStats.get(participant.id)?.count || 0) >= settings.rosterSize,
  );

  return everyOtherParticipantIsFull ? soleParticipant : null;
}

async function internalAutoAssignRound(tx, game, round, expectedParticipant, now = new Date()) {
  if (!game || game.status === GAME_STATUSES.COMPLETED || !round || round.status !== ROUND_STATUSES.BIDDING) {
    return round;
  }

  const existingPick = await tx.multiplayerRosterPick.findUnique({ where: { roundId: round.id } });

  if (existingPick) return round;

  const lobby = await tx.multiplayerLobby.findUnique({
    include: lobbyParticipantInclude,
    where: { id: game.lobbyId },
  });
  const rosterPicks = await tx.multiplayerRosterPick.findMany({ where: { gameId: game.id } });
  const settings = normalizeGameSettings(game.settings);
  const participant = soleIncompleteFastForwardParticipant(lobby?.participants || [], rosterPicks, settings);

  if (!participant || participant.id !== expectedParticipant?.id) return round;

  const player = await playerSnapshotForRound(tx, game, round);

  if (!player) throw httpError(409, "Current round player data is unavailable.");

  const assignmentPrice = MULTIPLAYER_FAST_FORWARD_CONFIG.assignmentPrice;
  const rosterPick = await tx.multiplayerRosterPick.create({
    data: {
      awardReason: "sole_incomplete_auto_assign",
      baseScore: Number(player.baseScore || 0),
      finalScore: Number(player.finalScore ?? player.baseScore ?? 0),
      gameId: game.id,
      paidAmount: assignmentPrice,
      participantId: participant.id,
      playerSnapshot: player,
      playerSeasonId: round.playerSeasonId,
      roundId: round.id,
    },
  });
  const updatedRound = await tx.multiplayerRound.update({
    data: {
      awardReason: "sole_incomplete_auto_assign",
      noBid: true,
      resolvedAt: now,
      revealEndsAt: addMilliseconds(now, MULTIPLAYER_FAST_FORWARD_CONFIG.revealDurationMs),
      status: ROUND_STATUSES.REVEALED,
      winnerParticipantId: participant.id,
      winningBid: assignmentPrice,
    },
    where: { id: round.id },
  });

  await tx.multiplayerGame.update({
    data: { stateVersion: { increment: 1 } },
    where: { id: game.id },
  });
  observeMultiplayerEvent("round_resolved", {
    gameId: safeIdentifier(game.id),
    participantId: safeIdentifier(participant.id),
    resolutionType: rosterPick.awardReason,
    roundIndex: round.roundIndex,
    totalRounds: effectiveTotalRounds(game),
  });

  return updatedRound;
}

async function createRoundForIndex(tx, game, roundIndex, now = new Date(), { fastForwardParticipant = null } = {}) {
  const settings = normalizeGameSettings(game.settings);
  const pool = parsePool(game);
  const player = pool[roundIndex];

  if (!player || roundIndex >= effectiveTotalRounds(game)) {
    return null;
  }

  const round = await tx.multiplayerRound.upsert({
    create: {
      bidEndsAt: fastForwardParticipant ? now : addSeconds(now, settings.bidTimerSeconds),
      bidStartedAt: now,
      gameId: game.id,
      playerSnapshot: playerSnapshotFromPoolItem(player),
      playerSeasonId: player.playerSeasonId,
      roundIndex,
      status: ROUND_STATUSES.BIDDING,
    },
    update: {},
    where: {
      gameId_roundIndex: {
        gameId: game.id,
        roundIndex,
      },
    },
  });

  return fastForwardParticipant
    ? internalAutoAssignRound(tx, game, round, fastForwardParticipant, now)
    : round;
}

async function startMultiplayerGame({ lobbyId, participantId, participantToken }) {
  const prisma = getPrismaForMultiplayerGame();
  const lobby = await prisma.multiplayerLobby.findUnique({
    include: lobbyGameInclude(),
    where: { id: String(lobbyId || "") },
  });

  if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
    throw httpError(404, "Lobby not found.");
  }

  const participant = await requireParticipant(prisma, lobby.participants, { participantId, participantToken });

  if (!participant.isHost) {
    throw httpError(403, "Only the host can start this lobby.");
  }

  if (lobby.game) {
    return getMultiplayerGameState(lobby.code, { participantId, participantToken });
  }

  if (![LOBBY_STATUSES.WAITING, LOBBY_STATUSES.STARTED].includes(lobby.status)) {
    throw httpError(409, "This lobby cannot be started.");
  }

  const initialParticipantCount = lobby.participants.filter((candidate) => candidate.isActive !== false).length;
  const totalRounds = initialParticipantCount * MULTIPLAYER_ROSTER_SIZE;
  const settings = {
    ...normalizeGameSettings(lobby.settings),
    poolSize: totalRounds,
    rosterSize: MULTIPLAYER_ROSTER_SIZE,
  };
  const pool = await generateMultiplayerDraftPool(settings);

  if (pool.length !== totalRounds) {
    throw httpError(
      422,
      `Unable to start. This setup requires ${totalRounds} players, but only ${pool.length} eligible players were found.`,
    );
  }

  try {
    await withSerializableTransaction(prisma, async (tx) => {
      const freshLobby = await tx.multiplayerLobby.findUnique({
        include: lobbyGameInclude(),
        where: { id: lobby.id },
      });

      if (!freshLobby || freshLobby.status === LOBBY_STATUSES.ABANDONED) {
        throw httpError(404, "Lobby not found.");
      }

      if (freshLobby.game) {
        return;
      }

      const freshParticipant = await requireParticipant(tx, freshLobby.participants, { participantId, participantToken });

      if (!freshParticipant.isHost) {
        throw httpError(403, "Only the host can start this lobby.");
      }

      const freshParticipantCount = freshLobby.participants.filter((candidate) => candidate.isActive !== false).length;

      if (freshParticipantCount !== initialParticipantCount) {
        throw httpError(409, "The lobby changed while the game was starting. Please start again.");
      }

      const game = await tx.multiplayerGame.create({
        data: {
          currentRoundIndex: 0,
          initialParticipantCount,
          lobbyId: freshLobby.id,
          pool,
          poolSize: pool.length,
          rosterSize: MULTIPLAYER_ROSTER_SIZE,
          settings,
          stateVersion: 1,
          status: GAME_STATUSES.ACTIVE,
          totalRounds,
        },
      });

      await createRoundForIndex(tx, game, 0);
      await tx.multiplayerLobby.update({
        data: {
          lastActivityAt: new Date(),
          settings,
          stateVersion: { increment: 1 },
          status: LOBBY_STATUSES.STARTED,
        },
        where: { id: freshLobby.id },
      });
    });
  } catch (error) {
    if (error?.code !== "P2002") {
      throw error;
    }

    multiplayerDiagnostic("double-start-coalesced", { lobbyId: lobby.id });
  }

  observeMultiplayerEvent("game_started", {
    initialParticipantCount,
    lobbyId: safeIdentifier(lobby.id),
    totalRounds,
  });

  return getMultiplayerGameState(lobby.code, { participantId, participantToken });
}

async function getCurrentRound(tx, game, { includeBids = true } = {}) {
  if (!game) {
    return null;
  }

  const query = {
    where: {
      gameId: game.id,
      roundIndex: game.currentRoundIndex,
    },
  };

  if (includeBids) {
    query.include = {
      bids: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    };
  } else {
    query.select = {
      bidEndsAt: true,
      id: true,
      revealEndsAt: true,
      status: true,
    };
  }

  return tx.multiplayerRound.findFirst(query);
}

async function playerSnapshotForRound(tx, game, round, { backfill = true } = {}) {
  const existingSnapshot = parsePlayerSnapshot(round?.playerSnapshot);

  if (existingSnapshot) {
    return existingSnapshot;
  }

  const gameWithPool = game?.pool
    ? game
    : await tx.multiplayerGame.findUnique({
        select: { pool: true },
        where: { id: game.id },
      });
  const snapshot = playerSnapshotFromPoolItem(poolItemForRound(gameWithPool, round));

  if (snapshot && backfill) {
    await tx.multiplayerRound.update({
      data: { playerSnapshot: snapshot },
      where: { id: round.id },
    });
  }

  return snapshot;
}

async function internalResolveMultiplayerRound(tx, game, round, now = new Date()) {
  if (!round || round.status !== ROUND_STATUSES.BIDDING || round.resolvedAt) {
    return round;
  }

  const settings = normalizeGameSettings(game.settings);
  const roundWithBids = await tx.multiplayerRound.findUnique({
    include: {
      bids: {
        orderBy: [{ amount: "desc" }, { createdAt: "asc" }, { id: "asc" }],
      },
    },
    where: { id: round.id },
  });

  if (!roundWithBids || roundWithBids.status !== ROUND_STATUSES.BIDDING || roundWithBids.resolvedAt) {
    return roundWithBids;
  }

  const resolutionStartedAt = Date.now();
  const revealEndsAt = addSeconds(now, settings.revealDurationSeconds);
  const lobby = await tx.multiplayerLobby.findUnique({
    include: lobbyParticipantInclude,
    where: { id: game.lobbyId },
  });
  const rosterPicks = await tx.multiplayerRosterPick.findMany({ where: { gameId: game.id } });
  const rosterStats = rosterStatsForParticipants(lobby?.participants || [], rosterPicks, settings);
  const eligibleParticipantIds = new Set(
    (lobby?.participants || [])
      .filter((participant) => {
        const stats = rosterStats.get(participant.id);
        return participant.isActive !== false && stats && stats.count < settings.rosterSize && stats.remainingBudget >= 1;
      })
      .map((participant) => participant.id),
  );
  const positiveWinningBid = [...roundWithBids.bids]
    .filter((bid) =>
      bid.amount > 0 &&
      eligibleParticipantIds.has(bid.participantId) &&
      bid.amount <= (rosterStats.get(bid.participantId)?.remainingBudget || 0),
    )
    .sort(bidOrder)[0] ?? null;
  const player = await playerSnapshotForRound(tx, game, roundWithBids);

  if (!player) {
    throw httpError(409, "Current round player data is unavailable.");
  }
  const existingRosterPick = await tx.multiplayerRosterPick.findUnique({
    where: { roundId: roundWithBids.id },
  });

  if (existingRosterPick) {
    const repairedRound = await tx.multiplayerRound.update({
      data: {
        awardReason: existingRosterPick.awardReason || (!positiveWinningBid ? "richest_no_bid" : "highest_bid"),
        noBid: !positiveWinningBid,
        resolvedAt: now,
        revealEndsAt,
        status: ROUND_STATUSES.REVEALED,
        winnerParticipantId: existingRosterPick.participantId,
        winningBid: existingRosterPick.paidAmount,
      },
      where: { id: roundWithBids.id },
    });

    await tx.multiplayerGame.update({ data: { stateVersion: { increment: 1 } }, where: { id: game.id } });
    return repairedRound;
  }

  if (!positiveWinningBid) {
    const eligibleParticipants = (lobby?.participants || []).filter((participant) => {
      const stats = rosterStats.get(participant.id);

      return participant.isActive !== false && stats && stats.count < settings.rosterSize && stats.remainingBudget >= 1;
    });
    const richestBudget = eligibleParticipants.length
      ? Math.max(...eligibleParticipants.map((participant) => rosterStats.get(participant.id)?.remainingBudget || 0))
      : 0;
    const richestParticipants = eligibleParticipants.filter(
      (participant) => (rosterStats.get(participant.id)?.remainingBudget || 0) === richestBudget,
    );
    const winnerParticipant = richestParticipants.length ? randomItem(richestParticipants) : null;

    if (!winnerParticipant) {
      const skippedRound = await tx.multiplayerRound.update({
        data: {
          awardReason: "skipped",
          noBid: true,
          resolvedAt: now,
          revealEndsAt,
          status: ROUND_STATUSES.REVEALED,
        },
        where: { id: roundWithBids.id },
      });
      await tx.multiplayerGame.update({ data: { stateVersion: { increment: 1 } }, where: { id: game.id } });
      return skippedRound;
    }

    const rosterPick = await tx.multiplayerRosterPick.upsert({
      create: {
        awardReason: "richest_no_bid",
        baseScore: Number(player?.baseScore || 0),
        finalScore: Number(player?.finalScore ?? player?.baseScore ?? 0),
        gameId: game.id,
        paidAmount: 1,
        participantId: winnerParticipant.id,
        playerSnapshot: player,
        playerSeasonId: roundWithBids.playerSeasonId,
        roundId: roundWithBids.id,
      },
      update: {},
      where: { roundId: roundWithBids.id },
    });

    const resolvedRound = await tx.multiplayerRound.update({
      data: {
        awardReason: "richest_no_bid",
        noBid: true,
        resolvedAt: now,
        revealEndsAt,
        status: ROUND_STATUSES.REVEALED,
        winnerParticipantId: rosterPick.participantId,
        winningBid: rosterPick.paidAmount,
      },
      where: { id: roundWithBids.id },
    });
    await tx.multiplayerGame.update({ data: { stateVersion: { increment: 1 } }, where: { id: game.id } });
    observeDuration("round_resolution", Date.now() - resolutionStartedAt);
    observeMultiplayerEvent("round_resolved", {
      bidCount: roundWithBids.bids.length,
      gameId: safeIdentifier(game.id),
      resolutionType: "richest_no_bid",
      roundIndex: roundWithBids.roundIndex,
      totalRounds: effectiveTotalRounds(game),
    });
    return resolvedRound;
  }

  const rosterPick = await tx.multiplayerRosterPick.upsert({
    create: {
      awardReason: "highest_bid",
      baseScore: Number(player?.baseScore || 0),
      finalScore: Number(player?.finalScore ?? player?.baseScore ?? 0),
      gameId: game.id,
      paidAmount: positiveWinningBid.amount,
      participantId: positiveWinningBid.participantId,
      playerSnapshot: player,
      playerSeasonId: roundWithBids.playerSeasonId,
      roundId: roundWithBids.id,
    },
    update: {},
    where: { roundId: roundWithBids.id },
  });

  const resolvedRound = await tx.multiplayerRound.update({
    data: {
      awardReason: "highest_bid",
      noBid: false,
      resolvedAt: now,
      revealEndsAt,
      status: ROUND_STATUSES.REVEALED,
      winnerParticipantId: rosterPick.participantId,
      winningBid: rosterPick.paidAmount,
    },
    where: { id: roundWithBids.id },
  });
  await tx.multiplayerGame.update({ data: { stateVersion: { increment: 1 } }, where: { id: game.id } });
  observeDuration("round_resolution", Date.now() - resolutionStartedAt);
  observeMultiplayerEvent("round_resolved", {
    bidCount: roundWithBids.bids.length,
    gameId: safeIdentifier(game.id),
    resolutionType: "highest_bid",
    roundIndex: roundWithBids.roundIndex,
    totalRounds: effectiveTotalRounds(game),
  });
  return resolvedRound;
}

async function resolveMultiplayerRound(gameId, roundId) {
  const prisma = getPrismaForMultiplayerGame();

  return withSerializableTransaction(prisma, async (tx) => {
    const game = await tx.multiplayerGame.findUnique({
      select: {
        currentRoundIndex: true,
        id: true,
        lobbyId: true,
        initialParticipantCount: true,
        poolSize: true,
        rosterSize: true,
        settings: true,
        stateVersion: true,
        status: true,
        totalRounds: true,
      },
      where: { id: String(gameId || "") },
    });
    const round = await tx.multiplayerRound.findUnique({
      include: {
        bids: {
          orderBy: [{ amount: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        },
      },
      where: { id: String(roundId || "") },
    });

    if (!game || !round || round.gameId !== game.id) {
      throw httpError(404, "Round not found.");
    }

    return internalResolveMultiplayerRound(tx, game, round);
  });
}

function rosterStatsForParticipants(participants, rosterPicks, settings) {
  const stats = new Map();

  for (const participant of participants) {
    stats.set(participant.id, {
      count: 0,
      remainingBudget: settings.salaryCap,
      spent: 0,
      totalScore: 0,
    });
  }

  for (const pick of rosterPicks) {
    const stat = stats.get(pick.participantId);

    if (!stat) {
      continue;
    }

    stat.count += 1;
    stat.spent += pick.paidAmount;
    stat.remainingBudget = settings.salaryCap - stat.spent;
    stat.totalScore = rounded(stat.totalScore + pick.finalScore, 2);
  }

  return stats;
}

function shouldCompleteGame({ participants, rosterPicks, settings, nextRoundIndex, totalRounds }) {
  const rosterStats = rosterStatsForParticipants(participants, rosterPicks, settings);
  const activeParticipants = participants.filter((participant) => participant.isActive !== false);
  const allRostersFull = activeParticipants.length > 0 && activeParticipants.every(
    (participant) => (rosterStats.get(participant.id)?.count || 0) >= settings.rosterSize,
  );
  const poolExhausted = nextRoundIndex >= totalRounds;
  const eligibleParticipants = activeParticipants.filter((participant) => {
    const stats = rosterStats.get(participant.id);

    return (
      stats &&
      stats.count < settings.rosterSize &&
      stats.remainingBudget >= 1
    );
  });

  return activeParticipants.length === 0 || allRostersFull || poolExhausted || eligibleParticipants.length === 0;
}

async function gameWithPoolForRoundCreation(tx, game) {
  if (Array.isArray(game?.pool)) {
    return game;
  }

  const storedPool = await tx.multiplayerGame.findUnique({
    select: {
      initialParticipantCount: true,
      pool: true,
      poolSize: true,
      rosterSize: true,
      totalRounds: true,
    },
    where: { id: game.id },
  });

  return {
    ...game,
    pool: storedPool?.pool,
    poolSize: storedPool?.poolSize ?? game.poolSize,
    totalRounds: storedPool?.totalRounds ?? game.totalRounds,
  };
}

async function internalAdvanceMultiplayerRound(tx, game, round, now = new Date()) {
  if (!game || game.status === GAME_STATUSES.COMPLETED || !round || round.status !== ROUND_STATUSES.REVEALED) {
    return { advanced: false, game };
  }

  if (round.revealEndsAt && now < round.revealEndsAt) {
    return { advanced: false, game };
  }

  const settings = normalizeGameSettings(game.settings);
  const lobby = await tx.multiplayerLobby.findUnique({
    include: lobbyParticipantInclude,
    where: { id: game.lobbyId },
  });
  const rosterPicks = await tx.multiplayerRosterPick.findMany({
    where: { gameId: game.id },
  });
  const nextRoundIndex = game.currentRoundIndex + 1;

  await tx.multiplayerRound.update({
    data: { status: ROUND_STATUSES.COMPLETED },
    where: { id: round.id },
  });

  if (
    shouldCompleteGame({
      nextRoundIndex,
      participants: lobby?.participants || [],
      rosterPicks,
      settings,
      totalRounds: effectiveTotalRounds(game, lobby?.participants?.length || 0),
    })
  ) {
    const completedGame = await tx.multiplayerGame.update({
      data: {
        stateVersion: { increment: 1 },
        status: GAME_STATUSES.COMPLETED,
      },
      where: { id: game.id },
    });

    await tx.multiplayerLobby.update({
      data: {
        lastActivityAt: now,
        stateVersion: { increment: 1 },
        status: LOBBY_STATUSES.COMPLETED,
      },
      where: { id: game.lobbyId },
    });

    observeMultiplayerEvent("game_completed", {
      gameId: safeIdentifier(game.id),
      totalRounds: effectiveTotalRounds(game),
    });
    return { advanced: true, game: completedGame };
  }

  const gameWithPool = await gameWithPoolForRoundCreation(tx, game);
  const pool = parsePool(gameWithPool);
  const fastForwardParticipant = soleIncompleteFastForwardParticipant(
    lobby?.participants || [],
    rosterPicks,
    settings,
  );
  const updatedGame = await tx.multiplayerGame.update({
    data: {
      currentRoundIndex: nextRoundIndex,
      stateVersion: { increment: 1 },
    },
    where: { id: game.id },
  });

  await createRoundForIndex(tx, { ...updatedGame, pool }, nextRoundIndex, now, { fastForwardParticipant });

  observeMultiplayerEvent("round_advanced", {
    fastForward: Boolean(fastForwardParticipant),
    gameId: safeIdentifier(game.id),
    roundIndex: nextRoundIndex,
    totalRounds: effectiveTotalRounds(game),
  });

  return { advanced: true, game: updatedGame };
}

async function advanceMultiplayerRound(gameId) {
  const prisma = getPrismaForMultiplayerGame();

  return withSerializableTransaction(prisma, async (tx) => {
    const game = await tx.multiplayerGame.findUnique({
      select: {
        currentRoundIndex: true,
        id: true,
        lobbyId: true,
        initialParticipantCount: true,
        poolSize: true,
        rosterSize: true,
        settings: true,
        stateVersion: true,
        status: true,
        totalRounds: true,
      },
      where: { id: String(gameId || "") },
    });
    const round = await getCurrentRound(tx, game);

    if (!game) {
      throw httpError(404, "Game not found.");
    }

    return internalAdvanceMultiplayerRound(tx, game, round);
  });
}

async function syncMultiplayerGameState(gameId) {
  const prisma = getPrismaForMultiplayerGame();
  const id = String(gameId || "");
  const gameCursorSelect = {
    currentRoundIndex: true,
    id: true,
    lobbyId: true,
    initialParticipantCount: true,
    poolSize: true,
    rosterSize: true,
    settings: true,
    stateVersion: true,
    status: true,
    totalRounds: true,
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const cursorGame = await prisma.multiplayerGame.findUnique({ select: gameCursorSelect, where: { id } });

    if (!cursorGame || cursorGame.status === GAME_STATUSES.COMPLETED) {
      break;
    }

    const cursorRound = await getCurrentRound(prisma, cursorGame, { includeBids: false });
    const cursorNow = new Date();
    const needsMutation =
      !cursorRound ||
      (cursorRound.status === ROUND_STATUSES.BIDDING && cursorNow >= cursorRound.bidEndsAt) ||
      (cursorRound.status === ROUND_STATUSES.REVEALED && cursorRound.revealEndsAt && cursorNow >= cursorRound.revealEndsAt);

    if (!needsMutation) {
      break;
    }

    const progressed = await withSerializableTransaction(prisma, async (tx) => {
      const game = await tx.multiplayerGame.findUnique({ select: gameCursorSelect, where: { id } });

      if (!game || game.status === GAME_STATUSES.COMPLETED) {
        return false;
      }

      const round = await getCurrentRound(tx, game);
      const now = new Date();

      if (!round) {
        if (game.currentRoundIndex >= effectiveTotalRounds(game)) {
          await tx.multiplayerGame.update({
            data: { stateVersion: { increment: 1 }, status: GAME_STATUSES.COMPLETED },
            where: { id: game.id },
          });
          await tx.multiplayerLobby.update({
            data: {
              lastActivityAt: now,
              stateVersion: { increment: 1 },
              status: LOBBY_STATUSES.COMPLETED,
            },
            where: { id: game.lobbyId },
          });
          return true;
        }

        const gameWithPool = await gameWithPoolForRoundCreation(tx, game);
        const lobby = await tx.multiplayerLobby.findUnique({
          include: lobbyParticipantInclude,
          where: { id: game.lobbyId },
        });
        const rosterPicks = await tx.multiplayerRosterPick.findMany({ where: { gameId: game.id } });
        const fastForwardParticipant = soleIncompleteFastForwardParticipant(
          lobby?.participants || [],
          rosterPicks,
          normalizeGameSettings(game.settings),
        );
        await tx.multiplayerGame.update({
          data: { stateVersion: { increment: 1 } },
          where: { id: game.id },
        });
        await createRoundForIndex(tx, gameWithPool, game.currentRoundIndex, now, { fastForwardParticipant });
        return true;
      }

      if (round.status === ROUND_STATUSES.BIDDING && now >= round.bidEndsAt) {
        await internalResolveMultiplayerRound(tx, game, round, now);
        return true;
      }

      if (round.status === ROUND_STATUSES.REVEALED && round.revealEndsAt && now >= round.revealEndsAt) {
        const result = await internalAdvanceMultiplayerRound(tx, game, round, now);
        return result.advanced;
      }

      return false;
    });

    multiplayerDiagnostic("sync", { gameId: id, progressed });

    if (!progressed) {
      break;
    }
  }
}

async function submitMultiplayerBid({ amount, codeOrId, participantId, participantToken, roundId }) {
  const prisma = getPrismaForMultiplayerGame();
  const parsedAmount = amount;

  if (typeof parsedAmount !== "number" || !Number.isSafeInteger(parsedAmount) || parsedAmount < 0) {
    throw httpError(400, "Bid amount must be a whole number.");
  }

  const lobbyCode = String(codeOrId || "");
  const participantIdValue = String(participantId || "");
  const participantTokenValue = String(participantToken || "");
  const roundIdValue = String(roundId || "");

  try {
    await withSerializableTransaction(prisma, async (tx) => {
      const lobby = await findLobbyByCodeOrId(tx, lobbyCode, lobbyGameInclude());

      if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
        throw httpError(404, "Lobby not found.");
      }

      if (lobby.status !== LOBBY_STATUSES.STARTED || !lobby.game || lobby.game.status !== GAME_STATUSES.ACTIVE) {
        throw httpError(409, "This multiplayer game is not accepting bids.");
      }

      const participant = await requireParticipant(tx, lobby.participants, {
        participantId: participantIdValue,
        participantToken: participantTokenValue,
      });

      const settings = normalizeGameSettings(lobby.game.settings);
      const round = await getCurrentRound(tx, lobby.game);
      const now = new Date();

      if (!round || round.id !== roundIdValue || round.status !== ROUND_STATUSES.BIDDING) {
        throw httpError(409, "This round is not accepting bids.");
      }

      if (now >= round.bidEndsAt) {
        throw httpError(409, "Bidding has ended for this player.");
      }

      const rosterPicks = await tx.multiplayerRosterPick.findMany({
        select: {
          finalScore: true,
          paidAmount: true,
          participantId: true,
        },
        where: {
          gameId: lobby.game.id,
        },
      });
      const participantRosterPicks = rosterPicks.filter((pick) => pick.participantId === participant.id);
      const spent = participantRosterPicks.reduce((sum, pick) => sum + pick.paidAmount, 0);
      const remainingBudget = settings.salaryCap - spent;
      const isPass = parsedAmount === 0;

      if (participantRosterPicks.length >= settings.rosterSize) {
        throw httpError(409, "Roster is full.");
      }

      if (!isPass && parsedAmount < settings.minimumBid) {
        throw httpError(400, `Minimum bid is $${settings.minimumBid}.`);
      }

      if (parsedAmount > remainingBudget) {
        throw httpError(400, "Bid cannot exceed remaining salary cap.");
      }

      if (new Date() >= round.bidEndsAt) {
        throw httpError(409, "Bidding has ended for this player.");
      }

      if (settings.allowBidUpdates) {
        await tx.multiplayerBid.upsert({
          create: {
            amount: parsedAmount,
            participantId: participant.id,
            roundId: round.id,
          },
          update: { amount: parsedAmount },
          where: {
            roundId_participantId: {
              participantId: participant.id,
              roundId: round.id,
            },
          },
        });
      } else {
        await tx.multiplayerBid.create({
          data: {
            amount: parsedAmount,
            participantId: participant.id,
            roundId: round.id,
          },
        });
      }

      await tx.multiplayerGame.update({
        data: { stateVersion: { increment: 1 } },
        where: { id: lobby.game.id },
      });
      await tx.multiplayerLobby.update({
        data: { lastActivityAt: now },
        where: { id: lobby.id },
      });
      observeMultiplayerEvent("bid_submitted", {
        gameId: safeIdentifier(lobby.game.id),
        isPass,
        participantId: safeIdentifier(participant.id),
        roundIndex: round.roundIndex,
      });

      if (!settings.allowBidUpdates) {
        const rosterStats = rosterStatsForParticipants(lobby.participants, rosterPicks, settings);
        const submissionParticipantIds = lobby.participants
        .filter((candidate) => {
          const stats = rosterStats.get(candidate.id);

          return (
            candidate.isActive !== false &&
            stats &&
            stats.count < settings.rosterSize &&
            stats.remainingBudget >= settings.minimumBid
          );
        })
        .map((candidate) => candidate.id);

        if (submissionParticipantIds.length) {
          const submissionCount = await tx.multiplayerBid.count({
            where: {
              participantId: { in: submissionParticipantIds },
              roundId: round.id,
            },
          });

          if (submissionCount >= submissionParticipantIds.length) {
            await internalResolveMultiplayerRound(tx, lobby.game, round, new Date());
          }
        }
      }
    });
  } catch (error) {
    if (error?.code === "P2002") {
      throw httpError(409, "You already submitted for this player.");
    }

    throw error;
  }

  return getMultiplayerGameState(lobbyCode, {
    participantId: participantIdValue,
    participantToken: participantTokenValue,
  });
}

function projectedRecordForScore(score) {
  const numericScore = Number(score || 0);
  const tiers = [
    { minScore: 540, wins: 82 },
    { minScore: 500, wins: 78 },
    { minScore: 460, wins: 74 },
    { minScore: 410, wins: 68 },
    { minScore: 360, wins: 61 },
    { minScore: 310, wins: 56 },
    { minScore: 260, wins: 51 },
    { minScore: 210, wins: 46 },
    { minScore: 160, wins: 40 },
    { minScore: 110, wins: 34 },
    { minScore: 70, wins: 28 },
    { minScore: 40, wins: 20 },
    { minScore: 20, wins: 12 },
    { minScore: Number.NEGATIVE_INFINITY, wins: 4 },
  ];
  const tier = tiers.find((candidate) => numericScore >= candidate.minScore) ?? tiers[tiers.length - 1];
  const wins = Math.max(0, Math.min(82, tier.wins));

  return {
    losses: 82 - wins,
    wins,
  };
}

function resultRosterPick(pick) {
  if (!pick) {
    return null;
  }

  const rawStats = pick.rawStats || {};
  const points = rawStats.ppg ?? null;
  const rebounds = rawStats.rpg ?? null;
  const assists = rawStats.apg ?? null;

  return {
    finalScore: pick.finalScore,
    paidAmount: pick.paidAmount,
    playerName: pick.playerName,
    seasonLabel: pick.seasonLabel,
    stats: {
      assists,
      points,
      pra:
        [points, rebounds, assists].every((value) => typeof value === "number" && Number.isFinite(value))
          ? rounded(points + rebounds + assists, 1)
          : null,
      rebounds,
      tsStarPct: rawStats.tsStarPct ?? null,
      ws48: rawStats.weightedWs48 ?? null,
    },
    team: pick.team,
  };
}

async function hydrateSnapshotMap(tx, gameId, rounds = [], rosterPicks = []) {
  const snapshotByPlayerSeasonId = new Map();

  for (const record of [...rounds, ...rosterPicks]) {
    const snapshot = parsePlayerSnapshot(record.playerSnapshot);

    if (snapshot?.playerSeasonId) {
      snapshotByPlayerSeasonId.set(snapshot.playerSeasonId, snapshot);
    }
  }

  const needsLegacyPool = [...rounds, ...rosterPicks].some(
    (record) => record.playerSeasonId && !snapshotByPlayerSeasonId.has(record.playerSeasonId),
  );

  if (needsLegacyPool) {
    const legacyGame = await tx.multiplayerGame.findUnique({
      select: { pool: true },
      where: { id: gameId },
    });

    for (const item of parsePool(legacyGame)) {
      const snapshot = playerSnapshotFromPoolItem(item);

      if (snapshot?.playerSeasonId) {
        snapshotByPlayerSeasonId.set(snapshot.playerSeasonId, snapshot);
      }
    }
  }

  return snapshotByPlayerSeasonId;
}

function buildRosterPick(pick, snapshotByPlayerSeasonId, roundById = new Map()) {
  const snapshot = parsePlayerSnapshot(pick.playerSnapshot) ?? snapshotByPlayerSeasonId.get(pick.playerSeasonId) ?? null;
  const round = roundById.get(pick.roundId) ?? null;

  return {
    awardReason: roundAwardReason(round),
    createdAt: pick.createdAt,
    finalScore: pick.finalScore,
    id: pick.id,
    paidAmount: pick.paidAmount,
    playerName: snapshot?.playerName ?? "Unknown Player",
    playerSeasonId: pick.playerSeasonId,
    rawStats: snapshot?.rawStats ?? {},
    roundId: pick.roundId,
    seasonLabel: snapshot?.seasonLabel ?? null,
    team: snapshot?.team ?? null,
  };
}

function buildRosters({ participants, rosterPicks, rounds = [], settings, snapshotByPlayerSeasonId }) {
  const roundById = new Map(rounds.map((round) => [round.id, round]));
  const picksByParticipantId = new Map(participants.map((participant) => [participant.id, []]));

  for (const pick of rosterPicks) {
    const participantPicks = picksByParticipantId.get(pick.participantId);

    if (participantPicks) {
      participantPicks.push(pick);
    }
  }

  return participants.map((participant) => {
    const picks = (picksByParticipantId.get(participant.id) || [])
      .sort((first, second) => new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime())
      .map((pick) => buildRosterPick(pick, snapshotByPlayerSeasonId, roundById));
    const spent = picks.reduce((sum, pick) => sum + pick.paidAmount, 0);
    const totalScore = rounded(picks.reduce((sum, pick) => sum + pick.finalScore, 0), 2);

    return {
      count: picks.length,
      isFull: picks.length >= settings.rosterSize,
      participantId: participant.id,
      participantName: participant.name,
      picks,
      remainingBudget: settings.salaryCap - spent,
      rosterSize: settings.rosterSize,
      spent,
      totalScore,
    };
  });
}

function activeRoster(roster) {
  return {
    count: roster.count,
    isFull: roster.isFull,
    participantId: roster.participantId,
    participantName: roster.participantName,
    picks: roster.picks.map((pick) => ({
      id: pick.id,
      paidAmount: pick.paidAmount,
      playerName: pick.playerName,
      seasonLabel: pick.seasonLabel,
      team: pick.team,
    })),
    remainingBudget: roster.remainingBudget,
    rosterSize: roster.rosterSize,
    totalScore: roster.totalScore,
  };
}

function buildStandings(rosters) {
  const sortedRosters = [...rosters].sort(
    (first, second) =>
      second.totalScore - first.totalScore ||
      second.remainingBudget - first.remainingBudget ||
      first.spent - second.spent ||
      first.participantName.localeCompare(second.participantName),
  );
  const standings = [];

  for (let index = 0; index < sortedRosters.length; index += 1) {
    const roster = sortedRosters[index];
    const previousRoster = sortedRosters[index - 1];
    const previousStanding = standings[index - 1];
    const tiedWithPrevious =
      previousRoster &&
      previousRoster.totalScore === roster.totalScore &&
      previousRoster.remainingBudget === roster.remainingBudget &&
      previousRoster.spent === roster.spent;

    standings.push({
      isTie: Boolean(tiedWithPrevious),
      participantId: roster.participantId,
      participantName: roster.participantName,
      rank: tiedWithPrevious && previousStanding ? previousStanding.rank : index + 1,
      remainingBudget: roster.remainingBudget,
      roster: roster.picks,
      spent: roster.spent,
      totalScore: roster.totalScore,
    });
  }

  return standings;
}

async function buildFullGameState(tx, lobbyId, { participantId = null, participantToken = null } = {}) {
  const lobby = await tx.multiplayerLobby.findUnique({
    select: {
      code: true,
      id: true,
      participants: {
        orderBy: { joinedAt: "asc" },
        select: {
          id: true,
          isActive: true,
          isHost: true,
          joinedAt: true,
          name: true,
          participantTokenHash: true,
          sessionToken: true,
        },
      },
      settings: true,
      stateVersion: true,
      status: true,
      game: {
        select: {
          currentRoundIndex: true,
          id: true,
          initialParticipantCount: true,
          poolSize: true,
          rosterSize: true,
          rosterPicks: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
              createdAt: true,
              finalScore: true,
              id: true,
              awardReason: true,
              paidAmount: true,
              participantId: true,
              playerSeasonId: true,
              playerSnapshot: true,
              roundId: true,
            },
          },
          rounds: {
            orderBy: [{ roundIndex: "desc" }, { id: "asc" }],
            take: 1,
            select: {
              bidEndsAt: true,
              bids: {
                orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                select: { amount: true, id: true, participantId: true },
              },
              id: true,
              awardReason: true,
              noBid: true,
              playerSeasonId: true,
              playerSnapshot: true,
              revealEndsAt: true,
              roundIndex: true,
              status: true,
              winnerParticipantId: true,
              winningBid: true,
            },
          },
          settings: true,
          stateVersion: true,
          status: true,
          totalRounds: true,
        },
      },
    },
    where: { id: lobbyId },
  });

  if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
    throw httpError(404, "Lobby not found.");
  }

  const viewer = await viewerParticipantForCredentials(tx, lobby.participants, {
    participantId,
    participantToken,
  });
  const participants = lobby.participants.map(serializeParticipant);

  if (!lobby.game) {
    return {
      bids: [],
      budgets: {},
      currentPlayer: null,
      currentRound: null,
      fastForward: { active: false },
      game: null,
      lobby: serializeLobby(lobby),
      participants,
      rosters: [],
      serverTime: new Date(),
      stateVersion: Number(lobby.stateVersion || 1),
    };
  }

  const settings = normalizeGameSettings(lobby.game.settings);
  const currentRound = lobby.game.rounds[0] ?? null;
  const rosterPicks = lobby.game.rosterPicks;
  const rounds = currentRound ? [currentRound] : [];
  const snapshotByPlayerSeasonId = await hydrateSnapshotMap(tx, lobby.game.id, rounds, rosterPicks);
  const shouldRevealAllBidAmounts =
    Boolean(currentRound) &&
    currentRound.status !== ROUND_STATUSES.BIDDING &&
    settings.revealAllBidsAfterRound;
  const bids = (currentRound?.bids || []).map((bid) =>
    serializeBid(bid, {
      revealAmount: shouldRevealAllBidAmounts,
      viewerParticipantId: viewer?.id ?? null,
    }),
  );
  const currentSnapshot = currentRound
    ? parsePlayerSnapshot(currentRound.playerSnapshot) ?? snapshotByPlayerSeasonId.get(currentRound.playerSeasonId) ?? null
    : null;
  const rosters = buildRosters({
    participants,
    rosterPicks,
    rounds,
    settings,
    snapshotByPlayerSeasonId,
  });
  const publicRosters = rosters.map(activeRoster);
  const budgets = Object.fromEntries(publicRosters.map((roster) => [roster.participantId, roster.remainingBudget]));
  const fastForwardParticipant = currentRound?.awardReason === "sole_incomplete_auto_assign"
    ? participants.find((participant) => participant.id === currentRound.winnerParticipantId) || null
    : null;

  return {
    bids,
    budgets,
    currentPlayer: serializeCurrentPlayer(currentSnapshot, settings),
    currentRound: serializeRound(currentRound),
    fastForward: fastForwardParticipant
      ? {
          active: true,
          assignmentPrice: MULTIPLAYER_FAST_FORWARD_CONFIG.assignmentPrice,
          participantId: fastForwardParticipant.id,
          participantName: fastForwardParticipant.name,
        }
      : { active: false },
    game: serializeGame(lobby.game),
    lobby: serializeLobby(lobby),
    participants,
    rosters: publicRosters,
    serverTime: new Date(),
    stateVersion: Number(lobby.game.stateVersion || 1),
  };
}

async function getMultiplayerGameState(codeOrId, options = {}) {
  const prisma = getPrismaForMultiplayerGame();
  const lobby = await findLobbyByCodeOrId(prisma, codeOrId, lobbyGameInclude());

  if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
    throw httpError(404, "Lobby not found.");
  }

  await viewerParticipantForCredentials(prisma, lobby.participants, options);

  if (lobby.game) {
    await syncMultiplayerGameState(lobby.game.id);
  }

  const versionCursor = await prisma.multiplayerLobby.findUnique({
    select: {
      stateVersion: true,
      game: { select: { stateVersion: true } },
    },
    where: { id: lobby.id },
  });
  const stateVersion = Number(versionCursor?.game?.stateVersion || versionCursor?.stateVersion || 1);
  const knownStateVersion = Number(options.knownStateVersion);

  if (Number.isSafeInteger(knownStateVersion) && knownStateVersion === stateVersion) {
    observeMultiplayerEvent("poll_204", { gameId: safeIdentifier(lobby.game?.id) });
    return { notModified: true, stateVersion };
  }

  const state = await buildFullGameState(prisma, lobby.id, options);
  const responseBytes = Buffer.byteLength(JSON.stringify(state));
  addMetric("poll_full_state.bytes", responseBytes);
  observeMultiplayerEvent("poll_full_state", { gameId: safeIdentifier(state.game?.id) });
  multiplayerDiagnostic("state-response", {
    bytes: responseBytes,
    gameId: state.game?.id ?? null,
    roundStatus: state.currentRound?.status ?? null,
  });

  return state;
}

async function getMultiplayerResults(codeOrId) {
  const prisma = getPrismaForMultiplayerGame();
  const lobby = await findLobbyByCodeOrId(prisma, codeOrId, lobbyGameInclude());

  if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
    throw httpError(404, "Lobby not found.");
  }

  if (!lobby.game) {
    throw httpError(409, "Game is still in progress.");
  }

  await syncMultiplayerGameState(lobby.game.id);

  const resultLobby = await prisma.multiplayerLobby.findUnique({
    select: {
      code: true,
      id: true,
      participants: {
        orderBy: { joinedAt: "asc" },
        select: { id: true, isActive: true, isHost: true, joinedAt: true, name: true },
      },
      status: true,
      game: {
        select: {
          currentRoundIndex: true,
          id: true,
          initialParticipantCount: true,
          poolSize: true,
          rosterSize: true,
          rosterPicks: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
              createdAt: true,
              awardReason: true,
              finalScore: true,
              id: true,
              paidAmount: true,
              participantId: true,
              playerSeasonId: true,
              playerSnapshot: true,
              roundId: true,
            },
          },
          rounds: {
            select: { id: true, noBid: true, winnerParticipantId: true },
          },
          settings: true,
          status: true,
          totalRounds: true,
        },
      },
    },
    where: { id: lobby.id },
  });

  if (!resultLobby?.game || resultLobby.game.status !== GAME_STATUSES.COMPLETED) {
    throw httpError(409, "Game is still in progress.");
  }

  const participants = resultLobby.participants.map(serializeParticipant);
  const settings = normalizeGameSettings(resultLobby.game.settings);
  const snapshotByPlayerSeasonId = await hydrateSnapshotMap(
    prisma,
    resultLobby.game.id,
    resultLobby.game.rounds,
    resultLobby.game.rosterPicks,
  );
  const rosters = buildRosters({
    participants,
    rosterPicks: resultLobby.game.rosterPicks,
    rounds: resultLobby.game.rounds,
    settings,
    snapshotByPlayerSeasonId,
  });
  const internalStandings = buildStandings(rosters);
  const standings = internalStandings.map((standing) => ({
    name: standing.participantName,
    participantId: standing.participantId,
    projectedRecord: projectedRecordForScore(standing.totalScore),
    rank: standing.rank,
    remainingBudget: standing.remainingBudget,
    totalScore: standing.totalScore,
  }));
  const rankByParticipantId = new Map(standings.map((standing) => [standing.participantId, standing.rank]));

  return {
    game: serializeResultsGame(resultLobby.game),
    lobby: serializeResultsLobby(resultLobby),
    participants,
    rosters: rosters.map((roster) => ({
      name: roster.participantName,
      participantId: roster.participantId,
      picks: roster.picks.map(resultRosterPick).filter(Boolean),
      projectedRecord: projectedRecordForScore(roster.totalScore),
      rank: rankByParticipantId.get(roster.participantId) ?? null,
      remainingBudget: roster.remainingBudget,
      totalScore: roster.totalScore,
    })),
    standings,
  };
}

module.exports = {
  GAME_STATUSES,
  ROUND_STATUSES,
  advanceMultiplayerRound,
  generateMultiplayerDraftPool,
  getMultiplayerGameState,
  getMultiplayerResults,
  normalizeGameSettings,
  resolveMultiplayerRound,
  startMultiplayerGame,
  submitMultiplayerBid,
  syncMultiplayerGameState,
};
