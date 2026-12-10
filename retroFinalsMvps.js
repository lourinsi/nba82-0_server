const { seasonEndYear } = require("./seasonEras");
const {
  teamTranslationFields,
  translateTeamForSeason,
} = require("./teamFranchises");

const RETRO_FINALS_MVP_FIELD = "estimated_finals_mvp_count";
const RETRO_FINALS_MVP_DESCRIPTION = "Estimated pre-1969 Finals MVP";
const OFFICIAL_FINALS_MVP_START_END_YEAR = 1969;

const PLAYER_MATCHERS = {
  "Joe Fulks": { ids: ["bref:fulksjo01", "nba-76764"], brefId: "fulksjo01", nbaStatsId: 76764 },
  "George Mikan": { ids: ["bref:mikange01", "nba-600012"], brefId: "mikange01", nbaStatsId: 600012 },
  "Arnie Risen": { ids: ["bref:risenar01", "nba-77967"], brefId: "risenar01", nbaStatsId: 77967 },
  "Dolph Schayes": { ids: ["bref:schaydo01", "nba-78076"], brefId: "schaydo01", nbaStatsId: 78076 },
  "Paul Arizin": { ids: ["bref:arizipa01", "nba-76056"], brefId: "arizipa01", nbaStatsId: 76056 },
  "Tom Heinsohn": { ids: ["bref:heinsto01", "nba-76988"], brefId: "heinsto01", nbaStatsId: 76988 },
  "Bob Pettit": { ids: ["bref:pettibo01", "nba-77847"], brefId: "pettibo01", nbaStatsId: 77847 },
  "Bill Russell": { ids: ["bref:russebi01", "nba-78049"], brefId: "russebi01", nbaStatsId: 78049 },
  "Sam Jones": { ids: ["bref:jonessa01", "nba-77196"], brefId: "jonessa01", nbaStatsId: 77196 },
  "John Havlicek": { ids: ["bref:havlijo01", "nba-76970"], brefId: "havlijo01", nbaStatsId: 76970 },
  "Wilt Chamberlain": { ids: ["bref:chambwi01", "nba-76375"], brefId: "chambwi01", nbaStatsId: 76375 },
};

const RETRO_FINALS_MVPS = [
  { year: 1947, season: "1946-47", player: "Joe Fulks", bref_id: "fulksjo01", nba_stats_id: 76764, team: "PHW", award: RETRO_FINALS_MVP_FIELD },
  { year: 1948, season: "1947-48", player: "Kleggie Hermsen", bref_id: "hermskl01", nba_stats_id: 77007, team: "BLB", award: RETRO_FINALS_MVP_FIELD },
  { year: 1949, season: "1948-49", player: "George Mikan", bref_id: "mikange01", nba_stats_id: 600012, team: "MNL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1950, season: "1949-50", player: "George Mikan", bref_id: "mikange01", nba_stats_id: 600012, team: "MNL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1951, season: "1950-51", player: "Arnie Risen", bref_id: "risenar01", nba_stats_id: 77967, team: "ROC", award: RETRO_FINALS_MVP_FIELD },
  { year: 1952, season: "1951-52", player: "George Mikan", bref_id: "mikange01", nba_stats_id: 600012, team: "MNL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1953, season: "1952-53", player: "George Mikan", bref_id: "mikange01", nba_stats_id: 600012, team: "MNL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1954, season: "1953-54", player: "George Mikan", bref_id: "mikange01", nba_stats_id: 600012, team: "MNL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1955, season: "1954-55", player: "Dolph Schayes", bref_id: "schaydo01", nba_stats_id: 78076, team: "SYR", award: RETRO_FINALS_MVP_FIELD },
  { year: 1956, season: "1955-56", player: "Paul Arizin", bref_id: "arizipa01", nba_stats_id: 76056, team: "PHW", award: RETRO_FINALS_MVP_FIELD },
  { year: 1957, season: "1956-57", player: "Tom Heinsohn", bref_id: "heinsto01", nba_stats_id: 76988, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1958, season: "1957-58", player: "Bob Pettit", bref_id: "pettibo01", nba_stats_id: 77847, team: "STL", award: RETRO_FINALS_MVP_FIELD },
  { year: 1959, season: "1958-59", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1960, season: "1959-60", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1961, season: "1960-61", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1962, season: "1961-62", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1963, season: "1962-63", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1964, season: "1963-64", player: "Bill Russell", bref_id: "russebi01", nba_stats_id: 78049, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1965, season: "1964-65", player: "Sam Jones", bref_id: "jonessa01", nba_stats_id: 77196, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1966, season: "1965-66", player: "John Havlicek", bref_id: "havlijo01", nba_stats_id: 76970, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
  { year: 1967, season: "1966-67", player: "Wilt Chamberlain", bref_id: "chambwi01", nba_stats_id: 76375, team: "PHI", award: RETRO_FINALS_MVP_FIELD },
  { year: 1968, season: "1967-68", player: "John Havlicek", bref_id: "havlijo01", nba_stats_id: 76970, team: "BOS", award: RETRO_FINALS_MVP_FIELD },
];

const EXPECTED_RETRO_FINALS_MVP_TOTALS = {
  "Joe Fulks": 1,
  "Kleggie Hermsen": 1,
  "George Mikan": 5,
  "Arnie Risen": 1,
  "Dolph Schayes": 1,
  "Paul Arizin": 1,
  "Tom Heinsohn": 1,
  "Bob Pettit": 1,
  "Bill Russell": 6,
  "Sam Jones": 1,
  "John Havlicek": 2,
  "Wilt Chamberlain": 1,
};

function normalizeRetroDescription(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function normalizePlayerName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function isPreOfficialFinalsMvpSeason(season) {
  const endYear = seasonEndYear(season);
  return typeof endYear === "number" && Number.isFinite(endYear) && endYear < OFFICIAL_FINALS_MVP_START_END_YEAR;
}

function isRetroFinalsMvpDescription(value) {
  const description = normalizeRetroDescription(value);

  return (
    (description.includes("estimated") || description.includes("retro")) &&
    description.includes("finals") &&
    (description.includes("mvp") || description.includes("most valuable player"))
  );
}

function isRetroFinalsMvpAwardRow(row) {
  return isRetroFinalsMvpDescription(row?.description);
}

function calculateRetroFinalsMvpTotals(records = RETRO_FINALS_MVPS) {
  const totals = new Map();

  for (const record of records) {
    totals.set(record.player, (totals.get(record.player) || 0) + 1);
  }

  return totals;
}

function validateRetroFinalsMvpSource(records = RETRO_FINALS_MVPS) {
  const totals = calculateRetroFinalsMvpTotals(records);
  const seenSeasons = new Set();

  for (const record of records) {
    if (record.award !== RETRO_FINALS_MVP_FIELD) {
      throw new Error(`Unexpected Retro FMVP award key for ${record.player} ${record.season}: ${record.award}`);
    }

    const endYear = seasonEndYear(record.season);
    if (Number(record.year) >= OFFICIAL_FINALS_MVP_START_END_YEAR || !endYear || endYear >= OFFICIAL_FINALS_MVP_START_END_YEAR) {
      throw new Error(`Retro FMVP source includes official-award-era season ${record.season}.`);
    }

    if (seenSeasons.has(record.season)) {
      throw new Error(`Duplicate Retro FMVP season in source: ${record.season}`);
    }
    seenSeasons.add(record.season);
  }

  for (const [player, expectedTotal] of Object.entries(EXPECTED_RETRO_FINALS_MVP_TOTALS)) {
    const total = totals.get(player) || 0;

    if (total !== expectedTotal) {
      throw new Error(`Retro FMVP total mismatch for ${player}: expected ${expectedTotal}, got ${total}.`);
    }
  }

  return totals;
}

function canonicalRetroFinalsMvpAwardRow(record) {
  if (!isPreOfficialFinalsMvpSeason(record?.season)) {
    return null;
  }

  const translation = translateTeamForSeason(record.team, record.season, { sourceLeague: "NBA" });

  if (!translation.team) {
    return {
      season: record.season,
      team: record.team,
      original_team: record.team,
      source_league: "NBA",
      description: RETRO_FINALS_MVP_DESCRIPTION,
      all_nba_team_number: null,
    };
  }

  return {
    season: record.season,
    team: translation.team,
    ...teamTranslationFields(translation, {
      original_team: record.team,
      source_league: "NBA",
    }),
    description: RETRO_FINALS_MVP_DESCRIPTION,
    all_nba_team_number: null,
  };
}

function playerKeysFromRetroRecord(record) {
  const matcher = PLAYER_MATCHERS[record.player] || {};
  const brefId = record.bref_id || matcher.brefId || null;
  const nbaStatsId = Number(record.nba_stats_id || matcher.nbaStatsId || 0);

  return Array.from(
    new Set(
      [
        brefId ? `bref:${brefId}` : null,
        nbaStatsId ? `nba:${nbaStatsId}` : null,
        record.player ? `name:${normalizePlayerName(record.player)}` : null,
      ].filter(Boolean),
    ),
  );
}

function buildCanonicalRetroFinalsMvpRowsByPlayerKey(records = RETRO_FINALS_MVPS) {
  const rowsByPlayerKey = new Map();

  for (const record of records) {
    const row = canonicalRetroFinalsMvpAwardRow(record);

    if (!row) {
      continue;
    }

    for (const key of playerKeysFromRetroRecord(record)) {
      if (!rowsByPlayerKey.has(key)) {
        rowsByPlayerKey.set(key, []);
      }

      rowsByPlayerKey.get(key).push(row);
    }
  }

  return rowsByPlayerKey;
}

module.exports = {
  EXPECTED_RETRO_FINALS_MVP_TOTALS,
  OFFICIAL_FINALS_MVP_START_END_YEAR,
  PLAYER_MATCHERS,
  RETRO_FINALS_MVPS,
  RETRO_FINALS_MVP_DESCRIPTION,
  RETRO_FINALS_MVP_FIELD,
  buildCanonicalRetroFinalsMvpRowsByPlayerKey,
  calculateRetroFinalsMvpTotals,
  canonicalRetroFinalsMvpAwardRow,
  isPreOfficialFinalsMvpSeason,
  isRetroFinalsMvpAwardRow,
  isRetroFinalsMvpDescription,
  validateRetroFinalsMvpSource,
};
