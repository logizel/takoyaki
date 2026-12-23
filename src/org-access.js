import { githubFetch } from "./github.js";
import { getFreshAccessToken } from "./github-token.js";

// Org Mode exposes an account's activity and, through /request-review, its
// private repositories, so it may only be enabled by someone who controls
// that account. The proof is the person's own GitHub token; anything that
// cannot be confirmed is refused.
export class OrgAccessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OrgAccessError";
    this.code = code; // NOT_INSTALLED | NOT_OWNER | ROLE_UNKNOWN
  }
}

const PER_PAGE = 100;
const sameLogin = (a, b) => a.toLowerCase() === b.toLowerCase();

async function findInstalledAccount(token, org) {
  for (let page = 1; ; page++) {
    const data = await githubFetch(`/user/installations?per_page=${PER_PAGE}&page=${page}`, { token });
    const installations = data?.installations ?? [];
    const match = installations.find((i) => i.account?.login && sameLogin(i.account.login, org));
    if (match) return match.account;
    if (installations.length < PER_PAGE) return null;
  }
}

// Returns the account's canonical login, or throws OrgAccessError.
export async function verifyOrgOwner(user, org) {
  const token = await getFreshAccessToken(user);
  const account = await findInstalledAccount(token, org);
  if (!account) throw new OrgAccessError("NOT_INSTALLED", `No installation on ${org} is visible to @${user.githubLogin}`);

  if (account.type !== "Organization") {
    if (sameLogin(account.login, user.githubLogin)) return account.login;
    throw new OrgAccessError("NOT_OWNER", `@${user.githubLogin} is not ${account.login}`);
  }

  let membership;
  try {
    membership = await githubFetch(`/user/memberships/orgs/${encodeURIComponent(account.login)}`, { token });
  } catch (error) {
    if (error.status === 404) throw new OrgAccessError("NOT_OWNER", `@${user.githubLogin} is not a member of ${account.login}`);
    if (error.status === 403) throw new OrgAccessError("ROLE_UNKNOWN", `GitHub would not disclose @${user.githubLogin}'s role in ${account.login}`);
    throw error;
  }
  if (membership?.state !== "active" || membership?.role !== "admin") {
    throw new OrgAccessError("NOT_OWNER", `@${user.githubLogin} does not own ${account.login}`);
  }
  return account.login;
}
