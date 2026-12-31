import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rulesBookDecision, RULES_BOOK_N, type RulesInput } from "@/lib/rules-book";

const ranked = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
const base = (o: Partial<RulesInput> = {}): RulesInput => ({
  ranked, held: [], trendAbove: true, bookValue: 7000, spendable: 7000, isRebalanceDay: true, ...o,
});
const h = (symbol: string, value: number, price = 100) => ({ symbol, quantity: value / price, price });

describe("fail closed: anything unestablished → no trades", () => {
  test("trend unknown", () => {
    const d = rulesBookDecision(base({ trendAbove: null, held: [h("A", 1000)] }));
    expect(d.mode).toBe("withheld"); expect(d.sells).toEqual([]); expect(d.buys).toEqual([]);
  });
  test("book value unknown", () => {
    const d = rulesBookDecision(base({ bookValue: null }));
    expect(d.mode).toBe("withheld"); expect(d.buys).toEqual([]);
  });
  test("a holding with no price", () => {
    const d = rulesBookDecision(base({ held: [{ symbol: "A", quantity: 3, price: null }] }));
    expect(d.mode).toBe("withheld"); expect(d.sells).toEqual([]);
  });
  test("shortlist too short to fill the book", () => {
    const d = rulesBookDecision(base({ ranked: ["A", "B"] }));
    expect(d.mode).toBe("withheld"); expect(d.buys).toEqual([]);
  });
  test("not a rebalance day → nothing", () => {
    const d = rulesBookDecision(base({ isRebalanceDay: false, trendAbove: false, held: [h("A", 1000)] }));
    expect(d.mode).toBe("no-rebalance"); expect(d.sells).toEqual([]);
  });
});

describe("fail closed on unreadable holdings (review 2026-12-31)", () => {
  test("holdings unknown → withheld even when the trend says go to cash", () => {
    for (const trendAbove of [true, false]) {
      const d = rulesBookDecision(base({ held: null, trendAbove }));
      expect(d.mode).toBe("withheld"); expect(d.sells).toEqual([]); expect(d.buys).toEqual([]);
    }
  });
  test("an unreadable share count → withheld, never 'not held'", () => {
    const d = rulesBookDecision(base({ held: [{ symbol: "A", quantity: NaN, price: 100 }] }));
    expect(d.mode).toBe("withheld"); expect(d.buys).toEqual([]);
  });
  test("a held name we could not measure is kept, not rotated out", () => {
    const d = rulesBookDecision(base({ held: [h("Z", 900)], unmeasured: new Set(["Z"]), spendable: 6100 }));
    expect(d.sells).toEqual([]);
    expect(d.notes.join(" ")).toContain("Z: kept");
  });
  test("control: a measured held name outside the top N IS sold", () => {
    const d = rulesBookDecision(base({ held: [h("Z", 900)], unmeasured: new Set(), spendable: 6100 }));
    expect(d.sells.map(x => x.symbol)).toEqual(["Z"]);
  });
});

describe("trend filter", () => {
  test("SPY below its average → sell every main holding, buy nothing (even unpriced ones)", () => {
    const d = rulesBookDecision(base({ trendAbove: false, held: [h("A", 1000), { symbol: "Z", quantity: 2, price: null }] }));
    expect(d.mode).toBe("to-cash");
    expect(d.sells.map(s => [s.symbol, s.exit, s.reason])).toEqual([["A", "all", "trend-off"], ["Z", "all", "trend-off"]]);
    expect(d.buys).toEqual([]);
  });
  test("control: SPY above → invested in the top N", () => {
    const d = rulesBookDecision(base());
    expect(d.mode).toBe("invested");
    expect(d.buys.map(b => b.symbol)).toEqual(ranked.slice(0, RULES_BOOK_N));
    expect(d.buys.every(b => Math.abs(b.dollarAmount - 1000) < 0.01)).toBe(true);
  });
});

describe("invested book", () => {
  test("sells names outside the top N; holds in-band names untouched", () => {
    const held = [h("A", 1000), h("B", 1100), h("Z", 900)];          // Z not a target
    const d = rulesBookDecision(base({ held, spendable: 4000, bookValue: 7000 }));
    expect(d.sells.map(s => s.symbol)).toEqual(["Z"]);
    expect(d.buys.map(b => b.symbol)).toEqual(["C", "D", "E", "F", "G"]); // A, B in band → no top-up
  });
  test("trims an overweight target back toward equal weight", () => {
    const held = [h("A", 2000)];
    const d = rulesBookDecision(base({ held, spendable: 5000, bookValue: 7000 }));
    const trim = d.sells.find(s => s.symbol === "A")!;
    expect(trim.exit).toBeUndefined();
    expect(trim.fraction).toBeCloseTo(0.5, 3);
  });
  test("never spends more than cash + this run's proceeds", () => {
    const d = rulesBookDecision(base({ spendable: 700, bookValue: 7000 }));
    const total = d.buys.reduce((s, b) => s + b.dollarAmount, 0);
    expect(total).toBeLessThanOrEqual(700 + 0.01);
  });
  test("no dust orders under the minimum", () => {
    const d = rulesBookDecision(base({ spendable: 200, bookValue: 7000 }));
    expect(d.buys.every(b => b.dollarAmount >= 50)).toBe(true);
  });
});

describe("preview never trades", () => {
  test("the rulesPreview branch returns before any executor and uses no order tools", () => {
    const src = readFileSync(join(import.meta.dir, "..", "app/api/trade/route.ts"), "utf8");
    const start = src.indexOf('url.searchParams.get("rulesPreview") === "1"');
    const end = src.indexOf("// ── DRY RUN ──", start);
    expect(start).toBeGreaterThan(0);
    const block = src.slice(start, end);
    expect(block).toContain("return Response.json({");
    expect(block).not.toMatch(/rhOrderServer|runSellSession|runBuySession|saveRun|place_equity_order|recordExits/);
    expect(start).toBeLessThan(src.indexOf("async function runSellSession"));
  });
});
