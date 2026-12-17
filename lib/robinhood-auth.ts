const TOKEN_ENDPOINT = "https://api.robinhood.com/oauth2/token/";
const CLIENT_ID = "LtLiNmbs9owbYfWgBlC68Z2V-claude"; // public Robinhood MCP OAuth client
const REDIS_KEY = "robinhood:tokens";
const VERCEL_PROJECT_ID = process.env.VERCEL_PROJECT_ID ?? "";
const VERCEL_TEAM_ID = process.env.VERCEL_TEAM_ID ?? "";
const BUFFER_MS = 5 * 60 * 1000; // refresh 5 min before expiry

interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

async function redisGet(key: string): Promise<StoredTokens | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const res = await fetch(`${url}/get/${key}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json() as { result: string | null };
    if (!json.result) return null;
    return JSON.parse(json.result) as StoredTokens;
  } catch {
    return null;
  }
}

async function redisSet(key: string, value: StoredTokens): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(`${url}/set/${key}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value),
    });
  } catch {
    console.warn("Upstash write failed — tokens not persisted");
  }
}

async function vercelUpdateTokens(tokens: StoredTokens): Promise<void> {
  const vercelToken = process.env.VERCEL_TOKEN;
  if (!vercelToken) return;
  try {
    const listRes = await fetch(
      `https://api.vercel.com/v9/projects/${VERCEL_PROJECT_ID}/env?teamId=${VERCEL_TEAM_ID}`,
      { headers: { Authorization: `Bearer ${vercelToken}` }, signal: AbortSignal.timeout(10000) }
    );
    if (!listRes.ok) return;
    const { envs } = await listRes.json() as { envs: Array<{ id: string; key: string }> };
    const updates: Record<string, string> = {
      ROBINHOOD_ACCESS_TOKEN: tokens.accessToken,
      ROBINHOOD_REFRESH_TOKEN: tokens.refreshToken,
      ROBINHOOD_TOKEN_EXPIRES_AT: String(tokens.expiresAt),
    };
    await Promise.all(
      envs
        .filter(e => e.key in updates)
        .map(e =>
          fetch(`https://api.vercel.com/v9/projects/${VERCEL_PROJECT_ID}/env/${e.id}?teamId=${VERCEL_TEAM_ID}`, {
            method: "PATCH",
            headers: { Authorization: `Bearer ${vercelToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ value: updates[e.key] }),
            signal: AbortSignal.timeout(10000),
          })
        )
    );
    console.log("VERCEL_TOKENS_UPDATED");
  } catch {
    console.warn("VERCEL_TOKEN_UPDATE_FAILED — tokens still in Redis");
  }
}

const MCP_URL = "https://agent.robinhood.com/mcp/trading";

/**
 * Does Robinhood still accept this token? An MCP `initialize` handshake — metadata only, it places
 * and reads nothing. Observed live: the revoked token on 2026-12-03 got 401 "token revoked" from
 * exactly this handshake, and the refreshed token got 200 from it (/api/debug?mcpToolSchema=1). Only an explicit 401 counts as "rejected": a timeout, network error or 5xx is a
 * fact about the channel, not the token, and refreshing on it would rotate the refresh token for
 * nothing (and race any other route doing the same). Unknown → treat as accepted, the old behaviour.
 */
export async function tokenRejected(accessToken: string): Promise<boolean> {
  try {
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "token-check", version: "1.0" } } }),
      signal: AbortSignal.timeout(5000),
    });
    res.body?.cancel().catch(() => {});
    // Close the session the handshake opened (best effort) so checks don't pile up server-side.
    const sid = res.headers.get("mcp-session-id");
    if (sid) {
      fetch(MCP_URL, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}`, "Mcp-Session-Id": sid }, signal: AbortSignal.timeout(3000) })
        .catch(() => {});
    }
    return res.status === 401;
  } catch {
    return false;
  }
}

/**
 * A refresh that Robinhood refuses may only mean ANOTHER invocation refreshed first: refresh tokens
 * rotate, so the loser of a race presents a spent one. Re-read the store before declaring the owner
 * must re-authorize — a different, unexpired access token there is the winner's, and it is good.
 */
async function refreshOrAdopt(refreshToken: string, staleAccess: string | null): Promise<string> {
  try {
    return await refreshAccessToken(refreshToken);
  } catch (e) {
    const now = await redisGet(REDIS_KEY);
    if (now && now.accessToken !== staleAccess && Date.now() < now.expiresAt - BUFFER_MS) {
      console.warn("TOKEN_REFRESH_RACE — another invocation refreshed first; using its token");
      return now.accessToken;
    }
    throw e;
  }
}

// One check per minute per warm instance: drop-check asks twice in one invocation, and every ask is
// a network round trip. A token verified seconds ago is still the best answer we have.
let verified: { token: string; at: number } | null = null;
const VERIFIED_TTL_MS = 60_000;
/** Tests only. */
export function _forgetVerifiedToken() { verified = null; }

// Concurrent callers on one warm instance share ONE resolution: two that each saw a 401 would both
// refresh with the same rotating refresh token, and the loser's "refused" is not a revocation.
let inflight: Promise<string> | null = null;

export async function getValidAccessToken(): Promise<string> {
  if (verified && Date.now() - verified.at < VERIFIED_TTL_MS) {
    // Another instance may have refreshed within the minute, and a refresh may invalidate the old
    // access token. One cheap store read: if the stored token changed, drop the cache and re-resolve.
    const stored = await redisGet(REDIS_KEY);
    if (!stored || stored.accessToken === verified.token) return verified.token;
    verified = null;
  }
  if (!inflight) {
    inflight = resolveAccessToken()
      .then(t => { verified = { token: t, at: Date.now() }; return t; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

async function resolveAccessToken(): Promise<string> {
  // Check Upstash first
  const stored = await redisGet(REDIS_KEY);
  const refreshToken = stored?.refreshToken ?? process.env.ROBINHOOD_REFRESH_TOKEN;
  let current: string | null = null;
  if (stored && Date.now() < stored.expiresAt - BUFFER_MS) {
    current = stored.accessToken;
  } else {
    // Fall back to env var (first run before Redis is populated)
    const envExpiresAt = parseInt(process.env.ROBINHOOD_TOKEN_EXPIRES_AT ?? "0");
    if (process.env.ROBINHOOD_ACCESS_TOKEN && Date.now() < envExpiresAt - BUFFER_MS) {
      current = process.env.ROBINHOOD_ACCESS_TOKEN;
    }
  }

  if (current) {
    // Unexpired by OUR clock is not the same as accepted: on 2026-12-03 Robinhood revoked a token
    // with a day left on it, every run that day failed as "balance missing", and the refresh token
    // was still good — one refresh fixed it. So check, and refresh once on an explicit rejection.
    if (!(await tokenRejected(current))) return current;
    console.error("TOKEN_REJECTED — Robinhood answered 401 to an unexpired token (revoked); refreshing once");
    if (!refreshToken) throw new Error("Robinhood token REVOKED and no refresh token is stored — the owner must re-authorize");
    try {
      return await refreshOrAdopt(refreshToken, current);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Only a 400/401 from the token endpoint is a refusal. A timeout, network error or 5xx is about
      // the channel — a re-run may work, and telling the owner to re-authorize would be a guess.
      if (/Token refresh failed \((400|401)\)/.test(msg)) {
        throw new Error(`Robinhood token REVOKED and the refresh was refused too — the owner must re-authorize. ${msg}`);
      }
      throw new Error(`Robinhood token REVOKED; the refresh did not complete (timeout, network or server error, not a refusal) — re-run before re-authorizing. ${msg}`);
    }
  }

  // Refresh using stored refresh token (prefer Redis, fall back to env)
  if (!refreshToken) throw new Error("No refresh token available");
  console.log("TOKEN_REFRESH_TRIGGERED");
  return refreshOrAdopt(refreshToken, stored?.accessToken ?? null);
}

async function refreshAccessToken(refreshToken: string): Promise<string> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: "internal",
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    throw new Error(`Token refresh failed (${res.status}): ${body}`);
  }

  const data = await res.json() as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };

  const tokens: StoredTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
  };

  await redisSet(REDIS_KEY, tokens);
  await vercelUpdateTokens(tokens);
  console.log("TOKEN_REFRESHED", { expiresAt: new Date(tokens.expiresAt).toISOString() });

  return tokens.accessToken;
}
