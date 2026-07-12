"use strict";

require("dotenv").config({ quiet: true });
const { disconnectPrisma, getPrismaClient } = require("../db");
const { observeMultiplayerEvent, safeIdentifier } = require("../multiplayerObservability");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

const retention = Object.freeze({
  abandonedLobbyDeleteDays: positiveNumber(process.env.MULTIPLAYER_ABANDONED_DELETE_DAYS, 7),
  completedGameRetentionDays: positiveNumber(process.env.MULTIPLAYER_COMPLETED_RETENTION_DAYS, 60),
  inactiveParticipantTokenRetentionDays: positiveNumber(process.env.MULTIPLAYER_TOKEN_RETENTION_DAYS, 60),
  waitingLobbyInactiveHours: positiveNumber(process.env.MULTIPLAYER_WAITING_INACTIVE_HOURS, 24),
});

function cutoff(milliseconds) {
  return new Date(Date.now() - milliseconds);
}

async function relatedCounts(prisma, lobbyIds) {
  if (!lobbyIds.length) {
    return { bids: 0, games: 0, participants: 0, picks: 0, rounds: 0 };
  }

  const gameIds = (await prisma.multiplayerGame.findMany({
    select: { id: true },
    where: { lobbyId: { in: lobbyIds } },
  })).map((game) => game.id);
  const roundIds = gameIds.length
    ? (await prisma.multiplayerRound.findMany({
        select: { id: true },
        where: { gameId: { in: gameIds } },
      })).map((round) => round.id)
    : [];

  const [participants, picks, bids] = await Promise.all([
    prisma.multiplayerParticipant.count({ where: { lobbyId: { in: lobbyIds } } }),
    gameIds.length ? prisma.multiplayerRosterPick.count({ where: { gameId: { in: gameIds } } }) : 0,
    roundIds.length ? prisma.multiplayerBid.count({ where: { roundId: { in: roundIds } } }) : 0,
  ]);

  return {
    bids,
    games: gameIds.length,
    participants,
    picks,
    rounds: roundIds.length,
  };
}

async function cleanupMultiplayerData({ dryRun = false } = {}) {
  const prisma = getPrismaClient({ required: true });
  const waitingCutoff = cutoff(retention.waitingLobbyInactiveHours * HOUR_MS);
  const abandonedCutoff = cutoff(retention.abandonedLobbyDeleteDays * DAY_MS);
  const completedCutoff = cutoff(retention.completedGameRetentionDays * DAY_MS);
  const inactiveTokenCutoff = cutoff(retention.inactiveParticipantTokenRetentionDays * DAY_MS);
  const waitingToAbandon = await prisma.multiplayerLobby.findMany({
    select: { code: true, id: true },
    where: {
      lastActivityAt: { lt: waitingCutoff },
      status: "waiting",
    },
  });
  const abandonedCandidates = await prisma.multiplayerLobby.findMany({
    select: { code: true, game: { select: { status: true } }, id: true },
    where: {
      abandonedAt: { lt: abandonedCutoff },
      status: "abandoned",
    },
  });
  const completedCandidates = await prisma.multiplayerLobby.findMany({
    select: { code: true, game: { select: { status: true, updatedAt: true } }, id: true },
    where: {
      game: { is: { status: "completed", updatedAt: { lt: completedCutoff } } },
      status: "completed",
    },
  });
  const inactiveTokenCandidates = await prisma.multiplayerParticipant.findMany({
    select: {
      id: true,
      lobby: { select: { game: { select: { status: true } } } },
    },
    where: {
      isActive: false,
      leftAt: { lt: inactiveTokenCutoff },
      participantTokenHash: { not: null },
    },
  });
  const tokenIdsToInvalidate = inactiveTokenCandidates
    .filter((participant) => participant.lobby.game?.status !== "active")
    .map((participant) => participant.id);
  const deletableAbandoned = abandonedCandidates.filter((lobby) => lobby.game?.status !== "active");
  const deletableCompleted = completedCandidates.filter((lobby) => lobby.game?.status === "completed");
  const deleteIds = [...new Set([...deletableAbandoned, ...deletableCompleted].map((lobby) => lobby.id))];
  const counts = await relatedCounts(prisma, deleteIds);
  const report = {
    dryRun,
    retention,
    wouldAbandon: waitingToAbandon.map((lobby) => lobby.code),
    wouldDelete: [...deletableAbandoned, ...deletableCompleted].map((lobby) => lobby.code),
    relatedRows: counts,
    wouldInvalidateParticipantTokens: tokenIdsToInvalidate.length,
  };

  if (!dryRun) {
    await prisma.$transaction(async (tx) => {
      if (waitingToAbandon.length) {
        await tx.multiplayerLobby.updateMany({
          data: {
            abandonedAt: new Date(),
            stateVersion: { increment: 1 },
            status: "abandoned",
          },
          where: {
            id: { in: waitingToAbandon.map((lobby) => lobby.id) },
            status: "waiting",
          },
        });
      }

      if (deleteIds.length) {
        await tx.multiplayerLobby.deleteMany({
          where: {
            id: { in: deleteIds },
            NOT: { game: { is: { status: "active" } } },
          },
        });
      }

      if (tokenIdsToInvalidate.length) {
        await tx.multiplayerParticipant.updateMany({
          data: {
            participantTokenHash: null,
            sessionToken: null,
          },
          where: { id: { in: tokenIdsToInvalidate } },
        });
      }
    });

    observeMultiplayerEvent("cleanup_completed", {
      abandonedCount: waitingToAbandon.length,
      deletedCount: deleteIds.length,
      invalidatedTokenCount: tokenIdsToInvalidate.length,
    });
    for (const lobby of waitingToAbandon) {
      observeMultiplayerEvent("game_abandoned", { lobbyId: safeIdentifier(lobby.id) });
    }
  }

  return report;
}

if (require.main === module) {
  const dryRun = process.argv.includes("--dry-run");

  cleanupMultiplayerData({ dryRun })
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(disconnectPrisma);
}

module.exports = { cleanupMultiplayerData, retention };
