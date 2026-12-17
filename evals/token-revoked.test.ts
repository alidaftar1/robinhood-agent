import { describe, test, expect, afterEach } from "bun:test";
import { tokenRejected } from "@/lib/robinhood-auth";

// 2026-12-03: Robinhood revoked a token with a day left on it. Only an explicit 401 may trigger a
// refresh — a timeout or 5xx is about the channel, and refreshing on it rotates the refresh token.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const fake = (fn: () => Promise<Response>) => { globalThis.fetch = (() => fn()) as unknown as typeof fetch; };

describe("tokenRejected", () => {
  test("401 → rejected", async () => {
    fake(async () => new Response("token revoked", { status: 401 }));
    expect(await tokenRejected("t")).toBe(true);
  });
  test("200 → accepted", async () => {
    fake(async () => new Response("{}", { status: 200 }));
    expect(await tokenRejected("t")).toBe(false);
  });
  test("5xx, 403 and network errors are NOT a rejection", async () => {
    fake(async () => new Response("", { status: 503 }));
    expect(await tokenRejected("t")).toBe(false);
    fake(async () => new Response("", { status: 403 }));
    expect(await tokenRejected("t")).toBe(false);
    fake(async () => { throw new Error("timeout"); });
    expect(await tokenRejected("t")).toBe(false);
  });
});

describe("getValidAccessToken on a revoked token", () => {
  // Storage OFF: bun loads .env.local, and this must never read or write the live token store.
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const setup = async () => {
    (await import("@/lib/robinhood-auth"))._forgetVerifiedToken();
    process.env.UPSTASH_REDIS_REST_URL = ""; process.env.UPSTASH_REDIS_REST_TOKEN = ""; process.env.VERCEL_TOKEN = "";
    process.env.ROBINHOOD_ACCESS_TOKEN = "old"; process.env.ROBINHOOD_REFRESH_TOKEN = "r";
    process.env.ROBINHOOD_TOKEN_EXPIRES_AT = String(Date.now() + 86_400_000);
  };

  test("unexpired but 401 → refreshes once and returns the new token", async () => {
    await setup();
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      if (String(url).includes("mcp/trading")) return new Response("token revoked", { status: 401 });
      return new Response(JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await getValidAccessToken()).toBe("new");
    expect(calls.filter(u => u.includes("oauth2/token")).length).toBe(1);
  });

  test("unexpired and accepted → no refresh", async () => {
    await setup();
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => { calls.push(String(url)); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    expect(await getValidAccessToken()).toBe("old");
    expect(calls.some(u => u.includes("oauth2/token"))).toBe(false);
  });

  test("401 and the refresh refused → throws saying the owner must re-authorize", async () => {
    await setup();
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    globalThis.fetch = (async (url: string) => String(url).includes("mcp/trading")
      ? new Response("token revoked", { status: 401 })
      : new Response("invalid_grant", { status: 400 })) as unknown as typeof fetch;
    await expect(getValidAccessToken()).rejects.toThrow(/must re-authorize/);
  });

  test("refresh refused because another invocation won the race → adopts the stored new token", async () => {
    await setup();
    // A fake store holding what the WINNER wrote; no real Redis is touched.
    process.env.UPSTASH_REDIS_REST_URL = "http://store.test"; process.env.UPSTASH_REDIS_REST_TOKEN = "x";
    let reads = 0;
    const winner = { accessToken: "winner", refreshToken: "r2", expiresAt: Date.now() + 3_600_000 };
    const loserView = { accessToken: "old", refreshToken: "r", expiresAt: Date.now() + 86_400_000 };
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.startsWith("http://store.test/get/")) return new Response(JSON.stringify({ result: JSON.stringify(reads++ === 0 ? loserView : winner) }));
      if (u.includes("mcp/trading")) return new Response("token revoked", { status: 401 });
      return new Response("invalid_grant", { status: 400 });
    }) as unknown as typeof fetch;
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    expect(await getValidAccessToken()).toBe("winner");
  });
});

describe("concurrency and wording", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const setup = async () => {
    (await import("@/lib/robinhood-auth"))._forgetVerifiedToken();
    process.env.UPSTASH_REDIS_REST_URL = ""; process.env.UPSTASH_REDIS_REST_TOKEN = ""; process.env.VERCEL_TOKEN = "";
    process.env.ROBINHOOD_ACCESS_TOKEN = "old"; process.env.ROBINHOOD_REFRESH_TOKEN = "r";
    process.env.ROBINHOOD_TOKEN_EXPIRES_AT = String(Date.now() + 86_400_000);
  };

  test("two concurrent callers share ONE refresh", async () => {
    await setup();
    let refreshes = 0;
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("mcp/trading")) return new Response("token revoked", { status: 401 });
      refreshes++;
      return new Response(JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    const [a, b] = await Promise.all([getValidAccessToken(), getValidAccessToken()]);
    expect([a, b]).toEqual(["new", "new"]);
    expect(refreshes).toBe(1);
  });

  test("a 5xx from the token endpoint is not called a refusal", async () => {
    await setup();
    globalThis.fetch = (async (url: string) => String(url).includes("mcp/trading")
      ? new Response("token revoked", { status: 401 })
      : new Response("upstream", { status: 503 })) as unknown as typeof fetch;
    const { getValidAccessToken } = await import("@/lib/robinhood-auth");
    const err = await getValidAccessToken().catch((e: Error) => e.message);
    expect(err).toContain("re-run before re-authorizing");
    expect(err).not.toContain("must re-authorize");
  });
});
