import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

// Never write test rows into the production meter, whatever env this runs with.
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
const { meterAnthropic, summarizeUsage, usageFields, daysBefore, usageDatesSince, memoryTally, formatTally } = await import("@/lib/llm-usage");

describe("token meter", () => {
  test("one response → counted fields; junk usage counts zero, never NaN", () => {
    expect(usageFields("trade", "claude-sonnet-4-6", { input_tokens: 18000, output_tokens: 3200, cache_read_input_tokens: null }))
      .toEqual([["trade|claude-sonnet-4-6|calls", 1], ["trade|claude-sonnet-4-6|in", 18000], ["trade|claude-sonnet-4-6|out", 3200],
        ["trade|claude-sonnet-4-6|cacheRead", 0], ["trade|claude-sonnet-4-6|cacheWrite", 0]]);
    expect(usageFields("a|b", "m", { input_tokens: NaN as any }).map(x => x[1])).toEqual([1, 0, 0, 0, 0]);
    expect(usageFields("a|b", "m", undefined)[0][0]).toBe("a/b|m|calls");
  });

  test("cost: Sonnet $3/$15, Haiku $1/$5 per M; cache read 0.1x, write 1.25x; unknown model → null", () => {
    const rows = summarizeUsage({
      "trade|claude-sonnet-4-6|calls": "1", "trade|claude-sonnet-4-6|in": "1000000", "trade|claude-sonnet-4-6|out": "100000",
      "news-reader|claude-haiku-4-5-20251001|in": "1000000", "news-reader|claude-haiku-4-5-20251001|cacheRead": "1000000",
      "x|mystery-model|in": "5",
    });
    const by = Object.fromEntries(rows.map(r => [r.label, r.costUsd]));
    expect(by.trade).toBeCloseTo(4.5, 6);
    expect(by["news-reader"]).toBeCloseTo(1.1, 6);
    expect(by.x).toBeNull();
  });

  test("the caller gets the SDK's own promise back (helpers kept), and metering never throws", async () => {
    const resp = { model: "claude-haiku-4-5", usage: { input_tokens: 10, output_tokens: 2 }, content: [] };
    const sdkPromise = Object.assign(Promise.resolve(resp), { withResponse: () => "kept" });
    const client = { messages: { create: () => sdkPromise }, beta: { messages: { create: () => sdkPromise } }, other: 7 };
    const m = meterAnthropic(client, "test");
    const p = m.messages.create();
    expect(p).toBe(sdkPromise);
    expect((p as any).withResponse()).toBe("kept");
    expect(await p).toBe(resp);
    expect(await (m as any).beta.messages.create()).toBe(resp);
    expect((m as any).other).toBe(7);
  });

  test("an API error still reaches the caller unchanged", async () => {
    const m = meterAnthropic({ messages: { create: () => Promise.reject(new Error("429")) } }, "t");
    await expect(m.messages.create()).rejects.toThrow("429");
  });

  test("dates step by calendar day (no DST repeat); Monday reports Friday to Sunday", () => {
    expect(daysBefore("2026-11-02", 1)).toBe("2026-11-01");
    expect(daysBefore("2026-11-02", 2)).toBe("2026-10-31");
    expect(usageDatesSince("2026-11-30")).toEqual(["2026-11-27", "2026-11-28", "2026-11-29"]); // Monday
    expect(usageDatesSince("2026-11-27")).toEqual(["2026-11-26"]);                             // Friday
  });

  test("eval mode tallies in memory (never Redis) and prints a cost line", async () => {
    process.env.LLM_USAGE_SINK = "memory";
    try {
      const resp = { model: "claude-sonnet-4-6", usage: { input_tokens: 1_000_000, output_tokens: 0 } };
      await meterAnthropic({ messages: { create: () => Promise.resolve(resp) } }, "eval:x").messages.create();
      await new Promise(r => setTimeout(r, 0));
      const row = memoryTally().find(r => r.label === "eval:x")!;
      expect(row.calls).toBe(1);
      expect(row.costUsd).toBeCloseTo(3, 6);
      expect(formatTally([row])).toContain("EVAL TOKEN USAGE   TOTAL ~$3.00 across 1 calls");
    } finally { delete process.env.LLM_USAGE_SINK; }
  });

  test("every eval that builds its own client meters it", () => {
    for (const f of ["evals/agent.ts", "evals/llm-judge.ts", "evals/scorers.ts", "evals/eval.test.ts", "evals/reviewer-recall.test.ts", "evals/news-reader.test.ts"]) {
      const s = readFileSync(join(import.meta.dir, "..", f), "utf8");
      const raw = (s.match(/new Anthropic\(/g) ?? []).length;
      const metered = (s.match(/meterAnthropic\(new Anthropic\(/g) ?? []).length;
      expect(`${f}: ${metered}/${raw}`).toBe(`${f}: ${raw}/${raw}`);
    }
  });

  test("no production code creates an unlabelled client", () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : [];
    });
    const root = join(import.meta.dir, "..");
    const offenders = [...walk(join(root, "app")), ...walk(join(root, "lib"))]
      .filter(f => readFileSync(f, "utf8").includes("createAnthropic()"));
    expect(offenders).toEqual([]);
    expect(readFileSync(join(root, "lib/anthropic.ts"), "utf8")).toContain("return meterAnthropic(Sentry.instrumentAnthropicAiClient(");
  });
});

describe("Robinhood read calls name their tools", () => {
  test("no Robinhood read or executor call in these routes ships the whole tool catalogue; executors get place/review + two reads", async () => {
    const { rhReadServer } = await import("@/lib/robinhood-balance");
    expect(rhReadServer("t", ["get_portfolio"]).tool_configuration).toEqual({ enabled: true, allowed_tools: ["get_portfolio"] });
    expect(() => rhReadServer("t", [])).toThrow();
    const root = join(import.meta.dir, "..");
    // Every mcp_servers entry in the read-only files is either rhReadServer(...) or an inline object
    // carrying tool_configuration — single-line OR multi-line. An unrestricted inline config fails.
    for (const f of ["lib/robinhood-balance.ts", "app/api/verify/route.ts", "app/api/close-snapshot/route.ts"]) {
      const s = readFileSync(join(root, f), "utf8");
      for (const m of s.matchAll(/mcp_servers: \[([\s\S]*?)\],?\n/g)) {
        const entry = m[1];
        expect(`${f}: ${/rhReadServer\(|tool_configuration/.test(entry) ? "restricted" : entry.slice(0, 80)}`).toBe(`${f}: restricted`);
      }
    }
    // The order executors see place/review + two reads — never cancel_equity_order or the rest.
    const { rhOrderServer } = await import("@/lib/robinhood-balance");
    expect(rhOrderServer("t").tool_configuration).toEqual({ enabled: true, allowed_tools: ["review_equity_order", "place_equity_order", "get_equity_positions", "get_portfolio"] });
    for (const banned of ["cancel_equity_order", "place_crypto_order", "place_option_order", "place_advanced_order"]) {
      expect(rhOrderServer("t").tool_configuration.allowed_tools).not.toContain(banned);
    }
    for (const f of ["app/api/trade/route.ts", "app/api/drop-check/route.ts", "app/api/earnings-exit/route.ts"]) {
      const s = readFileSync(join(root, f), "utf8");
      const executors = [...s.matchAll(/content: "Execute the (?:sells|buys) now, one at a time\." \}\],\n\s+mcp_servers: \[(\w+)\],/g)];
      expect(executors.length).toBe(f === "app/api/trade/route.ts" ? 2 : 1);
      for (const m of executors) {
        const decl = s.match(new RegExp(`const ${m[1]} = (.+);`));
        expect(`${f}: ${decl?.[1]}`).toBe(`${f}: rhOrderServer(accessToken)`);
      }
      // EVERY mcp_servers entry in these routes is rhReadServer(...) or a variable declared as
      // rhOrderServer(accessToken) — however the executor's prompt is worded.
      const entries = [...s.matchAll(/mcp_servers: \[([^\]]*)\]/g)].map(m => m[1].trim());
      expect(entries.length).toBeGreaterThan(executors.length);
      for (const e of entries) {
        const ok = e.startsWith("rhReadServer(") ||
          (/^\w+$/.test(e) && [...s.matchAll(new RegExp(`(?:const|let) ${e} = (.+);`, "g"))].every(d => d[1] === "rhOrderServer(accessToken)") &&
           new RegExp(`(?:const|let) ${e} = `).test(s));
        expect(`${f}: ${ok ? "restricted" : e.slice(0, 80)}`).toBe(`${f}: restricted`);
      }
      expect(s).not.toContain("agent.robinhood.com/mcp");
    }
    for (const f of ["app/api/trade/route.ts", "app/api/drop-check/route.ts", "app/api/earnings-exit/route.ts"]) {
      const s = readFileSync(join(root, f), "utf8");
      const lines = [...s.matchAll(/content: "Verify today's (sell|buy) orders\." \}\],\n\s+mcp_servers: (.+)\n/g)];
      expect(lines.length).toBeGreaterThan(0);
      for (const m of lines) expect(m[2]).toBe('[rhReadServer(accessToken, ["get_equity_orders"])],');
    }
    expect(readFileSync(join(root, "app/api/verify/route.ts"), "utf8")).toContain("with created_at_gte=");
  });
});
