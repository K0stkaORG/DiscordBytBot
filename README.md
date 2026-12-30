# Reaction Leaderboard Bot

This Discord bot monitors reactions in a specific channel, classifies them as positive or negative, and posts a weekly leaderboard with the top-scoring posts.

## Features

- Track reactions across multiple channels
- Configure positive and negative reaction sets
- Weekly summary message with best/worst authors and posts
- Threaded leaderboard with full author rankings, top posts, and worst posts
- Persistent storage in `data/leaderboard.json`
- Self-hostable with Docker

## Requirements

- A Discord application with a bot user
- Enabled **Message Content Intent** (so the bot can summarize post content)
- Bot permissions in the target channel:
  - View Channel
  - Read Message History
  - Read Messages
  - Add Reactions (optional)
  - Send Messages
  - Embed Links

## Configuration

Copy `.env.example` to `.env` and fill in values:

- `DISCORD_TOKEN` (required)
- `TARGET_CHANNEL_IDS` (required, comma-separated)
- `SUMMARY_CHANNEL_ID` (required)
- `NEGATIVE_REACTIONS` (comma-separated; all other reactions count as positive)
- `IGNORED_REACTIONS` (comma-separated; excluded entirely)
- `REACTION_WEIGHTS` (optional, comma-separated `emoji=weight` for positive reactions, e.g. `seenit:123456789012345678=0.25`)
- `ADMIN_USER_ID` (optional, Discord user who can use the admin commands)
- `INSTANCE_NAME` (optional, name shown in admin messages)
- `COMMAND_SUFFIX` (optional, e.g. `-staging`; must differ between instances that share a bot token)
- `WRAPPED_DELIVERY` (optional, `off`, `admin` or `everyone`; default `off`)
- `WRAPPED_SEND_AT` (optional, `MM-DD HH:mm`, default `12-31 18:00`)
- `LEADERBOARD_CRON` (optional, default `0 9 * * 1`)
- `CRON_TIMEZONE` (optional, IANA tz like `Europe/Prague`; defaults to server time zone)
- `LEADERBOARD_LIMIT` (optional, default `10`)
- `WORST_POST_LIMIT` (optional, default `3`)
- `KVIK_REACTION` (optional, emoji that marks a post for Kvík of the week)
- `KVIK_CRON` (optional, schedule for Kvík of the week)
- `KVIK_TITLE` (optional, title for the Kvík of the week post)
- `MESSAGE_CONTENT_INTENT` (optional, set to `true` only if you enabled the Message Content Intent)

Negative reaction values accept unicode or custom emojis. Custom emojis can be provided as either `name:id` or the full `<:name:id>` format.

## Local development (Bun)

```BytBot/README.md#L33-41
bun install
cp .env.example .env
# edit .env with your values
bun run start
```

## Docker

```BytBot/README.md#L45-50
cp .env.example .env
# edit .env with your values
docker compose up -d --build
```

Data is persisted to `./data` via the Docker volume defined in `docker-compose.yml`.

## Wrapped

From 2027 on, everyone who received or gave a tracked reaction gets a yearly DM with their highlights. Data is kept in `data/wrapped-<year>.json`, separate from the weekly leaderboard, and contains no message text. Posts count towards the year they were created in.

The admin gets a DM a day before sending. Nothing is sent until that DM has gone through, and the admin always gets a full 24 hours to check. If the bot is offline or the wrapped is on hold, it can still go out up to 31 days late.

Admin commands, only in DMs with the bot:

- `/status`: bot and wrapped state
- `/wrapped preview [user_id] [year]`: the wrapped a person would get
- `/wrapped stats [year]`: collected data, recipients and failed DMs
- `/wrapped hold [year]` and `/wrapped release [year]`: stop or allow sending

## Notes

- Scoring is per user per message:
  - If a user reacts only with positive emojis, the message gets +1.
  - `REACTION_WEIGHTS` can make a positive emoji worth more or less than +1. If a user adds several positive emojis, only the highest weight counts.
  - If a user reacts only with negative emojis, the message gets -1.
  - If a user uses both positive and negative emojis, it counts as 0.
  - Reactions from the message author are ignored.
  - Ignored emojis are excluded from scoring entirely.
- Reaction breakdowns in the leaderboards are normalized the same way (one vote per user), so someone reacting multiple times still counts once.
- Worst post and worst author are ranked by most negative reactions (normalized), with the score and message age as tie-breakers.
- Kvík of the week posts are collected when the configured reaction is present, and sent on the configured cron schedule.
- The bot only tracks reactions while it is running. If you want to backfill historical data, let me know and I can add a one-time sync.
- Leaderboard scheduling uses `CRON_TIMEZONE` when provided; otherwise it uses the container/server time zone.
