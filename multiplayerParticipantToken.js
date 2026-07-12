"use strict";

const { createHash, randomBytes, timingSafeEqual } = require("crypto");

function normalizeParticipantToken(value) {
  const token = String(value || "").trim();

  return token ? token.slice(0, 256) : null;
}

function generateParticipantToken() {
  return randomBytes(32).toString("base64url");
}

function hashParticipantToken(token) {
  const normalized = normalizeParticipantToken(token);

  return normalized ? createHash("sha256").update(normalized).digest() : null;
}

function safeBufferEqual(first, second) {
  const actual = Buffer.isBuffer(first) ? first : Buffer.from(first || []);
  const expected = Buffer.isBuffer(second) ? second : Buffer.from(second || []);

  return actual.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
}

function participantTokenMatches(participant, suppliedToken) {
  const normalized = normalizeParticipantToken(suppliedToken);

  if (!normalized) {
    return { legacy: false, matches: false };
  }

  if (participant?.participantTokenHash) {
    return {
      legacy: false,
      matches: safeBufferEqual(participant.participantTokenHash, hashParticipantToken(normalized)),
    };
  }

  return {
    legacy: true,
    matches: safeBufferEqual(
      Buffer.from(String(participant?.sessionToken || "")),
      Buffer.from(normalized),
    ),
  };
}

async function authenticateParticipantToken(tx, participants, credentials = {}) {
  const participantId = String(credentials.participantId || "").trim();
  const participantToken = normalizeParticipantToken(credentials.participantToken);

  if (!participantToken) {
    return null;
  }

  for (const participant of participants || []) {
    if (participantId && participant.id !== participantId) {
      continue;
    }

    const result = participantTokenMatches(participant, participantToken);

    if (!result.matches) {
      continue;
    }

    if (result.legacy) {
      const participantTokenHash = hashParticipantToken(participantToken);

      await tx.multiplayerParticipant.update({
        data: {
          participantTokenHash,
          sessionToken: null,
        },
        where: { id: participant.id },
      });
      participant.participantTokenHash = participantTokenHash;
      participant.sessionToken = null;
    }

    return participant;
  }

  return null;
}

function issueParticipantToken() {
  const rawToken = generateParticipantToken();

  return {
    participantTokenHash: hashParticipantToken(rawToken),
    rawToken,
  };
}

module.exports = {
  authenticateParticipantToken,
  generateParticipantToken,
  hashParticipantToken,
  issueParticipantToken,
  normalizeParticipantToken,
  participantTokenMatches,
};
