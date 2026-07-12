"use strict";

const { createHash } = require("crypto");
const { observeMultiplayerEvent } = require("./multiplayerObservability");

const DEFAULT_LIMITS = Object.freeze({
  createLobby: { limit: 5, windowSeconds: 60 },
  gameState: { limit: 180, windowSeconds: 60 },
  joinLobby: { limit: 20, windowSeconds: 60 },
  leaveLobby: { limit: 10, windowSeconds: 60 },
  results: { limit: 30, windowSeconds: 60 },
  startGame: { limit: 10, windowSeconds: 60 },
  submitBid: { limit: 20, windowSeconds: 60 },
  waitingState: { limit: 60, windowSeconds: 60 },
});

class MemoryRateLimitStore {
  constructor() {
    this.entries = new Map();
  }

  consume(key, limit, windowSeconds, now = Date.now()) {
    const windowMs = windowSeconds * 1000;
    const existing = this.entries.get(key);
    const entry = !existing || existing.resetAt <= now
      ? { count: 0, resetAt: now + windowMs }
      : existing;

    entry.count += 1;
    this.entries.set(key, entry);

    if (this.entries.size > 10_000) {
      for (const [candidateKey, candidate] of this.entries) {
        if (candidate.resetAt <= now) this.entries.delete(candidateKey);
      }
    }

    return {
      allowed: entry.count <= limit,
      remaining: Math.max(0, limit - entry.count),
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
}

const defaultStore = new MemoryRateLimitStore();

function configuredLimit(endpointName) {
  const defaults = DEFAULT_LIMITS[endpointName];
  const prefix = `MULTIPLAYER_RATE_LIMIT_${endpointName.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`;
  const configuredCount = Number(process.env[`${prefix}_LIMIT`]);
  const configuredWindow = Number(process.env[`${prefix}_WINDOW_SECONDS`]);

  return {
    limit: Number.isFinite(configuredCount) && configuredCount > 0 ? configuredCount : defaults.limit,
    windowSeconds: Number.isFinite(configuredWindow) && configuredWindow > 0
      ? configuredWindow
      : defaults.windowSeconds,
  };
}

function requestIdentity(req, endpointName) {
  const participantToken = req.get("X-Multiplayer-Participant-Token") || req.body?.participantToken || "";
  const strongestIdentity = req.user?.id || req.body?.userId || participantToken || req.body?.participantId || "anonymous";
  const digest = createHash("sha256")
    .update(`${endpointName}|${strongestIdentity}|${req.ip || req.socket?.remoteAddress || "unknown"}`)
    .digest("hex");

  return `${endpointName}:${digest}`;
}

function multiplayerRateLimit(endpointName, { store = defaultStore } = {}) {
  const configuration = configuredLimit(endpointName);

  return function rateLimitMiddleware(req, res, next) {
    const result = store.consume(
      requestIdentity(req, endpointName),
      configuration.limit,
      configuration.windowSeconds,
    );

    res.set("X-RateLimit-Limit", String(configuration.limit));
    res.set("X-RateLimit-Remaining", String(result.remaining));

    if (result.allowed) {
      next();
      return;
    }

    observeMultiplayerEvent("request_rate_limited", { endpoint: endpointName });
    res.set("Retry-After", String(result.retryAfterSeconds));
    res.status(429).json({
      error: "Too many requests. Please wait and try again.",
      retryAfterSeconds: result.retryAfterSeconds,
    });
  };
}

module.exports = {
  DEFAULT_LIMITS,
  MemoryRateLimitStore,
  multiplayerRateLimit,
};
