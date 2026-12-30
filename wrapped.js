import fs from "fs/promises";
import path from "path";
import { EmbedBuilder } from "discord.js";
import { roundScore, scoreFromEntry } from "./scoring.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 60 * 1000;
const SAVE_DELAY_MS = 15 * 1000;
const DM_DELAY_MS = 1500;
const MAX_DM_ATTEMPTS = 3;
// An unsent wrapped (bot offline, on hold) can still go out this long after its date.
const CATCH_UP_MS = 31 * DAY_MS;
export const FIRST_WRAPPED_YEAR = 2027;
const DELIVERY_MODES = new Set(["off", "admin", "everyone"]);
const DEFAULT_SEND_AT = { month: 12, day: 31, hour: 18, minute: 0 };

export function parseDelivery(rawValue) {
  const value = (rawValue || "off").trim().toLowerCase();
  if (DELIVERY_MODES.has(value)) return value;
  console.warn(`Invalid WRAPPED_DELIVERY "${rawValue}", using "off".`);
  return "off";
}

// Parses "MM-DD HH:mm".
export function parseSendAt(rawValue) {
  if (!rawValue?.trim()) return DEFAULT_SEND_AT;
  const match = rawValue.trim().match(/^(\d\d)-(\d\d) (\d\d):(\d\d)$/);
  if (match) {
    const [month, day, hour, minute] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(2027, month - 1, day, hour, minute));
    if (
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day &&
      date.getUTCHours() === hour &&
      date.getUTCMinutes() === minute
    )
      return { month, day, hour, minute };
  }
  console.warn(`Invalid WRAPPED_SEND_AT "${rawValue}", using "12-31 18:00".`);
  return DEFAULT_SEND_AT;
}

function zoneOffset(timestamp, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(timestamp)
      .map(({ type, value }) => [type, Number(value)]),
  );
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(timestamp / 1000) * 1000;
}

export function yearOf(timestamp, timeZone) {
  return new Date(timestamp + zoneOffset(timestamp, timeZone)).getUTCFullYear();
}

export function sendTime(year, { month, day, hour, minute }, timeZone) {
  const wallClock = Date.UTC(year, month - 1, day, hour, minute);
  const guess = wallClock - zoneOffset(wallClock, timeZone);
  return wallClock - zoneOffset(guess, timeZone);
}

function increment(map, key, amount = 1) {
  map.set(key, (map.get(key) || 0) + amount);
}

function topOf(map) {
  let best = null;
  for (const [key, count] of map) {
    if (!best || count > best.count) best = { key, count };
  }
  return best;
}

// Builds highlights for everyone who received or gave a reaction.
export function buildSummaries(messages) {
  const users = new Map();
  const user = (id) => {
    if (!users.has(id)) {
      users.set(id, {
        userId: id,
        posts: 0,
        score: 0,
        rank: null,
        authorCount: 0,
        bestPost: null,
        received: new Map(),
        given: new Map(),
        givenCount: 0,
        fans: new Map(),
        favourites: new Map(),
      });
    }
    return users.get(id);
  };

  for (const message of Object.values(messages)) {
    const reactors = Object.entries(message.userReactions);
    if (reactors.length === 0) continue;
    const author = message.authorId ? user(message.authorId) : null;
    if (author) {
      const score = scoreFromEntry(message);
      author.posts += 1;
      author.score = roundScore(author.score + score);
      if (score > 0 && (!author.bestPost || score > author.bestPost.score))
        author.bestPost = { score, jumpUrl: message.jumpUrl };
    }
    for (const [reactorId, state] of reactors) {
      const reactor = user(reactorId);
      for (const emoji of [...state.positive, ...state.negative]) {
        increment(reactor.given, emoji);
        reactor.givenCount += 1;
        if (author) increment(author.received, emoji);
      }
      if (author && state.positive.length > 0 && state.negative.length === 0) {
        increment(author.fans, reactorId);
        increment(reactor.favourites, message.authorId);
      }
    }
  }

  const authors = [...users.values()]
    .filter((item) => item.posts > 0)
    .sort((a, b) => b.score - a.score);
  authors.forEach((item, index) => {
    const previous = authors[index - 1];
    item.rank = previous?.score === item.score ? previous.rank : index + 1;
    item.authorCount = authors.length;
  });

  return new Map(
    [...users].map(([id, item]) => [
      id,
      {
        ...item,
        received: topOf(item.received),
        given: topOf(item.given),
        fans: topOf(item.fans),
        favourites: topOf(item.favourites),
      },
    ]),
  );
}

function formatEmoji(emojiKey) {
  return /:\d+$/.test(emojiKey) ? `<:${emojiKey}>` : emojiKey;
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(`${filePath}.tmp`, JSON.stringify(value));
  await fs.rename(`${filePath}.tmp`, filePath);
}

async function readJson(filePath, fallback) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    // Keep the unreadable file so it can be repaired by hand.
    const backup = `${filePath}.corrupt-${Date.now()}`;
    await fs.rename(filePath, backup);
    console.error(`Unreadable ${filePath}, moved to ${backup}:`, error);
    return fallback;
  }
}

export async function createWrapped({
  client,
  adminUserId,
  delivery,
  sendAt,
  timeZone,
  instanceName,
  commandSuffix = "",
  dataDir = "data",
  now = Date.now,
  dmDelayMs = DM_DELAY_MS,
}) {
  const statePath = path.join(dataDir, "wrapped-state.json");
  const state = await readJson(statePath, {});
  const years = new Map();
  const dirty = new Set();
  let saveTimer = null;
  let saveChain = Promise.resolve();
  let stateChain = Promise.resolve();
  let ticking = false;

  const currentYear = () => yearOf(now(), timeZone);
  const yearPath = (year) => path.join(dataDir, `wrapped-${year}.json`);

  function loadYear(year) {
    if (!years.has(year)) {
      const loading = readJson(yearPath(year), { messages: {} });
      loading.catch(() => years.delete(year));
      years.set(year, loading);
    }
    return years.get(year);
  }

  function yearState(year) {
    state[year] ??= { sent: {}, failed: {} };
    return state[year];
  }

  function saveState() {
    stateChain = stateChain
      .catch(() => {})
      .then(() => writeJson(statePath, state));
    return stateChain;
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    saveChain = saveChain
      .catch(() => {})
      .then(async () => {
        for (const year of [...dirty]) {
          dirty.delete(year);
          try {
            await writeJson(yearPath(year), await loadYear(year));
          } catch (error) {
            dirty.add(year);
            throw error;
          }
        }
      });
    return saveChain;
  }

  function markDirty(year) {
    dirty.add(year);
    saveTimer ??= setTimeout(() => {
      flush().catch((error) => {
        console.error("Failed to save wrapped data:", error);
        markDirty(year);
      });
    }, SAVE_DELAY_MS);
  }

  function newRecord(entry) {
    return {
      authorId: entry.authorId,
      jumpUrl: entry.jumpUrl,
      userReactions: {},
    };
  }

  // Posts belong to the year they were created in.
  async function record({ entry, userId, emojiKey, isNegative, direction }) {
    const year = yearOf(entry.createdTimestamp, timeZone);
    if (year < currentYear() - 1) return;
    const { messages } = await loadYear(year);
    if (!messages[entry.messageId]) {
      if (direction < 0) return;
      messages[entry.messageId] = newRecord(entry);
    }
    const message = messages[entry.messageId];
    const reactions = (message.userReactions[userId] ??= {
      positive: [],
      negative: [],
    });
    const list = isNegative ? "negative" : "positive";
    reactions[list] = reactions[list].filter((key) => key !== emojiKey);
    if (direction > 0) reactions[list].push(emojiKey);
    if (!reactions.positive.length && !reactions.negative.length)
      delete message.userReactions[userId];
    markDirty(year);
  }

  // Picks up posts the weekly leaderboard tracked before wrapped knew them.
  async function importEntries(entries) {
    for (const entry of entries) {
      const year = yearOf(entry.createdTimestamp, timeZone);
      if (year < currentYear() - 1) continue;
      const { messages } = await loadYear(year);
      if (messages[entry.messageId] || !entry.userReactions) continue;
      messages[entry.messageId] = {
        ...newRecord(entry),
        userReactions: structuredClone(entry.userReactions),
      };
      markDirty(year);
    }
  }

  async function summaries(year) {
    return buildSummaries((await loadYear(year)).messages);
  }

  async function userName(userId) {
    try {
      return (await client.users.fetch(userId)).displayName;
    } catch {
      return "someone mysterious";
    }
  }

  async function buildEmbed(year, summary) {
    const embed = new EmbedBuilder()
      .setTitle(`🎁 Your ${year} Wrapped`)
      .setColor(0xf1c40f)
      .setFooter({ text: "Thanks for the posts and reactions!" });
    const add = (name, value) => embed.addFields({ name, value, inline: true });

    if (summary.posts > 0) {
      add("📝 Posts with reactions", `${summary.posts}`);
      add("🏆 Total score", `${summary.score}`);
      add("📊 Rank", `#${summary.rank} of ${summary.authorCount}`);
    }
    if (summary.bestPost)
      add(
        "🌟 Best post",
        `[Jump to message](${summary.bestPost.jumpUrl}) (${summary.bestPost.score})`,
      );
    if (summary.received)
      add(
        "📥 Most received",
        `${formatEmoji(summary.received.key)} × ${summary.received.count}`,
      );
    if (summary.fans)
      add(
        "💛 Biggest fan",
        `${await userName(summary.fans.key)} (liked ${summary.fans.count})`,
      );
    if (summary.givenCount > 0) {
      add("👆 Reactions given", `${summary.givenCount}`);
      add(
        "😎 Favourite reaction",
        `${formatEmoji(summary.given.key)} × ${summary.given.count}`,
      );
    }
    if (summary.favourites)
      add(
        "🤝 Favourite author",
        `${await userName(summary.favourites.key)} (liked ${summary.favourites.count})`,
      );
    return embed;
  }

  // The admin always gets a full day to check, even if the notice was late.
  function schedule(year) {
    const planned = sendTime(year, sendAt, timeZone);
    const { previewSentAt } = state[year] || {};
    return {
      previewAt: planned - DAY_MS,
      sendAt: previewSentAt
        ? Math.max(planned, previewSentAt + DAY_MS)
        : planned,
      deadline: planned + CATCH_UP_MS,
    };
  }

  function recipientsOf(all) {
    if (delivery === "everyone") return [...all.keys()];
    if (delivery === "admin") return all.has(adminUserId) ? [adminUserId] : [];
    return [];
  }

  async function sendAdminNotice(year) {
    const all = await summaries(year);
    const recipients = recipientsOf(all);
    const sample = all.get(adminUserId) || all.values().next().value;
    const admin = await client.users.fetch(adminUserId);
    const when = Math.floor(
      Math.max(schedule(year).sendAt, now() + DAY_MS) / 1000,
    );
    await admin.send({
      content: [
        `🎁 **${year} Wrapped goes out <t:${when}:F>** (${instanceName})`,
        `Recipients: ${recipients.length} (delivery: ${delivery})`,
        `Check anyone's with \`/wrapped${commandSuffix} preview\`, or stop it with \`/wrapped${commandSuffix} hold\`.`,
        sample
          ? `Example, for ${await userName(sample.userId)}:`
          : "No data was collected this year.",
      ].join("\n"),
      embeds: sample ? [await buildEmbed(year, sample)] : [],
      allowedMentions: { parse: [] },
    });
    yearState(year).previewSentAt = now();
    await saveState();
  }

  async function sendAll(year) {
    const all = await summaries(year);
    const progress = yearState(year);
    let retry = false;

    for (const userId of recipientsOf(all)) {
      if (progress.held) return;
      if (progress.sent[userId]) continue;
      if (progress.failed[userId]?.attempts >= MAX_DM_ATTEMPTS) continue;
      try {
        const recipient = await client.users.fetch(userId);
        if (recipient.bot) continue;
        await recipient.send({
          embeds: [await buildEmbed(year, all.get(userId))],
          allowedMentions: { parse: [] },
        });
        progress.sent[userId] = now();
        delete progress.failed[userId];
      } catch (error) {
        const attempts = (progress.failed[userId]?.attempts || 0) + 1;
        progress.failed[userId] = { attempts, error: error.message };
        if (attempts < MAX_DM_ATTEMPTS) retry = true;
      }
      await saveState();
      await new Promise((resolve) => setTimeout(resolve, dmDelayMs));
    }

    if (retry) return;
    progress.completedAt = now();
    await saveState();
    console.log(
      `Wrapped ${year}: ${Object.keys(progress.sent).length} sent, ${Object.keys(progress.failed).length} failed.`,
    );
  }

  async function tick() {
    if (ticking || delivery === "off" || !adminUserId) return;
    ticking = true;
    try {
      const thisYear = currentYear();
      for (const year of [thisYear - 1, thisYear]) {
        if (year < FIRST_WRAPPED_YEAR || state[year]?.completedAt) continue;
        const times = schedule(year);
        if (now() < times.previewAt || now() > times.deadline) continue;
        if (!state[year]?.previewSentAt) await sendAdminNotice(year);
        else if (now() >= times.sendAt && !state[year].held)
          await sendAll(year);
      }
    } catch (error) {
      console.error("Wrapped run failed, retrying in a minute:", error);
    } finally {
      ticking = false;
    }
  }

  async function setHeld(year, held) {
    yearState(year).held = held;
    await saveState();
  }

  async function info(year) {
    const { messages } = await loadYear(year);
    const all = buildSummaries(messages);
    const progress = state[year] || {};
    return {
      ...schedule(year),
      delivery,
      scheduled: year >= FIRST_WRAPPED_YEAR && delivery !== "off",
      posts: Object.keys(messages).length,
      people: all.size,
      recipients: recipientsOf(all).length,
      previewSentAt: progress.previewSentAt || null,
      completedAt: progress.completedAt || null,
      held: Boolean(progress.held),
      sent: Object.keys(progress.sent || {}).length,
      failed: Object.entries(progress.failed || {}),
      top: [...all.values()]
        .filter((item) => item.rank)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 5),
    };
  }

  return {
    record,
    importEntries,
    summaries,
    buildEmbed,
    info,
    setHeld,
    tick,
    flush,
    currentYear,
    start: () => {
      tick();
      setInterval(tick, TICK_MS);
    },
  };
}
