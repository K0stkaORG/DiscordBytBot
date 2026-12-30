import fs from "fs/promises";
import { Routes } from "discord.js";
import { FIRST_WRAPPED_YEAR } from "./wrapped.js";

const SUBCOMMAND = 1;
const STRING = 3;
const INTEGER = 4;
const BOT_DM_CONTEXT = 1;

const yearOption = {
  type: INTEGER,
  name: "year",
  description: "Defaults to the current year",
  min_value: 2026,
  max_value: 2100,
};

function commandDefinitions(suffix) {
  return [
    { name: `status${suffix}`, description: "Bot status (admin only)" },
    {
      name: `wrapped${suffix}`,
      description: "Wrapped tools (admin only)",
      options: [
        {
          type: SUBCOMMAND,
          name: "preview",
          description: "Show the wrapped a person would get",
          options: [
            {
              type: STRING,
              name: "user_id",
              description: "Discord user ID, defaults to you",
            },
            yearOption,
          ],
        },
        {
          type: SUBCOMMAND,
          name: "stats",
          description: "Show collected data and delivery progress",
          options: [yearOption],
        },
        {
          type: SUBCOMMAND,
          name: "hold",
          description: "Stop a year's wrapped from being sent",
          options: [yearOption],
        },
        {
          type: SUBCOMMAND,
          name: "release",
          description: "Allow a held wrapped to be sent",
          options: [yearOption],
        },
      ],
    },
  ].map((command) => ({ ...command, contexts: [BOT_DM_CONTEXT] }));
}

// Upserts one by one: replacing the whole list would remove the commands of
// other instances that share this bot account.
export async function registerAdminCommands(client, suffix) {
  for (const body of commandDefinitions(suffix)) {
    await client.rest.post(Routes.applicationCommands(client.application.id), {
      body,
    });
  }
}

async function readRevision() {
  try {
    const head = (await fs.readFile(".git/HEAD", "utf-8")).trim();
    const hash = head.startsWith("ref: ")
      ? await fs.readFile(`.git/${head.slice(5)}`, "utf-8")
      : head;
    return hash.trim().slice(0, 7);
  } catch {
    return "unknown";
  }
}

const time = (timestamp, style = "f") =>
  `<t:${Math.floor(timestamp / 1000)}:${style}>`;

function wrappedState(year, info) {
  if (info.completedAt) return `sent ${time(info.completedAt)}`;
  if (year < FIRST_WRAPPED_YEAR)
    return `test data only, first wrapped is ${FIRST_WRAPPED_YEAR}`;
  if (!info.scheduled) return "sending is off";
  if (info.held) return "⏸️ on hold";
  return `admin check ${time(info.previewSentAt || info.previewAt)}, sending ${time(info.sendAt)}`;
}

export function createAdminHandler({
  client,
  adminUserId,
  suffix,
  instanceName,
  wrapped,
  getStatusLines,
}) {
  async function status() {
    const year = wrapped.currentYear();
    const info = await wrapped.info(year);
    return [
      `**${instanceName}** is online`,
      `Version: ${await readRevision()}`,
      `Started: ${time(client.readyTimestamp, "R")}`,
      `Ping: ${client.ws.ping} ms`,
      `Memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
      ...getStatusLines(),
      `Wrapped ${year}: ${info.posts} posts, ${info.people} people, delivery: ${info.delivery}`,
      `Wrapped schedule: ${wrappedState(year, info)}`,
    ].join("\n");
  }

  async function stats(year) {
    const info = await wrapped.info(year);
    return [
      `**Wrapped ${year}** (${instanceName})`,
      `State: ${wrappedState(year, info)}`,
      `Collected: ${info.posts} posts, ${info.people} people`,
      `Recipients: ${info.recipients} (delivery: ${info.delivery})`,
      `Sent: ${info.sent}, failed: ${info.failed.length}`,
      ...info.failed
        .slice(0, 10)
        .map(([id, { error }]) => `- <@${id}>: ${error.slice(0, 80)}`),
      "Top authors:",
      ...info.top.map((item) => `#${item.rank} <@${item.userId}>: ${item.score}`),
    ].join("\n");
  }

  async function runWrapped(interaction) {
    const year = interaction.options.getInteger("year") ?? wrapped.currentYear();
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === "stats") return { content: await stats(year) };
    if (subcommand === "hold" || subcommand === "release") {
      const info = await wrapped.info(year);
      if (info.completedAt)
        return { content: `Wrapped ${year} has already been sent.` };
      await wrapped.setHeld(year, subcommand === "hold");
      return {
        content: `Wrapped ${year}: ${wrappedState(year, await wrapped.info(year))}`,
      };
    }

    const rawId = interaction.options.getString("user_id");
    const userId = rawId ? rawId.match(/\d{17,20}/)?.[0] : adminUserId;
    if (!userId) return { content: "That is not a Discord user ID." };
    const summary = (await wrapped.summaries(year)).get(userId);
    if (!summary)
      return { content: `No ${year} wrapped data for <@${userId}>.` };
    return {
      content: `Wrapped ${year} for <@${userId}>:`,
      embeds: [await wrapped.buildEmbed(year, summary)],
    };
  }

  return async function handleInteraction(interaction) {
    if (!interaction.isChatInputCommand()) return;
    // Commands of other instances sharing this bot account arrive here too.
    const isStatus = interaction.commandName === `status${suffix}`;
    if (!isStatus && interaction.commandName !== `wrapped${suffix}`) return;

    try {
      if (interaction.inGuild() || interaction.user.id !== adminUserId) {
        await interaction.reply({
          content: "Only the bot admin can use this.",
          ephemeral: true,
        });
        return;
      }
      await interaction.deferReply();
      const reply = isStatus
        ? { content: await status() }
        : await runWrapped(interaction);
      await interaction.editReply({ ...reply, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error("Admin command failed:", error);
      if (interaction.deferred)
        await interaction
          .editReply({ content: `Command failed: ${error.message}` })
          .catch(() => {});
    }
  };
}
