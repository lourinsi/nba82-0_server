"use strict";

const { createHash } = require("crypto");

const enabled = process.env.MULTIPLAYER_OBSERVABILITY === "true";
const verbose = process.env.MULTIPLAYER_DIAGNOSTICS === "true" && process.env.NODE_ENV !== "production";
const metrics = new Map();

function safeIdentifier(value) {
  if (!value) {
    return null;
  }

  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function addMetric(name, value = 1) {
  metrics.set(name, Number(metrics.get(name) || 0) + Number(value || 0));
}

function observeMultiplayerEvent(event, details = {}, { diagnosticOnly = false } = {}) {
  addMetric(`event.${event}`);

  if ((!enabled && !verbose) || (diagnosticOnly && !verbose)) {
    return;
  }

  const payload = {
    event: `multiplayer_${event}`,
    timestamp: new Date().toISOString(),
    ...details,
  };

  console.log(JSON.stringify(payload));
}

function observeDuration(name, durationMs) {
  addMetric(`${name}.count`);
  addMetric(`${name}.duration_ms`, durationMs);
}

function multiplayerMetricsSnapshot() {
  return Object.fromEntries(metrics.entries());
}

if (enabled) {
  const interval = setInterval(() => {
    console.log(JSON.stringify({
      event: "multiplayer_metrics",
      metrics: multiplayerMetricsSnapshot(),
      timestamp: new Date().toISOString(),
    }));
  }, Math.max(10, Number(process.env.MULTIPLAYER_METRICS_INTERVAL_SECONDS || 60)) * 1000);

  interval.unref?.();
}

module.exports = {
  addMetric,
  multiplayerMetricsSnapshot,
  observeDuration,
  observeMultiplayerEvent,
  safeIdentifier,
};
