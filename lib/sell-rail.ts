// ─────────────────────────────────────────────────────────────────────────────
// SELL VOLUME RAIL — bounds DISCRETIONARY main-book exits in a single decision.
//
// Why this exists (docs/scope-sell-volume-rail.md): on 2026-09-29, measured against the live book,
// the production model proposed selling the ENTIRE main book in 1 of 4 runs and five names in
// another. Under T+1 the paired buys cannot settle the same day and die on the $50 floor, so that
// decision liquidates into cash, realises every loss, and buys nothing. One sentence of prompt
// wording was all that stood between it and execution.
//
// Sells previously passed exactly one filter — is the name held — while buys passed six
// (off-rails shortlist, rebalance gate, influencer slot cap, per-position cap, budget fit, $50
// floor). A sell reads as the safe direction because it reduces exposure; an UNINTENDED sell
// realises losses, strands capital in cash under T+1, and off-window cannot be reversed for days.
//
// WHY THIS IS SAFE, and it is the whole argument: mechanical risk exits do NOT come through here.
// /api/drop-check builds its own sell list from classifyExit (−5% main same-day, −10% influencer
// from buy, +40% take-profit) and runs six times a day on its own cron. This rail bounds JUDGMENT
// sells only. Without that separation a cap could block real risk management during a sell-off,
// which would be far worse than the problem it solves.
//
// A sell now carries a `reason` token, but THIS RAIL DELIBERATELY IGNORES IT — the token feeds
// the exit ledger only. justifiedReason verifies from run DATA, never from something the model
// asserts about itself; trusting it would hand the model a way around MAX_DISCRETIONARY_EXITS. So the rail does not read
// intent; it VERIFIES the claim independently from data the run already has, and bounds only what
// it cannot verify. A name that is genuinely underwater, stale, off-shortlist, downgraded, carrying
// bearish news, or facing imminent earnings passes unconditionally, however many there are.
// ─────────────────────────────────────────────────────────────────────────────

import { isFullExit, type TradeDecisionSell } from "./trade-decision";
import { IMMINENT_EARNINGS_DAYS } from "./earnings";
import { triggerFromReason } from "./exit-ledger";

/** Discretionary FULL exits allowed per decision. With a ~6-name target, 2-3 is an ordinary
 *  rotation and 5+ is a restructuring. Trims are never counted — a 50% trim is not a liquidation,
 *  and applyConcentrationTrim already issues partial sells in code. */
export const MAX_DISCRETIONARY_EXITS = 3;

/** Below this since entry, the exit does not count against MAX_DISCRETIONARY_EXITS. The prompt's
 *  loss-from-cost SELL rule was removed 2026-11-05 (backtested: it cost ~2pp/yr), so nothing tells the
 *  model to sell on this any more; it stays here as a PERMISSION only, so a crash week cannot strand
 *  genuinely broken names behind the discretionary cap. */
export const LOSS_DISCIPLINE_PCT = -10;

export interface SellRailContext {
  /** Live position, for the return and age the justification tests need. */
  positionOf: (symbol: string) => { avgCost?: number; price?: number; quantity?: number } | undefined;
  /** Still on the buy shortlist or retained by hysteresis — i.e. has NOT fallen off. */
  stillRanked: (symbol: string) => boolean;
  hasBearishNews: (symbol: string) => boolean;
  hasDowngrade: (symbol: string) => boolean;
  /** Days until earnings, or null when unknown / outside the window. */
  daysToEarnings: (symbol: string) => number | null;
  isStale: (symbol: string) => boolean;
  /** Over the concentration cap (⚠CONCEN). The prompt MANDATES reducing these and explicitly
   *  authorises a full exit when the thesis has weakened — and such a name is usually a WINNER
   *  that appreciated past the cap, so none of the distress tests above fire for it. */
  isOverConcentrationCap: (symbol: string) => boolean;
  /** Reported earnings within the lookback. The prompt tells the model to reassess or exit on a
   *  large post-print drop, which can easily be less than 10% BELOW ENTRY and therefore invisible
   *  to loss discipline. */
  reportedRecently: (symbol: string) => boolean;
}

export interface SellRailResult {
  sells: TradeDecisionSell[];
  dropped: string[];
  notes: string[];
}

/** Can the run PROVE this exit was warranted, without reading the thesis? */
export function justifiedReason(symbol: string, ctx: SellRailContext): string | null {
  const pos = ctx.positionOf(symbol);
  const avg = pos?.avgCost;
  const price = pos?.price;
  if (avg != null && price != null && avg > 0) {
    const ret = ((price - avg) / avg) * 100;
    if (ret <= LOSS_DISCIPLINE_PCT) return `down ${ret.toFixed(1)}% since entry (loss discipline)`;
  }
  if (ctx.isStale(symbol)) return "⏳STALE (time-stop)";
  if (!ctx.stillRanked(symbol)) return "fell off the shortlist";
  // Presence only: whether the downgrade passed the NEWS SELL TEST (owner, 2026-11-27) is a prompt
  // rule the reviewer checks (registry 2026-11-25), not something this rail can verify.
  if (ctx.hasDowngrade(symbol)) return "analyst downgrade";
  if (ctx.hasBearishNews(symbol)) return "bearish material news";
  const d = ctx.daysToEarnings(symbol);
  if (d != null && d >= 0 && d <= IMMINENT_EARNINGS_DAYS) return `earnings in ${d}d`;
  if (ctx.isOverConcentrationCap(symbol)) return "⚠CONCEN — over the concentration cap";
  if (ctx.reportedRecently(symbol)) return "just reported earnings";
  return null;
}

/** Bound discretionary full exits. FAILS OPEN: if anything here throws, every sell is returned
 *  untouched — a rail that blocks all sells on its own bug is worse than no rail. */
export function applySellRail(
  sells: TradeDecisionSell[],
  ctx: SellRailContext,
  max: number = MAX_DISCRETIONARY_EXITS,
  opts: { evidenceDegraded?: boolean } = {},
): SellRailResult {
  try {
    // News and analyst ratings both fail to an EMPTY map on a provider outage or a missing key.
    // With them gone, every bearish-news and downgrade exit reads as unverifiable — so the rail
    // would tighten hardest precisely when it can see least. Stand down instead.
    if (opts.evidenceDegraded) {
      return { sells, dropped: [], notes: [] };
    }
    const kept: TradeDecisionSell[] = [];
    const dropped: string[] = [];
    const notes: string[] = [];
    let discretionary = 0;

    for (const s of sells) {
      const symbol = String(s.symbol ?? "");
      const pos = ctx.positionOf(symbol);
      // Not held: harmless, and the executor drops it anyway (SELL_SKIPPED_NOT_HELD). Counting it
      // would let a phantom symbol push a REAL exit over the cap.
      if (!pos) { kept.push(s); continue; }
      // Trims pass unconditionally — reducing a position is not the failure this bounds.
      if (!isFullExit(s, pos.quantity)) { kept.push(s); continue; }
      // No price: loss-discipline, staleness and the concentration test ALL silently read
      // "healthy" without one, so a −20% position would look unjustified and be cappable. Unknown
      // must not mean blockable — this is the documented priceMap gap that once suppressed the
      // ⏳STALE tag the same way.
      if (pos.price == null || !Number.isFinite(pos.price)) { kept.push(s); continue; }

      const reason = justifiedReason(symbol, ctx);
      if (reason) { kept.push(s); continue; }   // provable risk exit — never capped, however many

      discretionary++;
      if (discretionary <= max) { kept.push(s); continue; }

      dropped.push(symbol);
      // RECORDED, never silent. The influencer cap's lesson: the autopilot's decided-vs-executed
      // reconciliation treats a trade that is absent WITHOUT a note as an unexplained anomaly and
      // escalates — so a guard doing its job would otherwise look like a bug.
      notes.push(
        `${symbol} SELL DROPPED — sell-volume rail: this decision proposed more than ${max} ` +
        `discretionary full exits (exits with no code-verifiable reason — not underwater past ` +
        `${LOSS_DISCIPLINE_PCT}%, not ⏳STALE, still ranked, no downgrade, no bearish news, no ` +
        `imminent earnings). Risk exits are never capped; this bounds restructuring. The automatic ` +
        `stop-loss path (/api/drop-check) is unaffected.`,
      );
    }

    return { sells: kept, dropped, notes };
  } catch (e) {
    console.error("SELL_RAIL_FAILED_OPEN — letting every sell through", e instanceof Error ? e.message : String(e));
    return { sells, dropped: [], notes: [] };
  }
}

/**
 * NO ROTATION BELOW TARGET (2026-11-16 BE). On a rebalance day the prompt allows selling a ◆HELD
 * main name "to free a slot for a clearly higher-conviction NEW name" — but when the main book is
 * BELOW its target a slot is already free, so such a sell is really raising cash to swap into a
 * better-ranked name, which the hysteresis rule forbids. 11-16: 6 of 7 held, BE (+1.4%, ◆HELD, no
 * news) sold to fund SNDK. The rail let it through: one discretionary exit is under its cap, and it
 * had stood down on an analyst-feed outage.
 *
 * A full exit the run can PROVE (justifiedReason) always passes and is counted first, since it opens
 * a slot on its own. Each unproven full exit then passes only while the book — net of the exits kept
 * before it in this batch — is still at or above target, so one real slot-freeing rotation cannot
 * carry a second and third behind it. Called on REBALANCE days only (the day that clause exists);
 * off-window the prompt allows risk sells only and the rail bounds the rest.
 *
 * A full exit "for sector concentration" is NOT a proven reason here, deliberately: the prompt's own
 * SECTOR EXPOSURE text says a sector-cap reduction is a TRIM, and "a full exit needs its OWN reason".
 * Trims pass this guard untouched.
 *
 * It does NOT stand down on degraded evidence: every legitimate model reason comes from the same
 * feeds (no news signals means no ⚡NEWS↓ to cite, no ratings means no ↓FIRM), so a missing feed
 * removes the reason along with the means of verifying it. Same edges as the rail: unheld, unpriced
 * and trims pass. FAILS OPEN on a throw.
 */
export function applyNoRotationBelowTarget(
  sells: TradeDecisionSell[],
  ctx: SellRailContext,
  book: { mainHeld: number; target: number },
): SellRailResult {
  try {
    // Judged ONCE per sell: is it outside this guard's remit, and can the run prove it?
    const judged = sells.map((s) => {
      const symbol = String(s.symbol ?? "");
      const pos = ctx.positionOf(symbol);
      const exempt = !pos || !isFullExit(s, pos.quantity) || pos.price == null || !Number.isFinite(pos.price);
      // An UNPRICED full exit is kept unjudged (unknown must not mean blockable) — but it still
      // leaves the book, so it opens a slot like a proven one.
      const leavesUnjudged = !!pos && exempt && isFullExit(s, pos.quantity);
      return { s, symbol, exempt, proven: !exempt && justifiedReason(symbol, ctx) != null, leavesUnjudged };
    });
    // Held count once the exits that leave regardless are gone — each opens a slot (one per name).
    let held = book.mainHeld - new Set(judged.filter(j => j.proven || j.leavesUnjudged).map(j => j.symbol)).size;
    const kept: TradeDecisionSell[] = [];
    const dropped: string[] = [];
    const notes: string[] = [];
    const verdict = new Map<string, boolean>();   // first copy of a name decides every copy
    for (const { s, symbol, exempt, proven } of judged) {
      if (exempt || proven) { kept.push(s); continue; }
      // A repeated full exit of one name frees ONE slot: judged once, and every copy follows that
      // verdict — kept with it, or dropped with it and SAID (a silent removal reads as a lost sell).
      if (!verdict.has(symbol)) {
        const keep = held >= book.target;
        if (keep) held--;
        verdict.set(symbol, keep);
        if (!keep) notes.push(
          `${symbol} SELL DROPPED — no rotation below target: after this decision's other exits the main ` +
          `book holds ${held} of a ~${book.target} target, so a slot is already free and there is none to ` +
          `free. The exit had no code-verifiable reason (still ranked, not ⏳STALE, no downgrade, no bearish ` +
          `news, no imminent earnings, not over the concentration cap), so it was a swap on ranking — the ` +
          `hysteresis rule.`,
        );
      }
      if (verdict.get(symbol)) kept.push(s); else dropped.push(symbol);
    }
    return { sells: kept, dropped, notes };
  } catch (e) {
    console.error("NO_ROTATION_GUARD_FAILED_OPEN — letting every sell through", e instanceof Error ? e.message : String(e));
    return { sells, dropped: [], notes: [] };
  }
}

/**
 * A "stale" sell must be stale in the DATA (2026-11-19 AAPL). The model sold a sleeve holding at
 * −0.1% after 10 days as "stale"; the code's clock needs MORE than −2%, so no ⏳STALE tag was shown
 * and the line read "do not sell here". Sleeve sells bypass the rail, so nothing checked it.
 *
 * Reads the reason token only to BLOCK, never to permit — so it hands the model no way around a
 * guard (the rail's rule against trusting the token stands). A "stale" sell the code does not call
 * stale is dropped UNLESS `otherReason` proves a different valid exit (fell off the shortlist,
 * imminent earnings, …): a mislabelled token must not block an exit the rules require. The caller
 * leaves bearish news OUT of `otherReason` on purpose — 11-19 AAPL carried a ⚡NEWS↓ the model itself
 * judged not to pass the NEWS SELL TEST, and then reached for "stale" instead. Unknown staleness
 * (no price or age) passes, and so does a TRIM (`isFull` false) — the stale clock governs full exits. FAILS OPEN on a throw.
 */
export function dropUnverifiedStaleSells(
  sells: TradeDecisionSell[],
  isFull: (s: TradeDecisionSell) => boolean,
  isStale: (symbol: string) => boolean | null,
  otherReason: (symbol: string) => boolean,
): SellRailResult {
  try {
    const kept: TradeDecisionSell[] = [];
    const dropped: string[] = [];
    const notes: string[] = [];
    // The exit ledger's OWN normalisation, so the guard and the ledger can never disagree on "stale".
    const claimsStale = (s: TradeDecisionSell) => triggerFromReason(s.reason) === "stale";
    // Judged PER NAME: if another FULL exit of the name gives a different reason, the name sells
    // anyway, so no copy is reported dropped. Only a full exit counts — a trim beside a bogus "stale"
    // full exit must not carry the whole position out (the 11-19 AAPL shape through a side door).
    const otherwiseSold = new Set(sells.filter(s => !claimsStale(s) && isFull(s)).map(s => String(s.symbol ?? "")));
    for (const s of sells) {
      const symbol = String(s.symbol ?? "");
      if (!claimsStale(s) || !isFull(s) || otherwiseSold.has(symbol) || isStale(symbol) !== false || otherReason(symbol)) { kept.push(s); continue; }
      dropped.push(symbol);
      notes.push(
        `${symbol} SELL DROPPED — given as "stale", but the holding is not ⏳STALE by the code's clocks ` +
        `(no tag was shown) and no other verifiable exit reason applies. Staleness is computed in code, ` +
        `not judged by the model.`,
      );
    }
    return { sells: kept, dropped, notes };
  } catch (e) {
    console.error("STALE_CLAIM_GUARD_FAILED_OPEN — letting every sell through", e instanceof Error ? e.message : String(e));
    return { sells, dropped: [], notes: [] };
  }
}

/**
 * A "shortlist-drop" sell must have dropped off the shortlist in the DATA (2026-12-23: two of three
 * dry runs proposed selling six holdings this way). The rail counts an unproven exit against a cap
 * of MAX_DISCRETIONARY_EXITS, so up to that many could still execute on a claim code can disprove.
 * Reads the reason token only to BLOCK, never to permit (as dropUnverifiedStaleSells does). Passes
 * when the name really is off the list or any other exit reason is provable. FAILS OPEN on a throw.
 */
export function dropFalseShortlistDrops(sells: TradeDecisionSell[], ctx: SellRailContext): SellRailResult {
  try {
    const kept: TradeDecisionSell[] = [];
    const dropped: string[] = [];
    const notes: string[] = [];
    for (const s of sells) {
      const symbol = String(s.symbol ?? "");
      const pos = ctx.positionOf(symbol);
      if (triggerFromReason(s.reason) !== "shortlist-drop" || !pos
        // Trims pass, as in applySellRail: reducing a position is not what this bounds.
        || !isFullExit(s, pos.quantity)
        // No price: loss discipline and staleness cannot fire, so a deep loser would look
        // unjustified. Unknown must not mean blockable — the same exemption as applySellRail.
        || pos.price == null || !Number.isFinite(pos.price)
        || !ctx.stillRanked(symbol) || justifiedReason(symbol, ctx)) {
        kept.push(s);
        continue;
      }
      dropped.push(symbol);
      notes.push(
        `${symbol} SELL DROPPED — given as "shortlist-drop", but it is still on the shortlist and no ` +
        `other verifiable exit reason applies.`,
      );
    }
    return { sells: kept, dropped, notes };
  } catch (e) {
    console.error("SHORTLIST_CLAIM_GUARD_FAILED_OPEN — letting every sell through", e instanceof Error ? e.message : String(e));
    return { sells, dropped: [], notes: [] };
  }
}

/**
 * UNMEASURED IS NOT "FELL OFF THE SHORTLIST" (2026-12-23). The shortlist is built from the momentum
 * fetch, so a held index name whose fetch failed is missing from it exactly like a name that lost
 * eligibility: the prompt says sell it, and justifiedReason calls that a proven, uncapped exit.
 * A failed fetch is a fact about us, not the company. Drops FULL exits of such names unless some
 * OTHER reason is provable. Trims pass. Does not stand down on degraded evidence: this is the
 * degraded case. /api/drop-check stops do not come through here.
 */
export function dropUnmeasuredExits(
  sells: TradeDecisionSell[],
  ctx: SellRailContext,
  isUnmeasured: (symbol: string) => boolean,
): SellRailResult {
  // A throw here would otherwise abort the whole trade run, risk sells included. This guard only
  // ever REMOVES sells, so failing open restores exactly the behaviour before it existed — the same
  // choice as dropFalseShortlistDrops and dropUnverifiedStaleSells.
  try {
    const asRanked: SellRailContext = { ...ctx, stillRanked: (s) => isUnmeasured(s) || ctx.stillRanked(s) };
    const kept: TradeDecisionSell[] = [];
    const dropped: string[] = [];
    const notes: string[] = [];
    for (const s of sells) {
      const symbol = String(s.symbol ?? "");
      const pos = ctx.positionOf(symbol);
      if (!pos || !isUnmeasured(symbol) || !isFullExit(s, pos.quantity)
        // No price: the same exemption as applySellRail — a name with a failed fetch often has no
        // price either, and without one loss discipline cannot fire, so a deep loser would be held.
        || pos.price == null || !Number.isFinite(pos.price)
        || justifiedReason(symbol, asRanked)) {
        kept.push(s);
        continue;
      }
      dropped.push(symbol);
      notes.push(
        `${symbol} SELL DROPPED — no momentum data for this held name this run, so its absence from the ` +
        `shortlist is a data gap, not a verdict, and no other exit reason could be verified.`,
      );
    }
    return { sells: kept, dropped, notes };
  } catch (e) {
    console.error("UNMEASURED_EXIT_GUARD_FAILED_OPEN — letting every sell through", e instanceof Error ? e.message : String(e));
    return { sells, dropped: [], notes: [] };
  }
}
