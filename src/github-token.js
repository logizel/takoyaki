import { updateUserTokens } from "./database.js";

// GitHub App user tokens expire after 8 hours unless the app opts out. Each
// refresh returns a new refresh token and invalidates the old one.
const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const pendingRefreshes = new Map();

export class RelinkRequiredError extends Error {
  constructor(githubLogin) {
    super(`The GitHub link for @${githubLogin} has expired`);
    this.name = "RelinkRequiredError";
    this.githubLogin = githubLogin;
  }
}

// POSTs to GitHub's token endpoint. Returns the stored token fields, or
// { error } when GitHub rejects the grant; throws when GitHub is unavailable.
export async function requestUserToken(params) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env.GITHUB_CLIENT_ID,
      client_secret: process.env.GITHUB_CLIENT_SECRET,
      ...params,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub token endpoint returned ${response.status}`);
  const data = await response.json();
  if (data.error) return { error: data.error };
  if (!data.access_token) throw new Error("GitHub returned no access token");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    tokenExpiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : null,
  };
}

async function refresh(user) {
  const tokens = await requestUserToken({ grant_type: "refresh_token", refresh_token: user.refreshToken });
  if (tokens.error === "bad_refresh_token") throw new RelinkRequiredError(user.githubLogin);
  if (tokens.error) throw new Error(`GitHub token refresh failed: ${tokens.error}`);
  await updateUserTokens(user.discordId, tokens);
  return tokens.accessToken;
}

export async function getFreshAccessToken(user) {
  if (!user.accessToken) throw new RelinkRequiredError(user.githubLogin);
  if (user.tokenExpiresAt == null || user.tokenExpiresAt - REFRESH_BUFFER_MS > Date.now()) return user.accessToken;
  if (!user.refreshToken) throw new RelinkRequiredError(user.githubLogin);

  let pending = pendingRefreshes.get(user.discordId);
  if (!pending) {
    pending = refresh(user).finally(() => pendingRefreshes.delete(user.discordId));
    pendingRefreshes.set(user.discordId, pending);
  }
  return pending;
}
