export function parseEmojiKey(rawValue) {
  const value = rawValue.trim();
  const match = value.match(/<?a?:?([^:>]+):([0-9]+)>?/);
  return match ? `${match[1]}:${match[2]}` : value;
}

// Custom emojis are matched by ID so that renaming one keeps its weight.
function weightKey(emojiKey) {
  return emojiKey.split(":").pop();
}

// Parses "emoji=weight,emoji=weight". Invalid items are skipped with a warning.
export function parseReactionWeights(rawList) {
  const weights = new Map();
  for (const item of (rawList || "").split(",")) {
    if (!item.trim()) continue;
    const separator = item.lastIndexOf("=");
    const emoji = item.slice(0, Math.max(separator, 0)).trim();
    const rawWeight = item.slice(separator + 1).trim();
    const weight = Number(rawWeight);
    if (!emoji || !rawWeight || !Number.isFinite(weight) || weight < 0) {
      console.warn(`Ignoring invalid REACTION_WEIGHTS item: ${item.trim()}`);
      continue;
    }
    weights.set(weightKey(parseEmojiKey(emoji)), weight);
  }
  return weights;
}

const REACTION_WEIGHTS = parseReactionWeights(process.env.REACTION_WEIGHTS);

function positiveWeight(emojiKey) {
  return REACTION_WEIGHTS.get(weightKey(emojiKey)) ?? 1;
}

// Normalized = one vote per user: a user with only positive reactions counts
// once as positive (at their highest emoji weight), only negative once as
// negative, and a user with both cancels out.
export function getNormalizedReactionCounts(entry) {
  let positive = 0;
  let negative = 0;
  Object.values(entry?.userReactions || {}).forEach((state) => {
    const hasPositive = (state?.positive?.length || 0) > 0;
    const hasNegative = (state?.negative?.length || 0) > 0;
    if (hasPositive && !hasNegative)
      positive += Math.max(...state.positive.map(positiveWeight));
    else if (hasNegative && !hasPositive) negative += 1;
  });
  // Avoid float noise such as 0.30000000000000004 with weights like 0.1.
  return { positive: roundScore(positive), negative };
}

export function scoreFromEntry(entry) {
  const { positive, negative } = getNormalizedReactionCounts(entry);
  return roundScore(positive - negative);
}

export function roundScore(value) {
  return Math.round(value * 100) / 100;
}
