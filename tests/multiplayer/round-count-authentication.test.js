"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  getMultiplayerGameState,
  startMultiplayerGame,
  submitMultiplayerBid,
} = require("../../multiplayerGameRepository");
const {
  joinMultiplayerLobby,
  leaveMultiplayerLobby,
} = require("../../multiplayerLobbyRepository");
const { createLobbyWithParticipants, deleteLobby, prisma } = require("./helpers");

for (const participantCount of [2, 3, 4]) {
  test(`${participantCount} participants store exactly ${participantCount * 5} rounds`, async (t) => {
    const { host, sessions } = await createLobbyWithParticipants(participantCount);
    t.after(() => deleteLobby(host.lobby.id));

    const state = await startMultiplayerGame({
      lobbyId: host.lobby.id,
      participantToken: sessions[0].participantToken,
    });
    const game = await prisma.multiplayerGame.findUnique({ where: { lobbyId: host.lobby.id } });

    assert.equal(game.initialParticipantCount, participantCount);
    assert.equal(game.rosterSize, 5);
    assert.equal(game.totalRounds, participantCount * 5);
    assert.equal(game.poolSize, participantCount * 5);
    assert.equal(game.pool.length, participantCount * 5);
    assert.equal(state.game.totalRounds, participantCount * 5);
    assert.equal(state.game.poolSize, participantCount * 5);

    if (participantCount === 2) {
      await leaveMultiplayerLobby({
        lobbyId: host.lobby.id,
        participantToken: sessions[1].participantToken,
      });
      const afterLeave = await getMultiplayerGameState(host.lobby.code, {
        participantToken: sessions[0].participantToken,
      });
      assert.equal(afterLeave.game.totalRounds, 10);
    }
  });
}

test("hashed authentication, sealed bids, state versions, and rejoin remain safe", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(2);
  t.after(() => deleteLobby(host.lobby.id));
  const [hostSession, guestSession] = sessions;
  const initialState = await startMultiplayerGame({
    lobbyId: host.lobby.id,
    participantToken: hostSession.participantToken,
  });

  const storedHost = await prisma.multiplayerParticipant.findUnique({
    where: { id: hostSession.participant.id },
  });
  assert.equal(storedHost.sessionToken, null);
  assert.ok(storedHost.participantTokenHash instanceof Uint8Array);
  assert.equal(JSON.stringify(initialState).includes("participantTokenHash"), false);
  assert.equal(JSON.stringify(initialState).includes(hostSession.participantToken), false);

  await assert.rejects(
    startMultiplayerGame({ lobbyId: host.lobby.id, participantToken: "invalid" }),
    (error) => error.statusCode === 403,
  );

  const hostBidState = await submitMultiplayerBid({
    amount: 50,
    codeOrId: host.lobby.code,
    participantToken: hostSession.participantToken,
    roundId: initialState.currentRound.id,
  });
  const guestView = await getMultiplayerGameState(host.lobby.code, {
    participantToken: guestSession.participantToken,
  });
  const hostBidForHost = hostBidState.bids.find((bid) => bid.participantId === hostSession.participant.id);
  const hostBidForGuest = guestView.bids.find((bid) => bid.participantId === hostSession.participant.id);

  assert.equal(hostBidForHost.amount, 50);
  assert.equal(hostBidForGuest.amount, null);
  assert.equal(hostBidForGuest.hasSubmittedBid, true);
  await assert.rejects(
    submitMultiplayerBid({
      amount: 60,
      codeOrId: host.lobby.code,
      participantToken: hostSession.participantToken,
      roundId: initialState.currentRound.id,
    }),
    (error) => error.statusCode === 409,
  );
  const notModified = await getMultiplayerGameState(host.lobby.code, {
    knownStateVersion: hostBidState.stateVersion,
    participantToken: hostSession.participantToken,
  });
  assert.equal(notModified.notModified, true);

  const rejoined = await joinMultiplayerLobby({
    clientId: guestSession.clientId,
    code: host.lobby.code,
    playerName: "Test Guest 1",
  });
  assert.equal(rejoined.participant.id, guestSession.participant.id);
  assert.equal((await prisma.multiplayerParticipant.count({ where: { lobbyId: host.lobby.id } })), 2);
  const restored = await getMultiplayerGameState(host.lobby.code, { participantToken: rejoined.participantToken });
  assert.equal(restored.rosters.length, 2);
});

test("waiting host transfer is deterministic", async (t) => {
  const { host, sessions } = await createLobbyWithParticipants(3);
  t.after(() => deleteLobby(host.lobby.id));

  await leaveMultiplayerLobby({ lobbyId: host.lobby.id, participantToken: sessions[0].participantToken });
  const participants = await prisma.multiplayerParticipant.findMany({
    orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
    where: { lobbyId: host.lobby.id },
  });

  assert.equal(participants.length, 2);
  assert.equal(participants[0].isHost, true);
  assert.equal(participants[1].isHost, false);
});
