const fs = require("fs/promises");
const path = require("path");
require("dotenv").config({ quiet: true, override: true });

const { disconnectPrisma, getPrismaClient } = require("./db");
const { calculateLegacyPoints } = require("./legacyPoints");
const {
  EXPECTED_RETRO_FINALS_MVP_TOTALS,
  PLAYER_MATCHERS,
  RETRO_FINALS_MVPS,
  RETRO_FINALS_MVP_DESCRIPTION,
  RETRO_FINALS_MVP_FIELD,
  calculateRetroFinalsMvpTotals,
  canonicalRetroFinalsMvpAwardRow,
  isRetroFinalsMvpAwardRow,
  validateRetroFinalsMvpSource,
} = require("./retroFinalsMvps");
const { applyLegacyScoringPipeline } = require("./seed-legacy-points");
const { seasonEra } = require("./seasonEras");
const { normalizeTeamCodeForSeason } = require("./teamFranchises");

const DEFAULT_PLAYERS_PATH = path.join(__dirname, "data", "players_accolades_bref.json");
const BREF_POSITIONS_PATH = path.join(__dirname, "data", "bref_positions.json");
const BREF_PER_GAME_CACHE_PATH = path.join(__dirname, "data", "bref_per_game_stats_cache.json");
const STAT_TITLE_CACHE_PATH = path.join(__dirname, "data", "stat_title_winners.json");
const THREE_POINT_CONTEST_CACHE_PATH = path.join(__dirname, "data", "three_point_contest_winners.json");
const LEAGUE_AVERAGES_PATH = path.join(__dirname, "data", "historical_league_averages.json");

const PLAYER_SELECT = {
  id: true,
  name: true,
  brefId: true,
  nbaStatsId: true,
  accolades: true,
  awardsRaw: true,
  classicPointsByTeamEra: true,
  payload: true,
};

function parseArgs(argv) {
  const args = {};

  for (const arg of argv.slice(2)) {
    const [rawKey, ...rawValueParts] = arg.replace(/^--/, "").split("=");
    const key = rawKey.trim();
    const value = rawValueParts.length ? rawValueParts.join("=").trim() : true;

    if (key) {
      args[key] = value;
    }
  }

  return args;
}

function flagEnabled(value) {
  return value === true || ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function jsonObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function jsonArray(value) {
  return Array.isArray(value) ? value : [];
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

async function writeJsonAtomically(filePath, data) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );

  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, filePath);
}

function retroRowsByPlayer(records = RETRO_FINALS_MVPS) {
  const rowsByPlayer = new Map();

  for (const record of records) {
    if (!rowsByPlayer.has(record.player)) {
      rowsByPlayer.set(record.player, []);
    }

    rowsByPlayer.get(record.player).push(record);
  }

  return rowsByPlayer;
}

function awardRowKey(row) {
  return [
    row?.season || "",
    row?.team || "",
    row?.description || "",
    row?.all_nba_team_number || "",
  ].join("|");
}

function uniqueAwardRows(rows) {
  const seen = new Set();
  const unique = [];

  for (const row of rows) {
    const key = awardRowKey(row);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(row);
  }

  return unique;
}

function withCanonicalRetroAwardRows(existingRows, retroRecords) {
  return uniqueAwardRows([
    ...jsonArray(existingRows).filter((row) => !isRetroFinalsMvpAwardRow(row)),
    ...retroRecords.map(canonicalRetroFinalsMvpAwardRow).filter(Boolean),
  ]);
}

function removeRetroAwardCounts(awardCounts) {
  const nextAwardCounts = {};

  for (const [description, count] of Object.entries(jsonObject(awardCounts))) {
    if (!isRetroFinalsMvpAwardRow({ description })) {
      nextAwardCounts[description] = count;
    }
  }

  return nextAwardCounts;
}

function withCanonicalRetroAccolade(accolades, count) {
  const nextAccolades = {
    ...jsonObject(accolades),
    [RETRO_FINALS_MVP_FIELD]: count,
  };
  const awardCounts = removeRetroAwardCounts(nextAccolades.award_counts);

  if (count > 0) {
    awardCounts[RETRO_FINALS_MVP_DESCRIPTION] = count;
  }

  nextAccolades.award_counts = awardCounts;

  return nextAccolades;
}

function retroBlockKey(record) {
  const team = normalizeTeamCodeForSeason(record.team, record.season);
  const era = seasonEra(record.season);

  return team && era ? `${team}:${era}` : null;
}

function classicBlockKey(block) {
  const team = String(block?.team || "").trim().toUpperCase();
  const era = block?.era;

  return team && era ? `${team}:${era}` : null;
}

function groupRetroRecordsByBlock(records) {
  const recordsByBlockKey = new Map();
  const recordsWithoutBlockKey = [];

  for (const record of records) {
    const key = retroBlockKey(record);

    if (!key) {
      recordsWithoutBlockKey.push(record);
      continue;
    }

    if (!recordsByBlockKey.has(key)) {
      recordsByBlockKey.set(key, []);
    }

    recordsByBlockKey.get(key).push(record);
  }

  return { recordsByBlockKey, recordsWithoutBlockKey };
}

function withCanonicalClassicBlocks(existingBlocks, retroRecords) {
  const blocks = jsonArray(existingBlocks);
  const { recordsByBlockKey, recordsWithoutBlockKey } = groupRetroRecordsByBlock(retroRecords);
  const matchedBlockKeys = new Set();
  const updatedBlocks = blocks.map((block) => {
    const key = classicBlockKey(block);
    const blockRetroRecords = key ? recordsByBlockKey.get(key) || [] : [];

    if (blockRetroRecords.length) {
      matchedBlockKeys.add(key);
    }

    return {
      ...block,
      accolades: withCanonicalRetroAccolade(block.accolades, blockRetroRecords.length),
      award_rows: withCanonicalRetroAwardRows(block.award_rows, blockRetroRecords),
    };
  });
  const unmatchedRecords = [
    ...recordsWithoutBlockKey,
    ...Array.from(recordsByBlockKey.entries())
      .filter(([key]) => !matchedBlockKeys.has(key))
      .flatMap(([, records]) => records),
  ];

  return { classicPointsByTeamEra: updatedBlocks, unmatchedRecords };
}

async function findPlayerRow(prisma, playerName) {
  const matcher = PLAYER_MATCHERS[playerName] || {};

  for (const id of matcher.ids || []) {
    const row = await prisma.player.findUnique({ where: { id }, select: PLAYER_SELECT });

    if (row) {
      return row;
    }
  }

  if (matcher.brefId) {
    const row = await prisma.player.findFirst({
      where: { brefId: matcher.brefId },
      select: PLAYER_SELECT,
    });

    if (row) {
      return row;
    }
  }

  if (matcher.nbaStatsId) {
    const row = await prisma.player.findFirst({
      where: { nbaStatsId: matcher.nbaStatsId },
      select: PLAYER_SELECT,
    });

    if (row) {
      return row;
    }
  }

  const nameMatches = await prisma.player.findMany({
    where: { name: playerName },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: PLAYER_SELECT,
  });

  if (nameMatches.length > 1) {
    console.warn(`Multiple exact-name matches for ${playerName}; using ${nameMatches[0].id}.`);
  }

  return nameMatches[0] || null;
}

function updatePayloadForRetroFinalsMvps(row, retroRecords) {
  const payload = jsonObject(row.payload);
  const accolades = withCanonicalRetroAccolade(payload.accolades || row.accolades, retroRecords.length);
  const awardsRaw = withCanonicalRetroAwardRows(payload.awards_raw || row.awardsRaw, retroRecords);
  const { classicPointsByTeamEra, unmatchedRecords } = withCanonicalClassicBlocks(
    payload.classic_points_by_team_era || row.classicPointsByTeamEra,
    retroRecords,
  );
  const legacyPoints = calculateLegacyPoints(accolades);

  return {
    data: {
      accolades,
      awardsRaw,
      classicPointsByTeamEra,
      legacyPoints,
      payload: {
        ...payload,
        accolades,
        awards_raw: awardsRaw,
        classic_points_by_team_era: classicPointsByTeamEra,
        legacy_points: legacyPoints,
      },
    },
    unmatchedRecords,
  };
}

async function syncRetroFinalsMvpsToDatabase({ dryRun, rowsByPlayer }) {
  const prisma = getPrismaClient({ required: true });
  let updated = 0;
  const skipped = [];

  for (const [playerName, retroRecords] of rowsByPlayer) {
    const row = await findPlayerRow(prisma, playerName);

    if (!row) {
      skipped.push(playerName);
      console.warn(`[DB] Skipped ${playerName}: player not found.`);
      continue;
    }

    const { data, unmatchedRecords } = updatePayloadForRetroFinalsMvps(row, retroRecords);

    if (unmatchedRecords.length) {
      console.warn(
        `[DB] No matching team-era block for ${row.name}: ${unmatchedRecords
          .map((record) => `${record.season} ${record.team}`)
          .join(", ")}.`,
      );
    }

    if (!dryRun) {
      await prisma.player.update({
        where: { id: row.id },
        data,
      });
    }

    updated += 1;
    console.log(`[DB] ${dryRun ? "Would seed" : "Seeded"} ${row.name}: ${retroRecords.length} Retro FMVP${retroRecords.length === 1 ? "" : "s"}.`);
  }

  console.log(
    dryRun
      ? `[DB] Seeded Retro FMVPs: ${updated} players matched, ${skipped.length} skipped. Dry run only.`
      : `[DB] Seeded Retro FMVPs: ${updated} players updated, ${skipped.length} skipped.`,
  );
}

async function main() {
  const args = parseArgs(process.argv);
  const dryRun = flagEnabled(args.dryRun || args["dry-run"]);
  const verifyOnly = flagEnabled(args.verifyOnly || args["verify-only"]);
  const syncDb = flagEnabled(args.db || args.syncDb || args["sync-db"]);
  const playersPath = path.resolve(__dirname, args.players || args.file || args.input || DEFAULT_PLAYERS_PATH);
  const outputPath = path.resolve(__dirname, args.output || playersPath);
  const totals = validateRetroFinalsMvpSource();
  const rowsByPlayer = retroRowsByPlayer();

  console.log(`Retro FMVP source validation passed: ${RETRO_FINALS_MVPS.length} awards across ${totals.size} players.`);

  if (verifyOnly) {
    for (const [player, count] of totals) {
      console.log(`${player}: ${count}`);
    }
    return;
  }

  const [players, brefPositions, brefPerGameCache, statTitleCache, threePointContestCache, leagueAverages] = await Promise.all([
    fs.readFile(playersPath, "utf8").then(JSON.parse),
    readJsonIfExists(BREF_POSITIONS_PATH),
    readJsonIfExists(BREF_PER_GAME_CACHE_PATH),
    readJsonIfExists(STAT_TITLE_CACHE_PATH),
    readJsonIfExists(THREE_POINT_CONTEST_CACHE_PATH),
    readJsonIfExists(LEAGUE_AVERAGES_PATH),
  ]);

  if (!Array.isArray(players)) {
    throw new Error(`${playersPath} must contain a player array.`);
  }

  const outputPlayers = applyLegacyScoringPipeline(players, {
    brefPositions,
    brefPerGameCache,
    leagueAverages,
    statTitleCache,
    threePointContestCache,
  });

  const matchedPlayers = outputPlayers.filter((player) => Number(player?.accolades?.[RETRO_FINALS_MVP_FIELD] || 0) > 0);
  const matchedNames = new Set(matchedPlayers.map((player) => player.name));
  const skippedNames = Array.from(totals.keys()).filter((name) => !matchedNames.has(name));
  const totalAwards = matchedPlayers.reduce(
    (sum, player) => sum + Number(player?.accolades?.[RETRO_FINALS_MVP_FIELD] || 0),
    0,
  );

  for (const player of matchedPlayers.sort((a, b) => Number(b.accolades[RETRO_FINALS_MVP_FIELD]) - Number(a.accolades[RETRO_FINALS_MVP_FIELD]) || a.name.localeCompare(b.name))) {
    const count = Number(player.accolades[RETRO_FINALS_MVP_FIELD]);
    console.log(
      `${dryRun ? "Would seed" : "Seeded"} ${player.name}: ${count} Retro FMVP${count === 1 ? "" : "s"} (official FMVPs: ${player.accolades.finals_mvp_count || 0}, legacy_points: ${player.legacy_points}).`,
    );
  }

  for (const skippedName of skippedNames) {
    console.warn(`Skipped ${skippedName}: player not present in ${path.basename(playersPath)} (defunct/non-continuity franchise).`);
  }

  if (dryRun) {
    console.log(
      `Dry run enabled; would write ${outputPlayers.length} players (${matchedPlayers.length} players / ${totalAwards} Retro FMVPs, ${skippedNames.length} skipped) to ${outputPath}.`,
    );
  } else {
    await writeJsonAtomically(outputPath, outputPlayers);
    console.log(
      `Wrote ${outputPlayers.length} players (${matchedPlayers.length} players / ${totalAwards} Retro FMVPs, ${skippedNames.length} skipped) to ${outputPath}.`,
    );
  }

  if (syncDb) {
    await syncRetroFinalsMvpsToDatabase({ dryRun, rowsByPlayer });
  }
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(error?.stack || error?.message || String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await disconnectPrisma();
    });
}

module.exports = {
  EXPECTED_RETRO_FINALS_MVP_TOTALS,
  RETRO_FINALS_MVP_DESCRIPTION,
  RETRO_FINALS_MVP_FIELD,
  RETRO_FINALS_MVPS,
  calculateRetroFinalsMvpTotals,
  updatePayloadForRetroFinalsMvps,
  validateRetroFinalsMvpSource,
};
