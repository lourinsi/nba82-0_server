const {
  STAT_TITLE_DESCRIPTIONS,
  THREE_POINT_CONTEST_DESCRIPTION,
  applyAwardToAccolades,
  createEmptyClassicAccolades,
} = require("./classicPoints");
const { seasonEndYear } = require("./seasonEras");
const {
  isAbaSeason,
  normalizeSourceLeague,
  normalizeTeamCodeForSeason,
} = require("./teamFranchises");
const {
  ABA_STAT_TITLE_CATEGORY_TO_ACCOLADE,
  CANONICAL_ABA_GENERATED_ACCOLADE_KEYS,
  buildCanonicalAbaAwardRowsByPlayerKey,
  canonicalAbaStatTitleAwardRow,
  isCanonicalAbaGeneratedAwardRow,
} = require("./abaAccolades");
const {
  OFFICIAL_FINALS_MVP_START_END_YEAR,
  RETRO_FINALS_MVP_FIELD,
  buildCanonicalRetroFinalsMvpRowsByPlayerKey,
  isPreOfficialFinalsMvpSeason,
  isRetroFinalsMvpAwardRow,
} = require("./retroFinalsMvps");
const {
  ESTIMATED_DPOY_COUNT_FIELD,
  ESTIMATED_MVP_COUNT_FIELD,
  OFFICIAL_DPOY_START_END_YEAR,
  buildCanonicalEstimatedAwardRowsByPlayerKey,
  isEstimatedDpoyAwardRow,
  isEstimatedMvpAwardRow,
} = require("./estimatedAwards");
const {
  SHARE_ACCOLADE_KEYS,
  buildAwardSharesLookup,
  careerShareAccoladesForPlayer,
  getDefaultAwardSharesLookup,
} = require("./awardShares");
const SHARE_ACCOLADE_KEY_SET = new Set(SHARE_ACCOLADE_KEYS);

const STAT_TITLE_CATEGORY_TO_ACCOLADE = {
  PTS: "scoring_titles",
  AST: "assist_titles",
  REB: "rebound_titles",
  FG3M: "three_point_titles",
  STL: "steal_titles",
  BLK: "block_titles",
};
const BREF_DERIVED_STAT_TITLE_KEYS = new Set([
  "scoring_titles",
  "assist_titles",
  "rebound_titles",
  "steal_titles",
  "block_titles",
]);
const CANONICAL_ABA_GENERATED_ACCOLADE_KEY_SET = new Set(CANONICAL_ABA_GENERATED_ACCOLADE_KEYS);

const BREF_PER_GAME_STAT_FIELDS = {
  PTS: ["ppg", "points_per_game", "PTS"],
  AST: ["apg", "assists_per_game", "AST"],
  REB: ["rpg", "rebounds_per_game", "trb_per_game", "REB"],
  STL: ["spg", "steals_per_game", "STL"],
  BLK: ["bpg", "blocks_per_game", "BLK"],
};

const HISTORICAL_AWARD_ROWS = [
  {
    player: "George Mikan",
    seasons: ["1949-50", "1950-51"],
    description: "MBWA NBA Most Valuable Player",
  },
];

function normalizedNumber(value) {
  const numeric = Number(value || 0);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function normalizeName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function optionalAwardField(row, key) {
  return row?.[key] === undefined ? undefined : row[key];
}

function normalizeAwardRow(row) {
  return Object.fromEntries(Object.entries({
    season: row?.season === undefined ? null : row.season,
    team: row?.team === undefined ? null : row.team,
    original_team: optionalAwardField(row, "original_team"),
    source_league: optionalAwardField(row, "source_league"),
    team_name: optionalAwardField(row, "team_name"),
    franchise_group: optionalAwardField(row, "franchise_group"),
    is_aba_only_team: optionalAwardField(row, "is_aba_only_team"),
    description: row?.description === undefined ? null : row.description,
    all_nba_team_number: row?.all_nba_team_number === undefined ? null : row.all_nba_team_number,
  }).filter(([, value]) => value !== undefined));
}

function awardRowKey(row) {
  return [
    row.season || "",
    row.source_league || "",
    row.original_team || "",
    row.team || "",
    row.description || "",
    row.all_nba_team_number || "",
  ].join("|");
}

function uniqueAwardRows(rows) {
  const seen = new Set();
  const unique = [];

  for (const row of rows.map(normalizeAwardRow)) {
    const key = awardRowKey(row);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(row);
  }

  return unique;
}

function hasAwardRow(rows, candidate) {
  const key = awardRowKey(normalizeAwardRow(candidate));
  return rows.some((row) => awardRowKey(row) === key);
}

function hasAwardDescriptionForSeason(rows, candidate) {
  const normalizedCandidate = normalizeAwardRow(candidate);
  const candidateSeason = String(normalizedCandidate.season || "");
  const candidateDescription = normalizeName(normalizedCandidate.description);

  return rows.some((row) => {
    const normalizedRow = normalizeAwardRow(row);

    return (
      String(normalizedRow.season || "") === candidateSeason &&
      normalizeName(normalizedRow.description) === candidateDescription
    );
  });
}

function derivedHistoricalAwardRows(player) {
  const playerName = normalizeName(player.name || `${player.first_name || ""} ${player.last_name || ""}`);
  const playerSeasons = careerSeasonsForPlayer(player);
  const rows = [];

  for (const award of HISTORICAL_AWARD_ROWS) {
    if (playerName !== normalizeName(award.player)) {
      continue;
    }

    for (const season of award.seasons || []) {
      if (playerSeasons.size && !playerSeasons.has(season)) {
        continue;
      }

      rows.push({
        season,
        team: award.team || awardTeamForSeason(player, season),
        description: award.description,
        all_nba_team_number: award.all_nba_team_number || null,
      });
    }
  }

  return rows;
}

function buildStatTitleWinnerLookup(statTitleCache = null) {
  const rowsByPlayerId = new Map();

  if (!statTitleCache?.winners) {
    return rowsByPlayerId;
  }

  for (const [season, categories] of Object.entries(statTitleCache.winners)) {
    for (const [category, winners] of Object.entries(categories || {})) {
      const accoladeKey = STAT_TITLE_CATEGORY_TO_ACCOLADE[category];
      const description = accoladeKey ? STAT_TITLE_DESCRIPTIONS[accoladeKey] : null;

      if (!description || !Array.isArray(winners)) {
        continue;
      }

      for (const winner of winners) {
        const playerId = Number(winner.player_id || 0);
        const value = Number(winner.value || 0);

        if (!playerId || value <= 0) {
          continue;
        }

        if (!rowsByPlayerId.has(playerId)) {
          rowsByPlayerId.set(playerId, []);
        }

        rowsByPlayerId.get(playerId).push({
          season,
          team: winner.team || null,
          description,
          all_nba_team_number: null,
        });
      }
    }
  }

  return rowsByPlayerId;
}

function brefSeasonEntries(brefPerGameCache = null) {
  if (!brefPerGameCache?.seasons || typeof brefPerGameCache.seasons !== "object") {
    return [];
  }

  return Object.entries(brefPerGameCache.seasons).filter(([, seasonEntry]) =>
    Array.isArray(seasonEntry?.rows),
  );
}

function statValueFromBrefRow(row, category) {
  for (const field of BREF_PER_GAME_STAT_FIELDS[category] || []) {
    const value = normalizedNumber(row?.[field]);

    if (value > 0) {
      return value;
    }
  }

  return 0;
}

function playerKeyFromBrefRow(row) {
  const playerName = normalizeName(row?.player || row?.name);

  if (row?.bref_id) {
    return `bref:${row.bref_id}`;
  }

  return playerName ? `name:${playerName}` : "";
}

function sourceLeagueForStatRow(row) {
  return normalizeSourceLeague(row?.source_league || row?.sourceLeague || row?.league);
}

function isAbaPerGameRow(row) {
  return sourceLeagueForStatRow(row) === "ABA";
}

function topBrefStatRows(rows, category) {
  const bestByPlayer = new Map();

  for (const row of rows || []) {
    const value = statValueFromBrefRow(row, category);
    const key = playerKeyFromBrefRow(row);

    if (!key || value <= 0) {
      continue;
    }

    const existing = bestByPlayer.get(key);
    if (!existing || value > existing.value) {
      bestByPlayer.set(key, { row, value });
    }
  }

  const ranked = Array.from(bestByPlayer.values()).sort((a, b) => b.value - a.value);
  const winningValue = ranked[0]?.value || 0;

  return winningValue ? ranked.filter((entry) => entry.value === winningValue) : [];
}

function buildBrefStatTitleWinnerLookup(brefPerGameCache = null) {
  const rowsByPlayerKey = new Map();

  for (const [season, seasonEntry] of brefSeasonEntries(brefPerGameCache)) {
    const nbaRows = (seasonEntry.rows || []).filter((row) => !isAbaPerGameRow(row));

    for (const category of Object.keys(BREF_PER_GAME_STAT_FIELDS)) {
      const accoladeKey = STAT_TITLE_CATEGORY_TO_ACCOLADE[category];
      const description = accoladeKey ? STAT_TITLE_DESCRIPTIONS[accoladeKey] : null;

      if (!description) {
        continue;
      }

      for (const winner of topBrefStatRows(nbaRows, category)) {
        const row = winner.row;
        const keys = [
          row?.bref_id ? `bref:${row.bref_id}` : null,
          normalizeName(row?.player || row?.name) ? `name:${normalizeName(row?.player || row?.name)}` : null,
        ].filter(Boolean);

        for (const key of keys) {
          if (!rowsByPlayerKey.has(key)) {
            rowsByPlayerKey.set(key, []);
          }

          rowsByPlayerKey.get(key).push({
            season,
            team: row.team || null,
            description,
            all_nba_team_number: null,
            player: row.player || row.name || null,
            bref_id: row.bref_id || null,
          });
        }
      }
    }
  }

  return rowsByPlayerKey;
}

function buildAbaBrefStatTitleWinnerLookup(brefPerGameCache = null) {
  const rowsByPlayerKey = new Map();

  for (const [season, seasonEntry] of brefSeasonEntries(brefPerGameCache)) {
    const abaRows = (seasonEntry.rows || []).filter(isAbaPerGameRow);

    if (!abaRows.length) {
      continue;
    }

    for (const [category, accoladeKey] of Object.entries(ABA_STAT_TITLE_CATEGORY_TO_ACCOLADE)) {
      for (const winner of topBrefStatRows(abaRows, category)) {
        const row = winner.row;
        const awardRow = canonicalAbaStatTitleAwardRow(row, season, accoladeKey);

        if (!awardRow) {
          continue;
        }

        const keys = [
          row?.bref_id ? `bref:${row.bref_id}` : null,
          normalizeName(row?.player || row?.name) ? `name:${normalizeName(row?.player || row?.name)}` : null,
        ].filter(Boolean);

        for (const key of keys) {
          if (!rowsByPlayerKey.has(key)) {
            rowsByPlayerKey.set(key, []);
          }

          rowsByPlayerKey.get(key).push(awardRow);
        }
      }
    }
  }

  return rowsByPlayerKey;
}

function derivedStatTitleRows(player, statTitleCache = null, statTitleRowsByPlayerId = null) {
  const nbaStatsId = Number(player.nba_stats_id || 0);

  if (!nbaStatsId) {
    return [];
  }

  if (statTitleRowsByPlayerId) {
    return statTitleRowsByPlayerId.get(nbaStatsId) || [];
  }

  if (!statTitleCache?.winners) {
    return [];
  }

  const rows = [];

  for (const [season, categories] of Object.entries(statTitleCache.winners)) {
    for (const [category, winners] of Object.entries(categories || {})) {
      const accoladeKey = STAT_TITLE_CATEGORY_TO_ACCOLADE[category];
      const description = accoladeKey ? STAT_TITLE_DESCRIPTIONS[accoladeKey] : null;

      if (!description || !Array.isArray(winners)) {
        continue;
      }

      const winner = winners.find((candidate) => Number(candidate.player_id) === nbaStatsId);

      if (!winner || Number(winner.value || 0) <= 0) {
        continue;
      }

      rows.push({
        season,
        team: winner.team || null,
        description,
        all_nba_team_number: null,
      });
    }
  }

  return rows;
}

function contestWinnersFromCache(threePointContestCache = null) {
  if (Array.isArray(threePointContestCache?.winners)) {
    return threePointContestCache.winners;
  }

  if (threePointContestCache?.winners && typeof threePointContestCache.winners === "object") {
    return Object.values(threePointContestCache.winners).flat();
  }

  return [];
}

function playerBrefIds(player) {
  const ids = new Set();

  if (player.bref_id) {
    ids.add(String(player.bref_id));
  }

  if (typeof player.id === "string" && player.id.startsWith("bref:")) {
    ids.add(player.id.replace("bref:", ""));
  }

  const playerUrl = player.source?.basketball_reference_player;
  const urlMatch = typeof playerUrl === "string" ? /\/players\/[a-z]\/([^/.]+)\.html/i.exec(playerUrl) : null;

  if (urlMatch?.[1]) {
    ids.add(urlMatch[1]);
  }

  return ids;
}

function playerAwardLookupKeys(player) {
  const playerName = normalizeName(player.name || `${player.first_name || ""} ${player.last_name || ""}`);
  const nbaStatsId = Number(player.nba_stats_id || 0);

  return [
    ...Array.from(playerBrefIds(player)).map((id) => `bref:${id}`),
    nbaStatsId ? `nba:${nbaStatsId}` : null,
    playerName ? `name:${playerName}` : null,
  ].filter(Boolean);
}

function careerSeasonsForPlayer(player) {
  return new Set(
    (player.career_seasons || [])
      .map((season) => String(season?.season || ""))
      .filter(Boolean),
  );
}

function playerMatchesBrefStatTitleRow(player, row, playerSeasonSet = null) {
  const rowBrefId = row?.bref_id ? String(row.bref_id) : "";

  if (rowBrefId && playerBrefIds(player).has(rowBrefId)) {
    return true;
  }

  const playerName = normalizeName(player.name || `${player.first_name || ""} ${player.last_name || ""}`);
  if (!playerName || playerName !== normalizeName(row?.player || row?.name)) {
    return false;
  }

  const rowSeason = String(row?.season || "");
  const seasons = playerSeasonSet || careerSeasonsForPlayer(player);

  return !rowSeason || seasons.has(rowSeason);
}

function derivedBrefStatTitleRows(player, brefStatTitleRowsByPlayerKey = null) {
  if (!brefStatTitleRowsByPlayerKey) {
    return [];
  }

  const keys = playerAwardLookupKeys(player);
  const playerSeasonSet = careerSeasonsForPlayer(player);
  const rows = [];

  for (const key of keys) {
    for (const row of brefStatTitleRowsByPlayerKey.get(key) || []) {
      if (playerMatchesBrefStatTitleRow(player, row, playerSeasonSet)) {
        rows.push(row);
      }
    }
  }

  return uniqueAwardRows(rows);
}

function derivedCanonicalAbaAwardRows(player, abaAwardRowsByPlayerKey = null) {
  if (!abaAwardRowsByPlayerKey) {
    return [];
  }

  const playerSeasonSet = careerSeasonsForPlayer(player);
  const rows = [];

  for (const key of playerAwardLookupKeys(player)) {
    for (const row of abaAwardRowsByPlayerKey.get(key) || []) {
      if (!row?.season || playerSeasonSet.has(String(row.season))) {
        rows.push(row);
      }
    }
  }

  return uniqueAwardRows(rows);
}

function derivedCanonicalRetroFinalsMvpRows(player, retroFinalsMvpRowsByPlayerKey = null) {
  if (!retroFinalsMvpRowsByPlayerKey) {
    return [];
  }

  const playerSeasonSet = careerSeasonsForPlayer(player);
  const rows = [];

  for (const key of playerAwardLookupKeys(player)) {
    for (const row of retroFinalsMvpRowsByPlayerKey.get(key) || []) {
      if (!row?.season || !isPreOfficialFinalsMvpSeason(row.season)) {
        continue;
      }

      if (!playerSeasonSet.size || playerSeasonSet.has(String(row.season))) {
        rows.push(row);
      }
    }
  }

  return uniqueAwardRows(rows);
}

function derivedCanonicalEstimatedAwardRows(player, estimatedAwardRowsByPlayerKey = null) {
  if (!estimatedAwardRowsByPlayerKey) {
    return [];
  }

  const playerSeasonSet = careerSeasonsForPlayer(player);
  const rows = [];

  for (const key of playerAwardLookupKeys(player)) {
    for (const candidateRow of estimatedAwardRowsByPlayerKey.get(key) || []) {
      const matchedByBref = Boolean(candidateRow?._matched_by_bref && key.startsWith("bref:"));
      if (!matchedByBref && playerSeasonSet.size && candidateRow?.season && !playerSeasonSet.has(String(candidateRow.season))) {
        continue;
      }

      rows.push(normalizeAwardRow(candidateRow));
    }
  }

  return uniqueAwardRows(rows);
}

function derivedAbaBrefStatTitleRows(player, abaStatTitleRowsByPlayerKey = null) {
  if (!abaStatTitleRowsByPlayerKey) {
    return [];
  }

  const playerSeasonSet = careerSeasonsForPlayer(player);
  const rows = [];

  for (const key of playerAwardLookupKeys(player)) {
    for (const row of abaStatTitleRowsByPlayerKey.get(key) || []) {
      if (playerMatchesBrefStatTitleRow(player, row, playerSeasonSet)) {
        rows.push(row);
      }
    }
  }

  return uniqueAwardRows(rows);
}

function contestWinnerMatchesPlayer(player, winner) {
  const brefId = winner?.bref_id ? String(winner.bref_id) : "";
  const nbaStatsId = Number(winner?.nba_stats_id || 0);
  const season = winner?.season ? String(winner.season) : "";

  if (brefId && playerBrefIds(player).has(brefId)) {
    return true;
  }

  if (nbaStatsId && Number(player.nba_stats_id || 0) === nbaStatsId) {
    return true;
  }

  if (normalizeName(player.name || `${player.first_name || ""} ${player.last_name || ""}`) !== normalizeName(winner?.player)) {
    return false;
  }

  if ((player.career_seasons || []).some((row) => String(row?.season || "") === season)) {
    return true;
  }

  const winnerEndYear = seasonEndYear(season);
  const latestCareerEndYear = Math.max(
    0,
    ...(player.career_seasons || []).map((row) => seasonEndYear(row?.season)).filter(Boolean),
  );

  return Boolean(player.active && winnerEndYear && latestCareerEndYear && winnerEndYear - latestCareerEndYear === 1);
}

function awardTeamForSeason(player, season) {
  const allStarAward = (player.awards_raw || []).find((award) => {
    const description = normalizeName(award?.description);

    return (
      String(award?.season || "") === String(season || "") &&
      award?.team &&
      description.includes("all star")
    );
  });

  if (allStarAward?.team) {
    return allStarAward.team;
  }

  const seasonTeams = Array.from(
    new Set(
      (player.career_seasons || [])
        .filter((row) => String(row?.season || "") === String(season || ""))
        .map((row) => normalizeTeamCodeForSeason(row?.team, row?.season))
        .filter((team) => team && team !== "TOT"),
    ),
  );

  if (seasonTeams.length === 1) {
    return seasonTeams[0];
  }

  const awardEndYear = seasonEndYear(season);
  const latestCareerEndYear = Math.max(
    0,
    ...(player.career_seasons || []).map((row) => seasonEndYear(row?.season)).filter(Boolean),
  );

  if (player.active && player.current_team && awardEndYear && latestCareerEndYear && awardEndYear - latestCareerEndYear === 1) {
    return normalizeTeamCodeForSeason(player.current_team, season);
  }

  return null;
}

function derivedThreePointContestRows(player, threePointContestCache = null) {
  const rows = [];

  for (const winner of contestWinnersFromCache(threePointContestCache)) {
    if (!contestWinnerMatchesPlayer(player, winner)) {
      continue;
    }

    rows.push({
      season: winner.season || null,
      team: winner.team || awardTeamForSeason(player, winner.season),
      description: THREE_POINT_CONTEST_DESCRIPTION,
      all_nba_team_number: null,
    });
  }

  return rows;
}

function isThreePointContestAwardRow(row) {
  return normalizeName(row?.description) === normalizeName(THREE_POINT_CONTEST_DESCRIPTION);
}

function isNbaStatTitleDescription(description) {
  const normalized = normalizeName(description);

  return (
    normalized === normalizeName(STAT_TITLE_DESCRIPTIONS.scoring_titles) ||
    normalized === normalizeName(STAT_TITLE_DESCRIPTIONS.assist_titles) ||
    normalized === normalizeName(STAT_TITLE_DESCRIPTIONS.rebound_titles) ||
    normalized === normalizeName(STAT_TITLE_DESCRIPTIONS.steal_titles) ||
    normalized === normalizeName(STAT_TITLE_DESCRIPTIONS.block_titles)
  );
}

function awardRowTeamForMatching(row) {
  const rawTeam = row?.original_team || row?.source_team || row?.bref_team || row?.raw_team || row?.team;

  return normalizeTeamCodeForSeason(rawTeam, row?.season, {
    sourceLeague: row?.source_league,
  });
}

function playerHasAbaSeasonForAwardRow(player, row) {
  const rowSeason = String(row?.season || "");

  if (!rowSeason || !isAbaSeason(rowSeason)) {
    return false;
  }

  const rowTeam = awardRowTeamForMatching(row);

  return (player.career_seasons || []).some((season) => {
    if (String(season?.season || "") !== rowSeason || normalizeSourceLeague(season?.source_league) !== "ABA") {
      return false;
    }

    if (!rowTeam) {
      return true;
    }

    return (
      normalizeTeamCodeForSeason(season?.original_team || season?.team, season?.season, {
        sourceLeague: season?.source_league,
      }) === rowTeam ||
      normalizeTeamCodeForSeason(season?.team, season?.season, {
        sourceLeague: season?.source_league,
      }) === rowTeam
    );
  });
}

function shouldDropGeneratedAbaAwardRow(player, row) {
  if (isCanonicalAbaGeneratedAwardRow(row)) {
    return true;
  }

  return isNbaStatTitleDescription(row?.description) && playerHasAbaSeasonForAwardRow(player, row);
}

function shouldKeepExistingAwardRow(player, row, threePointContestCache = null) {
  const contestWinners = contestWinnersFromCache(threePointContestCache);

  if (shouldDropGeneratedAbaAwardRow(player, row)) {
    return false;
  }

  if (isRetroFinalsMvpAwardRow(row)) {
    return false;
  }

  if (isEstimatedDpoyAwardRow(row) || isEstimatedMvpAwardRow(row)) {
    return false;
  }

  if (!isThreePointContestAwardRow(row) || !contestWinners.length) {
    return true;
  }

  return contestWinners.some(
    (winner) => String(winner?.season || "") === String(row?.season || "") && contestWinnerMatchesPlayer(player, winner),
  );
}

function fillDerivedAwardRowFields(player, row) {
  if (isThreePointContestAwardRow(row) && !row.team) {
    return {
      ...row,
      team: awardTeamForSeason(player, row.season),
    };
  }

  return row;
}

function seasonsPlayedFromCareer(player) {
  const seasons = new Set(
    (player.career_seasons || [])
      .map((season) => season?.season)
      .filter(Boolean),
  );

  return seasons.size;
}

function gamesStartedFromCareer(player) {
  return (player.career_seasons || []).reduce(
    (sum, season) => sum + normalizedNumber(season?.games_started),
    0,
  );
}

function gamesWonFromCareer(player) {
  return (player.career_seasons || []).reduce(
    (sum, season) => sum + normalizedNumber(season?.games_won),
    0,
  );
}

function statTitleCacheHasCategory(statTitleCache, category) {
  return Object.values(statTitleCache?.winners || {}).some((categories) =>
    Object.prototype.hasOwnProperty.call(categories || {}, category),
  );
}

function recalculateAccolades(player, awardRows, options = {}) {
  const existing = player.accolades || {};
  const accolades = createEmptyClassicAccolades();

  for (const row of awardRows) {
    applyAwardToAccolades(accolades, row);
  }

  const careerSeasonCount = seasonsPlayedFromCareer(player);
  accolades.seasons_played = careerSeasonCount || normalizedNumber(existing.seasons_played);
  accolades.games_started = Math.max(gamesStartedFromCareer(player), normalizedNumber(existing.games_started));
  accolades.games_won = Math.max(gamesWonFromCareer(player), normalizedNumber(existing.games_won));

  if (existing.most_improved_won) {
    accolades.most_improved = Math.max(accolades.most_improved, 1);
  }

  if (existing.sixth_man_won) {
    accolades["6moy"] = Math.max(accolades["6moy"], 1);
  }

  const latestCareerEndYear = Math.max(
    0,
    ...(player.career_seasons || []).map((row) => seasonEndYear(row?.season)).filter(Boolean),
  );

  for (const key of Object.keys(accolades)) {
    if (key === "award_counts" || key === "roy_won") {
      continue;
    }
    if (
      key === "finals_mvp_count" &&
      (awardRows.length || (latestCareerEndYear > 0 && latestCareerEndYear < OFFICIAL_FINALS_MVP_START_END_YEAR))
    ) {
      continue;
    }
    if (
      key === "dpoy_count" &&
      (awardRows.length || (latestCareerEndYear > 0 && latestCareerEndYear < OFFICIAL_DPOY_START_END_YEAR))
    ) {
      continue;
    }
    if (key === RETRO_FINALS_MVP_FIELD && options.rebuildCanonicalRetroFinalsMvps) {
      continue;
    }
    if (
      (key === ESTIMATED_DPOY_COUNT_FIELD || key === ESTIMATED_MVP_COUNT_FIELD) &&
      options.rebuildCanonicalEstimatedAwards
    ) {
      continue;
    }
    if (SHARE_ACCOLADE_KEY_SET.has(key)) {
      continue;
    }
    if (options.rebuildBrefStatTitles && BREF_DERIVED_STAT_TITLE_KEYS.has(key)) {
      continue;
    }
    if (options.rebuildCanonicalAbaAccolades && CANONICAL_ABA_GENERATED_ACCOLADE_KEY_SET.has(key)) {
      continue;
    }
    if (key === "three_point_titles" && options.rebuildThreePointTitles) {
      continue;
    }
    if (key === "three_point_contest_wins" && options.rebuildThreePointContestWins) {
      continue;
    }

    accolades[key] = Math.max(accolades[key], normalizedNumber(existing[key]));
  }

  accolades.roy_won = Boolean(accolades.roy_won || existing.roy_won);

  const shareTotals = careerShareAccoladesForPlayer(player, options.awardSharesLookup || null);
  for (const shareKey of SHARE_ACCOLADE_KEYS) {
    accolades[shareKey] = shareTotals[shareKey] || 0;
  }

  return accolades;
}

function normalizePlayerAccoladeRecord(player, options = {}) {
  const baseAwardRows = uniqueAwardRows(player.awards_raw || []).filter((row) =>
    shouldKeepExistingAwardRow(player, row, options.threePointContestCache),
  ).map((row) => fillDerivedAwardRowFields(player, row));
  const canonicalAbaAwardRows = derivedCanonicalAbaAwardRows(
    player,
    options.abaAwardRowsByPlayerKey || buildCanonicalAbaAwardRowsByPlayerKey(),
  ).filter(
    (row) => !hasAwardDescriptionForSeason(baseAwardRows, row),
  );
  const statTitleRows = derivedStatTitleRows(
    player,
    options.statTitleCache,
    options.statTitleRowsByPlayerId,
  ).filter(
    (row) => !hasAwardRow(baseAwardRows, row),
  );
  const brefStatTitleRows = derivedBrefStatTitleRows(
    player,
    options.brefStatTitleRowsByPlayerKey || buildBrefStatTitleWinnerLookup(options.brefPerGameCache),
  ).filter(
    (row) =>
      !hasAwardDescriptionForSeason(baseAwardRows, row) &&
      !hasAwardDescriptionForSeason(canonicalAbaAwardRows, row) &&
      !hasAwardDescriptionForSeason(statTitleRows, row),
  );
  const abaStatTitleRows = derivedAbaBrefStatTitleRows(
    player,
    options.abaStatTitleRowsByPlayerKey || buildAbaBrefStatTitleWinnerLookup(options.brefPerGameCache),
  ).filter(
    (row) =>
      !hasAwardDescriptionForSeason(baseAwardRows, row) &&
      !hasAwardDescriptionForSeason(canonicalAbaAwardRows, row) &&
      !hasAwardDescriptionForSeason(statTitleRows, row) &&
      !hasAwardDescriptionForSeason(brefStatTitleRows, row),
  );
  const historicalAwardRows = derivedHistoricalAwardRows(player).filter(
    (row) =>
      !hasAwardDescriptionForSeason(baseAwardRows, row) &&
      !hasAwardDescriptionForSeason(canonicalAbaAwardRows, row) &&
      !hasAwardDescriptionForSeason(statTitleRows, row) &&
      !hasAwardDescriptionForSeason(brefStatTitleRows, row) &&
      !hasAwardDescriptionForSeason(abaStatTitleRows, row),
  );
  const threePointContestRows = derivedThreePointContestRows(
    player,
    options.threePointContestCache,
  ).filter(
    (row) => !hasAwardDescriptionForSeason(baseAwardRows, row),
  );
  const canonicalRetroFinalsMvpRows = derivedCanonicalRetroFinalsMvpRows(
    player,
    options.retroFinalsMvpRowsByPlayerKey || buildCanonicalRetroFinalsMvpRowsByPlayerKey(),
  ).filter(
    (row) => !hasAwardDescriptionForSeason(baseAwardRows, row),
  );
  const canonicalEstimatedAwardRows = derivedCanonicalEstimatedAwardRows(
    player,
    options.estimatedAwardRowsByPlayerKey || buildCanonicalEstimatedAwardRowsByPlayerKey(),
  ).filter(
    (row) => !hasAwardDescriptionForSeason(baseAwardRows, row),
  );
  const awardsRaw = uniqueAwardRows([
    ...baseAwardRows,
    ...canonicalAbaAwardRows,
    ...canonicalRetroFinalsMvpRows,
    ...canonicalEstimatedAwardRows,
    ...statTitleRows,
    ...brefStatTitleRows,
    ...abaStatTitleRows,
    ...historicalAwardRows,
    ...threePointContestRows,
  ]);
  const normalized = {
    ...player,
    accolades: recalculateAccolades(player, awardsRaw, {
      awardSharesLookup: options.awardSharesLookup || getDefaultAwardSharesLookup(),
      rebuildBrefStatTitles: Boolean(options.brefPerGameCache),
      rebuildCanonicalAbaAccolades: true,
      rebuildCanonicalEstimatedAwards: true,
      rebuildCanonicalRetroFinalsMvps: true,
      rebuildThreePointContestWins: contestWinnersFromCache(options.threePointContestCache).length > 0,
      rebuildThreePointTitles: statTitleCacheHasCategory(options.statTitleCache, "FG3M"),
    }),
    awards_raw: awardsRaw,
  };

  delete normalized.goat_rank;
  delete normalized.goat_score;
  delete normalized.goat_ranking;
  delete normalized.goat_ranking_score;
  delete normalized.media_score;
  delete normalized.final_legacy_points;
  delete normalized.position_bonus;
  delete normalized.final_score;

  return normalized;
}

function normalizePlayerAccoladeRecords(players, options = {}) {
  const statTitleRowsByPlayerId =
    options.statTitleRowsByPlayerId || buildStatTitleWinnerLookup(options.statTitleCache);
  const brefStatTitleRowsByPlayerKey =
    options.brefStatTitleRowsByPlayerKey || buildBrefStatTitleWinnerLookup(options.brefPerGameCache);
  const abaAwardRowsByPlayerKey =
    options.abaAwardRowsByPlayerKey || buildCanonicalAbaAwardRowsByPlayerKey();
  const retroFinalsMvpRowsByPlayerKey =
    options.retroFinalsMvpRowsByPlayerKey || buildCanonicalRetroFinalsMvpRowsByPlayerKey();
  const estimatedAwardRowsByPlayerKey =
    options.estimatedAwardRowsByPlayerKey || buildCanonicalEstimatedAwardRowsByPlayerKey();
  const awardSharesLookup =
    options.awardSharesLookup ||
    (options.awardSharesCache !== undefined
      ? buildAwardSharesLookup(options.awardSharesCache)
      : getDefaultAwardSharesLookup());
  const abaStatTitleRowsByPlayerKey =
    options.abaStatTitleRowsByPlayerKey || buildAbaBrefStatTitleWinnerLookup(options.brefPerGameCache);

  return players.map((player) =>
    normalizePlayerAccoladeRecord(player, {
      ...options,
      abaAwardRowsByPlayerKey,
      abaStatTitleRowsByPlayerKey,
      awardSharesLookup,
      brefStatTitleRowsByPlayerKey,
      estimatedAwardRowsByPlayerKey,
      retroFinalsMvpRowsByPlayerKey,
      statTitleRowsByPlayerId,
    }),
  );
}

module.exports = {
  buildAbaBrefStatTitleWinnerLookup,
  buildBrefStatTitleWinnerLookup,
  buildStatTitleWinnerLookup,
  derivedAbaBrefStatTitleRows,
  derivedCanonicalAbaAwardRows,
  derivedCanonicalEstimatedAwardRows,
  derivedCanonicalRetroFinalsMvpRows,
  derivedBrefStatTitleRows,
  derivedStatTitleRows,
  derivedThreePointContestRows,
  gamesStartedFromCareer,
  gamesWonFromCareer,
  normalizePlayerAccoladeRecord,
  normalizePlayerAccoladeRecords,
};
