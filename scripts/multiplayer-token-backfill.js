"use strict";

require("dotenv").config({ quiet: true });
const { disconnectPrisma, getPrismaClient } = require("../db");
const { hashParticipantToken } = require("../multiplayerParticipantToken");

async function backfillParticipantTokenHashes({ clearLegacy = false, dryRun = false } = {}) {
  const prisma = getPrismaClient({ required: true });
  const participants = await prisma.multiplayerParticipant.findMany({
    select: {
      id: true,
      participantTokenHash: true,
      sessionToken: true,
    },
    where: { sessionToken: { not: null } },
  });
  const missingHashes = participants.filter((participant) => !participant.participantTokenHash);
  const report = {
    clearLegacy,
    dryRun,
    hashesToBackfill: missingHashes.length,
    legacyValuesToClear: clearLegacy ? participants.length : 0,
  };

  if (dryRun) return report;

  await prisma.$transaction(async (tx) => {
    for (const participant of missingHashes) {
      await tx.multiplayerParticipant.update({
        data: { participantTokenHash: hashParticipantToken(participant.sessionToken) },
        where: { id: participant.id },
      });
    }

    if (clearLegacy && participants.length) {
      await tx.multiplayerParticipant.updateMany({
        data: { sessionToken: null },
        where: {
          id: { in: participants.map((participant) => participant.id) },
          participantTokenHash: { not: null },
        },
      });
    }
  });

  return report;
}

if (require.main === module) {
  backfillParticipantTokenHashes({
    clearLegacy: process.argv.includes("--clear-legacy"),
    dryRun: process.argv.includes("--dry-run"),
  })
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(disconnectPrisma);
}

module.exports = { backfillParticipantTokenHashes };
