const axios = require("axios");
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");

const HTML_CACHE_DIR = path.join(__dirname, "data", "bref_awards_html_cache");
const OUTPUT_CACHE_PATH = path.join(__dirname, "data", "bref_award_shares_cache.json");
const PLAYERS_PATH = path.join(__dirname, "data", "players_accolades_bref.json");
const BREF_AWARDS_URL_TEMPLATE = "https://www.basketball-reference.com/awards/awards_{year}.html";

const FIRST_MVP_END_YEAR = 1956;
const FIRST_ABA_END_YEAR = 1968;
const LAST_ABA_END_YEAR = 1976;
const FIRST_DPOY_END_YEAR = 1983;

const BREF_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Connection: "keep-alive",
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

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const numeric = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(numeric) ? numeric : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultEndYear() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  // Awards for season ending in YYYY are finalized around May/June of YYYY.
  return month >= 6 ? year : year - 1;
}

function seasonLabelFromEndYear(endYear) {
  return `${endYear - 1}-${String(endYear).slice(-2)}`;
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&#x([\da-f]+);/gi, (_match, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function stripTags(html) {
  return decodeHtml(String(html || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function htmlAttribute(attrs, name) {
  const pattern = new RegExp(`\\b${name}=["']([^"']+)["']`, "i");
  return attrs.match(pattern)?.[1] || null;
}

function uncommentBrefHtml(html) {
  return String(html || "").replace(/<!--([\s\S]*?)-->/g, (full, inner) => {
    if (/<table\b|<div\b[^>]*table_container/i.test(inner)) {
      return inner;
    }
    return full;
  });
}

function extractTableHtmlByIds(uncommentedHtml, candidateIds) {
  for (const tableId of candidateIds) {
    const pattern = new RegExp(`<table\\b[^>]*\\bid=["']${tableId}["'][\\s\\S]*?<\\/table>`, "i");
    const match = uncommentedHtml.match(pattern);
    if (match?.[0]) {
      return { tableId, tableHtml: match[0] };
    }
  }

  return null;
}

function brefPlayerIdFromCell(rowAttrsHtml, playerCellHtml) {
  const csvAttr = htmlAttribute(rowAttrsHtml, "data-append-csv");
  if (csvAttr) {
    return csvAttr.trim();
  }

  const hrefMatch = String(playerCellHtml || "").match(/href=["']\/players\/[a-z]\/([^"'.]+)\.html["']/i);
  return hrefMatch?.[1] || null;
}

function parseAwardVotingTable(tableHtml, { season, endYear, awardKey, sourceLeague }) {
  const rows = [];
  const rowPattern = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;

  for (const rowMatch of tableHtml.matchAll(rowPattern)) {
    const rowClass = htmlAttribute(rowMatch[1], "class") || "";
    if (/\bthead\b|\bover_header\b/i.test(rowClass)) {
      continue;
    }

    const cells = {};
    const cellPattern = /<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi;

    for (const cellMatch of rowMatch[2].matchAll(cellPattern)) {
      const dataStat = htmlAttribute(cellMatch[2], "data-stat");
      if (!dataStat) {
        continue;
      }

      cells[dataStat] = {
        attrs: cellMatch[2],
        html: cellMatch[3],
        text: stripTags(cellMatch[3]),
      };
    }

    const playerCell = cells.player || cells.name_display;
    if (!playerCell?.text || /^player$/i.test(playerCell.text)) {
      continue;
    }

    const playerName = playerCell.text.replace(/\*/g, "").trim();
    const brefId = brefPlayerIdFromCell(playerCell.attrs, playerCell.html);
    const rawTeam = (cells.team_id?.text || cells.team_name_abbr?.text || "").trim().toUpperCase();
    const rankText = (cells.rank?.text || "").trim();
    const votesFirst = numberOrNull(cells.votes_first?.text);
    const ptsWon = numberOrNull(cells.points_won?.text);
    const ptsMax = numberOrNull(cells.points_max?.text);
    const brefAwardShare = numberOrNull(cells.award_share?.text);

    let share = null;
    if (ptsWon !== null && ptsMax !== null && ptsMax > 0) {
      share = Number((ptsWon / ptsMax).toFixed(4));
    } else if (brefAwardShare !== null) {
      share = Number(brefAwardShare.toFixed(4));
    }

    if (share === null || share <= 0) {
      continue;
    }

    rows.push({
      season,
      year: endYear,
      award: awardKey,
      source_league: sourceLeague,
      rank: rankText || null,
      player: playerName,
      bref_id: brefId,
      team: rawTeam || null,
      votes_first: votesFirst,
      pts_won: ptsWon,
      pts_max: ptsMax,
      share,
      bref_award_share: brefAwardShare,
    });
  }

  return rows;
}

function parseAwardsPageHtml(html, endYear) {
  const season = seasonLabelFromEndYear(endYear);
  const uncommented = uncommentBrefHtml(html);

  const mvpTable = extractTableHtmlByIds(uncommented, ["mvp", "nba_mvp"]);
  const abaMvpTable =
    endYear >= FIRST_ABA_END_YEAR && endYear <= LAST_ABA_END_YEAR
      ? extractTableHtmlByIds(uncommented, ["aba_mvp"])
      : null;
  const dpoyTable =
    endYear >= FIRST_DPOY_END_YEAR
      ? extractTableHtmlByIds(uncommented, ["dpoy", "nba_dpoy"])
      : null;

  return {
    season,
    year: endYear,
    mvp: mvpTable
      ? parseAwardVotingTable(mvpTable.tableHtml, {
          season,
          endYear,
          awardKey: "mvp_shares",
          sourceLeague: "NBA",
        })
      : [],
    aba_mvp: abaMvpTable
      ? parseAwardVotingTable(abaMvpTable.tableHtml, {
          season,
          endYear,
          awardKey: "aba_mvp_shares",
          sourceLeague: "ABA",
        })
      : [],
    dpoy: dpoyTable
      ? parseAwardVotingTable(dpoyTable.tableHtml, {
          season,
          endYear,
          awardKey: "dpoy_shares",
          sourceLeague: "NBA",
        })
      : [],
  };
}

async function fetchWithRetry({ url, year, retries, delayMs, timeoutMs }) {
  let attempt = 0;

  while (attempt <= retries) {
    try {
      const response = await axios.get(url, {
        headers: BREF_HEADERS,
        timeout: timeoutMs,
        responseType: "text",
      });
      return String(response.data || "");
    } catch (error) {
      const status = error?.response?.status || null;
      if (status === 404) {
        return null;
      }

      attempt += 1;
      const retryable = !status || [403, 429, 500, 502, 503, 504].includes(status);
      if (!retryable || attempt > retries) {
        throw error;
      }

      const backoffMs = Math.max(delayMs, 5000) * Math.pow(2, attempt - 1);
      console.warn(
        `[${year}] Fetch failed (${status || error.code || error.message}); retrying in ${Math.ceil(backoffMs / 1000)}s (attempt ${attempt}/${retries})...`,
      );
      await sleep(backoffMs);
    }
  }

  throw new Error(`[${year}] Exhausted retries for ${url}`);
}

async function writeJsonAtomically(filePath, data) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, filePath);
}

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

function buildPlayerMatcher(players) {
  const byBrefId = new Map();
  const byNormalizedName = new Map();
  const byNoSuffixName = new Map();

  for (const player of players) {
    const brefId = player.bref_id || (typeof player.id === "string" && player.id.startsWith("bref:") ? player.id.slice(5) : null);
    if (brefId) {
      byBrefId.set(String(brefId), player);
    }

    const norm = normalizeName(player.name);
    if (norm) {
      if (!byNormalizedName.has(norm)) {
        byNormalizedName.set(norm, []);
      }
      byNormalizedName.get(norm).push(player);

      const noSuffix = nameWithoutSuffix(norm);
      if (noSuffix) {
        if (!byNoSuffixName.has(noSuffix)) {
          byNoSuffixName.set(noSuffix, []);
        }
        byNoSuffixName.get(noSuffix).push(player);
      }
    }
  }

  return function matchVoteRow(voteRow) {
    if (voteRow.bref_id && byBrefId.has(voteRow.bref_id)) {
      return { player: byBrefId.get(voteRow.bref_id), method: "bref_id" };
    }

    const norm = normalizeName(voteRow.player);
    const candidates = byNormalizedName.get(norm) || byNoSuffixName.get(nameWithoutSuffix(norm)) || [];

    if (candidates.length === 1) {
      return { player: candidates[0], method: "name" };
    }

    if (candidates.length > 1) {
      const seasonMatch = candidates.find((candidate) =>
        (candidate.career_seasons || []).some((cs) => String(cs.season) === String(voteRow.season)),
      );
      if (seasonMatch) {
        return { player: seasonMatch, method: "name+season" };
      }
    }

    return { player: null, method: "unmatched" };
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const startYear = positiveInteger(args.startYear || args["start-year"], FIRST_MVP_END_YEAR);
  const endYear = positiveInteger(args.endYear || args["end-year"], defaultEndYear());
  const delayMs = Math.max(3600, positiveInteger(args.delayMs || args["delay-ms"], 4000));
  const retries = positiveInteger(args.retries, 3);
  const timeoutMs = positiveInteger(args.timeoutMs, 30000);
  const refresh = flagEnabled(args.refresh);
  const cacheOnly = flagEnabled(args.cacheOnly || args["cache-only"]);

  await fs.mkdir(HTML_CACHE_DIR, { recursive: true });

  let existingCache = null;
  if (fsSync.existsSync(OUTPUT_CACHE_PATH)) {
    try {
      existingCache = JSON.parse(await fs.readFile(OUTPUT_CACHE_PATH, "utf8"));
    } catch {
      existingCache = null;
    }
  }

  const seasonsData = { ...(existingCache?.seasons || {}) };
  let fetchedCount = 0;
  let cachedHtmlCount = 0;
  let unavailableCount = 0;
  let lastFetchAt = 0;

  for (let year = startYear; year <= endYear; year += 1) {
    const season = seasonLabelFromEndYear(year);
    const htmlCacheFile = path.join(HTML_CACHE_DIR, `awards_${year}.html`);
    let html = null;

    if (!refresh && fsSync.existsSync(htmlCacheFile)) {
      html = await fs.readFile(htmlCacheFile, "utf8");
      cachedHtmlCount += 1;
    } else if (!cacheOnly) {
      if (lastFetchAt > 0) {
        const elapsed = Date.now() - lastFetchAt;
        if (elapsed < delayMs) {
          await sleep(delayMs - elapsed);
        }
      }

      const url = BREF_AWARDS_URL_TEMPLATE.replace("{year}", String(year));
      html = await fetchWithRetry({ url, year, retries, delayMs, timeoutMs });
      lastFetchAt = Date.now();

      if (html === null) {
        unavailableCount += 1;
        console.warn(`[${year}] ${season}: 404 not found on Basketball-Reference; skipping.`);
        continue;
      }

      await fs.writeFile(htmlCacheFile, html, "utf8");
      fetchedCount += 1;
    } else {
      continue;
    }

    const parsed = parseAwardsPageHtml(html, year);
    seasonsData[season] = {
      year,
      season,
      source: BREF_AWARDS_URL_TEMPLATE.replace("{year}", String(year)),
      mvp: parsed.mvp,
      aba_mvp: parsed.aba_mvp,
      dpoy: parsed.dpoy,
    };

    if (fetchedCount > 0 && fetchedCount % 5 === 0) {
      await writeJsonAtomically(OUTPUT_CACHE_PATH, {
        updated_at: new Date().toISOString(),
        start_year: startYear,
        end_year: endYear,
        seasons: seasonsData,
      });
    }

    console.log(
      `[${year}] ${season}: MVP=${parsed.mvp.length}${parsed.aba_mvp.length ? `, ABA_MVP=${parsed.aba_mvp.length}` : ""}${year >= FIRST_DPOY_END_YEAR ? `, DPOY=${parsed.dpoy.length}` : ""}`,
    );
  }

  const orderedSeasons = Object.fromEntries(
    Object.entries(seasonsData).sort(([, a], [, b]) => (a.year || 0) - (b.year || 0)),
  );

  const outputPayload = {
    updated_at: new Date().toISOString(),
    start_year: startYear,
    end_year: endYear,
    seasons: orderedSeasons,
  };

  await writeJsonAtomically(OUTPUT_CACHE_PATH, outputPayload);

  // Audit player matching against players_accolades_bref.json
  let unmatchedRows = [];
  let totalVoteRows = 0;
  let matchedByBrefId = 0;
  let matchedByName = 0;

  if (fsSync.existsSync(PLAYERS_PATH)) {
    const players = JSON.parse(await fs.readFile(PLAYERS_PATH, "utf8"));
    const matchVoteRow = buildPlayerMatcher(players);

    for (const seasonEntry of Object.values(orderedSeasons)) {
      for (const bucket of ["mvp", "aba_mvp", "dpoy"]) {
        for (const row of seasonEntry[bucket] || []) {
          totalVoteRows += 1;
          const match = matchVoteRow(row);
          if (!match.player) {
            unmatchedRows.push(row);
          } else if (match.method === "bref_id") {
            matchedByBrefId += 1;
          } else {
            matchedByName += 1;
          }
        }
      }
    }
  }

  console.log(
    `Completed B-Ref award shares scrape: ${Object.keys(orderedSeasons).length} seasons (${fetchedCount} fetched, ${cachedHtmlCount} from HTML cache, ${unavailableCount} unavailable).`,
  );
  console.log(
    `Vote rows matched: ${matchedByBrefId + matchedByName}/${totalVoteRows} (by bref_id: ${matchedByBrefId}, by name: ${matchedByName}, unmatched: ${unmatchedRows.length}).`,
  );

  if (unmatchedRows.length) {
    console.warn("Unmatched vote rows:");
    for (const row of unmatchedRows) {
      console.warn(`  ${row.season} [${row.award}] ${row.player} (${row.bref_id || "no-bref-id"}, ${row.team}): share=${row.share}`);
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  OUTPUT_CACHE_PATH,
  parseAwardVotingTable,
  parseAwardsPageHtml,
  seasonLabelFromEndYear,
  uncommentBrefHtml,
};
