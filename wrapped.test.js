import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "fs/promises";
import os from "os";
import path from "path";

process.env.REACTION_WEIGHTS = "<:seen:111>=0.25,👀=0.5,bad,👍=x,=2";
const { scoreFromEntry } = await import("./scoring.js");
const { createWrapped, parseDelivery, parseSendAt, sendTime, yearOf } =
  await import("./wrapped.js");
const { createAdminHandler } = await import("./admin.js");

const TZ = "Europe/Prague";
const ADMIN = "710044411035254864";
const at = (iso) => Date.parse(iso);
let dataDir;
let clock;
let dms;
let failing;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "wrapped-"));
  dms = [];
  failing = new Set();
});
afterEach(() => fs.rm(dataDir, { recursive: true }));

const client = {
  users: {
    fetch: async (id) => ({
      displayName: `name-${id}`,
      send: async (message) => {
        if (failing.has(id)) throw new Error("Cannot send messages");
        dms.push({ id, message });
      },
    }),
  },
};
const create = (options = {}) =>
  createWrapped({
    client,
    adminUserId: ADMIN,
    delivery: "everyone",
    sendAt: parseSendAt(""),
    timeZone: TZ,
    instanceName: "test",
    dataDir,
    now: () => clock,
    dmDelayMs: 0,
    ...options,
  });
const post = (messageId, authorId, date) => ({
  messageId,
  authorId,
  createdTimestamp: at(date),
  jumpUrl: `https://discord.com/${messageId}`,
});
const react = (wrapped, entry, userId, emojiKey, more = {}) =>
  wrapped.record({
    entry,
    userId,
    emojiKey,
    isNegative: false,
    direction: 1,
    ...more,
  });
async function seed(wrapped) {
  clock = at("2027-06-01T12:00:00Z");
  const first = post("1", "A", "2027-05-30T12:00:00Z");
  await react(wrapped, first, "B", "👍");
  await react(wrapped, first, ADMIN, "👍");
  await react(wrapped, post("2", "A", "2027-05-31T12:00:00Z"), "B", "seen:111");
  await react(wrapped, post("3", "B", "2027-05-31T12:00:00Z"), "A", "👎", {
    isNegative: true,
  });
}

test("reaction weights", () => {
  const score = (positive, negative = []) =>
    scoreFromEntry({ userReactions: { u: { positive, negative } } });
  expect(score(["renamed:111"])).toBe(0.25);
  expect(score(["👀"])).toBe(0.5);
  expect(score(["👍"])).toBe(1);
  expect(score(["seen:111", "👍"])).toBe(1);
  expect(score(["seen:111"], ["👎"])).toBe(0);
  expect(score([], ["👎"])).toBe(-1);
});

test("config and time zones", () => {
  expect(parseDelivery(undefined)).toBe("off");
  expect(parseDelivery("evryone")).toBe("off");
  expect(parseSendAt("02-31 10:00")).toEqual(parseSendAt(""));
  expect(sendTime(2027, parseSendAt(""), TZ)).toBe(at("2027-12-31T17:00:00Z"));
  expect(sendTime(2027, parseSendAt("07-01 18:00"), TZ)).toBe(
    at("2027-07-01T16:00:00Z"),
  );
  expect(yearOf(at("2027-12-31T23:30:00Z"), TZ)).toBe(2028);
});

test("highlights, removal and reload from disk", async () => {
  const wrapped = await create();
  await seed(wrapped);
  await react(wrapped, post("3", "B", "2027-05-31T12:00:00Z"), "C", "👍");
  await react(wrapped, post("3", "B", "2027-05-31T12:00:00Z"), "C", "👍", {
    direction: -1,
  });
  await wrapped.flush();
  const all = await (await create()).summaries(2027);
  expect(all.has("C")).toBe(false);
  expect(all.get("A")).toMatchObject({
    posts: 2,
    score: 2.25,
    rank: 1,
    authorCount: 2,
    bestPost: { score: 2, jumpUrl: "https://discord.com/1" },
    received: { key: "👍", count: 2 },
    fans: { key: "B", count: 2 },
  });
  expect(all.get("B")).toMatchObject({ score: -1, rank: 2, bestPost: null });
  for (const summary of all.values())
    (await wrapped.buildEmbed(2027, summary)).toJSON();
});

test("admin notice comes a day before, then everyone once", async () => {
  let wrapped = await create();
  await seed(wrapped);
  clock = at("2027-12-30T16:59:00Z");
  await wrapped.tick();
  expect(dms).toHaveLength(0);
  clock = at("2027-12-30T17:00:00Z");
  await wrapped.tick();
  await wrapped.tick();
  expect(dms.map((dm) => dm.id)).toEqual([ADMIN]);
  await wrapped.flush();
  wrapped = await create();
  clock = at("2027-12-31T17:00:00Z");
  failing.add("B");
  await wrapped.tick();
  failing.clear();
  await wrapped.tick();
  await wrapped.tick();
  expect(dms.slice(1).map((dm) => dm.id).sort()).toEqual([ADMIN, "A", "B"].sort());
  expect((await wrapped.info(2027)).completedAt).toBe(clock);
});

test("late or failed notice still leaves the admin a day", async () => {
  const wrapped = await create();
  await seed(wrapped);
  clock = at("2027-12-31T20:00:00Z");
  failing.add(ADMIN);
  await wrapped.tick();
  expect(dms).toHaveLength(0);
  failing.clear();
  await wrapped.tick();
  clock = at("2028-01-01T19:59:00Z");
  await wrapped.tick();
  expect(dms).toHaveLength(1);
  clock = at("2028-01-01T20:00:00Z");
  await wrapped.tick();
  expect(dms).toHaveLength(4);
});

test("hold, admin-only, off and 2026 do not reach everyone", async () => {
  const held = await create();
  await seed(held);
  await held.flush();
  await held.setHeld(2027, true);
  clock = at("2027-12-30T17:00:00Z");
  await held.tick();
  clock = at("2027-12-31T17:00:00Z");
  await held.tick();
  expect(dms).toHaveLength(1);
  await held.setHeld(2027, false);

  const adminOnly = await create({ delivery: "admin" });
  await adminOnly.tick();
  expect(dms.map((dm) => dm.id)).toEqual([ADMIN, ADMIN]);

  await fs.rm(path.join(dataDir, "wrapped-state.json"));
  await (await create({ delivery: "off" })).tick();
  const early = await create();
  clock = at("2026-12-31T18:00:00Z");
  await early.tick();
  expect(dms).toHaveLength(2);
});

test("admin commands", async () => {
  const wrapped = await create();
  await seed(wrapped);
  const handle = createAdminHandler({
    client: { readyTimestamp: 1000, ws: { ping: 5 } },
    adminUserId: ADMIN,
    suffix: "-staging",
    instanceName: "staging",
    wrapped,
    getStatusLines: () => ["extra"],
  });
  const run = async (commandName, sub, userId = ADMIN, options = {}) => {
    let output = null;
    const respond = async (value) => void (output = value);
    await handle({
      isChatInputCommand: () => true,
      inGuild: () => false,
      commandName,
      user: { id: userId },
      options: {
        getSubcommand: () => sub,
        getInteger: () => null,
        getString: () => options.user_id ?? null,
      },
      deferReply: async () => {},
      reply: respond,
      editReply: respond,
    });
    return output;
  };
  expect(await run("status")).toBe(null);
  expect((await run("status-staging", null, "B")).content).toContain("Only");
  expect((await run("status-staging")).content).toContain("3 posts, 3 people");
  expect((await run("wrapped-staging", "stats")).content).toContain("#1 <@A>");
  expect((await run("wrapped-staging", "preview")).embeds).toHaveLength(1);
  expect(
    (await run("wrapped-staging", "preview", ADMIN, { user_id: "x" })).content,
  ).toContain("not a Discord");
  expect((await run("wrapped-staging", "hold")).content).toContain("on hold");
  expect((await run("wrapped-staging", "release")).content).toContain("sending");
});
