// In-memory stand-in for Postgres: replaces pg.Pool#query so command and
// webhook tests exercise the real database.js without a server.
import pg from "pg";

export const db = { users: [], tracked: [], states: [], queries: [], failWith: null };

export function resetDb({ users = [], tracked = [], states = [] } = {}) {
  db.users = users.map((u) => ({ access_token: "tok", refresh_token: null, token_expires_at: null, ...u }));
  db.tracked = tracked.map((t) => ({ org_name: null, verified_by: null, events: null, ...t }));
  db.states = [...states];
  db.queries = [];
  db.failWith = null;
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const ok = (rows = []) => ({ rows, rowCount: rows.length });

pg.Pool.prototype.query = async function fakeQuery(text, p = []) {
  const sql = text.replace(/\s+/g, " ").trim();
  if (/^(CREATE|ALTER)/.test(sql)) return ok();
  db.queries.push(sql);
  if (db.failWith) throw db.failWith;

  if (/^SELECT .* FROM users WHERE lower\(github_login\)/.test(sql)) return ok(db.users.filter((u) => same(u.github_login, p[0])));
  if (/^SELECT .* FROM users WHERE discord_id/.test(sql)) return ok(db.users.filter((u) => u.discord_id === p[0]));
  if (/^SELECT .* FROM users$/.test(sql)) return ok(db.users);
  if (/^INSERT INTO users/.test(sql)) {
    db.users = db.users.filter((u) => u.discord_id !== p[0]);
    db.users.push({ discord_id: p[0], github_login: p[1], access_token: p[2], refresh_token: p[3], token_expires_at: p[4] });
    return ok();
  }
  if (/^UPDATE users/.test(sql)) {
    const user = db.users.find((u) => u.discord_id === p[0]);
    if (user) Object.assign(user, { access_token: p[1], refresh_token: p[2], token_expires_at: p[3] });
    return ok(user ? [user] : []);
  }
  if (/^DELETE FROM users/.test(sql)) { db.users = db.users.filter((u) => u.discord_id !== p[0]); return ok(); }

  if (/^SELECT .* FROM tracked_channels/.test(sql)) {
    if (/lower\(org_name\)/.test(sql)) return ok(db.tracked.filter((t) => t.mode === "org" && same(t.org_name, p[0])));
    if (/channel_id = \$2/.test(sql)) return ok(db.tracked.filter((t) => t.guild_id === p[0] && t.channel_id === p[1]));
    if (/guild_id = \$1 AND mode = \$2/.test(sql)) return ok(db.tracked.filter((t) => t.guild_id === p[0] && t.mode === p[1]));
    if (/WHERE mode = 'standard'/.test(sql)) return ok(db.tracked.filter((t) => t.mode === "standard"));
  }
  if (/^INSERT INTO tracked_channels/.test(sql)) {
    let row = db.tracked.find((t) => t.guild_id === p[0] && t.channel_id === p[1]);
    if (!row) db.tracked.push((row = { guild_id: p[0], channel_id: p[1], events: null }));
    Object.assign(row, { mode: p[2], org_name: p[3], verified_by: p[4] });
    return ok();
  }
  if (/^UPDATE tracked_channels SET events/.test(sql)) {
    const row = db.tracked.find((t) => t.guild_id === p[0] && t.channel_id === p[1]);
    if (row) row.events = p[2];
    return ok(row ? [row] : []);
  }
  if (/^DELETE FROM tracked_channels/.test(sql)) {
    db.tracked = db.tracked.filter((t) => !(t.guild_id === p[0] && t.channel_id === p[1]));
    return ok();
  }

  if (/^INSERT INTO oauth_states/.test(sql)) {
    db.states.push({ state: p[0], discord_id: p[1], interaction_token: p[2], created_at: p[3], discord_name: p[4] });
    return ok();
  }
  if (/FROM oauth_states WHERE state/.test(sql)) {
    const hit = db.states.filter((s) => s.state === p[0]);
    if (/^DELETE/.test(sql)) db.states = db.states.filter((s) => s.state !== p[0]);
    return ok(hit);
  }
  if (/^INSERT INTO commits/.test(sql)) return ok();
  throw new Error(`fake-db: unhandled query: ${sql}`);
};
