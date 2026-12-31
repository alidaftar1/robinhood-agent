import { describe, test, expect } from "bun:test";
import { applySellRail, dropFalseShortlistDrops, dropUnmeasuredExits, justifiedReason, MAX_DISCRETIONARY_EXITS, LOSS_DISCIPLINE_PCT, type SellRailContext } from "@/lib/sell-rail";

// Measured 2026-09-29: with a count target pointed at the free-a-slot judgment, the production
// model proposed selling the ENTIRE main book in 1 of 4 runs. Under T+1 the paired buys cannot
// settle the same day, so that decision liquidates into cash and buys nothing. Sells passed one
// filter (is it held) while buys passed six. This bounds the discretionary half.
const ctx = (over: Partial<SellRailContext> = {}): SellRailContext => ({
  positionOf: () => ({ avgCost: 100, price: 101, quantity: 1 }),   // healthy by default
  stillRanked: () => true,
  hasBearishNews: () => false,
  hasDowngrade: () => false,
  daysToEarnings: () => null,
  isStale: () => false,
  isOverConcentrationCap: () => false,
  reportedRecently: () => false,
  ...over,
});
const exits = (n: number) => Array.from({ length: n }, (_, i) => ({ symbol: `S${i}`, exit: "all" }));

describe("the rail bounds restructuring, never risk", () => {
  test("THE CASE IT EXISTS FOR: 11 unjustified exits are cut to the cap", () => {
    const r = applySellRail(exits(11), ctx());
    expect(r.sells).toHaveLength(MAX_DISCRETIONARY_EXITS);
    expect(r.dropped).toHaveLength(11 - MAX_DISCRETIONARY_EXITS);
  });

  test("a PROVABLE risk exit is never capped, however many there are", () => {
    // A bad week can breach loss discipline on every name at once. Blocking that would be far
    // worse than the problem this solves.
    const r = applySellRail(exits(11), ctx({ positionOf: () => ({ avgCost: 100, price: 80, quantity: 1 }) }));
    expect(r.sells).toHaveLength(11);
    expect(r.dropped).toHaveLength(0);
  });

  test("justification is VERIFIED, not read from the thesis", () => {
    expect(justifiedReason("X", ctx({ positionOf: () => ({ avgCost: 100, price: 89, quantity: 1 }) }))).toMatch(/loss discipline/);
    expect(justifiedReason("X", ctx({ isStale: () => true }))).toMatch(/STALE/);
    expect(justifiedReason("X", ctx({ stillRanked: () => false }))).toMatch(/fell off/);
    expect(justifiedReason("X", ctx({ hasDowngrade: () => true }))).toMatch(/downgrade/);
    expect(justifiedReason("X", ctx({ hasBearishNews: () => true }))).toMatch(/bearish/);
    expect(justifiedReason("X", ctx({ daysToEarnings: () => 2 }))).toMatch(/earnings in 2d/);
    expect(justifiedReason("X", ctx({ isOverConcentrationCap: () => true }))).toMatch(/CONCEN/);
    expect(justifiedReason("X", ctx({ reportedRecently: () => true }))).toMatch(/just reported/);
    expect(justifiedReason("X", ctx())).toBeNull();
  });

  test("a prompt-MANDATED exit is never capped", () => {
    // "You cannot KEEP a ⚠CONCEN name over the cap; if you believe its thesis has WEAKENED,
    // FULL-exit it yourself." Such a name is a WINNER that grew past the cap, so no distress test
    // fires for it — the rail would otherwise block an exit the prompt required.
    const r = applySellRail(exits(11), ctx({ isOverConcentrationCap: () => true }));
    expect(r.dropped).toHaveLength(0);
  });

  test("an earnings-reaction exit is not capped for being only mildly down", () => {
    // A post-print drop can be far less than 10% below ENTRY and so invisible to loss discipline,
    // while the prompt tells the model to reassess or exit on exactly that.
    const r = applySellRail(exits(5), ctx({ reportedRecently: () => true }));
    expect(r.dropped).toHaveLength(0);
  });

  test("the loss-discipline bar matches the prompt's −10%, not something stricter", () => {
    // Code and prompt disagreeing about what counts as justified is how a guard starts dropping
    // exits the model was correctly told to make.
    expect(justifiedReason("X", ctx({ positionOf: () => ({ avgCost: 100, price: 100 + LOSS_DISCIPLINE_PCT, quantity: 1 }) }))).toMatch(/loss discipline/);
    expect(justifiedReason("X", ctx({ positionOf: () => ({ avgCost: 100, price: 91, quantity: 1 }) }))).toBeNull();
  });

  test("TRIMS are never counted — a partial reduction is not a liquidation", () => {
    // applyConcentrationTrim already issues partial sells in code; the rail must not interfere.
    const trims = Array.from({ length: 11 }, (_, i) => ({ symbol: `S${i}`, fraction: 0.5 }));
    expect(applySellRail(trims, ctx()).sells).toHaveLength(11);
  });

  test("a mix keeps every justified exit and caps only the rest", () => {
    const underwater = new Set(["A", "B", "C", "D"]);
    const r = applySellRail(
      [...["A", "B", "C", "D"], ...["W", "X", "Y", "Z"]].map(symbol => ({ symbol, exit: "all" })),
      ctx({ positionOf: (s) => ({ avgCost: 100, price: underwater.has(s) ? 80 : 101, quantity: 1 }) }),
    );
    expect(r.sells.map(s => s.symbol)).toEqual(["A", "B", "C", "D", "W", "X", "Y"]);
    expect(r.dropped).toEqual(["Z"]);
  });

  test("a drop is RECORDED, never silent", () => {
    // The autopilot's decided-vs-executed check treats an absent trade with no note as an
    // unexplained anomaly and escalates — a guard doing its job would look like a bug.
    const r = applySellRail(exits(6), ctx());
    expect(r.notes).toHaveLength(r.dropped.length);
    expect(r.notes[0]).toContain("SELL DROPPED");
    expect(r.notes[0]).toMatch(/Risk exits are never capped/);
  });

  test("it FAILS OPEN — a rail that blocks every sell on its own bug is worse than none", () => {
    const exploding = ctx({ positionOf: () => { throw new Error("boom"); } });
    const r = applySellRail(exits(11), exploding);
    expect(r.sells).toHaveLength(11);
    expect(r.dropped).toHaveLength(0);
  });

  test("under the cap nothing is touched", () => {
    const r = applySellRail(exits(MAX_DISCRETIONARY_EXITS), ctx());
    expect(r.dropped).toHaveLength(0);
    expect(r.notes).toHaveLength(0);
  });

  test("a sell of a name we do not hold does not consume a slot", () => {
    // The executor drops it anyway (SELL_SKIPPED_NOT_HELD). Counting it would let a phantom
    // symbol push a REAL exit over the cap.
    const phantoms = ["P1", "P2", "P3"].map(symbol => ({ symbol, exit: "all" }));
    const real = ["R1"].map(symbol => ({ symbol, exit: "all" }));
    const r = applySellRail([...phantoms, ...real], ctx({
      positionOf: (s) => (s.startsWith("R") ? { avgCost: 100, price: 101, quantity: 1 } : undefined),
    }));
    expect(r.dropped).toHaveLength(0);
    expect(r.sells.map(x => x.symbol)).toContain("R1");
  });

  test("no price means UNKNOWN, not blockable", () => {
    // Without a price, loss-discipline, staleness and the concentration test all silently read
    // "healthy" — so a −20% position would look unjustified. The documented priceMap gap once
    // suppressed the ⏳STALE tag exactly this way.
    const r = applySellRail(exits(11), ctx({ positionOf: () => ({ avgCost: 100, price: undefined, quantity: 1 }) }));
    expect(r.dropped).toHaveLength(0);
  });

  test("it stands down when its own evidence is degraded", () => {
    // News and analyst ratings both fail to an EMPTY map on an outage or a missing key. The rail
    // would otherwise tighten hardest precisely when it can see least.
    const r = applySellRail(exits(11), ctx(), MAX_DISCRETIONARY_EXITS, { evidenceDegraded: true });
    expect(r.sells).toHaveLength(11);
    expect(r.dropped).toHaveLength(0);
  });

  test("a larger cap is honoured, for rebalance-day consolidation", () => {
    // On the rebalance day the prompt explicitly authorises freeing slots, and the book holds ~11
    // against a 6-name target — a legitimate consolidation there is larger than the off-window cap.
    expect(applySellRail(exits(11), ctx(), 5).dropped).toHaveLength(6);
    expect(applySellRail(exits(5), ctx(), 5).dropped).toHaveLength(0);
  });
});

describe("a 'shortlist-drop' claim must be true (2026-12-23)", () => {
  const ctx = {
    positionOf: () => ({ avgCost: 100, price: 110, quantity: 1 }),
    stillRanked: (s: string) => s !== "OFF",
    hasBearishNews: (s: string) => s === "NEWS",
    hasDowngrade: () => false,
    daysToEarnings: () => null,
    isStale: () => false,
    isOverConcentrationCap: () => false,
    reportedRecently: () => false,
  };
  const exit = (symbol: string, reason: string) => ({ symbol, exit: "all" as const, reason });

  test("drops only the disprovable claim", () => {
    const r = dropFalseShortlistDrops(
      [exit("ON", "shortlist-drop"), exit("OFF", "shortlist-drop"), exit("NEWS", "shortlist-drop"), exit("OTHER", "discretionary")],
      ctx,
    );
    expect(r.dropped).toEqual(["ON"]);
    expect(r.sells.map((s) => s.symbol)).toEqual(["OFF", "NEWS", "OTHER"]);
  });
});

describe("unmeasured held name is a data gap, not a shortlist exit (2026-12-23)", () => {
  const ctx = {
    positionOf: () => ({ avgCost: 100, price: 110, quantity: 1 }),
    stillRanked: () => false,
    hasBearishNews: (s: string) => s === "NEWS",
    hasDowngrade: () => false,
    daysToEarnings: () => null,
    isStale: () => false,
    isOverConcentrationCap: () => false,
    reportedRecently: () => false,
  };
  const exit = (symbol: string) => ({ symbol, exit: "all" as const });

  test("drops only the unprovable full exit of an unmeasured name", () => {
    const sells = [exit("GAP"), exit("NEWS"), exit("OFF"), { symbol: "TRIM", fraction: 0.5 }];
    const r = dropUnmeasuredExits(sells, ctx, (s) => s !== "OFF");
    expect(r.dropped).toEqual(["GAP"]);
    expect(r.sells.map((s) => s.symbol)).toEqual(["NEWS", "OFF", "TRIM"]);
    expect(r.notes[0]).toContain("GAP SELL DROPPED");
  });
});

describe("claim guards never block what the rail itself would not (review 2026-12-31)", () => {
  const base = {
    stillRanked: () => true,
    hasBearishNews: () => false,
    hasDowngrade: () => false,
    daysToEarnings: () => null,
    isStale: () => false,
    isOverConcentrationCap: () => false,
    reportedRecently: () => false,
  };
  const unpriced = { ...base, positionOf: () => ({ avgCost: 100, price: undefined, quantity: 1 }) };
  const priced = { ...base, positionOf: () => ({ avgCost: 100, price: 110, quantity: 2 }) };

  test("no price → the shortlist-drop guard keeps the exit (a deep loser must stay sellable)", () => {
    const r = dropFalseShortlistDrops([{ symbol: "X", exit: "all" as const, reason: "shortlist-drop" }], unpriced);
    expect(r.dropped).toEqual([]);
  });
  test("no price → the unmeasured guard keeps the exit", () => {
    const r = dropUnmeasuredExits([{ symbol: "X", exit: "all" as const }], { ...unpriced, stillRanked: () => false }, () => true);
    expect(r.dropped).toEqual([]);
  });
  test("a trim labelled shortlist-drop passes", () => {
    const r = dropFalseShortlistDrops([{ symbol: "X", fraction: 0.5, reason: "shortlist-drop" }], priced);
    expect(r.dropped).toEqual([]);
  });
  test("control: a priced full exit of a still-ranked name IS dropped", () => {
    const r = dropFalseShortlistDrops([{ symbol: "X", exit: "all" as const, reason: "shortlist-drop" }], priced);
    expect(r.dropped).toEqual(["X"]);
  });
  test("route: unmeasured means FETCH failed, not short history; shortlist guard stands down on degraded evidence", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(import.meta.dir, "..", "app/api/trade/route.ts"), "utf8");
    expect(src).toContain("const fetched = new Set(marketData.stocks.map(st => st.symbol));");
    expect(src).toContain("(sym) => sp500Set.has(sym) && !fetched.has(sym)");
    expect(src).toMatch(/const falseDrop = evidenceDegraded\s*\?/);
    expect(src.indexOf("const evidenceDegraded")).toBeLessThan(src.indexOf("const falseDrop"));
  });
});
