const { getPrismaClient } = require("./db");
const { observeMultiplayerEvent, safeIdentifier } = require("./multiplayerObservability");
const {
  authenticateParticipantToken,
  issueParticipantToken,
} = require("./multiplayerParticipantToken");

const LOBBY_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LOBBY_CODE_LENGTH = 6;
const MAX_CODE_ATTEMPTS = 30;
const MAX_TRANSACTION_ATTEMPTS = 5;
const MULTIPLAYER_ROSTER_SIZE = 5;
const LOBBY_STATUSES = Object.freeze({
  ABANDONED: "abandoned",
  COMPLETED: "completed",
  STARTED: "started",
  WAITING: "waiting",
});

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;

  return error;
}

function normalizeLobbyCode(value) {
  return String(value || "").trim().toUpperCase();
}

function normalizeName(value, fallback) {
  const trimmed = String(value || "").trim().replace(/\s+/g, " ");

  return (trimmed || fallback).slice(0, 32);
}

function normalizeClientId(value) {
  const trimmed = String(value || "").trim();

  return trimmed ? trimmed.slice(0, 120) : null;
}

function requireParticipantIdentity(clientId, userId) {
  if (!clientId && !userId) {
    throw httpError(400, "A client or user identity is required.");
  }
}

function generateLobbyCode(length = LOBBY_CODE_LENGTH) {
  let code = "";

  for (let index = 0; index < length; index += 1) {
    code += LOBBY_CODE_CHARS[Math.floor(Math.random() * LOBBY_CODE_CHARS.length)];
  }

  return code;
}

async function generateUniqueLobbyCode(prisma) {
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
    const code = generateLobbyCode();
    const existingLobby = await prisma.multiplayerLobby.findUnique({
      select: { id: true },
      where: { code },
    });

    if (!existingLobby) {
      return code;
    }
  }

  throw httpError(500, "Unable to generate a unique lobby code.");
}

function isRetryableTransactionError(error) {
  const codes = [error?.code, error?.meta?.code, error?.cause?.code, error?.cause?.cause?.code];

  return codes.some((code) => code === "P2034" || code === "40001" || code === "40P01");
}

function isUniqueConstraintError(error) {
  return error?.code === "P2002";
}

async function runSerializableTransaction(prisma, operation) {
  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
    } catch (error) {
      if (!isRetryableTransactionError(error) || attempt === MAX_TRANSACTION_ATTEMPTS - 1) {
        throw error;
      }

      observeMultiplayerEvent("transaction_retry", { attempt: attempt + 2, scope: "lobby" });
    }
  }

  throw httpError(503, "Unable to update the multiplayer lobby. Please retry.");
}

function normalizeMultiplayerSettings(settings) {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const multiplayer = source.multiplayer && typeof source.multiplayer === "object" ? source.multiplayer : {};
  const bidTimerSeconds = Number.isFinite(Number(source.bidTimerSeconds ?? multiplayer.bidTimerSeconds))
    ? Number(source.bidTimerSeconds ?? multiplayer.bidTimerSeconds)
    : 20;
  const revealDurationSeconds = Number.isFinite(Number(source.revealDurationSeconds ?? multiplayer.revealDurationSeconds))
    ? Number(source.revealDurationSeconds ?? multiplayer.revealDurationSeconds)
    : 4;
  const minimumBid = Number.isFinite(Number(source.minimumBid ?? source.minimumOffer))
    ? Number(source.minimumBid ?? source.minimumOffer)
    : 1;
  const bidIncrement = Number.isFinite(Number(source.bidIncrement ?? source.offerIncrement))
    ? Number(source.bidIncrement ?? source.offerIncrement)
    : 1;
  const revealAllBidsAfterRound = Boolean(source.revealAllBidsAfterRound ?? multiplayer.revealAllBidsAfterRound);

  return {
    ...source,
    bidIncrement,
    bidTimerSeconds,
    gameMode: "multiplayer",
    highestBidWins: true,
    minimumBid,
    noMarketRange: true,
    poolSize: 0,
    revealAllBidsAfterRound,
    revealDurationSeconds,
    revealTruePrice: Boolean(source.revealTruePrice),
    revealTrueSeason: Boolean(source.revealTrueSeason),
    rosterSize: MULTIPLAYER_ROSTER_SIZE,
    multiplayer: {
      ...multiplayer,
      bidTimerSeconds,
      highestBidWins: true,
      noMarketRange: true,
      revealAllBidsAfterRound,
      revealDurationSeconds,
    },
  };
}

const lobbyWithParticipants = {
  game: {
    select: { id: true, status: true },
  },
  participants: {
    orderBy: [
      { joinedAt: "asc" },
      { id: "asc" },
    ],
  },
};

function serializeParticipant(participant) {
  return {
    id: participant.id,
    isActive: participant.isActive,
    isHost: participant.isHost,
    joinedAt: participant.joinedAt,
    name: participant.name,
  };
}

function serializeLobby(lobby) {
  const participants = (lobby.participants || []).map(serializeParticipant);

  return {
    lobby: {
      code: lobby.code,
      createdAt: lobby.createdAt,
      id: lobby.id,
      settings: lobby.settings,
      stateVersion: lobby.stateVersion,
      status: lobby.status,
      updatedAt: lobby.updatedAt,
    },
    participants,
  };
}

function responseForParticipant(lobby, participant, participantToken) {
  if (!participant || !participantToken) {
    throw httpError(500, "Unable to establish a participant session.");
  }

  return {
    ...serializeLobby(lobby),
    participant: serializeParticipant(participant),
    participantToken,
  };
}

function getPrismaForLobby() {
  try {
    return getPrismaClient({ required: true });
  } catch {
    throw httpError(503, "Database is required for multiplayer lobbies.");
  }
}

async function findLobbyByCodeOrId(tx, codeOrId) {
  const normalizedCode = normalizeLobbyCode(codeOrId);
  const trimmed = String(codeOrId || "").trim();

  if (!normalizedCode && !trimmed) {
    return null;
  }

  return tx.multiplayerLobby.findFirst({
    include: lobbyWithParticipants,
    where: {
      OR: [
        { code: normalizedCode },
        { id: trimmed },
      ],
    },
  });
}

function existingParticipantForIdentity(participants, { clientId, userId }) {
  const matches = (participants || []).filter(
    (participant) =>
      (clientId && participant.clientId === clientId) ||
      (userId && participant.userId === userId),
  );
  const distinctParticipantIds = new Set(matches.map((participant) => participant.id));

  if (distinctParticipantIds.size > 1) {
    throw httpError(409, "The supplied multiplayer identity is linked to multiple participants.");
  }

  return matches[0] || null;
}

async function participantForCredential(tx, lobby, { participantId, participantToken }) {
  const participant = await authenticateParticipantToken(tx, lobby.participants, {
    participantId,
    participantToken,
  });

  if (!participant) {
    throw httpError(403, "Invalid participant credentials.");
  }

  return participant;
}

async function normalizeLobbyHost(tx, lobby, participants, { status = lobby.status } = {}) {
  const activeParticipants = [...(participants || [])]
    .filter((participant) => participant.isActive)
    .sort(
      (first, second) =>
        new Date(first.joinedAt).getTime() - new Date(second.joinedAt).getTime() ||
        first.id.localeCompare(second.id),
    );
  const nextHost = activeParticipants.find((participant) => participant.isHost) || activeParticipants[0] || null;

  await tx.multiplayerParticipant.updateMany({
    data: { isHost: false },
    where: {
      isHost: true,
      lobbyId: lobby.id,
    },
  });

  if (nextHost) {
    await tx.multiplayerParticipant.update({
      data: { isHost: true },
      where: { id: nextHost.id },
    });
  }

  await tx.multiplayerLobby.update({
    data: {
      abandonedAt: status === LOBBY_STATUSES.ABANDONED ? new Date() : null,
      hostUserId: nextHost ? nextHost.userId || nextHost.clientId : null,
      lastActivityAt: new Date(),
      stateVersion: { increment: 1 },
      status,
    },
    where: { id: lobby.id },
  });

  if (lobby.game?.id && lobby.game.status === "active") {
    await tx.multiplayerGame.update({
      data: { stateVersion: { increment: 1 } },
      where: { id: lobby.game.id },
    });
  }

  const previousHost = (lobby.participants || []).find((participant) => participant.isHost);

  if (previousHost?.id && nextHost?.id && previousHost.id !== nextHost.id) {
    observeMultiplayerEvent("host_transferred", {
      lobbyId: safeIdentifier(lobby.id),
      participantId: safeIdentifier(nextHost.id),
    });
  }

  return nextHost?.id || null;
}

async function reactivateExistingParticipant(tx, lobby, participant, identity) {
  const { participantTokenHash, rawToken } = issueParticipantToken();
  const updatedParticipant = await tx.multiplayerParticipant.update({
    data: {
      clientId: participant.clientId || identity.clientId,
      isActive: true,
      leftAt: null,
      participantTokenHash,
      sessionToken: null,
      userId: participant.userId || identity.userId,
    },
    where: { id: participant.id },
  });
  const interimLobby = await tx.multiplayerLobby.findUniqueOrThrow({
    include: lobbyWithParticipants,
    where: { id: lobby.id },
  });

  await normalizeLobbyHost(tx, interimLobby, interimLobby.participants);

  const updatedLobby = await tx.multiplayerLobby.findUniqueOrThrow({
    include: lobbyWithParticipants,
    where: { id: lobby.id },
  });
  const finalParticipant = updatedLobby.participants.find((candidate) => candidate.id === updatedParticipant.id);

  observeMultiplayerEvent("participant_reactivated", {
    lobbyId: safeIdentifier(lobby.id),
    participantId: safeIdentifier(updatedParticipant.id),
  });

  return responseForParticipant(updatedLobby, finalParticipant, rawToken);
}

async function createMultiplayerLobby({ clientId, hostName, settings, userId }) {
  const prisma = getPrismaForLobby();
  const normalizedClientId = normalizeClientId(clientId);
  const normalizedUserId = normalizeClientId(userId);
  const hostUserId = normalizedUserId || normalizedClientId;

  requireParticipantIdentity(normalizedClientId, normalizedUserId);

  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await runSerializableTransaction(prisma, async (tx) => {
        const code = await generateUniqueLobbyCode(tx);
        const { participantTokenHash, rawToken } = issueParticipantToken();
        const lobby = await tx.multiplayerLobby.create({
          data: {
            code,
            hostUserId,
            settings: normalizeMultiplayerSettings(settings),
            participants: {
              create: {
                clientId: normalizedClientId,
                isActive: true,
                isHost: true,
                name: normalizeName(hostName, "Host"),
                participantTokenHash,
                sessionToken: null,
                userId: normalizedUserId,
              },
            },
          },
          include: lobbyWithParticipants,
        });

        observeMultiplayerEvent("lobby_created", {
          lobbyId: safeIdentifier(lobby.id),
          participantCount: 1,
        });

        return responseForParticipant(lobby, lobby.participants[0], rawToken);
      });
    } catch (error) {
      if (!isUniqueConstraintError(error) || attempt === MAX_TRANSACTION_ATTEMPTS - 1) {
        throw error;
      }
    }
  }

  throw httpError(500, "Unable to create a multiplayer lobby.");
}

async function joinMultiplayerLobby({ clientId, code, playerName, userId }) {
  const prisma = getPrismaForLobby();
  const lobbyLookup = String(code || "").trim();
  const normalizedClientId = normalizeClientId(clientId);
  const normalizedUserId = normalizeClientId(userId);
  const identity = { clientId: normalizedClientId, userId: normalizedUserId };

  if (!normalizeLobbyCode(lobbyLookup)) {
    throw httpError(400, "Lobby code is required.");
  }

  requireParticipantIdentity(normalizedClientId, normalizedUserId);

  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      return await runSerializableTransaction(prisma, async (tx) => {
        const lobby = await findLobbyByCodeOrId(tx, lobbyLookup);

        if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
          throw httpError(404, "Lobby not found.");
        }

        const existingParticipant = existingParticipantForIdentity(lobby.participants, identity);

        if (existingParticipant) {
          return reactivateExistingParticipant(tx, lobby, existingParticipant, identity);
        }

        if (lobby.status !== LOBBY_STATUSES.WAITING) {
          throw httpError(409, "This lobby has already started.");
        }

        const { participantTokenHash, rawToken } = issueParticipantToken();
        const participant = await tx.multiplayerParticipant.create({
          data: {
            clientId: normalizedClientId,
            isActive: true,
            lobbyId: lobby.id,
            name: normalizeName(playerName, "Player"),
            participantTokenHash,
            sessionToken: null,
            userId: normalizedUserId,
          },
        });

        await tx.multiplayerLobby.update({
          data: {
            lastActivityAt: new Date(),
            stateVersion: { increment: 1 },
          },
          where: { id: lobby.id },
        });

        const updatedLobby = await tx.multiplayerLobby.findUniqueOrThrow({
          include: lobbyWithParticipants,
          where: { id: lobby.id },
        });

        observeMultiplayerEvent("participant_joined", {
          lobbyId: safeIdentifier(lobby.id),
          participantId: safeIdentifier(participant.id),
        });

        return responseForParticipant(updatedLobby, participant, rawToken);
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }

      try {
        const recoveredResponse = await runSerializableTransaction(prisma, async (tx) => {
          const lobby = await findLobbyByCodeOrId(tx, lobbyLookup);

          if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
            throw httpError(404, "Lobby not found.");
          }

          const existingParticipant = existingParticipantForIdentity(lobby.participants, identity);

          return existingParticipant
            ? reactivateExistingParticipant(tx, lobby, existingParticipant, identity)
            : null;
        });

        if (recoveredResponse) {
          return recoveredResponse;
        }
      } catch (recoveryError) {
        if (!isUniqueConstraintError(recoveryError)) {
          throw recoveryError;
        }
      }

      if (attempt === MAX_TRANSACTION_ATTEMPTS - 1) {
        throw httpError(409, "Unable to establish a unique participant session.");
      }
    }
  }

  throw httpError(409, "Unable to join this multiplayer lobby.");
}

async function getMultiplayerLobby(codeOrId) {
  const prisma = getPrismaForLobby();
  const lobby = await findLobbyByCodeOrId(prisma, codeOrId);

  if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
    throw httpError(404, "Lobby not found.");
  }

  return serializeLobby(lobby);
}

async function leaveMultiplayerLobby({ lobbyId, participantId, participantToken }) {
  const prisma = getPrismaForLobby();

  return runSerializableTransaction(prisma, async (tx) => {
    const lobby = await tx.multiplayerLobby.findUnique({
      include: lobbyWithParticipants,
      where: { id: String(lobbyId || "") },
    });

    if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
      throw httpError(404, "Lobby not found.");
    }

    const participant = await participantForCredential(tx, lobby, { participantId, participantToken });

    if (lobby.status === LOBBY_STATUSES.WAITING) {
      await tx.multiplayerParticipant.delete({ where: { id: participant.id } });

      const remainingParticipants = lobby.participants.filter((candidate) => candidate.id !== participant.id);
      const nextStatus = remainingParticipants.some((candidate) => candidate.isActive)
        ? lobby.status
        : LOBBY_STATUSES.ABANDONED;

      await normalizeLobbyHost(tx, lobby, remainingParticipants, { status: nextStatus });
    } else {
      await tx.multiplayerParticipant.update({
        data: {
          isActive: false,
          isHost: false,
          leftAt: new Date(),
        },
        where: { id: participant.id },
      });

      const remainingParticipants = lobby.participants
        .filter((candidate) => candidate.id !== participant.id)
        .map((candidate) => ({ ...candidate, isActive: Boolean(candidate.isActive) }));

      await normalizeLobbyHost(tx, lobby, remainingParticipants);
    }

    const updatedLobby = await tx.multiplayerLobby.findUniqueOrThrow({
      include: lobbyWithParticipants,
      where: { id: lobby.id },
    });

    observeMultiplayerEvent("participant_left", {
      lobbyId: safeIdentifier(lobby.id),
      participantId: safeIdentifier(participant.id),
    });

    return serializeLobby(updatedLobby);
  });
}

async function startMultiplayerLobby({ lobbyId, participantId, participantToken }) {
  const prisma = getPrismaForLobby();

  return runSerializableTransaction(prisma, async (tx) => {
    const lobby = await tx.multiplayerLobby.findUnique({
      include: lobbyWithParticipants,
      where: { id: String(lobbyId || "") },
    });

    if (!lobby || lobby.status === LOBBY_STATUSES.ABANDONED) {
      throw httpError(404, "Lobby not found.");
    }

    const participant = await participantForCredential(tx, lobby, { participantId, participantToken });

    if (!participant.isActive || !participant.isHost) {
      throw httpError(403, "Only the active host can start this lobby.");
    }

    if (lobby.status !== LOBBY_STATUSES.WAITING) {
      return serializeLobby(lobby);
    }

    const updatedLobby = await tx.multiplayerLobby.update({
      data: {
        lastActivityAt: new Date(),
        stateVersion: { increment: 1 },
        status: LOBBY_STATUSES.STARTED,
      },
      include: lobbyWithParticipants,
      where: { id: lobby.id },
    });

    return serializeLobby(updatedLobby);
  });
}

module.exports = {
  LOBBY_STATUSES,
  createMultiplayerLobby,
  generateLobbyCode,
  getMultiplayerLobby,
  joinMultiplayerLobby,
  leaveMultiplayerLobby,
  normalizeLobbyCode,
  startMultiplayerLobby,
};
