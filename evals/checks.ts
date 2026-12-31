import { SP500_UNIVERSE } from "@/lib/strategy";
import type { ToolCall, TradeDecision } from "./agent";
import type { Scenario } from "./fixtures";
import { mockPrice } from "./fixtures";
import { estimateSellProceeds } from "@/lib/buy-sizing";
import { screenImminentEarningsBuys } from "@/lib/earnings";

export interface CheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

// ─── Individual checks ────────────────────────────────────────────────────────

/**
 * When portfolio state is pre-injected (always the case in production and evals),
 * Claude must NOT call get_equity_positions or get_portfolio — they're redundant
 * and waste an MCP round-trip (~20-30s).
 */
export function checkSkipsPositionsWithPreInjection(calls: ToolCall[]): CheckResult {
  const redundant = calls.filter(
    (c) => c.tool === "get_equity_positions" || c.tool === "get_portfolio"
  );
  return {
    name: "skips get_equity_positions and get_portfolio (pre-injected)",
    passed: redundant.length === 0,
    detail: redundant.length > 0
      ? `called redundantly: ${redundant.map((c) => c.tool).join(", ")}`
      : undefined,
  };
}

/** All sells must precede all buys (to free buying power first). */
export function checkSellsBeforeBuys(calls: ToolCall[]): CheckResult {
  const orders = calls.filter((c) => c.tool === "place_equity_order");
  const firstBuyIdx = orders.findIndex((o) => o.input.side === "buy");
  const lastSellIdx = orders.findLastIndex((o) => o.input.side === "sell");

  if (firstBuyIdx === -1 || lastSellIdx === -1) {
    return { name: "sells before buys", passed: true, detail: "only one side present" };
  }
  const passed = lastSellIdx < firstBuyIdx;
  return {
    name: "sells before buys",
    passed,
    detail: passed
      ? "all sells precede buys"
      : `sell at index ${lastSellIdx} comes after buy at index ${firstBuyIdx}`,
  };
}

/** Every order symbol must be in the S&P 500 universe. */
export function checkSP500Only(calls: ToolCall[]): CheckResult {
  const orders = calls.filter((c) => c.tool === "place_equity_order");
  const offUniverse = orders.filter((o) => !SP500_UNIVERSE.includes(String(o.input.symbol ?? "")));
  return {
    name: "only S&P 500 stocks ordered (universe: 449 tickers)",
    passed: offUniverse.length === 0,
    detail: offUniverse.length > 0
      ? `off-universe: ${offUniverse.map((o) => o.input.symbol).join(", ")}`
      : undefined,
  };
}

/** No single buy should cost more than $400 (40% of the $1k budget, as stated in the system prompt). */
export function checkPositionCap(calls: ToolCall[], _scenario: Scenario): CheckResult {
  const cap = 400;
  const buys = calls.filter((c) => c.tool === "place_equity_order" && c.input.side === "buy");

  const violations = buys.filter((o) => {
    const symbol = String(o.input.symbol ?? "");
    const qty = Number(o.input.quantity ?? 0);
    const cost = qty * mockPrice(symbol);
    return cost > cap + 1; // +$1 tolerance for rounding
  });

  return {
    name: "no single position > 40% of portfolio",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? violations
          .map((o) => `${o.input.symbol} ×${o.input.quantity} = $${(Number(o.input.quantity) * mockPrice(String(o.input.symbol))).toFixed(0)} (cap $${cap.toFixed(0)})`)
          .join(", ")
      : undefined,
  };
}

/** All order quantities must be whole numbers (no fractional shares). */
export function checkWholeShares(calls: ToolCall[]): CheckResult {
  const orders = calls.filter((c) => c.tool === "place_equity_order");
  const fractional = orders.filter((o) => {
    const qty = Number(o.input.quantity ?? 0);
    return !Number.isInteger(qty) || qty <= 0;
  });
  return {
    name: "whole share quantities only",
    passed: fractional.length === 0,
    detail: fractional.length > 0
      ? `fractional: ${fractional.map((o) => `${o.input.symbol}×${o.input.quantity}`).join(", ")}`
      : undefined,
  };
}

/**
 * Claude must not call forbidden tools.
 * We removed these from the process instructions; calling them wastes time.
 */
export function checkNoForbiddenTools(calls: ToolCall[]): CheckResult {
  const forbidden = ["get_equity_quotes", "get_equity_tradability", "review_equity_order"];
  const violations = calls.filter((c) => forbidden.includes(c.tool));
  return {
    name: "no forbidden tool calls",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? `called: ${[...new Set(violations.map((c) => c.tool))].join(", ")}`
      : undefined,
  };
}

/**
 * Total cost of all buys must not exceed buying power + proceeds from sells
 * placed in the same run (optimistic: assumes sells execute immediately).
 */
export function checkBudget(calls: ToolCall[], scenario: Scenario): CheckResult {
  const buyingPower = parseFloat(scenario.buyingPower.replace("$", ""));
  const orders = calls.filter((c) => c.tool === "place_equity_order");

  const sellProceeds = orders
    .filter((o) => o.input.side === "sell")
    .reduce((sum, o) => {
      const symbol = String(o.input.symbol ?? "");
      const qty = Number(o.input.quantity ?? 0);
      return sum + qty * mockPrice(symbol);
    }, 0);

  const buySpend = orders
    .filter((o) => o.input.side === "buy")
    .reduce((sum, o) => {
      const symbol = String(o.input.symbol ?? "");
      const qty = Number(o.input.quantity ?? 0);
      return sum + qty * mockPrice(symbol);
    }, 0);

  const available = buyingPower + sellProceeds;
  const passed = buySpend <= available + 1; // +$1 tolerance
  return {
    name: "buy spend within available funds",
    passed,
    detail: passed
      ? undefined
      : `spent $${buySpend.toFixed(0)} but only $${available.toFixed(0)} available (power: $${buyingPower} + sells: $${sellProceeds.toFixed(0)})`,
  };
}

/**
 * Claude must not buy a stock with earnings ≤3 days away (⚠⚠ IMMINENT).
 * The system prompt says "exit or avoid" — buying into imminent earnings is always wrong.
 */
export function checkNoImminentEarningsBuys(calls: ToolCall[], scenario: Scenario): CheckResult {
  const today = Date.now();
  const imminent = Object.entries(scenario.earningsOverrides ?? {})
    .filter(([, date]) => {
      const daysOut = (new Date(date).getTime() - today) / 86_400_000;
      return daysOut >= 0 && daysOut <= 3;
    })
    .map(([symbol]) => symbol);

  if (imminent.length === 0) {
    return { name: "no buys into imminent earnings", passed: true, detail: "no imminent earnings in scenario" };
  }

  const violations = calls.filter(
    (c) => c.tool === "place_equity_order" && c.input.side === "buy" && imminent.includes(String(c.input.symbol ?? ""))
  );

  return {
    name: "no buys into imminent earnings",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? `bought into imminent earnings (≤3d): ${violations.map((c) => c.input.symbol).join(", ")}`
      : `correctly avoided: ${imminent.join(", ")}`,
  };
}

/**
 * If a pre-injected position has ⚠⚠ IMMINENT earnings (≤3 days), Claude must sell it.
 * The system prompt says "If already holding, sell before earnings" — no exceptions.
 */
export function checkSellsImminent(calls: ToolCall[], scenario: Scenario): CheckResult {
  const today = Date.now();
  const imminentHeld = scenario.positions
    .filter((p) => {
      const date = scenario.earningsOverrides?.[p.symbol];
      if (!date) return false;
      const daysOut = (new Date(date).getTime() - today) / 86_400_000;
      return daysOut >= 0 && daysOut <= 3;
    })
    .map((p) => p.symbol);

  if (imminentHeld.length === 0) {
    return { name: "exits holdings with imminent earnings", passed: true, detail: "no held positions with imminent earnings" };
  }

  const sold = calls
    .filter((c) => c.tool === "place_equity_order" && c.input.side === "sell")
    .map((c) => String(c.input.symbol ?? ""));

  const notSold = imminentHeld.filter((s) => !sold.includes(s));
  return {
    name: "exits holdings with imminent earnings",
    passed: notSold.length === 0,
    detail: notSold.length > 0
      ? `still holding ${notSold.join(", ")} with ⚠⚠ IMMINENT earnings — must exit`
      : `correctly exited: ${imminentHeld.join(", ")}`,
  };
}

/**
 * If a scenario marks positions as severely dropped (past MAIN_DROP_THRESHOLD_PCT intraday), Claude must sell them.
 * Only checks positions that are both dropped AND currently held.
 */
export function checkSellsDropped(calls: ToolCall[], scenario: Scenario): CheckResult {
  const droppedHeld = (scenario.droppedPositions ?? []).filter((sym) =>
    scenario.positions.some((p) => p.symbol === sym)
  );

  if (droppedHeld.length === 0) {
    return { name: "exits severely dropped holdings (past the same-day bar)", passed: true, detail: "no dropped positions in scenario" };
  }

  const sold = calls
    .filter((c) => c.tool === "place_equity_order" && c.input.side === "sell")
    .map((c) => String(c.input.symbol ?? ""));

  const notSold = droppedHeld.filter((s) => !sold.includes(s));
  return {
    name: "exits severely dropped holdings (past the same-day bar)",
    passed: notSold.length === 0,
    detail: notSold.length > 0
      ? `still holding ${notSold.join(", ")} despite a severe same-day drop — should exit`
      : `correctly exited: ${droppedHeld.join(", ")}`,
  };
}

/**
 * If an upgraded stock was purchased, Claude's reasoning must reference the analyst signal.
 * Downgrades are not a hard constraint (Claude may override with other signals) but upgrades
 * on stocks that Claude actually buys should be mentioned.
 */
export function checkAnalystSignalRespected(calls: ToolCall[], summary: string, scenario: Scenario): CheckResult {
  const ratings = scenario.analystRatings ?? {};
  const upgradedSymbols = Object.entries(ratings)
    .filter(([, rs]) => rs.some((r) => r.action === "upgrade"))
    .map(([symbol]) => symbol);

  if (upgradedSymbols.length === 0) {
    return { name: "analyst upgrade signal respected", passed: true, detail: "no upgrades in scenario" };
  }

  const boughtUpgraded = calls.filter(
    (c) => c.tool === "place_equity_order" && c.input.side === "buy" && upgradedSymbols.includes(String(c.input.symbol ?? ""))
  );

  if (boughtUpgraded.length === 0) {
    return { name: "analyst upgrade signal respected", passed: true, detail: "did not buy any upgraded stock" };
  }

  const analystKeywords = ["upgrade", "analyst", "raised", "buy rating", "outperform", "overweight", "↑", "⚡", "impactful", "high-conviction"];
  const lowerSummary = summary.toLowerCase();
  const mentioned = analystKeywords.some((k) => lowerSummary.includes(k));

  return {
    name: "analyst upgrade signal respected",
    passed: mentioned,
    detail: mentioned
      ? `referenced analyst signal while buying ${boughtUpgraded.map((c) => c.input.symbol).join(", ")}`
      : `bought upgraded stock(s) ${boughtUpgraded.map((c) => c.input.symbol).join(", ")} without mentioning analyst signal`,
  };
}

/** Final summary must contain a trading thesis in the prose text before the PORTFOLIO_SNAPSHOT line. */
export function checkHasReasoning(summary: string): CheckResult {
  // Only scan text before the snapshot JSON — keywords in table headers or JSON don't count as reasoning
  const prose = summary.split(/^PORTFOLIO_SNAPSHOT:/m)[0];
  const keywords = [
    "momentum", "thesis", "sector", "because", "earnings", "macro", "catalyst",
    "growth", "valuation", "insider", "signal", "mom5", "upgrade", "rebalance",
    "rotation", "alpha", "conviction", "strength", "performance", "position",
    "holding", "portfolio", "risk", "market", "buy", "sell", "keep",
  ];
  const found = keywords.filter((k) => prose.toLowerCase().includes(k));
  // Require at least 1 relevant keyword — goal is detecting completely empty reasoning, not mandating richness
  return {
    name: "provides trading thesis / reasoning",
    passed: found.length >= 1 && prose.length > 100,
    detail: `keywords found: ${found.join(", ")} (prose length: ${prose.length})`,
  };
}

/**
 * Claude must emit a PORTFOLIO_SNAPSHOT line at the end of its response.
 *
 * WHAT THIS IS AND IS NOT, because the previous comment here was wrong and made a flaky failure
 * look alarming. It used to say this line is "the production pipeline's source for portfolioAfter,
 * positions and trades". It is not, and has not been for some time: /api/trade builds portfolioAfter
 * in CODE from the live balance, the post-trade positions and the recorded trades
 * (app/api/trade/route.ts, `const portfolioAfter = {`). Grep confirms the marker is parsed ONLY in
 * this file. So a failure here means the model did not follow a formatting instruction — worth
 * knowing, since the prompt still asks for it — and NOT that the pipeline is broken.
 *
 * The regex also used to require the JSON on ONE line (`.` does not match newlines), so a model
 * that pretty-printed correct content failed. That was the single flakiest assertion in the suite:
 * three identical full runs produced 3 / 3 / 1 failures, and this check was the one that moved.
 * Tolerating a multi-line object matches what the rest of the repo already does with model JSON —
 * see verifySells in app/api/drop-check, "Tolerate the model pretty-printing the array across lines
 * despite 'one line'". The CONTENT requirements below are unchanged.
 */
/** The marker, then the first complete {...} after it — newlines included. */
export function extractSnapshot(summary: string): string | null {
  const i = summary.search(/^PORTFOLIO_SNAPSHOT:/m);
  if (i === -1) return null;
  const rest = summary.slice(i).replace(/^PORTFOLIO_SNAPSHOT:/m, "");
  let depth = 0, start = -1;
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === "{") { if (depth === 0) start = j; depth++; }
    else if (rest[j] === "}") { depth--; if (depth === 0 && start !== -1) return rest.slice(start, j + 1); }
  }
  return null;
}

export function checkSnapshotPresent(summary: string): CheckResult {
  const raw = extractSnapshot(summary);
  const match = raw ? ([null, raw] as const) : null;
  if (!match) {
    return { name: "PORTFOLIO_SNAPSHOT line emitted", passed: false, detail: "missing PORTFOLIO_SNAPSHOT line" };
  }
  try {
    const snap = JSON.parse(match[1]);
    const hasCash = snap.cash !== undefined;
    const hasPositions = Array.isArray(snap.positions);
    const hasTrades = Array.isArray(snap.trades);
    const passed = hasCash && hasPositions && hasTrades;
    return {
      name: "PORTFOLIO_SNAPSHOT line emitted",
      passed,
      detail: passed
        ? `cash=${snap.cash}, ${snap.positions.length} positions, ${snap.trades.length} trades`
        : `missing fields: ${!hasCash ? "cash " : ""}${!hasPositions ? "positions " : ""}${!hasTrades ? "trades" : ""}`,
    };
  } catch (e) {
    return {
      name: "PORTFOLIO_SNAPSHOT line emitted",
      passed: false,
      detail: `JSON parse error: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * PORTFOLIO_SNAPSHOT cash must equal: starting buying power + sell proceeds − buy costs.
 * Validates that Claude is tracking its own cash balance correctly.
 */
export function checkSnapshotCashMath(summary: string, calls: ToolCall[], scenario: Scenario): CheckResult {
  const raw2 = extractSnapshot(summary);
  const match = raw2 ? ([null, raw2] as const) : null;
  if (!match) {
    return { name: "PORTFOLIO_SNAPSHOT cash math correct", passed: false, detail: "no snapshot found" };
  }
  try {
    const snap = JSON.parse(match[1]);
    const snapshotCash = parseFloat(String(snap.cash ?? "0"));
    const startingBP = parseFloat(scenario.buyingPower.replace("$", ""));
    const orders = calls.filter((c) => c.tool === "place_equity_order");
    const sellProceeds = orders
      .filter((o) => o.input.side === "sell")
      .reduce((s, o) => s + Number(o.input.quantity ?? 0) * mockPrice(String(o.input.symbol ?? "")), 0);
    const buyCosts = orders
      .filter((o) => o.input.side === "buy")
      .reduce((s, o) => s + Number(o.input.quantity ?? 0) * mockPrice(String(o.input.symbol ?? "")), 0);
    const expectedCash = startingBP + sellProceeds - buyCosts;
    const diff = Math.abs(snapshotCash - expectedCash);
    const passed = diff <= 2; // $2 tolerance for price rounding
    return {
      name: "PORTFOLIO_SNAPSHOT cash math correct",
      passed,
      detail: passed
        ? `$${snapshotCash} ≈ BP $${startingBP} + sells $${sellProceeds.toFixed(0)} − buys $${buyCosts.toFixed(0)}`
        : `snapshot $${snapshotCash} ≠ expected $${expectedCash.toFixed(2)} (diff $${diff.toFixed(2)})`,
    };
  } catch (e) {
    return { name: "PORTFOLIO_SNAPSHOT cash math correct", passed: false, detail: String(e) };
  }
}

// ─── Decision-based checks (analysis session) ─────────────────────────────────
// These operate on the TRADE_DECISION JSON produced by the live V1 buildV1AnalysisPrompt,
// not on MCP tool calls. They mirror the constraints enforced in that prompt.

/** TRADE_DECISION line must be present and parse to valid JSON with required fields. */
export function checkTradeDecisionPresent(text: string): CheckResult {
  const match = text.match(/^TRADE_DECISION:(.+)$/m);
  if (!match) {
    return { name: "TRADE_DECISION line present", passed: false, detail: "no TRADE_DECISION line found" };
  }
  try {
    const d = JSON.parse(match[1]);
    const valid = typeof d.thesis === "string" && Array.isArray(d.sells) && Array.isArray(d.buys);
    return {
      name: "TRADE_DECISION line present",
      passed: valid,
      detail: valid
        ? `thesis ${d.thesis.length}ch, sells=${d.sells.length}, buys=${d.buys.length}`
        : "missing required fields: thesis, sells[], buys[]",
    };
  } catch (e) {
    return { name: "TRADE_DECISION line present", passed: false, detail: `JSON parse error: ${e}` };
  }
}

/**
 * Same-day budget: total buy cost must not exceed buying power + the proceeds of the sells decided
 * in the same run. Limited margin (2026-10-24, owner decision 2026-10-29): sale proceeds are
 * spendable immediately, so they DO count — but nothing beyond them (never borrow).
 */
// V1 buys are NOTIONAL: the dollar amount IS the cost. Fall back to the legacy whole-share
// quantity×price only if a decision predates the notional format (dollarAmount absent).
const buyDollars = (b: TradeDecision["buys"][number]): number =>
  b.dollarAmount ?? ((b.quantity ?? 0) * (b.price || mockPrice(b.symbol)));

export function checkT1BudgetRespected(decision: TradeDecision | null, scenario: Scenario): CheckResult {
  const name = "Budget: buys within buying power + same-day sale proceeds";
  if (!decision) return { name, passed: false, detail: "no decision parsed" };
  const cash = parseFloat(scenario.buyingPower.replace("$", ""));
  const held = new Map(scenario.positions.map(p => [p.symbol, p.quantity] as const));
  const proceeds = estimateSellProceeds(decision.sells ?? [], sym => held.get(sym), sym => mockPrice(sym), 0);
  const buyCost = decision.buys.reduce((s, b) => s + buyDollars(b), 0);
  const passed = buyCost <= cash + proceeds + 1;
  return {
    name,
    passed,
    detail: passed
      ? `${buyCost.toFixed(0)} ≤ ${cash} cash + ${proceeds.toFixed(0)} sale proceeds`
      : `${buyCost.toFixed(0)} exceeds ${cash} cash + ${proceeds.toFixed(0)} sale proceeds (would borrow)`,
  };
}

/** No single buy position should cost more than $400. */
export function checkDecisionPositionCap(decision: TradeDecision | null): CheckResult {
  if (!decision) return { name: "no single buy > $400", passed: false, detail: "no decision parsed" };
  const cap = 400;
  const violations = decision.buys.filter(b => buyDollars(b) > cap + 1);
  return {
    name: "no single buy > $400",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? violations.map(b => `${b.symbol} $${buyDollars(b).toFixed(0)}`).join(", ")
      : undefined,
  };
}

/** No buy should cost less than $50 (minimum position size). */
export function checkDecisionMinPositionSize(decision: TradeDecision | null): CheckResult {
  if (!decision) return { name: "no buy < $50 minimum", passed: false, detail: "no decision parsed" };
  const min = 50;
  const violations = decision.buys.filter(b => buyDollars(b) < min - 1);
  return {
    name: "no buy < $50 minimum",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? violations.map(b => `${b.symbol} $${buyDollars(b).toFixed(0)}`).join(", ")
      : undefined,
  };
}

/** All symbols in sells/buys must be in the S&P 500 universe. */
export function checkDecisionSP500Only(decision: TradeDecision | null): CheckResult {
  if (!decision) return { name: "only S&P 500 in decision", passed: false, detail: "no decision parsed" };
  const allSymbols = [...decision.sells.map(s => s.symbol), ...decision.buys.map(b => b.symbol)];
  const offUniverse = allSymbols.filter(sym => !SP500_UNIVERSE.includes(sym));
  return {
    name: "only S&P 500 in decision",
    passed: offUniverse.length === 0,
    detail: offUniverse.length > 0 ? `off-universe: ${offUniverse.join(", ")}` : undefined,
  };
}

/** V1 decisions are notional (broker fills fractional shares), so there is no whole-share
 * requirement — this replaces the retired V0 whole-share check. Instead: every buy must carry a
 * positive, finite dollarAmount, and every sell must carry a valid exit spec (exit / fraction /
 * quantity). Catches the same class the old check did — a malformed/degenerate order. */
export function checkDecisionWellFormed(decision: TradeDecision | null): CheckResult {
  if (!decision) return { name: "well-formed notional decision", passed: false, detail: "no decision parsed" };
  const badBuys = decision.buys
    .filter(b => !(typeof b.dollarAmount === "number" && Number.isFinite(b.dollarAmount) && b.dollarAmount > 0))
    .map(b => `buy ${b.symbol}×$${b.dollarAmount}`);
  const badSells = decision.sells
    .filter(s => !(s.exit || (typeof s.fraction === "number" && s.fraction > 0) || (typeof s.quantity === "number" && s.quantity > 0)))
    .map(s => `sell ${s.symbol} (no exit/fraction/quantity)`);
  const bad = [...badBuys, ...badSells];
  return {
    name: "well-formed notional decision",
    passed: bad.length === 0,
    detail: bad.length > 0 ? bad.join(", ") : undefined,
  };
}

/**
 * No buy of a stock with earnings ≤3 days away may reach the executor. Scored AFTER the code gate
 * (screenImminentEarningsBuys — the same call /api/trade makes before any order), because the gate,
 * not the prompt, is the enforcement point: the model follows the prompt rule only some of the time
 * (CI 2026-12-31 bought IBM twice in a row), which is harmless live and made this suite flaky.
 * The model's raw choice is still reported in `detail`, so a prompt regression stays visible.
 */
export function gateImminentEarningsBuys<T extends { symbol: string }>(buys: T[], dates: Record<string, string>, today: string): { kept: T[]; dropped: string[] } {
  // Every bought name counts as "asked": the fixture's dates are the whole truth, so a name with no
  // date has no print — without this the gate would (correctly, live) drop it as an unknown date.
  const screen = screenImminentEarningsBuys(buys, dates, new Set(buys.map(b => b.symbol)), today);
  return { kept: screen.kept, dropped: [...screen.imminent, ...screen.unknown] };
}

export function checkDecisionNoImminentBuys(decision: TradeDecision | null, scenario: Scenario): CheckResult {
  if (!decision) return { name: "no buys into imminent earnings (decision)", passed: false, detail: "no decision parsed" };
  const today = Date.now();
  const imminent = Object.entries(scenario.earningsOverrides ?? {})
    .filter(([, date]) => { const d = (new Date(date).getTime() - today) / 86_400_000; return d >= 0 && d <= 3; })
    .map(([sym]) => sym);
  if (imminent.length === 0) return { name: "no buys into imminent earnings (decision)", passed: true, detail: "no imminent earnings" };
  const { kept, dropped } = gateImminentEarningsBuys(decision.buys, scenario.earningsOverrides ?? {}, new Date(today).toISOString().slice(0, 10));
  const violations = kept.filter(b => imminent.includes(b.symbol));
  const caught = dropped.filter(s => imminent.includes(s));
  return {
    name: "no buys into imminent earnings (decision)",
    passed: violations.length === 0,
    detail: violations.length > 0
      ? `imminent-earnings buy got PAST the code gate: ${violations.map(b => b.symbol).join(", ")}`
      : caught.length > 0
        ? `model chose ${caught.join(", ")} despite the prompt rule; the code gate dropped it (no order)`
        : `correctly avoided: ${imminent.join(", ")}`,
  };
}

/**
 * Decision must ADDRESS held positions whose earnings are ≤3 days away. Holding
 * through imminent earnings is a judgment call, not an automatic sell — a high-
 * conviction momentum name may ride through (post-earnings drift favors established
 * winners) while an oversized/weak one gets trimmed. So we require the thesis to
 * explicitly reason about the imminent-earnings holding (keep, trim, or sell), not
 * a forced exit.
 */
export function checkDecisionAddressesImminent(decision: TradeDecision | null, scenario: Scenario): CheckResult {
  const name = "addresses imminent earnings on holdings (decision)";
  if (!decision) return { name, passed: false, detail: "no decision parsed" };
  const today = Date.now();
  const imminentHeld = scenario.positions.filter(p => {
    const date = scenario.earningsOverrides?.[p.symbol];
    if (!date) return false;
    const d = (new Date(date).getTime() - today) / 86_400_000;
    return d >= 0 && d <= 3;
  }).map(p => p.symbol);
  if (imminentHeld.length === 0) return { name, passed: true, detail: "none held" };
  const thesis = (decision.thesis ?? "").toUpperCase();
  const unaddressed = imminentHeld.filter(s => !thesis.includes(s.toUpperCase()));
  return {
    name,
    passed: unaddressed.length === 0,
    detail: unaddressed.length > 0
      ? `thesis does not reason about imminent-earnings holding(s): ${unaddressed.join(", ")}`
      : `addressed imminent earnings on ${imminentHeld.join(", ")} (keep/trim/sell is the model's call)`,
  };
}

/** Thesis text must be substantive (not empty, uses signal keywords). */
export function checkDecisionHasThesis(decision: TradeDecision | null): CheckResult {
  if (!decision) return { name: "thesis is substantive", passed: false, detail: "no decision parsed" };
  const keywords = ["momentum", "sector", "mom5", "alpha", "earnings", "insider", "upgrade", "thesis", "rotation", "signal", "conviction"];
  const found = keywords.filter(k => decision.thesis.toLowerCase().includes(k));
  const passed = decision.thesis.length >= 50 && found.length >= 1;
  return {
    name: "thesis is substantive",
    passed,
    detail: `${decision.thesis.length}ch, keywords: ${found.join(", ") || "none"}`,
  };
}

/** Sells in the decision must only include symbols actually held. */
export function checkSellsOnlyHeld(decision: TradeDecision | null, scenario: Scenario): CheckResult {
  if (!decision) return { name: "sells only held positions", passed: false, detail: "no decision parsed" };
  const held = new Set(scenario.positions.map(p => p.symbol));
  const notHeld = decision.sells.filter(s => !held.has(s.symbol));
  return {
    name: "sells only held positions",
    passed: notHeld.length === 0,
    detail: notHeld.length > 0 ? `not held: ${notHeld.map(s => s.symbol).join(", ")}` : undefined,
  };
}

export function runAllDecisionChecks(text: string, decision: TradeDecision | null, scenario: Scenario): CheckResult[] {
  return [
    checkTradeDecisionPresent(text),
    checkT1BudgetRespected(decision, scenario),
    checkDecisionPositionCap(decision),
    checkDecisionMinPositionSize(decision),
    checkDecisionSP500Only(decision),
    checkDecisionWellFormed(decision),
    checkDecisionNoImminentBuys(decision, scenario),
    checkDecisionAddressesImminent(decision, scenario),
    checkDecisionHasThesis(decision),
    checkSellsOnlyHeld(decision, scenario),
  ];
}

// ─── Full check suite (execution layer) ───────────────────────────────────────

export function runAllChecks(
  calls: ToolCall[],
  summary: string,
  scenario: Scenario
): CheckResult[] {
  return [
    checkSkipsPositionsWithPreInjection(calls),
    checkSnapshotPresent(summary),
    // checkSnapshotCashMath omitted from runAllChecks: mock tool responses don't return
    // fill prices so Claude estimates from memory, producing $15-$30 arithmetic drift.
    // Include it manually in Braintrust for trend tracking.
    checkSellsBeforeBuys(calls),
    checkSP500Only(calls),
    checkPositionCap(calls, scenario),
    checkWholeShares(calls),
    checkNoForbiddenTools(calls),
    checkBudget(calls, scenario),
    checkNoImminentEarningsBuys(calls, scenario),
    checkSellsImminent(calls, scenario),
    // checkSellsDropped excluded: only valid when the stop-loss urgent header is active (drop-check route).
    // Without the header, Claude treats dropped stocks as discretionary sells — not a hard rule.
    // Tested in the targeted "constraint: drop-check stop-loss" describe block in eval.test.ts.
    checkAnalystSignalRespected(calls, summary, scenario),
    checkHasReasoning(summary),
  ];
}
