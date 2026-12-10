const fs = require("fs");
const path = require("path");
const {
  ESTIMATED_DPOY_SHARES_FIELD,
  ESTIMATED_MVP_SHARES_FIELD,
  OFFICIAL_DPOY_START_END_YEAR,
  OFFICIAL_MVP_START_END_YEAR,
  getEstimatedShareRows,
} = require("./estimatedAwards");
const { seasonEndYear, seasonEra } = require("./seasonEras");
const {
  normalizeSourceLeague,
  translateTeamForSeason,
} = require("./teamFranchises");

const DEFAULT_AWARD_SHARES_CACHE_PATH = path.join(__dirname, "data", "bref_award_shares_cache.json");

const SHARE_ACCOLADE_DEFAULTS = {
  mvp_shares: 0,
  aba_mvp_shares: 0,
  dpoy_shares: 0,
  estimated_dpoy_shares: 0,
  estimated_mvp_shares: 0,
};

const SHARE_ACCOLADE_KEYS = Object.keys(SHARE_ACCOLADE_DEFAULTS);

let cachedDefaultShareLookup = null;
let cachedDefaultMtimeMs = -1;

function fixPossiblyMojibake(value) {
  const text = String(value || "");
  if (!/[\u00c2\u00c3\u00c4\u00c5]/.test(text)) {
    return text;
  }
  const fixed = Buffer.from(text, "latin1").toString("utf8");
  return fixed.includes("\uFFFD") ? text : fixed;
}

function normalizeName(value) {
  return fixPossiblyMojibake(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&[a-z]+;|&#\d+;|&#x[\da-f]+;/gi, " ")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function nameWithoutSuffix(normalizedName) {
  const alias = String(normalizedName || "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "");
  return alias && alias !== normalizedName ? alias : "";
}

function isAggregateTeam(team) {
  const normalized = String(team || "").trim().toUpperCase();
  return !normalized || normalized === "TOT" || /^\d+TM$/.test(normalized);
}

function roundShares(value) {
  const numeric = Number(value || 0);
  return Number.isFinite(numeric) && numeric > 0 ? Number(numeric.toFixed(3)) : 0;
}

function isRowValidForAwardEra(row) {
  const endYear = seasonEndYear(row?.season);
  const sourceLeague = normalizeSourceLeague(row?.source_league) || "NBA";

  switch (row?.award) {
    case "mvp_shares":
      return sourceLeague === "NBA" && Boolean(endYear && endYear >= OFFICIAL_MVP_START_END_YEAR);
    case ESTIMATED_MVP_SHARES_FIELD:
      return sourceLeague === "NBA" && Boolean(endYear && endYear < OFFICIAL_MVP_START_END_YEAR);
    case "aba_mvp_shares":
      return sourceLeague === "ABA";
    case "dpoy_shares":
      return sourceLeague === "NBA" && Boolean(endYear && endYear >= OFFICIAL_DPOY_START_END_YEAR);
    case ESTIMATED_DPOY_SHARES_FIELD:
      return sourceLeague === "NBA" && Boolean(endYear && endYear < OFFICIAL_DPOY_START_END_YEAR);
    default:
      return false;
  }
}

function readAwardSharesCacheIfExists(cachePath = DEFAULT_AWARD_SHARES_CACHE_PATH) {
  try {
    if (!fs.existsSync(cachePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch {
    return null;
  }
}

function flattenScrapedShareRows(awardSharesCache) {
  const rows = [];
  const seasons = awardSharesCache?.seasons || {};

  for (const seasonEntry of Object.values(seasons)) {
    for (const bucket of ["mvp", "aba_mvp", "dpoy"]) {
      for (const row of seasonEntry?.[bucket] || []) {
        if (Number(row?.share) > 0 && isRowValidForAwardEra(row)) {
          rows.push(row);
        }
      }
    }
  }

  return rows;
}

function buildAwardSharesLookup(awardSharesCache = undefined, estimatedSource = undefined) {
  const resolvedCache =
    awardSharesCache === undefined ? readAwardSharesCacheIfExists() : awardSharesCache;
  const allRows = [
    ...flattenScrapedShareRows(resolvedCache),
    ...getEstimatedShareRows(estimatedSource).filter(isRowValidForAwardEra),
  ];

  const byKey = new Map();

  function addKey(key, row) {
    if (!key) {
      return;
    }
    if (!byKey.has(key)) {
      byKey.set(key, []);
    }
    byKey.get(key).push(row);
  }

  for (const row of allRows) {
    if (row.bref_id) {
      addKey(`bref:${row.bref_id}`, row);
    }

    const norm = normalizeName(row.player);
    if (norm) {
      addKey(`name:${norm}`, row);
      const noSuffix = nameWithoutSuffix(norm);
      if (noSuffix) {
        addKey(`nosuffix:${noSuffix}`, row);
      }
    }
  }

  return {
    allRows,
    byKey,
  };
}

function getDefaultAwardSharesLookup() {
  let mtimeMs = 0;
  try {
    if (fs.existsSync(DEFAULT_AWARD_SHARES_CACHE_PATH)) {
      mtimeMs = fs.statSync(DEFAULT_AWARD_SHARES_CACHE_PATH).mtimeMs;
    }
  } catch {
    mtimeMs = 0;
  }

  if (!cachedDefaultShareLookup || mtimeMs !== cachedDefaultMtimeMs) {
    cachedDefaultShareLookup = buildAwardSharesLookup();
    cachedDefaultMtimeMs = mtimeMs;
  }

  return cachedDefaultShareLookup;
}

function playerBrefIdSet(player) {
  const ids = new Set();

  if (player?.bref_id) {
    ids.add(String(player.bref_id));
  }
  if (typeof player?.id === "string" && player.id.startsWith("bref:")) {
    ids.add(player.id.slice(5));
  }
  const playerUrl = player?.source?.basketball_reference_player;
  const urlMatch = typeof playerUrl === "string" ? /\/players\/[a-z]\/([^/.]+)\.html/i.exec(playerUrl) : null;
  if (urlMatch?.[1]) {
    ids.add(urlMatch[1]);
  }

  return ids;
}

function matchedShareRowsForPlayer(player, shareLookup = null) {
  const lookup = shareLookup || getDefaultAwardSharesLookup();
  const brefIds = playerBrefIdSet(player);
  const playerSeasons = new Set(
    (player?.career_seasons || []).map((cs) => String(cs?.season || "")).filter(Boolean),
  );
  const normName = normalizeName(player?.name || `${player?.first_name || ""} ${player?.last_name || ""}`);
  const noSuffix = nameWithoutSuffix(normName);

  const candidateRows = [];

  for (const brefId of brefIds) {
    for (const row of lookup.byKey.get(`bref:${brefId}`) || []) {
      candidateRows.push({ row, viaBref: true });
    }
  }

  if (normName) {
    for (const row of lookup.byKey.get(`name:${normName}`) || []) {
      candidateRows.push({ row, viaBref: false });
    }
  }

  if (noSuffix && !brefIds.size) {
    for (const row of lookup.byKey.get(`nosuffix:${noSuffix}`) || []) {
      candidateRows.push({ row, viaBref: false });
    }
  }

  const seen = new Set();
  const matched = [];

  for (const { row, viaBref } of candidateRows) {
    if (!viaBref) {
      // Never cross-match two distinct B-Ref IDs that happen to share a name
      if (row.bref_id && brefIds.size > 0 && !brefIds.has(String(row.bref_id))) {
        continue;
      }
      // Require career season overlap when matching solely by name
      if (playerSeasons.size > 0 && row.season && !playerSeasons.has(String(row.season))) {
        continue;
      }
    }

    const dedupeKey = `${row.award}|${row.season}|${row.source_league || "NBA"}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    matched.push(row);
  }

  return matched;
}

function careerShareAccoladesForPlayer(player, shareLookup = null) {
  const matchedRows = matchedShareRowsForPlayer(player, shareLookup);
  const totals = { ...SHARE_ACCOLADE_DEFAULTS };

  for (const row of matchedRows) {
    if (Object.prototype.hasOwnProperty.call(totals, row.award)) {
      totals[row.award] += Number(row.share || 0);
    }
  }

  for (const key of SHARE_ACCOLADE_KEYS) {
    totals[key] = roundShares(totals[key]);
  }

  return totals;
}

function blockShareAccoladesByScopedKeyForPlayer(player, validScopedKeysSet, shareLookup = null) {
  const matchedRows = matchedShareRowsForPlayer(player, shareLookup);
  const byBlockKey = new Map();

  function addShareToBlock(blockKey, awardKey, amount) {
    if (!blockKey || !validScopedKeysSet.has(blockKey) || amount <= 0) {
      return;
    }
    if (!byBlockKey.has(blockKey)) {
      byBlockKey.set(blockKey, { ...SHARE_ACCOLADE_DEFAULTS });
    }
    byBlockKey.get(blockKey)[awardKey] += amount;
  }

  for (const row of matchedRows) {
    const era = seasonEra(row.season);
    if (!era) {
      continue;
    }

    const sourceLeague = normalizeSourceLeague(row.source_league) || "NBA";
    let attributed = false;

    if (!isAggregateTeam(row.team)) {
      const translated = translateTeamForSeason(row.team, row.season, { sourceLeague });
      const directKey = translated.team ? `${translated.team}:${era}` : null;
      if (directKey && validScopedKeysSet.has(directKey)) {
        addShareToBlock(directKey, row.award, Number(row.share || 0));
        attributed = true;
      }
    }

    if (!attributed) {
      const matchingCareerSeasons = (player?.career_seasons || []).filter((cs) => {
        if (String(cs?.season || "") !== String(row.season || "")) {
          return false;
        }
        const csLeague = normalizeSourceLeague(cs?.source_league) || "NBA";
        if (sourceLeague === "ABA" && csLeague !== "ABA") {
          return false;
        }
        if (sourceLeague === "NBA" && csLeague === "ABA") {
          return false;
        }
        const csEra = seasonEra(cs?.season) || cs?.era || era;
        return Boolean(cs?.team && validScopedKeysSet.has(`${cs.team}:${csEra}`));
      });

      if (matchingCareerSeasons.length) {
        const weights = matchingCareerSeasons.map((cs) => Math.max(Number(cs.games_played || 0), 0));
        const totalWeight = weights.reduce((sum, w) => sum + w, 0);

        matchingCareerSeasons.forEach((cs, idx) => {
          const csEra = seasonEra(cs?.season) || cs?.era || era;
          const blockKey = `${cs.team}:${csEra}`;
          const proportion = totalWeight > 0 ? weights[idx] / totalWeight : 1 / matchingCareerSeasons.length;
          addShareToBlock(blockKey, row.award, Number(row.share || 0) * proportion);
        });
      }
    }
  }

  for (const blockShares of byBlockKey.values()) {
    for (const key of SHARE_ACCOLADE_KEYS) {
      blockShares[key] = roundShares(blockShares[key]);
    }
  }

  return byBlockKey;
}

module.exports = {
  DEFAULT_AWARD_SHARES_CACHE_PATH,
  SHARE_ACCOLADE_DEFAULTS,
  SHARE_ACCOLADE_KEYS,
  blockShareAccoladesByScopedKeyForPlayer,
  buildAwardSharesLookup,
  careerShareAccoladesForPlayer,
  getDefaultAwardSharesLookup,
  matchedShareRowsForPlayer,
  readAwardSharesCacheIfExists,
  roundShares,
};
