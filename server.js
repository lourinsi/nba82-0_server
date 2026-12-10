const express = require("express");
const cors = require("cors");
const path = require("path");
const { multiplayerRateLimit } = require("./multiplayerRateLimit");
const { observeDuration, observeMultiplayerEvent } = require("./multiplayerObservability");
const { ACCOLADE_WEIGHTS, BASE_ACCOLADE_WEIGHTS, LEGACY_ENGINE_FACTORS } = require("./legacyPoints");
const {
  resolveTsWeights,
  STINT_SCALING_FACTOR,
  WEIGHTS: CLASSIC_STAT_WEIGHTS,
} = require("./eraRelativeClassicPoints");
const {
  createMultiplayerLobby,
  getMultiplayerLobby,
  joinMultiplayerLobby,
  leaveMultiplayerLobby,
} = require("./multiplayerLobbyRepository");
const {
  getMultiplayerGameState,
  getMultiplayerResults,
  startMultiplayerGame,
  submitMultiplayerBid,
} = require("./multiplayerGameRepository");
require("dotenv").config({ quiet: true });
const { playerCacheStatus, readJson, readPlayers } = require("./playerRepository");

const app = express();
app.set("trust proxy", process.env.NODE_ENV === "production" ? 1 : false);
const PORT = Number(process.env.PORT || 4000);
const LEAGUE_AVERAGES_PATH = path.join(__dirname, "data", "historical_league_averages.json");
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const PLAYER_RESPONSE_CACHE_CONTROL = IS_PRODUCTION
  ? "public, max-age=600, stale-while-revalidate=86400"
  : "no-store";
const CONFIG_RESPONSE_CACHE_CONTROL = IS_PRODUCTION
  ? "public, max-age=600, stale-while-revalidate=3600"
  : "no-store";
const DEFAULT_FRONTEND_ORIGINS = [
  "https://nba82-0.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
const LOCAL_DEV_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function normalizeOrigin(origin) {
  const trimmedOrigin = String(origin || "").trim();

  if (!trimmedOrigin) {
    return "";
  }

  try {
    return new URL(trimmedOrigin).origin;
  } catch {
    return trimmedOrigin.replace(/\/+$/, "");
  }
}

const configuredFrontendOrigins = (process.env.FRONTEND_ORIGIN || "")
  .split(",")
  .map(normalizeOrigin)
  .filter(Boolean);
const allowedOrigins = Array.from(
  new Set([...DEFAULT_FRONTEND_ORIGINS.map(normalizeOrigin), ...configuredFrontendOrigins]),
);
const allowedOriginSet = new Set(allowedOrigins);

function isLocalDevOrigin(origin) {
  if (process.env.NODE_ENV === "production") {
    return false;
  }

  try {
    const parsedOrigin = new URL(origin);
    return (
      (parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:") &&
      LOCAL_DEV_HOSTNAMES.has(parsedOrigin.hostname)
    );
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin) {
  return allowedOriginSet.has(normalizeOrigin(origin)) || isLocalDevOrigin(origin);
}

function corsDeniedError(origin) {
  const error = new Error(`Origin ${origin} is not allowed by CORS.`);
  error.statusCode = 403;
  error.code = "CORS_ORIGIN_DENIED";

  return error;
}

function setCorsHeaderForAllowedOrigin(req, res) {
  const origin = req.get("Origin");

  if (!origin || !isAllowedOrigin(origin) || res.get("Access-Control-Allow-Origin")) {
    return;
  }

  res.set("Access-Control-Allow-Origin", normalizeOrigin(origin));
  res.vary("Origin");
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || isAllowedOrigin(origin)) {
        callback(null, true);
        return;
      }

      callback(corsDeniedError(origin));
    },
  }),
);
app.use(express.json());

async function readStatsEngineConfig() {
  const leagueAverages = await readJson(LEAGUE_AVERAGES_PATH);
  const tsWeights = resolveTsWeights(CLASSIC_STAT_WEIGHTS);

  return {
    leagueAverages,
    scalingFactor: STINT_SCALING_FACTOR,
    statWeights: {
      asts: CLASSIC_STAT_WEIGHTS.apg,
      pts: CLASSIC_STAT_WEIGHTS.ppg,
      rebs: CLASSIC_STAT_WEIGHTS.rpg,
      stocks: CLASSIC_STAT_WEIGHTS.spg,
      tsImpact: CLASSIC_STAT_WEIGHTS.ts_impact,
      tsPeerWeight: tsWeights.peer,
      tsSkillWeight: tsWeights.skill,
      wsImpact: CLASSIC_STAT_WEIGHTS.ws_impact,
    },
    ws48Baseline: 0.1,
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "nba_82-0_server" });
});

app.get("/api/player-cache", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(playerCacheStatus());
});

app.get("/api/players", async (_req, res, next) => {
  const startedAt = Date.now();
  try {
    const players = await readPlayers();
    const durationMs = Date.now() - startedAt;
    console.log(`/api/players served ${players.length} players in ${durationMs}ms`);
    res.set("Cache-Control", PLAYER_RESPONSE_CACHE_CONTROL);
    res.json(players);
  } catch (error) {
    next(error);
  }
});

app.get("/api/legacy-engine-config", (_req, res) => {
  res.set("Cache-Control", CONFIG_RESPONSE_CACHE_CONTROL);
  res.json({
    accoladeWeights: ACCOLADE_WEIGHTS,
    baseAccoladeWeights: BASE_ACCOLADE_WEIGHTS,
    legacyEngineFactors: LEGACY_ENGINE_FACTORS,
  });
});

app.get("/api/stats-engine-config", async (_req, res, next) => {
  try {
    res.set("Cache-Control", CONFIG_RESPONSE_CACHE_CONTROL);
    res.json(await readStatsEngineConfig());
  } catch (error) {
    next(error);
  }
});

app.post("/api/mystery-draft/multiplayer/lobbies", multiplayerRateLimit("createLobby"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.status(201).json(await createMultiplayerLobby(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/mystery-draft/multiplayer/lobbies/join", multiplayerRateLimit("joinLobby"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await joinMultiplayerLobby(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/mystery-draft/multiplayer/lobbies/:codeOrId", multiplayerRateLimit("waitingState"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const lobby = await getMultiplayerLobby(req.params.codeOrId);
    const knownStateVersion = Number(req.get("X-Known-State-Version"));

    if (Number.isSafeInteger(knownStateVersion) && knownStateVersion === lobby.lobby.stateVersion) {
      res.set("X-State-Version", String(lobby.lobby.stateVersion));
      res.status(204).end();
      return;
    }

    res.set("X-State-Version", String(lobby.lobby.stateVersion));
    res.json(lobby);
  } catch (error) {
    next(error);
  }
});

app.post("/api/mystery-draft/multiplayer/lobbies/:lobbyId/leave", multiplayerRateLimit("leaveLobby"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await leaveMultiplayerLobby({
      lobbyId: req.params.lobbyId,
      participantId: req.body?.participantId,
      participantToken: req.body?.participantToken,
    }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/mystery-draft/multiplayer/lobbies/:lobbyId/start", multiplayerRateLimit("startGame"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await startMultiplayerGame({
      lobbyId: req.params.lobbyId,
      participantId: req.body?.participantId,
      participantToken: req.body?.participantToken,
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/mystery-draft/multiplayer/games/:codeOrId/state", multiplayerRateLimit("gameState"), async (req, res, next) => {
  const startedAt = Date.now();
  try {
    res.set("Cache-Control", "no-store");
    const state = await getMultiplayerGameState(req.params.codeOrId, {
      knownStateVersion: req.get("X-Known-State-Version"),
      participantId: req.query?.participantId,
      participantToken: req.get("X-Multiplayer-Participant-Token"),
    });

    observeDuration("game_state_response", Date.now() - startedAt);
    res.set("X-State-Version", String(state.stateVersion));

    if (state.notModified) {
      res.status(204).end();
      return;
    }

    res.json(state);
  } catch (error) {
    next(error);
  }
});

app.get("/api/mystery-draft/multiplayer/games/:codeOrId/results", multiplayerRateLimit("results"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getMultiplayerResults(req.params.codeOrId));
  } catch (error) {
    next(error);
  }
});

app.post("/api/mystery-draft/multiplayer/games/:codeOrId/bids", multiplayerRateLimit("submitBid"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await submitMultiplayerBid({
      amount: req.body?.amount,
      codeOrId: req.params.codeOrId,
      participantId: req.body?.participantId,
      participantToken: req.body?.participantToken,
      roundId: req.body?.roundId,
    }));
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, _next) => {
  const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  const publicMessage =
    statusCode === 403 && error.code === "CORS_ORIGIN_DENIED"
      ? "Origin is not allowed by CORS."
      : (statusCode >= 400 && statusCode < 500) || statusCode === 503
        ? error.message
        : "Unable to load player accolade data.";

  if (statusCode !== 403) {
    setCorsHeaderForAllowedOrigin(req, res);
  }

  if (req.path.startsWith("/api/mystery-draft/multiplayer/")) {
    observeMultiplayerEvent("request_failed", {
      method: req.method,
      path: req.route?.path || "multiplayer",
      statusCode,
    });
  }

  console.error(error);
  res.status(statusCode).json({
    error: publicMessage,
    details: process.env.NODE_ENV === "production" ? undefined : error.message,
  });
});

app.listen(PORT, () => {
  console.log(`NBA 82-0 API listening on http://localhost:${PORT}`);
  if (process.env.PLAYER_CACHE_WARM_ON_START !== "false") {
    const startedAt = Date.now();
    console.log("Warming player cache...");
    readPlayers()
      .then((players) => {
        console.log(`Player cache warmed with ${players.length} players in ${Date.now() - startedAt}ms.`);
      })
      .catch((error) => {
        console.warn(`Player cache warm failed: ${error.message}`);
      });
  }
});
