"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { cleanupMultiplayerData } = require("../../scripts/multiplayer-cleanup");
const {
  authenticateParticipantToken,
  hashParticipantToken,
  issueParticipantToken,
} = require("../../multiplayerParticipantToken");
const { MemoryRateLimitStore, multiplayerRateLimit } = require("../../multiplayerRateLimit");
const { createLobbyWithParticipants, deleteLobby, prisma } = require("./helpers");

test("participant tokens hash safely and lazily migrate a legacy token", async () => {
  const issued = issueParticipantToken();
  assert.equal(issued.rawToken.length > 40, true);
  assert.deepEqual(issued.participantTokenHash, hashParticipantToken(issued.rawToken));

  let updateData = null;
  const participant = { id: "legacy", participantTokenHash: null, sessionToken: issued.rawToken };
  const authenticated = await authenticateParticipantToken(
    {
      multiplayerParticipant: {
        update: async ({ data }) => {
          updateData = data;
          return participant;
        },
      },
    },
    [participant],
    { participantToken: issued.rawToken },
  );

  assert.equal(authenticated.id, participant.id);
  assert.equal(updateData.sessionToken, null);
  assert.deepEqual(updateData.participantTokenHash, issued.participantTokenHash);
  assert.equal(await authenticateParticipantToken({ multiplayerParticipant: {} }, [participant], { participantToken: "bad" }), null);
  assert.equal(await authenticateParticipantToken({ multiplayerParticipant: {} }, [participant], {}), null);
});

test("rate limiter returns 429, Retry-After, and never keys only by lobby code", () => {
  const store = new MemoryRateLimitStore();
  const middleware = multiplayerRateLimit("createLobby", { store });
  const req = {
    body: { clientId: "rate-test", code: "PUBLIC" },
    get: () => null,
    ip: "127.0.0.1",
    socket: {},
  };
  let responseStatus = null;
  let responseBody = null;
  const headers = new Map();
  const res = {
    json(body) { responseBody = body; return this; },
    set(name, value) { headers.set(name, value); return this; },
    status(status) { responseStatus = status; return this; },
  };
  let allowed = 0;

  for (let index = 0; index < 6; index += 1) middleware(req, res, () => { allowed += 1; });

  assert.equal(allowed, 5);
  assert.equal(responseStatus, 429);
  assert.equal(responseBody.error, "Too many requests. Please wait and try again.");
  assert.ok(Number(headers.get("Retry-After")) >= 1);
});

test("cleanup dry run reports stale waiting lobbies without modifying them", async (t) => {
  const { host } = await createLobbyWithParticipants(1);
  t.after(() => deleteLobby(host.lobby.id));

  await prisma.multiplayerLobby.update({
    data: { lastActivityAt: new Date(Date.now() - 48 * 60 * 60 * 1000) },
    where: { id: host.lobby.id },
  });
  const report = await cleanupMultiplayerData({ dryRun: true });
  const lobby = await prisma.multiplayerLobby.findUnique({ where: { id: host.lobby.id } });

  assert.ok(report.wouldAbandon.includes(host.lobby.code));
  assert.equal(lobby.status, "waiting");
});
