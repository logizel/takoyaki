import pg from 'pg';
import crypto from 'crypto';

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Bound every query/connection so a blackholed database fails fast
  // instead of hanging probes, webhooks, and snapshot writes.
  connectionTimeoutMillis: 3000,
  query_timeout: 5000,
  // Reconnecting costs around half a second, so keep connections warm
  // between the 30-second status probes.
  idleTimeoutMillis: 5 * 60 * 1000,
  keepAlive: true,
});
pool.on('error', (err) => console.error('Idle database connection failed:', err.message));

async function ensureTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      discord_id TEXT PRIMARY KEY,
      github_login TEXT NOT NULL,
      access_token TEXT
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS channels (
      guild_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      discord_id TEXT NOT NULL,
      interaction_token TEXT,
      created_at BIGINT NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS commits (
      discord_id TEXT NOT NULL,
      date TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (discord_id, date)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tracked_channels (
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      org_name TEXT,
      PRIMARY KEY (guild_id, channel_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS status_snapshots (
      id BIGSERIAL PRIMARY KEY,
      minute_start TIMESTAMPTZ NOT NULL UNIQUE,
      payload JSONB NOT NULL
    )
  `);
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS refresh_token TEXT,
      ADD COLUMN IF NOT EXISTS token_expires_at BIGINT
  `);
  await pool.query('ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS discord_name TEXT');
  // verified_by: Discord id of the admin who proved they own org_name on
  // GitHub; null for rows created before that check existed.
  // events: see event-filter.js.
  await pool.query(`
    ALTER TABLE tracked_channels
      ADD COLUMN IF NOT EXISTS verified_by TEXT,
      ADD COLUMN IF NOT EXISTS events TEXT
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS status_snapshots_minute_start_idx
      ON status_snapshots (minute_start)
  `);
}

// Retryable ensurer: if the DB is down at startup, the first failure
// does not wedge table creation forever — snapshot reads/writes (and
// the next background attempt) retry until it succeeds once.
export function createTablesEnsurer(ensureFn) {
  let ready = false;
  let pending = null;
  return async function ensureTablesReady() {
    if (ready) return;
    if (!pending) {
      pending = (async () => {
        await ensureFn();
        ready = true;
      })().catch((err) => {
        pending = null;
        throw err;
      });
    }
    return pending;
  };
}

export const ensureTablesReady = createTablesEnsurer(ensureTables);

ensureTablesReady().catch(err => {
  console.error('Failed to ensure database tables (will retry on next snapshot read/write):', err);
});

function toUser(row) {
  return {
    discordId: row.discord_id,
    githubLogin: row.github_login,
    accessToken: row.access_token,
    refreshToken: row.refresh_token ?? null,
    tokenExpiresAt: row.token_expires_at == null ? null : Number(row.token_expires_at),
  };
}

export async function getUser(discordId) {
  const { rows } = await pool.query('SELECT * FROM users WHERE discord_id = $1', [discordId]);
  return rows.length > 0 ? toUser(rows[0]) : null;
}

// Identity only: webhook routing has no use for the user's tokens.
export async function getUserByGithubLogin(githubLogin) {
  const { rows } = await pool.query(
    'SELECT discord_id, github_login FROM users WHERE lower(github_login) = lower($1) LIMIT 1',
    [githubLogin]
  );
  return rows.length > 0 ? { discordId: rows[0].discord_id, githubLogin: rows[0].github_login } : null;
}

export async function setUser(discordId, { githubLogin, accessToken, refreshToken = null, tokenExpiresAt = null }) {
  await ensureTablesReady();
  await pool.query(
    `INSERT INTO users (discord_id, github_login, access_token, refresh_token, token_expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (discord_id) DO UPDATE
       SET github_login = $2, access_token = $3, refresh_token = $4, token_expires_at = $5`,
    [discordId, githubLogin, accessToken, refreshToken, tokenExpiresAt]
  );
}

// UPDATE rather than upsert, so a refresh cannot bring back a user who
// unlinked in the meantime.
export async function updateUserTokens(discordId, { accessToken, refreshToken, tokenExpiresAt }) {
  await ensureTablesReady();
  await pool.query(
    'UPDATE users SET access_token = $2, refresh_token = $3, token_expires_at = $4 WHERE discord_id = $1',
    [discordId, accessToken, refreshToken, tokenExpiresAt]
  );
}

export async function deleteUser(discordId) {
  await pool.query('DELETE FROM users WHERE discord_id = $1', [discordId]);
}

export async function getChannel(guildId) {
  const { rows } = await pool.query('SELECT * FROM channels WHERE guild_id = $1', [guildId]);
  return rows.length > 0 ? rows[0].channel_id : null;
}

export async function setChannel(guildId, channelId) {
  await pool.query(
    'INSERT INTO channels (guild_id, channel_id) VALUES ($1, $2) ON CONFLICT (guild_id) DO UPDATE SET channel_id = $2',
    [guildId, channelId]
  );
}

export async function getChannelId() {
  const { rows } = await pool.query('SELECT channel_id FROM channels LIMIT 1');
  return rows.length > 0 ? rows[0].channel_id : null;
}

export async function setChannelId(channelId) {
  const { rows } = await pool.query('SELECT guild_id FROM channels LIMIT 1');
  const guildId = rows.length > 0 ? rows[0].guild_id : 'default';
  await setChannel(guildId, channelId);
}

export async function createOAuthState(discordId, interactionToken = null, discordName = null) {
  await ensureTablesReady();
  const state = crypto.randomBytes(16).toString('hex');
  await pool.query(
    'INSERT INTO oauth_states (state, discord_id, interaction_token, created_at, discord_name) VALUES ($1, $2, $3, $4, $5)',
    [state, discordId, interactionToken, Date.now(), discordName]
  );
  return state;
}

// Reads and deletes in one statement, so each link URL works only once.
export async function consumeOAuthState(state) {
  const { rows } = await pool.query('DELETE FROM oauth_states WHERE state = $1 RETURNING *', [state]);
  if (rows.length === 0 || Date.now() - Number(rows[0].created_at) > OAUTH_STATE_TTL_MS) return null;
  return rows[0];
}

export async function addCommitCount(discordId, count) {
  const key = todayKey();
  await pool.query(
    'INSERT INTO commits (discord_id, date, count) VALUES ($1, $2, $3) ON CONFLICT (discord_id, date) DO UPDATE SET count = commits.count + $3',
    [discordId, key, count]
  );
}

export async function getTodayCommits(discordId) {
  const { rows } = await pool.query('SELECT count FROM commits WHERE discord_id = $1 AND date = $2', [discordId, todayKey()]);
  return rows.length > 0 ? rows[0].count : 0;
}

export async function getAllTodayCommits() {
  const { rows } = await pool.query('SELECT discord_id, count FROM commits WHERE date = $1', [todayKey()]);
  return rows.map(r => ({ discordId: r.discord_id, count: r.count }));
}

export async function getCommitsForDateRange(discordId, startDate, endDate) {
  const { rows } = await pool.query('SELECT SUM(count) AS total FROM commits WHERE discord_id = $1 AND date >= $2 AND date <= $3', [discordId, startDate, endDate]);
  return rows[0]?.total || 0;
}

export async function getYearCommits(discordId) {
  const now = new Date();
  const yearAgo = new Date(now);
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  return getCommitsForDateRange(discordId, yearAgo.toISOString().slice(0, 10), now.toISOString().slice(0, 10));
}

export async function getAllLogins() {
  const { rows } = await pool.query('SELECT * FROM users');
  return rows.map(toUser);
}

export async function setTrackedChannel(guildId, channelId, mode, orgName = null, verifiedBy = null) {
  await ensureTablesReady();
  await pool.query(
    `INSERT INTO tracked_channels (guild_id, channel_id, mode, org_name, verified_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (guild_id, channel_id) DO UPDATE SET mode = $3, org_name = $4, verified_by = $5`,
    [guildId, channelId, mode, orgName, verifiedBy]
  );
}

// Returns false when the channel is not tracked.
export async function setTrackedEvents(guildId, channelId, categories) {
  await ensureTablesReady();
  const { rowCount } = await pool.query(
    'UPDATE tracked_channels SET events = $3 WHERE guild_id = $1 AND channel_id = $2',
    [guildId, channelId, JSON.stringify(categories)]
  );
  return rowCount > 0;
}

export async function deleteTrackedChannel(guildId, channelId) {
  await pool.query('DELETE FROM tracked_channels WHERE guild_id = $1 AND channel_id = $2', [guildId, channelId]);
}

export async function getTrackedChannelsByMode(guildId, mode) {
  const { rows } = await pool.query('SELECT * FROM tracked_channels WHERE guild_id = $1 AND mode = $2', [guildId, mode]);
  return rows;
}

export async function getTrackedChannel(guildId, channelId) {
  const { rows } = await pool.query(
    'SELECT * FROM tracked_channels WHERE guild_id = $1 AND channel_id = $2',
    [guildId, channelId]
  );
  return rows.length > 0 ? rows[0] : null;
}

export async function getStandardChannels() {
  const { rows } = await pool.query("SELECT * FROM tracked_channels WHERE mode = 'standard'");
  return rows;
}

export async function getOrgChannelsByOrgName(orgName) {
  const { rows } = await pool.query(
    "SELECT * FROM tracked_channels WHERE mode = 'org' AND lower(org_name) = lower($1)",
    [orgName]
  );
  return rows;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

export async function pingDatabase() {
  const startedAt = Date.now();
  await pool.query('SELECT 1');
  return { latencyMs: Date.now() - startedAt };
}

export async function saveStatusSnapshot(minuteStartISO, payload) {
  await ensureTablesReady();
  await pool.query(
    `INSERT INTO status_snapshots (minute_start, payload)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (minute_start) DO UPDATE SET payload = EXCLUDED.payload`,
    [minuteStartISO, JSON.stringify(payload)],
  );
}

export async function getStatusSnapshots(sinceISO) {
  await ensureTablesReady();
  const { rows } = await pool.query(
    'SELECT minute_start, payload FROM status_snapshots WHERE minute_start >= $1 ORDER BY minute_start ASC',
    [sinceISO],
  );
  return rows.map((row) => {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const minuteStart = row.minute_start instanceof Date
      ? row.minute_start.toISOString()
      : new Date(row.minute_start).toISOString();
    return { ...payload, minuteStart };
  });
}

export async function pruneStatusSnapshots(beforeISO) {
  await ensureTablesReady();
  const { rowCount } = await pool.query(
    'DELETE FROM status_snapshots WHERE minute_start < $1',
    [beforeISO],
  );
  return rowCount ?? 0;
}
