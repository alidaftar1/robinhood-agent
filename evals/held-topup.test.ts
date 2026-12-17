import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatV1Shortlist, buildV1Shortlist, type StockData } from "@/lib/market-data";

// 2026-12-15: every holding rendered "◆HELD" whether or not it was on the buy-allowlist, while the
// at-cap note said "a top-up executes normally". The model topped up LLY (held, retained by the
// hysteresis band only), the off-rails guard dropped it, and the window's cash sat idle.
const stock = (symbol: string, mom: number) => ({ symbol, price: 100, mom12_1: mom } as unknown as StockData);

describe("held names: the table says which ones can be topped up", () => {
  test("a held name on the buy-allowlist renders TOP-UP OK; a retained-only one renders plain ◆HELD", () => {
    const t = formatV1Shortlist([stock("MU", 300), stock("LLY", 40)], {}, {}, {}, new Set(["MU", "LLY"]),
      new Map(), new Map(), new Map(), new Map(), "2026-12-15", new Set(["MU"]));
    const row = (s: string) => t.split("\n").find(l => l.startsWith(s))!;
    expect(row("MU")).toContain("◆HELD·TOP-UP OK");
    expect(row("LLY")).toContain("◆HELD");
    expect(row("LLY")).not.toContain("TOP-UP OK");
  });

  test("without the allowlist nothing claims TOP-UP OK (old callers keep the cautious rendering)", () => {
    const t = formatV1Shortlist([stock("MU", 300)], {}, {}, {}, new Set(["MU"]));
    expect(t.split("\n").find(l => l.startsWith("MU"))).not.toContain("TOP-UP OK");
  });

  test("buildV1Shortlist: a held name can be in buy (top-up-able) or retained (not), never both", () => {
    const stocks = [stock("A", 500), stock("B", 400), stock("C", 10)];
    const { buy, retained } = buildV1Shortlist(stocks, new Set(["A", "B", "C"]), { held: new Set(["A", "C"]), N: 2, shortlistSize: 2 });
    const b = new Set(buy.map(s => s.symbol)), r = new Set(retained.map(s => s.symbol));
    expect(b.has("A")).toBe(true);    // held AND ranks into the buy list → top-up-able
    expect(r.has("C")).toBe(true);    // held, ranks out → retained only
    for (const s of b) expect(r.has(s)).toBe(false);
  });

  test("the live route marks TOP-UP OK from the SAME set the off-rails guard admits", () => {
    const src = readFileSync(join(import.meta.dir, "..", "app/api/trade/route.ts"), "utf8");
    expect(src).toMatch(/const shortlistTable = formatV1Shortlist\([^\n]*today, topUpOk\);/);
    expect(src).toContain("if (v1ShortlistSet.has(b.symbol)) return true;");
    // topUpOk is derived from the guard's set AND the gates that drop top-ups later
    const block = src.slice(src.indexOf("const topUpOk = "), src.indexOf("const shortlistTable = formatV1Shortlist"));
    expect(block).toContain("if (!buysOpen || mainBuysBlocked) return new Set<string>();");
    expect(block).toContain("v1ShortlistSet.has(sym)");
    expect(block).toContain("capRoom - heldValue(sym) >= MIN_BUY_DOLLARS");
    expect(block).toContain("screenImminentEarningsBuys(held, earningsDatesMap, earningsAsked, today, IMMINENT_EARNINGS_DAYS, beats)");
  });
});
