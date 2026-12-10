const { BASE_ACCOLADE_WEIGHTS } = require("./accoladeWeights");

const ACCOLADE_WEIGHTS = BASE_ACCOLADE_WEIGHTS;
const ACCOLADE_WEIGHT_ENTRIES = Object.entries(ACCOLADE_WEIGHTS);
const LEGACY_ENGINE_FACTORS = {
  // Raised from 0.2 to 0.6 to make the drop-off over time aggressive
  descentExponent: 0.6, 
  // Raised to keep the base bonus significant at low seasons
  descentNumerator: 5.5, 
  // Lowered so longevity doesn't kick back in too early
  ascentMultiplier: 0.001, 
  densityBonusMultiplier: 0.1,
};

function numericAccoladeValue(value) {
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }

  const numeric = Number(value || 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function calculateLegacyScoreBreakdown(
  accolades = {},
  engineFactors = LEGACY_ENGINE_FACTORS,
  weights = ACCOLADE_WEIGHTS,
) {
  let basePoints = 0;
  const contributions = [];
  const weightEntries = weights === ACCOLADE_WEIGHTS ? ACCOLADE_WEIGHT_ENTRIES : Object.entries(weights || {});

  for (const [key, rawWeight] of weightEntries) {
    const count = numericAccoladeValue(accolades[key]);
    const weight = Number(rawWeight || 0);
    const points = count * weight;

    basePoints += points;

    if (count > 0 || points !== 0) {
      contributions.push({
        key,
        count,
        weight,
        basePoints: Number(points.toFixed(4)),
      });
    }
  }

  const {
    descentNumerator,
    descentExponent,
    ascentMultiplier,
    densityBonusMultiplier,
  } = engineFactors;
  const seasons = Math.max(numericAccoladeValue(accolades.seasons_played), 1);
  const descent = descentNumerator / Math.pow(seasons, descentExponent);
  const ascent = ascentMultiplier * seasons;
  const uShapeModifier = descent + ascent;
  const densityBonus = basePoints * uShapeModifier * densityBonusMultiplier;
  const totalLegacyScore = basePoints + densityBonus;

  return {
    basePoints,
    contributions,
    seasons,
    descent,
    ascent,
    uShapeModifier,
    densityBonus,
    totalLegacyScore,
  };
}

function calculateLegacyPoints(accolades = {}) {
  const { totalLegacyScore } = calculateLegacyScoreBreakdown(accolades);

  return Number(totalLegacyScore.toFixed(2));
}

function applyLegacyPoints(players) {
  return players.map((player) => ({
    ...player,
    legacy_points: calculateLegacyPoints(player.accolades),
  }));
}

module.exports = {
  ACCOLADE_WEIGHTS,
  BASE_ACCOLADE_WEIGHTS,
  LEGACY_ENGINE_FACTORS,
  applyLegacyPoints,
  calculateLegacyScoreBreakdown,
  calculateLegacyPoints,
};
