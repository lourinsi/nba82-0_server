const fs = require("fs/promises");
const path = require("path");
const {
  DEFAULT_AWARD_SHARES_CACHE_PATH,
  buildAwardSharesLookup,
  readAwardSharesCacheIfExists,
} = require("./awardShares");
const {
  buildEstimatedDpoyAuditReport,
  loadEstimatedAwardsSource,
  validateEstimatedAwardsSource,
} = require("./estimatedAwards");
const { applyLegacyScoringPipeline } = require("./seed-legacy-points");

const DEFAULT_PLAYERS_PATH = path.join(__dirname, "data", "players_accolades_bref.json");
const AUDIT_OUTPUT_PATH = path.join(__dirname, "data", "estimated_dpoy_pre_1983_audit.json");
const BREF_POSITIONS_PATH = path.join(__dirname, "data", "bref_positions.json");
const BREF_PER_GAME_CACHE_PATH = path.join(__dirname, "data", "bref_per_game_stats_cache.json");
const STAT_TITLE_CACHE_PATH = path.join(__dirname, "data", "stat_title_winners.json");
const THREE_POINT_CONTEST_CACHE_PATH = path.join(__dirname, "data", "three_point_contest_winners.json");
const LEAGUE_AVERAGES_PATH = path.join(__dirname, "data", "historical_league_averages.json");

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

function topPlayersForField(players, field, limit = 15, digits = 3) {
  return [...players]
    .filter((player) => Number(player?.accolades?.[field] || 0) > 0)
    .sort(
      (a, b) =>
        Number(b.accolades[field] || 0) - Number(a.accolades[field] || 0) ||
        Number(b.legacy_points || 0) - Number(a.legacy_points || 0) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, limit)
    .map((player, index) => ({
      rank: index + 1,
      player: player.name,
      bref_id: player.bref_id,
      value:
        digits === 0
          ? Math.round(Number(player.accolades[field]))
          : Number(Number(player.accolades[field]).toFixed(digits)),
    }));
}

async function main() {
  console.time("seed:award-shares total");
  const args = parseArgs(process.argv);
  const dryRun = flagEnabled(args.dryRun || args["dry-run"]);
  const playersPath = path.resolve(__dirname, args.players || args.file || args.input || DEFAULT_PLAYERS_PATH);
  const outputPath = path.resolve(__dirname, args.output || playersPath);
  const auditPath = path.resolve(__dirname, args.auditOutput || AUDIT_OUTPUT_PATH);

  const estimatedSource = loadEstimatedAwardsSource();
  const validation = validateEstimatedAwardsSource(estimatedSource);
  console.log(
    `Validated estimated awards source: ${validation.dpoySeasonCount} pre-1983 DPOY seasons, ${validation.mvpSeasonCount} pre-1956 MVP seasons.`,
  );

  const awardSharesCache = readAwardSharesCacheIfExists(DEFAULT_AWARD_SHARES_CACHE_PATH);
  if (!awardSharesCache) {
    throw new Error(
      `Missing ${DEFAULT_AWARD_SHARES_CACHE_PATH}. Run 'node scrape-bref-award-shares.js' first.`,
    );
  }
  const scrapedSeasonCount = Object.keys(awardSharesCache.seasons || {}).length;
  console.log(`Loaded scraped B-Ref award shares cache (${scrapedSeasonCount} seasons).`);

  const [players, brefPositions, brefPerGameCache, statTitleCache, threePointContestCache, leagueAverages] =
    await Promise.all([
      fs.readFile(playersPath, "utf8").then(JSON.parse),
      readJsonIfExists(BREF_POSITIONS_PATH),
      readJsonIfExists(BREF_PER_GAME_CACHE_PATH),
      readJsonIfExists(STAT_TITLE_CACHE_PATH),
      readJsonIfExists(THREE_POINT_CONTEST_CACHE_PATH),
      readJsonIfExists(LEAGUE_AVERAGES_PATH),
    ]);

  const beforeLegacyById = new Map(players.map((p) => [p.id, Number(p.legacy_points || 0)]));
  const awardSharesLookup = buildAwardSharesLookup(awardSharesCache, estimatedSource);

  const outputPlayers = applyLegacyScoringPipeline(players, {
    awardSharesLookup,
    brefPositions,
    brefPerGameCache,
    leagueAverages,
    statTitleCache,
    threePointContestCache,
  });

  const changedLegacyPlayers = outputPlayers.filter(
    (p) => beforeLegacyById.get(p.id) !== Number(p.legacy_points || 0),
  );

  const auditReport = {
    ...buildEstimatedDpoyAuditReport(outputPlayers, estimatedSource),
    leaderboards_top_15: {
      mvp_shares: topPlayersForField(outputPlayers, "mvp_shares", 15, 3),
      aba_mvp_shares: topPlayersForField(outputPlayers, "aba_mvp_shares", 15, 3),
      dpoy_shares: topPlayersForField(outputPlayers, "dpoy_shares", 15, 3),
      estimated_dpoy_count: topPlayersForField(outputPlayers, "estimated_dpoy_count", 15, 0),
      estimated_dpoy_shares: topPlayersForField(outputPlayers, "estimated_dpoy_shares", 15, 3),
      estimated_mvp_count: topPlayersForField(outputPlayers, "estimated_mvp_count", 15, 0),
      estimated_mvp_shares: topPlayersForField(outputPlayers, "estimated_mvp_shares", 15, 3),
    },
  };

  if (dryRun) {
    console.log(`Dry run enabled; would write ${outputPlayers.length} players to ${outputPath} and audit JSON to ${auditPath}.`);
  } else {
    await writeJsonAtomically(auditPath, auditReport);
    await writeJsonAtomically(outputPath, outputPlayers);
    console.log(`Wrote audit report to ${auditPath}.`);
    console.log(`Wrote ${outputPlayers.length} players to ${outputPath}.`);
  }

  console.log(`Players whose legacy_points changed from new 0-weight fields: ${changedLegacyPlayers.length}`);

  for (const [field, rows] of Object.entries(auditReport.leaderboards_top_15)) {
    console.log(`\n=== Top 15: ${field} ===`);
    for (const row of rows) {
      console.log(`  ${String(row.rank).padStart(2, " ")}. ${row.player.padEnd(24, " ")} ${row.value}`);
    }
  }

  console.timeEnd("seed:award-shares total");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  });
}
