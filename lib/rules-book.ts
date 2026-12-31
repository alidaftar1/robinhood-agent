// ─────────────────────────────────────────────────────────────────────────────
// RULES-ONLY MAIN BOOK — the variant that passed the owner's pre-set bar (2026-12-31).
//
// Backtest (scripts/take-profit-backtest.ts, variant "trend-reb5", 7 names, Sharadar 1999-2026,
// survivorship-free, art-fin quality, 5bps costs): 14.1% CAGR vs SPY 8.7%; ahead of SPY in both
// halves (→2012 9.3% vs 2.9%, 2013→ 19.0% vs 14.7%); worst drop −65% vs SPY −55% (1.17×). Paired t
// vs SPY 1.90 — just short of the usual bar, and the best of many variants tested on this data, so
// the true edge is probably smaller than measured. The current LLM-judged setup (as code: "rel10-
// reb5") FAILED the bar: ~flat to SPY before 2013 and a −77% worst drop.
//
// THE RULE, on each rebalance day:
//   • SPY at or above its 100-day average → hold the top RULES_BOOK_N names of the quality-momentum
//     shortlist (its existing ranking + sector limits), equal weight.
//   • SPY below its 100-day average → hold NOTHING in the main book (all cash) until a later
//     rebalance finds it back above.
// No model judgment on trades. The same-day sector-relative crash stop (/api/drop-check) is
// unchanged and stays outside this module, as it was in the backtest.
//
// FAIL-CLOSED: anything this cannot establish — the trend, the book's value, a holding's price —
// yields NO trades ("withheld"), never a guess. Withholding costs a week of drift; guessing can sell
// a whole book or buy on a wrong size.
//
// MEASUREMENT GAP vs the backtest: the backtest's trend used dividend-adjusted SPY closes including
// the trade day's; live uses Yahoo's unadjusted closes through the last completed session. Crossings
// near the line can land a day apart, so the live rule is close to, not identical with, the tested one.
//
// DELIBERATE DIFFERENCES FROM THE BACKTEST (all reduce trading, none adds it):
//   • a drift band: a held target name is only trimmed / topped up when it is more than
//     RULES_REBALANCE_BAND off its equal weight (the backtest re-levels exactly every week);
//   • no order under MIN_BUY_DOLLARS (fractional dust);
//   • buys are scaled down to the cash actually available, never borrowed.
// Pure: no network, no clock. The trade route supplies the inputs.
// ─────────────────────────────────────────────────────────────────────────────
import { MIN_BUY_DOLLARS } from "./buy-sizing";
import type { TradeDecisionSell, TradeDecisionBuy } from "./trade-decision";

export const RULES_BOOK_N = 7;
export const RULES_REBALANCE_BAND = 0.2;   // ±20% of the equal-weight target before trimming/topping up

export interface RulesHolding { symbol: string; quantity: number; price: number | null }

export interface RulesInput {
  /** The shortlist's buy list in its own rank order (lib/market-data buildV1Shortlist `buy`). */
  ranked: string[];
  /** MAIN-book holdings only (the influencer sleeve is not this module's). null = the live
   *  positions (or the sleeve membership that splits them) could not be read → withheld. */
  held: RulesHolding[] | null;
  /** Held names we could NOT measure this run (fetch failed, no 12-1 momentum, quality withheld).
   *  Their absence from the top N is a data gap, not a verdict, so they are never rotated out. */
  unmeasured?: ReadonlySet<string>;
  /** SPY at/above its 100-day average? null = could not be established. */
  trendAbove: boolean | null;
  /** Main-book value to size against: held market value + spendable cash. null = unknown. */
  bookValue: number | null;
  /** Cash the agent may spend now (never margin). */
  spendable: number;
  isRebalanceDay: boolean;
}

export type RulesMode = "invested" | "to-cash" | "no-rebalance" | "withheld";

export interface RulesDecision {
  mode: RulesMode;
  sells: TradeDecisionSell[];
  buys: TradeDecisionBuy[];
  /** One line per decision, in plain words, for the run record and the email. */
  notes: string[];
  targets: string[];
}

const none = (mode: RulesMode, note: string, targets: string[] = []): RulesDecision => ({ mode, sells: [], buys: [], notes: [note], targets });

export function rulesBookDecision(input: RulesInput): RulesDecision {
  if (!input.isRebalanceDay) return none("no-rebalance", "Not a rebalance day: the rules book only trades on the weekly rebalance (crash stops still run).");
  if (input.trendAbove == null) return none("withheld", "WITHHELD — SPY's 100-day trend could not be established, so the rules book made no trades this run.");
  // Unknown holdings must never read as "holds nothing": in the to-cash branch that would report a
  // full book as already in cash and skip the exit; in the invested branch it would buy on top.
  if (input.held == null) return none("withheld", "WITHHELD — the live holdings (or which of them are main-book) could not be read, so the rules book made no trades this run.");
  const badQty = input.held.filter(h => !Number.isFinite(h.quantity) || h.quantity < 0);
  if (badQty.length) return none("withheld", `WITHHELD — unreadable share count for ${badQty.map(h => h.symbol).join(", ")}, so the book could not be sized.`);

  const priced = input.held.filter(h => h.quantity > 0);
  const unpriced = priced.filter(h => h.price == null || !Number.isFinite(h.price) || (h.price as number) <= 0);

  if (!input.trendAbove) {
    // To cash: a full exit needs no price, so unpriced holdings are still sold.
    const sells = priced.map(h => ({ symbol: h.symbol, exit: "all", strategy: "main", reason: "trend-off" }));
    return {
      mode: "to-cash", sells, buys: [], targets: [],
      notes: [sells.length
        ? `SPY is below its 100-day average: selling the whole main book (${sells.map(s => s.symbol).join(", ")}) and holding cash until a rebalance finds it back above.`
        : "SPY is below its 100-day average: the main book stays in cash."],
    };
  }

  const targets = input.ranked.slice(0, RULES_BOOK_N);
  if (targets.length < RULES_BOOK_N) return none("withheld", `WITHHELD — the shortlist has only ${targets.length} names (need ${RULES_BOOK_N}), so the rules book made no trades this run.`, targets);
  if (input.bookValue == null || !Number.isFinite(input.bookValue) || input.bookValue <= 0) return none("withheld", "WITHHELD — the main book's value could not be established, so no position could be sized.", targets);
  if (unpriced.length) return none("withheld", `WITHHELD — no price for ${unpriced.map(h => h.symbol).join(", ")}, so the book could not be sized.`, targets);

  const targetSet = new Set(targets);
  const per = input.bookValue / RULES_BOOK_N;
  const notes: string[] = [];
  const sells: TradeDecisionSell[] = [];
  let proceeds = 0;

  for (const h of priced) {
    const value = h.quantity * (h.price as number);
    if (!targetSet.has(h.symbol) && input.unmeasured?.has(h.symbol)) {
      notes.push(`${h.symbol}: kept — no market or quality data for it this run, so its absence from the top ${RULES_BOOK_N} is a data gap, not a reason to sell.`);
      continue;
    }
    if (!targetSet.has(h.symbol)) {
      sells.push({ symbol: h.symbol, exit: "all", strategy: "main", reason: "rules-rotation" });
      proceeds += value;
      notes.push(`${h.symbol}: sold, no longer in the top ${RULES_BOOK_N} of the shortlist.`);
      continue;
    }
    const excess = value - per;
    if (excess > per * RULES_REBALANCE_BAND && excess >= MIN_BUY_DOLLARS) {
      sells.push({ symbol: h.symbol, fraction: +(excess / value).toFixed(4), strategy: "main", reason: "rules-rebalance" });
      proceeds += excess;
      notes.push(`${h.symbol}: trimmed ~$${excess.toFixed(0)} back to equal weight (~$${per.toFixed(0)}).`);
    }
  }

  const heldValue = new Map(priced.map(h => [h.symbol, h.quantity * (h.price as number)]));
  const wants = targets
    .map(sym => ({ symbol: sym, deficit: per - (heldValue.get(sym) ?? 0), held: heldValue.has(sym) }))
    .filter(w => w.held ? w.deficit > per * RULES_REBALANCE_BAND && w.deficit >= MIN_BUY_DOLLARS : w.deficit >= MIN_BUY_DOLLARS);

  // Never more than the cash that will exist: spendable now + estimated proceeds of this run's sells.
  const budget = Math.max(0, input.spendable + proceeds);
  const want = wants.reduce((s, w) => s + w.deficit, 0);
  const scale = want > budget && want > 0 ? budget / want : 1;
  const buys: TradeDecisionBuy[] = [];
  for (const w of wants) {
    const amt = Math.floor(w.deficit * scale * 100) / 100;
    if (amt < MIN_BUY_DOLLARS) { notes.push(`${w.symbol}: buy of ~$${amt.toFixed(0)} skipped (under the $${MIN_BUY_DOLLARS} minimum after fitting to cash).`); continue; }
    buys.push({ symbol: w.symbol, dollarAmount: amt, strategy: "main" });
    notes.push(`${w.symbol}: buy $${amt.toFixed(2)}${w.held ? " (top-up to equal weight)" : " (new)"}${scale < 1 ? ", scaled to available cash" : ""}.`);
  }
  if (!sells.length && !buys.length) notes.push(`Book already holds the top ${RULES_BOOK_N} within ±${RULES_REBALANCE_BAND * 100}% of equal weight: no trades.`);
  return { mode: "invested", sells, buys, notes, targets };
}
