const fs = require("fs");
const path = require("path");
const { seasonEndYear, seasonEra } = require("./seasonEras");
const {
  teamTranslationFields,
  translateTeamForSeason,
} = require("./teamFranchises");

const ESTIMATED_AWARDS_SOURCE_PATH = path.join(__dirname, "data", "estimated_awards_source.json");
const ADVANCED_CACHE_PATH = path.join(__dirname, "data", "bref_advanced_stats_cache.json");
const PER_GAME_CACHE_PATH = path.join(__dirname, "data", "bref_per_game_stats_cache.json");

const OFFICIAL_MVP_START_END_YEAR = 1956;
const OFFICIAL_DPOY_START_END_YEAR = 1983;

const ESTIMATED_MVP_COUNT_FIELD = "estimated_mvp_count";
const ESTIMATED_MVP_SHARES_FIELD = "estimated_mvp_shares";
const ESTIMATED_MVP_DESCRIPTION = "Estimated pre-1956 Most Valuable Player";

const ESTIMATED_DPOY_COUNT_FIELD = "estimated_dpoy_count";
const ESTIMATED_DPOY_SHARES_FIELD = "estimated_dpoy_shares";
const ESTIMATED_DPOY_DESCRIPTION = "Estimated pre-1983 Defensive Player of the Year";

const KNOWN_BREF_IDS_BY_NORMALIZED_NAME = {
  "alex groza": "grozaal01",
  "arnie risen": "risenar01",
  "bill russell": "russebi01",
  "bill walton": "waltobi01",
  "bob cousy": "cousybo01",
  "bob davies": "daviebo01",
  "bob feerick": "feeribo01",
  "bob pettit": "pettibo01",
  "bobby jones": "jonesbo01",
  "bones mckinney": "mckinbo01",
  "buddy jeannette": "jeannbu01",
  "caldwell jones": "jonesca01",
  "chick halbert": "halbech01",
  "connie simmons": "simmoco01",
  "dan roundfield": "roundda01",
  "dave cowens": "cowenda01",
  "dave debusschere": "debusda01",
  "dennis johnson": "johnsde01",
  "dolph schayes": "schaydo01",
  "don buse": "busedo01",
  "ed macauley": "macaued01",
  "ed sadowski": "sadowed01",
  "elvin hayes": "hayesel01",
  "george mikan": "mikange01",
  "harry gallatin": "gallaha01",
  "howie dallmar": "dallmho01",
  "jerry sloan": "sloanje01",
  "jerry west": "westje01",
  "jim pollard": "pollaji01",
  "joe fulks": "fulksjo01",
  "john havlicek": "havlijo01",
  "k c jones": "joneskc01",
  "kc jones": "joneskc01",
  "kareem abdul jabbar": "abdulka01",
  "larry costello": "costela01",
  "larry foust": "foustla01",
  "lionel hollins": "hollili01",
  "maurice lucas": "lucasma01",
  "maurice stokes": "stokema01",
  "max zaslofsky": "zasloma01",
  "mel hutchins": "hutchme01",
  "michael cooper": "coopemi01",
  "michael ray richardson": "richami01",
  "micheal ray richardson": "richami01",
  "nate thurmond": "thurmna01",
  "neil johnston": "johnsne01",
  "norm van lier": "vanlino01",
  "paul arizin": "arizipa01",
  "paul seymour": "seymopa01",
  "paul silas": "silaspa01",
  "slater martin": "martisl01",
  "stan miasek": "miasest01",
  "tom gola": "golato01",
  "tom sanders": "sandeto01",
  "satch sanders": "sandeto01",
  "vern mikkelsen": "mikkeve01",
  "walt frazier": "fraziwa01",
  "willis reed": "reedwi01",
  "wilt chamberlain": "chambwi01",
  "zelmo beaty": "beatyze01",
};

const CANONICAL_DISPLAY_NAMES = {
  "micheal ray richardson": "Michael Ray Richardson",
};

let cachedEstimatedSource = null;

function normalizeText(value) {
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

function canonicalPlayerName(name) {
  const norm = normalizePlayerName(name);
  return CANONICAL_DISPLAY_NAMES[norm] || String(name || "").trim();
}

function resolveKnownBrefId(name, explicitBrefId = null) {
  if (explicitBrefId) {
    return String(explicitBrefId);
  }
  const norm = normalizePlayerName(name);
  return KNOWN_BREF_IDS_BY_NORMALIZED_NAME[norm] || null;
}

function loadEstimatedAwardsSource(sourcePath = ESTIMATED_AWARDS_SOURCE_PATH) {
  if (cachedEstimatedSource && sourcePath === ESTIMATED_AWARDS_SOURCE_PATH) {
    return cachedEstimatedSource;
  }

  const parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  if (sourcePath === ESTIMATED_AWARDS_SOURCE_PATH) {
    cachedEstimatedSource = parsed;
  }
  return parsed;
}

function isPreOfficialMvpSeason(season) {
  const endYear = seasonEndYear(season);
  return typeof endYear === "number" && Number.isFinite(endYear) && endYear < OFFICIAL_MVP_START_END_YEAR;
}

function isPreOfficialDpoySeason(season) {
  const endYear = seasonEndYear(season);
  return typeof endYear === "number" && Number.isFinite(endYear) && endYear < OFFICIAL_DPOY_START_END_YEAR;
}

function isEstimatedMvpDescription(value) {
  const description = normalizeText(value);
  return (
    (description.includes("estimated") || description.includes("retro")) &&
    !description.includes("finals") &&
    !description.includes("defensive") &&
    (description.includes("most valuable player") || /\bmvp\b/.test(description))
  );
}

function isEstimatedDpoyDescription(value) {
  const description = normalizeText(value);
  return (
    (description.includes("estimated") || description.includes("retro")) &&
    (description.includes("defensive player of the year") || /\bdpoy\b/.test(description))
  );
}

function isEstimatedMvpAwardRow(row) {
  return isEstimatedMvpDescription(row?.description);
}

function isEstimatedDpoyAwardRow(row) {
  return isEstimatedDpoyDescription(row?.description);
}

function validateEstimatedAwardsSource(source = loadEstimatedAwardsSource()) {
  const mvpSeasons = source?.estimated_mvp_pre_1956 || [];
  const dpoySeasons = source?.estimated_dpoy_pre_1983 || [];

  const seenMvpSeasons = new Set();
  for (const entry of mvpSeasons) {
    if (!isPreOfficialMvpSeason(entry.season)) {
      throw new Error(`Estimated pre-1956 MVP includes official-era season ${entry.season}.`);
    }
    if (seenMvpSeasons.has(entry.season)) {
      throw new Error(`Duplicate season in estimated_mvp_pre_1956: ${entry.season}`);
    }
    seenMvpSeasons.add(entry.season);

    if (!Array.isArray(entry.shares) || !entry.shares.length) {
      throw new Error(`Missing shares array for estimated MVP season ${entry.season}.`);
    }
    if (normalizePlayerName(entry.winner) !== normalizePlayerName(entry.shares[0].player)) {
      throw new Error(`Estimated MVP winner ${entry.winner} does not match top share-getter in ${entry.season}.`);
    }
  }

  const seenDpoySeasons = new Set();
  for (const entry of dpoySeasons) {
    if (!isPreOfficialDpoySeason(entry.season)) {
      throw new Error(`Estimated pre-1983 DPOY includes official-era season ${entry.season}.`);
    }
    if (seenDpoySeasons.has(entry.season)) {
      throw new Error(`Duplicate season in estimated_dpoy_pre_1983: ${entry.season}`);
    }
    seenDpoySeasons.add(entry.season);

    if (!Array.isArray(entry.shares) || !entry.shares.length) {
      throw new Error(`Missing shares array for estimated DPOY season ${entry.season}.`);
    }
    if (normalizePlayerName(entry.winner) !== normalizePlayerName(entry.shares[0].player)) {
      throw new Error(`Estimated DPOY winner ${entry.winner} does not match top share-getter in ${entry.season}.`);
    }
  }

  return {
    mvpSeasonCount: mvpSeasons.length,
    dpoySeasonCount: dpoySeasons.length,
  };
}

function canonicalEstimatedWinnerAwardRow({ season, team, description }) {
  const translation = translateTeamForSeason(team, season, { sourceLeague: "NBA" });

  if (!translation.team) {
    return {
      season,
      team: null,
      original_team: team || undefined,
      source_league: "NBA",
      description,
      all_nba_team_number: null,
    };
  }

  return {
    season,
    team: translation.team,
    ...teamTranslationFields(translation, {
      original_team: team,
      source_league: "NBA",
    }),
    description,
    all_nba_team_number: null,
  };
}

function buildCanonicalEstimatedAwardRowsByPlayerKey(source = loadEstimatedAwardsSource()) {
  const rowsByPlayerKey = new Map();

  function addWinner(entry, description, seasonCheck) {
    if (!seasonCheck(entry.season)) {
      return;
    }
    const playerName = canonicalPlayerName(entry.winner);
    const brefId = resolveKnownBrefId(playerName, entry.bref_id);
    const row = canonicalEstimatedWinnerAwardRow({
      season: entry.season,
      team: entry.team,
      description,
    });

    const keys = [
      brefId ? `bref:${brefId}` : null,
      playerName ? `name:${normalizePlayerName(playerName)}` : null,
    ].filter(Boolean);

    for (const key of keys) {
      if (!rowsByPlayerKey.has(key)) {
        rowsByPlayerKey.set(key, []);
      }
      rowsByPlayerKey.get(key).push({
        ...row,
        _matched_by_bref: Boolean(brefId && key.startsWith("bref:")),
      });
    }
  }

  for (const entry of source?.estimated_mvp_pre_1956 || []) {
    addWinner(entry, ESTIMATED_MVP_DESCRIPTION, isPreOfficialMvpSeason);
  }

  for (const entry of source?.estimated_dpoy_pre_1983 || []) {
    addWinner(entry, ESTIMATED_DPOY_DESCRIPTION, isPreOfficialDpoySeason);
  }

  return rowsByPlayerKey;
}

function getEstimatedShareRows(source = loadEstimatedAwardsSource()) {
  const rows = [];

  for (const entry of source?.estimated_mvp_pre_1956 || []) {
    if (!isPreOfficialMvpSeason(entry.season)) {
      continue;
    }
    const endYear = seasonEndYear(entry.season);
    entry.shares.forEach((shareRow, index) => {
      const playerName = canonicalPlayerName(shareRow.player);
      const share = Number(Number(shareRow.share || 0).toFixed(4));
      if (share <= 0) {
        return;
      }
      rows.push({
        season: entry.season,
        year: endYear,
        award: ESTIMATED_MVP_SHARES_FIELD,
        source_league: "NBA",
        rank: String(index + 1),
        player: playerName,
        bref_id: resolveKnownBrefId(playerName, shareRow.bref_id),
        team: String(shareRow.team || entry.team || "").trim().toUpperCase() || null,
        share,
      });
    });
  }

  for (const entry of source?.estimated_dpoy_pre_1983 || []) {
    if (!isPreOfficialDpoySeason(entry.season)) {
      continue;
    }
    const endYear = seasonEndYear(entry.season);
    entry.shares.forEach((shareRow, index) => {
      const playerName = canonicalPlayerName(shareRow.player);
      const share = Number(Number(shareRow.share || 0).toFixed(4));
      if (share <= 0) {
        return;
      }
      rows.push({
        season: entry.season,
        year: endYear,
        award: ESTIMATED_DPOY_SHARES_FIELD,
        source_league: "NBA",
        rank: String(index + 1),
        player: playerName,
        bref_id: resolveKnownBrefId(playerName, shareRow.bref_id),
        team: String(shareRow.team || entry.team || "").trim().toUpperCase() || null,
        share,
      });
    });
  }

  return rows;
}

function buildEstimatedDpoyAuditReport(players = [], source = loadEstimatedAwardsSource()) {
  const playersByBref = new Map();
  const playersByName = new Map();
  const allDefBySeasonBref = new Map();

  for (const player of players) {
    const brefId = player.bref_id || (typeof player.id === "string" && player.id.startsWith("bref:") ? player.id.slice(5) : null);
    if (brefId) {
      playersByBref.set(String(brefId), player);
    }
    const norm = normalizePlayerName(player.name);
    if (norm && !playersByName.has(norm)) {
      playersByName.set(norm, player);
    }
    for (const award of player.awards_raw || []) {
      const desc = String(award?.description || "").toLowerCase();
      if (brefId && award?.season && desc.includes("all-defensive") && !desc.includes("aba")) {
        allDefBySeasonBref.set(`${award.season}:${brefId}`, Number(award.all_nba_team_number) || 1);
      }
    }
  }

  let advCache = null;
  let pgCache = null;
  try {
    if (fs.existsSync(ADVANCED_CACHE_PATH)) {
      advCache = JSON.parse(fs.readFileSync(ADVANCED_CACHE_PATH, "utf8"));
    }
    if (fs.existsSync(PER_GAME_CACHE_PATH)) {
      pgCache = JSON.parse(fs.readFileSync(PER_GAME_CACHE_PATH, "utf8"));
    }
  } catch {
    advCache = null;
    pgCache = null;
  }

  function statsForSeasonBref(season, brefId) {
    if (!brefId) {
      return null;
    }
    const advRows = (advCache?.seasons?.[season]?.rows || []).filter(
      (r) => r.bref_id === brefId && r.source_league !== "ABA",
    );
    const pgRows = (pgCache?.seasons?.[season]?.rows || []).filter(
      (r) => r.bref_id === brefId && r.source_league !== "ABA",
    );
    if (!advRows.length && !pgRows.length) {
      return null;
    }
    const gp = advRows.reduce((s, r) => s + Number(r.games_played || 0), 0) ||
      pgRows.reduce((s, r) => s + Number(r.games_played || 0), 0);
    const dws = Number(advRows.reduce((s, r) => s + Number(r.dws || 0), 0).toFixed(1));
    const weightedAvg = (key) => {
      let num = 0;
      let den = 0;
      for (const r of pgRows) {
        const g = Number(r.games_played || 0);
        const v = r[key];
        if (v !== null && v !== undefined && g > 0) {
          num += Number(v) * g;
          den += g;
        }
      }
      return den > 0 ? Number((num / den).toFixed(1)) : null;
    };

    return {
      gp,
      dws,
      all_def_team: allDefBySeasonBref.get(`${season}:${brefId}`) || null,
      rpg: weightedAvg("rpg"),
      spg: weightedAvg("spg"),
      bpg: weightedAvg("bpg"),
    };
  }

  function formatSeasonAudit(entry) {
    const era = seasonEra(entry.season);
    const winnerName = canonicalPlayerName(entry.winner);
    const winnerBrefId = resolveKnownBrefId(winnerName, entry.bref_id);
    const winnerPlayer =
      (winnerBrefId && playersByBref.get(winnerBrefId)) ||
      playersByName.get(normalizePlayerName(winnerName)) ||
      null;
    const winnerTeamTrans = translateTeamForSeason(entry.team, entry.season, { sourceLeague: "NBA" });

    return {
      season: entry.season,
      era,
      winner: {
        player: winnerName,
        bref_id: winnerBrefId,
        original_team: entry.team,
        franchise_team: winnerTeamTrans.team || null,
        in_dataset: Boolean(winnerPlayer),
        status: winnerPlayer ? "matched" : "skipped_non_continuity_or_early_baa",
        bref_verification: statsForSeasonBref(entry.season, winnerBrefId),
      },
      top_5_shares: entry.shares.map((s, idx) => {
        const pName = canonicalPlayerName(s.player);
        const brefId = resolveKnownBrefId(pName, s.bref_id);
        const matched = (brefId && playersByBref.get(brefId)) || playersByName.get(normalizePlayerName(pName)) || null;
        const trans = translateTeamForSeason(s.team, entry.season, { sourceLeague: "NBA" });
        return {
          rank: idx + 1,
          player: pName,
          bref_id: brefId,
          original_team: s.team,
          franchise_team: trans.team || null,
          share: Number(Number(s.share).toFixed(3)),
          in_dataset: Boolean(matched),
          bref_verification: statsForSeasonBref(entry.season, brefId),
        };
      }),
    };
  }

  return {
    generated_at: new Date().toISOString(),
    notes: [
      "Strictly covers pre-1982-83 seasons (1946-47 through 1981-82) for estimated DPOY and pre-1955-56 seasons (1946-47 through 1954-55) for estimated MVP.",
      "Adjusted spelling 'Micheal Ray Richardson' -> 'Michael Ray Richardson' (bref_id: richami01) in 1979-80 and 1980-81 to match Basketball-Reference player records.",
      "Players who only played for defunct early BAA/NBA franchises (e.g., Bob Feerick WSC, Buddy Jeannette BLB, Alex Groza INO) or retired before 1951-52 position tracking are flagged with in_dataset: false.",
    ],
    estimated_dpoy_pre_1983: (source?.estimated_dpoy_pre_1983 || []).map(formatSeasonAudit),
    estimated_mvp_pre_1956: (source?.estimated_mvp_pre_1956 || []).map(formatSeasonAudit),
  };
}

module.exports = {
  ESTIMATED_AWARDS_SOURCE_PATH,
  ESTIMATED_DPOY_COUNT_FIELD,
  ESTIMATED_DPOY_DESCRIPTION,
  ESTIMATED_DPOY_SHARES_FIELD,
  ESTIMATED_MVP_COUNT_FIELD,
  ESTIMATED_MVP_DESCRIPTION,
  ESTIMATED_MVP_SHARES_FIELD,
  KNOWN_BREF_IDS_BY_NORMALIZED_NAME,
  OFFICIAL_DPOY_START_END_YEAR,
  OFFICIAL_MVP_START_END_YEAR,
  buildCanonicalEstimatedAwardRowsByPlayerKey,
  buildEstimatedDpoyAuditReport,
  canonicalPlayerName,
  getEstimatedShareRows,
  isEstimatedDpoyAwardRow,
  isEstimatedDpoyDescription,
  isEstimatedMvpAwardRow,
  isEstimatedMvpDescription,
  isPreOfficialDpoySeason,
  isPreOfficialMvpSeason,
  loadEstimatedAwardsSource,
  resolveKnownBrefId,
  validateEstimatedAwardsSource,
};
