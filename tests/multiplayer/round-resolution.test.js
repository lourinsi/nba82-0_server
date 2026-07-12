"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  resolveMultiplayerRound,
  startMultiplayerGame,
  submitMultiplayerBid,
} = require("../../multiplayerGameRepository");
const { createLobbyWithParticipants, deleteLobby, prisma } = require("./helpers");

test("equal positive bids use the stored submission-order tie break", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));
  const state = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  });

  await submitMultiplayerBid({
    amount: 25,
    codeOrId: host.lobby.code,
    participantToken: sessions[0].participantToken,
    roundId: state.currentRound.id,
  });
  await submitMultiplayerBid({
    amount: 25,
    codeOrId: host.lobby.code,
    participantToken: sessions[1].participantToken,
    roundId: state.currentRound.id,
  });
  const round = await prisma.multiplayerRound.findUnique({ where: { id: state.currentRound.id } });
  const picks = await prisma.multiplayerRosterPick.findMany({ where: { roundId: state.currentRound.id } });

  assert.equal(round.awardReason, "highest_bid");
  assert.equal(round.winnerParticipantId, sessions[0].participant.id);
  assert.equal(round.winningBid, 25);
  assert.equal(picks.length, 1);
});

test("tied richest no-bid winner is selected once and never rerolled", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));
  const state = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  });

  await submitMultiplayerBid({
    amount: 0,
    codeOrId: host.lobby.code,
    participantToken: sessions[0].participantToken,
    roundId: state.currentRound.id,
  });
  await submitMultiplayerBid({
    amount: 0,
    codeOrId: host.lobby.code,
    participantToken: sessions[1].participantToken,
    roundId: state.currentRound.id,
  });
  const originalRound = await prisma.multiplayerRound.findUnique({ where: { id: state.currentRound.id } });

  await Promise.all(Array.from({ length: 5 }, () => resolveMultiplayerRound(state.game.id, state.currentRound.id)));
  const finalRound = await prisma.multiplayerRound.findUnique({ where: { id: state.currentRound.id } });
  const picks = await prisma.multiplayerRosterPick.findMany({ where: { roundId: state.currentRound.id } });

  assert.equal(originalRound.awardReason, "richest_no_bid");
  assert.ok(sessions.some((session) => session.participant.id === originalRound.winnerParticipantId));
  assert.equal(finalRound.winnerParticipantId, originalRound.winnerParticipantId);
  assert.equal(finalRound.winningBid, 1);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].paidAmount, 1);
});
