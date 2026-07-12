"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  advanceMultiplayerRound,
  getMultiplayerGameState,
  getMultiplayerResults,
  startMultiplayerGame,
  syncMultiplayerGameState,
} = require("../../multiplayerGameRepository");
const { createLobbyWithParticipants, deleteLobby, prisma } = require("./helpers");

test("sole incomplete roster fast-forwards once under concurrent polling", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));
  const initialState = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  });
  const game = await prisma.multiplayerGame.findUnique({ where: { lobbyId: host.lobby.id } });
  const pool = game.pool;
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.multiplayerRosterPick.deleteMany({ where: { gameId: game.id } });
    await tx.multiplayerRound.deleteMany({ where: { gameId: game.id } });

    for (let index = 0; index <= 8; index += 1) {
      const player = pool[index];
      const participant = index <= 4 ? sessions[0].participant : sessions[1].participant;
      const round = await tx.multiplayerRound.create({
        data: {
          awardReason: "highest_bid",
          bidEndsAt: new Date(now.getTime() - 2000),
          bidStartedAt: new Date(now.getTime() - 5000),
          gameId: game.id,
          noBid: false,
          playerSeasonId: player.playerSeasonId,
          playerSnapshot: player,
          resolvedAt: new Date(now.getTime() - 2000),
          revealEndsAt: new Date(now.getTime() - 1000),
          roundIndex: index,
          status: index === 8 ? "revealed" : "completed",
          winnerParticipantId: participant.id,
          winningBid: 1,
        },
      });
      await tx.multiplayerRosterPick.create({
        data: {
          awardReason: "highest_bid",
          baseScore: player.baseScore,
          finalScore: player.finalScore,
          gameId: game.id,
          paidAmount: 1,
          participantId: participant.id,
          playerSeasonId: player.playerSeasonId,
          playerSnapshot: player,
          roundId: round.id,
        },
      });
    }

    await tx.multiplayerGame.update({
      data: { currentRoundIndex: 8, stateVersion: { increment: 1 } },
      where: { id: game.id },
    });
  });

  await Promise.all(Array.from({ length: 10 }, () => advanceMultiplayerRound(game.id)));

  const autoRound = await prisma.multiplayerRound.findUnique({
    where: { gameId_roundIndex: { gameId: game.id, roundIndex: 9 } },
  });
  const autoPicks = await prisma.multiplayerRosterPick.findMany({ where: { roundId: autoRound.id } });
  const autoBids = await prisma.multiplayerBid.findMany({ where: { roundId: autoRound.id } });

  assert.equal(autoPicks.length, 1);
  assert.equal(autoBids.length, 0);
  assert.equal(autoRound.awardReason, "sole_incomplete_auto_assign");
  assert.equal(autoRound.status, "revealed");
  assert.equal(autoRound.bidStartedAt.getTime(), autoRound.bidEndsAt.getTime());
  assert.equal(autoPicks[0].participantId, sessions[1].participant.id);
  assert.equal(autoPicks[0].paidAmount, 1);
  assert.equal(autoPicks[0].awardReason, "sole_incomplete_auto_assign");
  assert.equal(autoPicks[0].finalScore, Number(pool[9].finalScore));
  const state = await getMultiplayerGameState(host.lobby.code, {
    participantToken: sessions[1].participantToken,
  });
  assert.equal(state.fastForward.active, true);
  assert.equal(state.fastForward.participantId, sessions[1].participant.id);
  assert.equal(state.game.totalRounds, 10);

  await prisma.multiplayerRound.update({
    data: { revealEndsAt: new Date(Date.now() - 1000) },
    where: { id: autoRound.id },
  });
  await Promise.all(Array.from({ length: 10 }, () => syncMultiplayerGameState(game.id)));
  const completed = await prisma.multiplayerGame.findUnique({ where: { id: game.id } });
  const finalPickCount = await prisma.multiplayerRosterPick.count({ where: { gameId: game.id } });
  const roundCount = await prisma.multiplayerRound.count({ where: { gameId: game.id } });

  assert.equal(completed.status, "completed");
  assert.equal(completed.totalRounds, 10);
  assert.equal(finalPickCount, 10);
  assert.equal(roundCount, 10);
  const results = await getMultiplayerResults(host.lobby.code);
  const serializedResults = JSON.stringify(results);

  assert.equal(results.participants.length, 2);
  assert.equal(results.rosters.every((roster) => roster.picks.length === 5), true);
  assert.equal(serializedResults.includes('"pool"'), false);
  assert.equal(serializedResults.includes('"bids"'), false);
});
