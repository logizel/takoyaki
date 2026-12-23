import crypto from 'node:crypto';
import { consumeOAuthState, setUser } from './database.js';
import { githubFetch } from './github.js';
import { requestUserToken } from './github-token.js';
import { statusTracker } from './status-tracker.js';

const DARK_THEME = `
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      background: #0d1117; color: #c9d1d9;
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; margin: 0;
    }
    .card {
      background: #161b22; padding: 48px; border-radius: 8px;
      border: 1px solid #30363d; text-align: center;
      max-width: 480px; width: 90%;
    }
    h1 { font-size: 24px; margin-bottom: 16px; }
    p { color: #8b949e; line-height: 1.6; margin-bottom: 8px; }
    .success { color: #3fb950; }
    .error { color: #f85149; }
    .icon { font-size: 48px; margin-bottom: 16px; }
    button { background: #238636; color: #fff; border: 0; border-radius: 6px; padding: 12px 24px; font-size: 16px; cursor: pointer; margin: 16px 0; }
    code { background: #0d1117; padding: 2px 8px; border-radius: 4px; font-size: 14px; }
  </style>
`;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function renderPage({ title, icon, iconTone = '', heading, paragraphs, footer = '' }) {
  const body = paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join('\n          ');
  return `<!DOCTYPE html>
      <html><head><title>${title}</title>${DARK_THEME}</head>
      <body>
        <div class="card">
          <div class="icon ${iconTone}">${icon}</div>
          <h1>${heading}</h1>
          ${body}
          ${footer}
        </div>
      </body></html>`;
}

function renderSetupPage(setupAction, installationId) {
  const safeInstallationId = installationId ? escapeHtml(installationId) : null;

  if (setupAction === 'request') {
    return renderPage({
      title: 'Installation Pending Approval',
      icon: '⏳',
      heading: 'Installation Request Submitted',
      paragraphs: [
        'An organization owner needs to approve the Takoyaki GitHub App installation.',
        'Once approved, events from the organization will start posting in Discord.',
        'You can close this tab and return to Discord.',
      ],
    });
  }

  return renderPage({
    title: 'GitHub App Installed',
    icon: '✅',
    iconTone: 'success',
    heading: 'GitHub App Installed',
    paragraphs: [
      'Takoyaki is installed and ready to receive GitHub events.',
      'You can close this tab and return to Discord.',
    ],
    footer: safeInstallationId
      ? `<p><small>Installation ID: <code>${safeInstallationId}</code></small></p>`
      : '',
  });
}

const LINK_FAILED = '❌ **Takoyaki** failed to link your GitHub account. Please try `/github link` again.';
const PENDING_LINK_TTL_MS = 10 * 60 * 1000;

// Authorized but not yet confirmed links, by one-time form token. Kept in
// memory: after a restart the user simply starts again.
const pendingLinks = new Map();

function addPendingLink(link) {
  for (const [token, { expiresAt }] of pendingLinks) {
    if (expiresAt <= Date.now()) pendingLinks.delete(token);
  }
  const token = crypto.randomBytes(16).toString('hex');
  pendingLinks.set(token, { ...link, expiresAt: Date.now() + PENDING_LINK_TTL_MS });
  return token;
}

function takePendingLink(token) {
  const link = pendingLinks.get(token);
  pendingLinks.delete(token);
  return link && link.expiresAt > Date.now() ? link : null;
}

function renderConfirm(token, githubLogin, { discord_id: discordId, discord_name: discordName }) {
  const discordUser = discordName ? `@${escapeHtml(discordName)}` : `user ID ${escapeHtml(discordId)}`;
  return renderPage({
    title: 'Confirm Link',
    icon: '🔗',
    heading: 'Link these accounts?',
    paragraphs: [
      `GitHub: <strong>@${escapeHtml(githubLogin)}</strong>`,
      `Discord: <strong>${discordUser}</strong>`,
      'If that is not your Discord account, close this page. Someone else sent you this link.',
    ],
    footer: `<form method="post" action="/auth/confirm"><input type="hidden" name="token" value="${token}"><button type="submit">Yes, link them</button></form>`,
  });
}

function renderFailed() {
  return renderPage({
    title: 'Authentication Failed',
    icon: '❌',
    iconTone: 'error',
    heading: 'Authentication Failed',
    paragraphs: [
      'Something went wrong during authentication.',
      'Please run <code>/github link</code> again in Discord.',
    ],
  });
}

function renderExpired() {
  return renderPage({
    title: 'Authentication Expired',
    icon: '❌',
    iconTone: 'error',
    heading: 'Authentication Expired',
    paragraphs: [
      'This link has expired or was already used.',
      'Please run <code>/github link</code> again in Discord.',
    ],
  });
}

async function sendEphemeralFollowup(token, content) {
  try {
    await fetch(`https://discord.com/api/webhooks/${process.env.DISCORD_CLIENT_ID}/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        flags: 64,
      }),
    });
  } catch (err) {
    console.warn('Failed to send ephemeral followup:', err.message);
  }
}

export function setupCallbackHandler(req, res) {
  const installationId = typeof req.query.installation_id === 'string' ? req.query.installation_id : null;
  const setupAction = typeof req.query.setup_action === 'string' ? req.query.setup_action : null;
  console.log(
    `GitHub App setup redirect: setup_action=${setupAction || 'unknown'} installation_id=${installationId || 'unknown'}`
  );
  return res.send(renderSetupPage(setupAction, installationId));
}

export async function oauthCallbackHandler(req, res) {
  const code = typeof req.query.code === 'string' ? req.query.code : null;
  const state = typeof req.query.state === 'string' ? req.query.state : null;
  const installationId = typeof req.query.installation_id === 'string' ? req.query.installation_id : null;
  const setupAction = typeof req.query.setup_action === 'string' ? req.query.setup_action : null;

  // GitHub also redirects App installations here when the App's Setup URL
  // points at this route. That is not an OAuth callback, so it has no code
  // (and may not have a state). Show the install result instead of an error.
  if (!code && (installationId || setupAction)) {
    console.log(
      `GitHub App install redirected to /auth/callback: setup_action=${setupAction || 'unknown'} installation_id=${installationId || 'unknown'}`
    );
    return res.send(renderSetupPage(setupAction, installationId));
  }

  const oauthCtx = statusTracker.beginCommand('oauth_callback');
  let stateData = null;
  try {
    stateData = state ? await consumeOAuthState(state) : null;
    if (!stateData || !code) {
      statusTracker.failCommand(oauthCtx, 'internal', 'OAuth state invalid or expired');
      return res.send(renderExpired());
    }
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
      throw new Error('GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET is not set');
    }

    const tokens = await requestUserToken({ code });
    if (tokens.error) throw new Error(`GitHub rejected the code: ${tokens.error}`);
    const profile = await githubFetch('/user', { token: tokens.accessToken });
    if (!profile?.login) throw new Error('Failed to fetch GitHub user');

    const token = addPendingLink({ stateData, githubLogin: profile.login, tokens });
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(renderConfirm(token, profile.login, stateData));
  } catch (error) {
    statusTracker.failCommand(oauthCtx, 'github_auth', error?.message ?? String(error));
    console.error('OAuth callback error:', error);
    if (stateData) await sendEphemeralFollowup(stateData.interaction_token, LINK_FAILED);
    return res.send(renderFailed());
  } finally {
    statusTracker.endCommand(oauthCtx);
  }
}

// A link URL can be sent to someone else, and GitHub's authorize page never
// says which Discord account is being linked. Without this step an attacker
// could attach a victim's GitHub identity, which Org Mode trusts as proof of
// ownership, to their own Discord account.
export async function oauthConfirmHandler(req, res) {
  const link = takePendingLink(req.body?.token);
  if (!link) return res.send(renderExpired());

  const { stateData, githubLogin, tokens } = link;
  const success = `✅ **Takoyaki** successfully linked your Discord to GitHub account: **@${githubLogin}**`;
  try {
    await setUser(stateData.discord_id, { githubLogin, ...tokens });
  } catch (error) {
    console.error('Could not save GitHub link:', error);
    await sendEphemeralFollowup(stateData.interaction_token, LINK_FAILED);
    return res.send(renderFailed());
  }

  await sendEphemeralFollowup(stateData.interaction_token, success);
  try {
    const user = await global.discordClient?.users.fetch(stateData.discord_id);
    await user?.send(success);
  } catch (dmError) {
    console.warn(`Failed to send DM to ${stateData.discord_id}:`, dmError.message);
  }
  return res.send(renderPage({
    title: 'Success',
    icon: '✅',
    iconTone: 'success',
    heading: 'Successfully Linked!',
    paragraphs: [
      `Your Discord account has been linked to <strong>@${escapeHtml(githubLogin)}</strong>.`,
      'You can close this tab and return to Discord.',
    ],
  }));
}
