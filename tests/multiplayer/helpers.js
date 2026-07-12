"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const { getPrismaClient } = require("../../db");
const {
  createMultiplayerLobby,
  joinMultiplayerLobby,
} = require("../../multiplayerLobbyRepository");

function assertSafeTestDatabase() {
  const url = new URL(process.env.DATABASE_URL);
  const isLocal = new Set(["localhost", "127.0.0.1", "::1"]).has(url.hostname);

  assert.ok(
    isLocal || process.env.MULTIPLAYER_TEST_ALLOW_DATABASE === "true",
    "Multiplayer tests refuse a non-local database unless MULTIPLAYER_TEST_ALLOW_DATABASE=true.",
  );
}

assertSafeTestDatabase();

const prisma = getPrismaClient({ required: true });

function testIdentity(label) {
  return `test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function multiplayerSettings(overrides = {}) {
  return {
    allowBidUpdates: false,
    allowDuplicatePlayers: false,
    bidIncrement: 1,
    bidTimerSeconds: 3,
    minimumBid: 1,
    revealAllBidsAfterRound: false,
    revealDurationSeconds: 1,
    revealTruePrice: false,
    revealTrueSeason: false,
    rosterSize: 5,
    salaryCap: 1000,
    seasonPool: "all-time",
    statMode: "classic",
    ...overrides,
  };
}

async function createLobbyWithParticipants(participantCount, settings = multiplayerSettings()) {
  const hostClientId = testIdentity("host");
  const host = await createMultiplayerLobby({
    clientId: hostClientId,
    hostName: "Test Host",
    settings,
  });
  const sessions = [{ clientId: hostClientId, ...host }];

  for (let index = 1; index < participantCount; index += 1) {
    const clientId = testIdentity(`guest-${index}`);
    const response = await joinMultiplayerLobby({
      clientId,
      code: host.lobby.code,
      playerName: `Test Guest ${index}`,
    });
    sessions.push({ clientId, ...response });
  }

  return { host, sessions };
}

async function deleteLobby(lobbyId) {
  await prisma.multiplayerLobby.deleteMany({ where: { id: lobbyId } });
}

module.exports = {
  createLobbyWithParticipants,
  deleteLobby,
  multiplayerSettings,
  prisma,
  testIdentity,
};
