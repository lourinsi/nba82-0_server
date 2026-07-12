"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  startMultiplayerGame,
  submitMultiplayerBid,
} = require("../../multiplayerGameRepository");
const { createLobbyWithParticipants, deleteLobby, multiplayerSettings, prisma } = require("./helpers");

test("simultaneous starts create one correctly sized game", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));

  const states = await Promise.all(Array.from({ length: 3 }, () => startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  })));
  const games = await prisma.multiplayerGame.findMany({ where: { lobbyId: host.lobby.id } });

  assert.equal(games.length, 1);
  assert.equal(games[0].totalRounds, 10);
  assert.equal(games[0].pool.length, 10);
  assert.ok(states.every((state) => state.game.id === games[0].id));
});

test("simultaneous duplicate bids create one row and enforce bid validation", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));
  const state = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  });
  const request = {
    amount: 10,
    codeOrId: host.lobby.code,
    participantToken: sessions[0].participantToken,
    roundId: state.currentRound.id,
  };
  const submissions = await Promise.allSettled([
    submitMultiplayerBid(request),
    submitMultiplayerBid(request),
  ]);
  const bidCount = await prisma.multiplayerBid.count({
    where: { participantId: sessions[0].participant.id, roundId: state.currentRound.id },
  });

  assert.equal(submissions.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(submissions.filter((result) => result.status === "rejected").length, 1);
  assert.equal(bidCount, 1);
  await assert.rejects(
    submitMultiplayerBid({ ...request, amount: 1.5 }),
    (error) => error.statusCode === 400,
  );
  await assert.rejects(
    submitMultiplayerBid({
      ...request,
      amount: 1001,
      participantToken: sessions[1].participantToken,
    }),
    (error) => error.statusCode === 400,
  );

  await prisma.multiplayerRound.update({
    data: { bidEndsAt: new Date(Date.now() - 1000) },
    where: { id: state.currentRound.id },
  });
  await assert.rejects(
    submitMultiplayerBid({ ...request, amount: 0, participantToken: sessions[1].participantToken }),
    (error) => error.statusCode === 409,
  );
});

test("allowBidUpdates updates only the caller's row and disables early resolution", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2, multiplayerSettings({ allowBidUpdates: true }));
  t.after(() => deleteLobby(host.lobby.id));
  const state = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: sessions[0].participantToken,
  });

  await submitMultiplayerBid({
    amount: 10,
    codeOrId: host.lobby.code,
    participantToken: sessions[0].participantToken,
    roundId: state.currentRound.id,
  });
  await submitMultiplayerBid({
    amount: 25,
    codeOrId: host.lobby.code,
    participantToken: sessions[0].participantToken,
    roundId: state.currentRound.id,
  });
  await submitMultiplayerBid({
    amount: 20,
    codeOrId: host.lobby.code,
    participantToken: sessions[1].participantToken,
    roundId: state.currentRound.id,
  });
  const bids = await prisma.multiplayerBid.findMany({ where: { roundId: state.currentRound.id } });
  const round = await prisma.multiplayerRound.findUnique({ where: { id: state.currentRound.id } });

  assert.equal(bids.length, 2);
  assert.equal(bids.find((bid) => bid.participantId === sessions[0].participant.id).amount, 25);
  assert.equal(bids.find((bid) => bid.participantId === sessions[1].participant.id).amount, 20);
  assert.equal(round.status, "bidding");
});
