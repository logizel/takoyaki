import { AttachmentBuilder, EmbedBuilder } from "discord.js";
import { getUser, getAllLogins, getTrackedChannelsByMode } from "../database.js";
import { getFreshAccessToken, RelinkRequiredError } from "../github-token.js";
import { renderStreakPng } from "../streak-image.js";
import { statusTracker } from "../status-tracker.js";

function statsErrorKind(err) {
  if (err instanceof RelinkRequiredError) return "github_auth";
  const message = String(err?.message ?? err ?? "");
  if (/GitHub API:\s*401/.test(message)) return "github_auth";
  if (/GitHub API:\s*(403|429)/.test(message)) return "github_rate_limited";
  if (/GitHub API/.test(message)) return "github_api";
  return "internal";
}

function failStats(err) {
  statusTracker.failCurrentCommand(statsErrorKind(err), err?.message ?? String(err));
}

function statsErrorMessage(err, fallback) {
  if (!(err instanceof RelinkRequiredError)) return fallback;
  return `❌ The GitHub link for **@${err.githubLogin}** has expired. Run \`/github link\` again to renew it.`;
}

function fmt(n) {
  return n.toLocaleString();
}

const GQL_QUERY = `
  query($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        contributionCalendar {
          totalContributions
        }
      }
    }
  }
`;

const GQL_CALENDAR = `
  query($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }
    }
  }
`;

async function fetchContributions(user, query, from, to) {
  const token = await getFreshAccessToken(user);
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      variables: { login: user.githubLogin, from, to },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new RelinkRequiredError(user.githubLogin);
  const body = await res.json();
  if (!res.ok || body.errors) {
    console.error(
      "GitHub API error:",
      res.status,
      JSON.stringify(body.errors || body),
    );
    throw new Error(`GitHub API: ${res.status}`);
  }
  return body.data.user.contributionsCollection.contributionCalendar;
}

async function fetchCommitCount(user, since, until) {
  const calendar = await fetchContributions(user, GQL_QUERY, since, until);
  return calendar.totalContributions || 0;
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function yearAgoStr() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

function dateStart(s) {
  return s + "T00:00:00Z";
}
function dateEnd(s) {
  return s + "T23:59:59Z";
}

async function generateStreakGrid(user) {
  const { weeks } = await fetchContributions(
    user,
    GQL_CALENDAR,
    dateStart(yearAgoStr()),
    dateEnd(todayStr()),
  );
  const commits = {};
  for (const week of weeks) {
    for (const day of week.contributionDays) {
      commits[day.date] = day.contributionCount;
    }
  }

  const now = new Date();
  const DAY = 24 * 60 * 60 * 1000;
  const toKey = (d) => d.toISOString().slice(0, 10);

  // Monday-aligned week columns covering the trailing 365 days, so each
  // labeled row holds its real weekday. Edge weeks are partial: days
  // outside the range stay null and render blank.
  const todayUTC = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  const rangeStart = new Date(todayUTC);
  rangeStart.setUTCDate(rangeStart.getUTCDate() - 181);
  const start = new Date(rangeStart);
  start.setUTCDate(
    start.getUTCDate() - ((rangeStart.getUTCDay() + 6) % 7),
  );
  const totalDays = Math.round((todayUTC - start) / DAY) + 1;
  const numCols = Math.ceil(totalDays / 7);

  const cells = Array.from({ length: 7 }, () => Array(numCols).fill(null));
  let total = 0;
  for (let i = 0; i < totalDays; i++) {
    const d = new Date(start.getTime() + i * DAY);
    if (d < rangeStart || d > todayUTC) continue;
    const count = commits[toKey(d)] || 0;
    cells[i % 7][Math.floor(i / 7)] = count;
    total += count;
  }

  // Current streak: consecutive active days ending today (or yesterday).
  let streak = 0;
  let cursor = new Date(todayUTC);
  if ((commits[toKey(cursor)] || 0) === 0) {
    cursor = new Date(cursor.getTime() - DAY);
  }
  while ((commits[toKey(cursor)] || 0) > 0) {
    streak++;
    cursor = new Date(cursor.getTime() - DAY);
  }

  // GitHub dark-mode greens; empty cells are #151b23 (see streak-image.js).
  const pngBuffer = renderStreakPng(cells, start);

  return { pngBuffer, total, streak };
}

export async function statsCommand(interaction) {
  await interaction.deferReply();

  const orgChannels = await getTrackedChannelsByMode(interaction.guildId, "org");
  if (orgChannels.length > 0) {
    statusTracker.failCurrentCommand("config", "org mode active");
    return interaction.editReply({ content: "❌ Stats are disabled in org mode." });
  }

  const sub = interaction.options.getSubcommand();

  if (sub === "me") {
    await statsMe(interaction);
  } else if (sub === "compare") {
    await statsCompare(interaction);
  } else if (sub === "top") {
    await statsTop(interaction);
  } else if (sub === "top-day") {
    await statsTopDay(interaction);
  } else if (sub === "streak") {
    await statsStreak(interaction);
  }
}

async function statsMe(interaction) {
  const user = await getUser(interaction.user.id);
  if (!user || !user.accessToken) {
    return interaction.editReply({
      content:
        "❌ No GitHub account linked or missing access token. Please run `/github link` again.",
    });
  }

  try {
    const today = todayStr();
    const yearAgo = yearAgoStr();

    const [yearCount, todayCount] = await Promise.all([
      fetchCommitCount(
        user,
        dateStart(yearAgo),
        dateEnd(today),
      ),
      fetchCommitCount(
        user,
        dateStart(today),
        dateEnd(today),
      ),
    ]);

    const embed = new EmbedBuilder()
      .setColor(0x24292e)
      .setTitle(`📊 Contribution Stats — @${user.githubLogin}`)
      .addFields(
        {
          name: "📅 Today",
          value: `**${fmt(todayCount)}** contributions`,
          inline: true,
        },
        {
          name: "📆 Past 365 days",
          value: `**${fmt(yearCount)}** contributions`,
          inline: true,
        },
        {
          name: "🏆 Daily average",
          value: `**${(yearCount / 365).toFixed(1)}** / day`,
          inline: true,
        },
      )
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (err) {
    failStats(err);
    console.error("Stats me error:", err);
    await interaction.editReply({
      content: statsErrorMessage(err, "❌ Failed to fetch commit stats from GitHub. Try again later."),
    });
  }
}

async function statsCompare(interaction) {
  const targetUser = interaction.options.getUser("user");
  if (!targetUser) {
    return interaction.editReply({
      content: "❌ Please specify a user to compare with.",
    });
  }

  const me = await getUser(interaction.user.id);
  const them = await getUser(targetUser.id);

  if (!me || !me.accessToken) {
    return interaction.editReply({
      content:
        "❌ You need to link your GitHub account first via `/github link`.",
    });
  }
  if (!them || !them.accessToken) {
    return interaction.editReply({
      content: "❌ That user hasn't linked their GitHub account.",
    });
  }

  try {
    const today = todayStr();
    const yearAgo = yearAgoStr();

    const [myYear, theirYear] = await Promise.all([
      fetchCommitCount(
        me,
        dateStart(yearAgo),
        dateEnd(today),
      ),
      fetchCommitCount(
        them,
        dateStart(yearAgo),
        dateEnd(today),
      ),
    ]);

    const diff = myYear - theirYear;
    const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
    const winner =
      diff > 0
        ? `<@${interaction.user.id}>`
        : diff < 0
          ? `<@${targetUser.id}>`
          : "Nobody";

    const embed = new EmbedBuilder()
      .setColor(0x24292e)
      .setTitle("📊 Contribution Comparison (Past 365 Days)")
      .setDescription(`${winner} is ahead!`)
      .addFields(
        {
          name: `@${me.githubLogin}`,
          value: `**${fmt(myYear)}** contributions`,
          inline: true,
        },
        {
          name: `@${them.githubLogin}`,
          value: `**${fmt(theirYear)}** contributions`,
          inline: true,
        },
        {
          name: "Difference",
          value: `**${sign}${fmt(Math.abs(diff))}**`,
          inline: true,
        },
      )
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (err) {
    failStats(err);
    console.error("Stats compare error:", err);
    await interaction.editReply({
      content: statsErrorMessage(err, "❌ Failed to fetch commit stats. Try again later."),
    });
  }
}

const memberCache = new Map();
const CACHE_TTL = 300000; // 5 minutes

async function filterGuildMembers(interaction, users) {
  const cacheKey = interaction.guildId;
  const cached = memberCache.get(cacheKey);
  
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return users.filter(u => cached.memberIds.has(u.discordId));
  }
  
  let members;
  let retries = 3;
  let delay = 1000;
  
  while (retries > 0) {
    try {
      members = await interaction.guild.members.fetch();
      break;
    } catch (error) {
      if (error.message.includes('rate limited') || error.code === 'GatewayRateLimitError') {
        const waitTime = error.data?.retry_after ? error.data.retry_after * 1000 : delay;
        await new Promise(resolve => setTimeout(resolve, waitTime));
        delay *= 2;
        retries--;
      } else {
        throw error;
      }
    }
  }
  
  if (!members) {
    return []; // Fail closed: never leak linked users outside the invoking guild
  }
  
  const memberIds = new Set(members.map(m => m.id));
  memberCache.set(cacheKey, {
    memberIds,
    timestamp: Date.now()
  });
  
  return users.filter(u => memberIds.has(u.discordId));
}

async function fetchLeaderboard(users, from, to) {
  const results = [];
  let failed = 0;
  for (const u of users) {
    try {
      const count = await fetchCommitCount(u, from, to);
      results.push({ discordId: u.discordId, count });
    } catch (err) {
      failed += 1;
      console.warn(`Leaderboard: skipped @${u.githubLogin}:`, err.message);
    }
  }
  results.sort((a, b) => b.count - a.count);
  return { results, failed };
}

const MEDALS = ["🥇", "🥈", "🥉"];

function describeLeaderboard(results, failed) {
  const lines = results.slice(0, 10).map((r, i) => {
    const unit = r.count === 1 ? "contribution" : "contributions";
    return `${MEDALS[i] ?? `#${i + 1}`} <@${r.discordId}> — **${fmt(r.count)}** ${unit}`;
  });
  if (results.length > 10) lines.push("", `... and ${results.length - 10} more`);
  if (failed > 0) lines.push("", failedNote(failed));
  return lines.join("\n");
}

function failedNote(failed) {
  return `⚠️ ${failed} member${failed === 1 ? "" : "s"} couldn't be loaded. Missing? Run \`/github link\` again.`;
}

async function showLeaderboard(interaction, { from, title, heading = "", includeZero, emptyMessage }) {
  const linked = (await getAllLogins()).filter((u) => u.accessToken);
  const members = await filterGuildMembers(interaction, linked);
  if (members.length === 0) {
    return interaction.editReply({ content: "❌ No one in this server has linked their GitHub account yet." });
  }

  const board = await fetchLeaderboard(members, dateStart(from), dateEnd(todayStr()));
  const results = includeZero ? board.results : board.results.filter((r) => r.count > 0);
  if (board.failed === members.length) {
    statusTracker.failCurrentCommand("github_api", "every leaderboard lookup failed");
    return interaction.editReply({ content: `❌ ${failedNote(board.failed)}` });
  }
  if (results.length === 0) {
    const note = board.failed > 0 ? `\n${failedNote(board.failed)}` : "";
    return interaction.editReply({ content: emptyMessage + note });
  }

  const embed = new EmbedBuilder()
    .setColor(0x24292e)
    .setTitle(title)
    .setDescription(heading + describeLeaderboard(results, board.failed))
    .setTimestamp();
  await interaction.editReply({ embeds: [embed] });
}

async function statsTop(interaction) {
  await showLeaderboard(interaction, {
    from: yearAgoStr(),
    title: "🏆 Contribution Leaderboard (Past 365 Days)",
    includeZero: true,
    emptyMessage: "📭 No contributions yet.",
  });
}

async function statsTopDay(interaction) {
  await showLeaderboard(interaction, {
    from: todayStr(),
    title: "📊 Today's Contribution Leaders",
    heading: `📅 **${todayStr()}**\n\n`,
    includeZero: false,
    emptyMessage: "📭 No contributions from anyone today yet.",
  });
}

async function statsStreak(interaction) {
  const user = await getUser(interaction.user.id);
  if (!user) {
    return interaction.editReply({
      content: "❌ No GitHub account linked. Please run `/github link` first.",
    });
  }

  try {
    const { pngBuffer, total, streak } = await generateStreakGrid(user);
    const attachment = new AttachmentBuilder(pngBuffer, {
      name: "streak.png",
    });
    const embed = new EmbedBuilder()
      .setColor(0x24292e)
      .setTitle(`📊 Contribution Streak — @${user.githubLogin}`)
      .setDescription(
        `Past 182 days · **${fmt(total)}** contributions · **${streak}**-day streak`,
      )
      .setImage("attachment://streak.png")
      .setFooter({ text: "Darker green = more · Dim = no activity" })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed], files: [attachment] });
  } catch (err) {
    failStats(err);
    console.error("Stats streak error:", err);
    await interaction.editReply({
      content: statsErrorMessage(err, "❌ Failed to fetch contribution calendar. Try again later."),
    });
  }
}
