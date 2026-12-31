import { after } from "next/server";
import { sectorBudgetFraction, sectorSoftTrimPct } from "@/lib/sector-cap";
import { requireCronAuth } from "@/lib/auth";
import { requireCronEtWindow } from "@/lib/cron-clock";
import * as Sentry from "@sentry/nextjs";
import { createAnthropic } from "@/lib/anthropic";
import { getValidAccessToken } from "@/lib/robinhood-auth";
import { buildV1AnalysisPrompt, SP500_UNIVERSE, maxPositionDollars, isMainRebalanceDay, mainBuysOpen, type PortfolioContext, STALE_DAYS, staleReasonOf } from "@/lib/strategy";
import { getMarketData, fetchCurrentPrice, fetchMomentum, buildV1Shortlist, formatV1Shortlist, enrichPriceMap, formatMarketContext, STOCK_SECTOR, industryOf, fetchDailyBars } from "@/lib/market-data";
import { getQualityScores, withBudget, QUALITY_CALL_BUDGET_MS } from "@/lib/quality";
import { notAgentPlaced, saveRun, updateLatestRun, getLatestRun, getRuns, getPreviousDayRun, computeDailyReturn, buildInferredSells, findUnpriceableTrades, computeSleeveReturns, sleeveReturnsForStorage, mergeRunsByDate, type PositionSnapshot, type TradeSnapshot, MAX_RUNS } from "@/lib/run-store";
import { sortOwnerBuys, confirmMisfits, ownerBuySectorNotes } from "@/lib/owner-buys";
import { getInfluencerSignals, formatInfluencerSignals, isInfluencerDowntrend, isSleeveEligible, netScores, buyChannelCounts, sleeveBuyQualifies, readEarnedChannels, MIN_BUY_CHANNELS, INFLUENCER_BUY_FLOOR, toMomentumSignal, type MomentumSignal } from "@/lib/influencer-signals";
import { applyRebuyCooldown, findPostSaleCatalyst, type CooldownExit } from "@/lib/rebuy-cooldown";
import { computeSectorSlices, formatSectorExposure, computeBookBetaForPositions, formatBookBeta } from "@/lib/risk-metrics";
import { sendAlert } from "@/lib/alert";
import { parseTradeDecision, isFullExit, type TradeDecision } from "@/lib/trade-decision";
import { isMarketHoliday, holidayTableCovers } from "@/lib/holidays";
import { fitNotionalBuysToBudget, usableNotionalBudget, applyPerPositionCap, applySectorBudget, applySleeveSectorRule, applyConcentrationTrim, resolveSellQuantity, estimateSellProceeds, refitBuysAfterSells, MIN_BUY_DOLLARS } from "@/lib/buy-sizing";
import { getRecentStopouts, getRecentSells, recordSell, INFLUENCER_DROP_THRESHOLD_PCT } from "@/lib/stopouts";
import { recordSignalPicks, type SignalPick } from "@/lib/signal-ledger";
import { recordExits, triggerFromReason, type ExitRecord } from "@/lib/exit-ledger";
import { screenMeanReversionCandidates, recordMeanRevShadow } from "@/lib/mean-reversion";
import { runConvictionShadow } from "@/lib/conviction-shadow";
import { rulesBookDecision } from "@/lib/rules-book";
import { spyTrend } from "@/lib/spy-trend";
import { buildFeatureRows, recordFeatureCapture } from "@/lib/feature-capture";
import { applySellRail, dropFalseShortlistDrops, dropUnmeasuredExits, applyNoRotationBelowTarget, dropUnverifiedStaleSells, justifiedReason, MAX_DISCRETIONARY_EXITS } from "@/lib/sell-rail";
import { TARGET_MAIN_POSITIONS } from "@/lib/position-target";
import { screenGivebackStops, recordGivebackShadow } from "@/lib/giveback-shadow";
import { fetchNewsSignals } from "@/lib/news";
import { getEarningsReleaseAnalyses, formatEarningsReleases, type EarningsReleaseAnalysis } from "@/lib/earnings-release";
import { getValuations, formatValuations } from "@/lib/valuation";
import { formatConviction, convictionAuditNote, loadConvictionRun } from "@/lib/conviction";
import { shortlistAroundEarnings, emptyEarningsLookup, mergeEarningsLookups, recordEarningsSkipShadow, tagBeatRecords } from "@/lib/earnings-skip";
import { IMMINENT_EARNINGS_DAYS, fetchEarningsForSymbols, fetchEarningsBeatHistory, hasPrintedBySession, normalizeReportDate, screenImminentEarningsBuys, type EarningsBeatRecord, type RecentEarnings } from "@/lib/earnings";
import { logTradeRun } from "@/lib/braintrust-trace";
import { inferSellStrategy } from "@/lib/run-store";
import { fetchAgenticBalance, fetchAgenticPositions, fetchOwnerBuyEvidence, rhReadServer, rhOrderServer } from "@/lib/robinhood-balance";

export const maxDuration = 300;
// The analysis writes its reasoning BEFORE the TRADE_DECISION line, so hitting the cap always cuts the
// decision itself and the run places no orders. 2026-11-10: 3000 truncated a 9k-char analysis that
// reconsidered mid-way. Bounded by the 150s analysis kill below: Sonnet 4.6 measured ~45 tok/s on
// 2026-11-10, so 4500 is ~100s of output plus prompt load; 6000 (~134s) would trade a truncation for an abort.
const ANALYSIS_MAX_TOKENS = 4500;

// Risk section injected into the buy prompt: current book β vs SPY + sector exposure.
// Gives the agent the "how much beta / sector risk am I already carrying" baseline so
// it can weigh each new buy's MARGINAL impact (see buildV1AnalysisPrompt) instead of
// picking names in isolation. Beta per holding is looked up from today's market data.
function buildRiskSection(
  positions: Array<{ symbol: string; quantity: string; avgCost: string }>,
  priceMap: Map<string, number>,
  stocks: Array<{ symbol: string; beta: number | null }>,
): string {
  const valued = positions.map(p => ({
    symbol: p.symbol,
    value: parseFloat(p.quantity) * (priceMap.get(p.symbol) ?? parseFloat(p.avgCost)),
  }));
  // Sell-side soft nudge: 40%, raised to the sector's 3x-S&P buy budget where higher (Tech only).
  return formatBookBeta(computeBookBetaForPositions(stocks, valued))
    + formatSectorExposure(computeSectorSlices(valued), (etf) => sectorSoftTrimPct(etf, TARGET_MAIN_POSITIONS));
}

const ACCOUNT = process.env.AGENTIC_ACCOUNT_ID ?? "";
const sp500Set = new Set(SP500_UNIVERSE);

// Live balance (settled buying power, total value, unsettled = cash − buying power) —
// shared with drop-check/earnings-exit via lib/robinhood-balance.
const fetchAgenticBuyingPower = fetchAgenticBalance;

// Pre-flight buy sizing lives in lib/buy-sizing.ts (pure + unit-tested in evals).


/** Fetch momentum for `symbols` in parallel into `momentum` (and `priceMap`, when given). A symbol
 *  whose fetch fails or returns nothing is simply absent from the map — callers that need a reading
 *  must check for it, which is what the sleeve's pre-buy DATA gate does. One copy, so the fetch
 *  sites (candidate list, data-gate refetch, and their dry-run mirrors) cannot drift apart. */
async function fetchMomentumInto(symbols: string[], momentum: Map<string, MomentumSignal>, priceMap?: Map<string, number>): Promise<void> {
  if (symbols.length === 0) return;
  const moms = await Promise.allSettled(symbols.map(t => fetchMomentum(t).then(m => ({ t, m }))));
  for (const r of moms) {
    if (r.status !== "fulfilled" || !r.value.m) continue;
    priceMap?.set(r.value.t, r.value.m.price);
    momentum.set(r.value.t, toMomentumSignal(r.value.m));
  }
}

export async function GET(request: Request) {
  const unauth = requireCronAuth(request);
  if (unauth) return unauth;
  const offHour = await requireCronEtWindow(request, { claimOnce: true });
  if (offHour) return offHour;

  const url = new URL(request.url);
  const dryRun = url.searchParams.get("dryRun") === "1";
  const simulateCash = url.searchParams.get("simulateCash");

  try {
    const today = new Date().toISOString().split("T")[0];
    const isRebalanceDay = isMainRebalanceDay(today, isMarketHoliday);
    // Surfaced on the RUN, not just in Vercel logs — a silent console.warn is how the unreachable
    // stale clock went unnoticed in the first place. An ARRAY, not a string: these conditions are
    // independent and can hold together, and a single slot silently dropped one of them.
    const contextWarnings: string[] = [];
    const yr = Number(today.slice(0, 4));
    // Only the CURRENT year is load-bearing: a Mon-Fri window can only span a year boundary in the
    // last week of December, so yr+1 is checked as a maintenance reminder from mid-December only.
    const needsNextYear = today.slice(5, 7) === "12" && Number(today.slice(8, 10)) >= 15;
    if (!holidayTableCovers(yr) || (needsNextYear && !holidayTableCovers(yr + 1))) {
      // Load-bearing now: a lapsed table can point the rebalance at a CLOSED Monday and skip the
      // week's main-book buys with no other symptom.
      const missing = [yr, ...(needsNextYear ? [yr + 1] : [])].filter((y) => !holidayTableCovers(y));
      console.error("HOLIDAY_TABLE_LAPSED — NYSE_HOLIDAYS is missing a year the rebalance window can span; it may land on closed sessions", { missing });
      contextWarnings.push(`CONTEXT — the NYSE holiday table has no entries for ${missing.join(" and ")}. isMarketHoliday now returns false for every real holiday, so the weekly rebalance window can land on CLOSED sessions and skip a week's main-book buys with no other symptom. Update lib/holidays.ts. No order was affected.`);
    }

    if (isMarketHoliday(today)) {
      console.log("MARKET_HOLIDAY_SKIP", { date: today });
      return Response.json({ skipped: true, reason: "market holiday", date: today });
    }

    // ── RULES-BOOK PREVIEW (?rulesPreview=1) ──────────────────────────────────
    // What the rules-only main book (lib/rules-book) WOULD trade right now, from the LIVE account.
    // Read-only: Robinhood reads use rhReadServer (no order tools); this branch returns before any
    // executor, saveRun or ledger write, and places nothing. Built for the owner's one dry run
    // before the live switch (2026-12-31). `asRebalanceDay=1` previews a rebalance on any day.
    if (url.searchParams.get("rulesPreview") === "1") {
      const anthropic = createAnthropic("trade");
      const accessToken = await getValidAccessToken();
      const [marketData, previousRun, balance, positions, quality, spyBars] = await Promise.all([
        getMarketData(), getLatestRun(),
        fetchAgenticBalance(anthropic, accessToken), fetchAgenticPositions(anthropic, accessToken),
        getQualityScores(), fetchDailyBars("SPY", "6mo"),
      ]);
      const trend = spyTrend(spyBars);
      // Sleeve membership comes from the stored previous run. Unreadable → the main/sleeve split is
      // unknown → holdings unknown (an empty sleeve would sell every sleeve position as main book).
      const sleeve = previousRun ? new Set((previousRun.influencerPositions ?? []).map(p => p.symbol)) : null;
      const priceMap = new Map<string, number>(marketData.stocks.map(s => [s.symbol, s.price]));
      const mainHeld = positions && sleeve ? positions.filter(p => !sleeve.has(p.symbol)) : null;
      const heldSet = new Set((mainHeld ?? []).map(p => p.symbol));
      const qualityUnknown = new Set(quality?.withheld ?? []);
      const eligible = quality ? new Set(Object.entries(quality.scores).filter(([, v]) => v.eligible).map(([s]) => s)) : null;
      // The SAME shortlist path the live run uses (earnings-skip backfill included), so the preview's
      // top N is the one the rules book would actually trade.
      const buy = eligible
        ? (await shortlistAroundEarnings(
            (skip) => buildV1Shortlist(marketData.stocks, eligible, { held: heldSet, qualityUnknown, skipForBuy: skip }),
            (syms) => fetchEarningsForSymbols(syms),
            heldSet, today,
            Object.fromEntries(marketData.stocks.filter(s => s.earningsDate).map(s => [s.symbol, s.earningsDate as string])),
            undefined,
            (syms) => fetchEarningsBeatHistory(syms),
          )).buy
        : [];
      // A quantity that does not parse stays NaN, and the rules book withholds on it (coercing to 0
      // would drop the holding and buy the name again on top of it).
      const held = mainHeld ? mainHeld.map(p => ({ symbol: p.symbol, quantity: parseFloat(p.quantity), price: priceMap.get(p.symbol) ?? null })) : null;
      const momOf = new Map(marketData.stocks.map(s => [s.symbol, s.mom12_1]));
      const unmeasured = new Set([...heldSet].filter(sym => !momOf.has(sym) || typeof momOf.get(sym) !== "number" || qualityUnknown.has(sym)));
      const heldMkt = (held ?? []).reduce((s, h) => s + (h.price != null ? h.quantity * h.price : NaN), 0);
      const spendable = balance?.spendable ?? 0;
      const bookValue = held && balance && Number.isFinite(heldMkt) ? heldMkt + spendable : null;
      const decision = rulesBookDecision({
        ranked: buy.map(s => s.symbol),
        held,
        unmeasured,
        trendAbove: trend ? trend.above : null,
        bookValue,
        spendable,
        isRebalanceDay: url.searchParams.get("asRebalanceDay") === "1" || isRebalanceDay,
      });
      // Every buy is capped in CODE (CLAUDE.md): the same per-position cap the live path applies.
      if (decision.buys.length && bookValue != null) {
        const heldValueOf = (sym: string) => { const x = (held ?? []).find(h => h.symbol === sym); return x && x.price != null ? x.quantity * x.price : 0; };
        const capped = applyPerPositionCap(decision.buys, maxPositionDollars(`$${bookValue.toFixed(2)}`), heldValueOf);
        decision.buys = capped.buys;
        decision.notes.push(...capped.notes);
      }
      return Response.json({
        rulesPreview: true,
        placesNoOrders: true,
        date: today,
        spyTrend: trend ? { above: trend.above, close: trend.close, avg100: +trend.ma.toFixed(2), pctFromAvg: +trend.pct.toFixed(2), asOf: trend.date } : null,
        inputs: {
          qualityAvailable: !!quality,
          shortlistTop: buy.slice(0, 10).map(s => s.symbol),
          mainHoldings: (held ?? []).map(h => ({ symbol: h.symbol, quantity: h.quantity, price: h.price, value: h.price != null ? +(h.quantity * h.price).toFixed(2) : null })),
          sleeveExcluded: sleeve ? [...sleeve] : "UNKNOWN (previous run unreadable)", unmeasuredHeld: [...unmeasured],
          spendable, livePositionsRead: positions != null, liveBalanceRead: balance != null,
        },
        decision,
      });
    }

    // ── DRY RUN ───────────────────────────────────────────────────────────────
    // Analysis only: no MCP, no orders, no saveRun. Lets us validate that influencer
    // signals flow into Sonnet's decision (and the influencer cap) without real trades.
    if (dryRun) {
      const anthropic = createAnthropic("trade");
      const [marketData, previousRun, influencerCache] = await Promise.all([
        getMarketData(),
        getLatestRun(),
        getInfluencerSignals(),
      ]);
      const priceMap = new Map<string, number>(marketData.stocks.map(s => [s.symbol, s.price]));

      // Price + 5d momentum for influencer tickers (downtrend screen)
      let influencerSection = "";
      const influencerMomentum = new Map<string, MomentumSignal>();
      // What the model was actually SHOWN, and what the universe rule removed. Reported separately
      // because the old diagnostic was a FOURTH independent derivation off tickerCounts with no
      // eligibility filter, so it listed off-index names the prompt no longer contains — it reported
      // SPCX(7) and TSM(3) from a run whose section had neither, which is a smoke test that
      // contradicts the thing it is smoke-testing. Same shown-vs-actual divergence as the bug this
      // whole change fixes, one layer up in the reporting.
      let dryShown: string[] = [];
      let dryExcluded: string[] = [];
      if (influencerCache && Object.keys(influencerCache.tickerCounts).length > 0) {
        // Same eligibility rule AND the same NET ranking as the real path below, both applied before
        // the slice. This is the pre-deploy smoke test, so it has to show what the real run would
        // show: an off-index name rendered here would read as a buyable candidate production will
        // never offer, and ranking by raw buy count (as this path did) silently diverged from
        // production's buy-minus-avoid order whenever any creator issued an AVOID.
        const dryNet = netScores(influencerCache);
        const topTickers = Object.keys(influencerCache.tickerCounts)
          .filter(isSleeveEligible)
          .sort((a, b) => (dryNet[b] ?? 0) - (dryNet[a] ?? 0)).slice(0, 12);
        dryShown = topTickers.map(t => `${t}(${dryNet[t] ?? 0})`);
        dryExcluded = Object.keys(influencerCache.tickerCounts)
          .filter(t => !isSleeveEligible(t))
          .sort((a, b) => (dryNet[b] ?? 0) - (dryNet[a] ?? 0))
          .map(t => `${t}(${dryNet[t] ?? 0})`);
        await fetchMomentumInto(topTickers, influencerMomentum, priceMap);
        influencerSection = formatInfluencerSignals(influencerCache, priceMap, influencerMomentum);
      }

      const buyingPower = simulateCash ? parseFloat(simulateCash) : parseFloat(previousRun?.portfolioAfter?.cash ?? "0");
      const portfolioCtx: PortfolioContext = {
        buyingPower: `$${usableNotionalBudget(buyingPower).toFixed(2)} (SIMULATED dry run — buffer-reserved spend limit)`,
        totalValue: `$${previousRun?.portfolioAfter?.totalValue ?? "0"} (estimated)`,
        positions: (previousRun?.positions ?? []).map(p => ({ symbol: p.symbol, quantity: p.quantity, avgCost: p.avgCost })),
      };
      const sectorSection = buildRiskSection(previousRun?.positions ?? [], priceMap, marketData.stocks);

      // V1 quality-momentum shortlist (the main-book rails). Falls back to momentum-only if quality data
      // is unavailable so a dry run still produces a book.
      const dryQuality = await getQualityScores();
      const dryEligible = dryQuality
        ? new Set(Object.entries(dryQuality.scores).filter(([, v]) => v.eligible).map(([s]) => s))
        : new Set(marketData.stocks.map(s => s.symbol));
      const dryInfluencerHeld = new Set((previousRun?.influencerPositions ?? []).map(p => p.symbol));
      const dryHeldMain = new Set((previousRun?.positions ?? []).map(p => p.symbol).filter(s => !dryInfluencerHeld.has(s)));
      const { buy: dryBuy, retained: dryRetained } = buildV1Shortlist(marketData.stocks, dryEligible, { held: dryHeldMain });
      const dryShortlistTable = formatV1Shortlist(
        [...dryBuy, ...dryRetained], dryQuality?.scores ?? {}, marketData.insiderBuys, marketData.analystRatings, dryHeldMain,
        // No buyable set: the preview does not model the gates live topUpOk applies, so it claims
        // no TOP-UP OK rather than claim one the live run would not.
        new Map(), new Map(), new Map(), new Map(), today,
      );

      const analysisResp = await (anthropic.beta.messages as any).create({
        model: "claude-sonnet-4-6",
        max_tokens: ANALYSIS_MAX_TOKENS,
        // analystRatings passed for the same reason the eval harness now passes it: the dry run is
        // the surface a human reads before trusting a prompt change, so a preview missing a field
        // the live path renders is a preview of a different prompt.
        system: buildV1AnalysisPrompt(today, dryShortlistTable, portfolioCtx, influencerSection, sectorSection, (previousRun?.influencerPositions ?? []).map(p => p.symbol), [], [], Object.fromEntries(marketData.stocks.filter(s => s.earningsDate).map(s => [s.symbol, s.earningsDate as string])), new Map(), new Map(), new Map(), {}, {}, [], "", "", isRebalanceDay, "", marketData.analystRatings),
        messages: [{ role: "user", content: "Analyze and decide. Output your thesis then the TRADE_DECISION line." }],
      });
      const analysisText = analysisResp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");

      // Use the full outcome, not extractTradeDecision — a dry run whose payload is unreadable must
      // not render as a tidy "no trades" preview, which is the same silent-cancel shape the executor
      // path was just fixed to make loud. Surfaced as decisionParseError in the response below.
      const dryParsed = parseTradeDecision(analysisText);
      const decision: TradeDecision = dryParsed.status === "parsed"
        ? dryParsed.decision
        : { thesis: "", sells: [], buys: [] };
      const decisionParseError = dryParsed.status === "unparsed" ? dryParsed.reason : null;

      // Apply the same influencer cap + downtrend guard the real run uses (display only)
      const heldInflQty = new Map((previousRun?.influencerPositions ?? []).map(p => [p.symbol, parseFloat(p.quantity) || 0]));
      const keptInfluencer = (previousRun?.influencerPositions ?? [])
        .filter(p => !decision.sells.some(s => s.symbol === p.symbol && isFullExit(s, heldInflQty.get(p.symbol))))
        .length;
      const dryShortlistSet = new Set(dryBuy.map(s => s.symbol)); // buy-allowlist (retained ◆HELD names excluded)
      const dryInfluencerCandidates = new Set(influencerMomentum.keys());
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) => b.strategy === "influencer" || (dryInfluencerCandidates.has(b.symbol) && !dryShortlistSet.has(b.symbol));
      // Mirror the live path's momentum DATA gate (search "Pre-buy DATA gate"): a sleeve buy at or
      // above the net floor gets its reading fetched if missing, and one that still has none is
      // DROPPED live — so the preview must not show it as executable.
      // Same set as live: only above-floor SHORTLIST names are re-fetched there (a top-12 candidate
      // whose first fetch failed is not retried live, so retrying it here would preview a buy live
      // drops). Same pass rule too: a SUB-floor shortlist name passes the live data gate (the
      // net-floor guard rejects it later); every other sleeve buy without a reading is dropped.
      const dryNetAll = influencerCache ? netScores(influencerCache) : {};
      // Earned channels only, as the live buy guards use (see SLEEVE_EARNED_CHANNELS).
      const dryChanAll = influencerCache ? buyChannelCounts(influencerCache, await readEarnedChannels(today)) : {};
      const dryAboveFloor = (b: { symbol: string }) => sleeveBuyQualifies(dryNetAll[b.symbol] ?? 0, dryChanAll[b.symbol] ?? 0);
      await fetchMomentumInto(
        decision.buys.filter(b => isInfluencerBuy(b) && dryAboveFloor(b) && dryShortlistSet.has(b.symbol) && !influencerMomentum.has(b.symbol)).map(b => b.symbol),
        influencerMomentum,
      );
      const annotatedBuys = decision.buys.map(b => {
        const mom = influencerMomentum.get(b.symbol);
        const downtrendRejected = isInfluencerBuy(b) && isInfluencerDowntrend(mom);
        const noMomentumDropped = isInfluencerBuy(b) && !mom && !(dryShortlistSet.has(b.symbol) && !dryAboveFloor(b));
        return { ...b, resolvedStrategy: isInfluencerBuy(b) ? "influencer" : "main", momentum: mom ?? null, downtrendRejected, noMomentumDropped };
      });
      const influencerBuys = annotatedBuys.filter(b => b.resolvedStrategy === "influencer");
      const allowedNew = Math.max(0, 2 - keptInfluencer);
      // Preview the NOTIONAL buy sizing against the simulated cash only. The live run also adds this
      // run's sale proceeds (estimated, then re-read after the sells), so it may size buys larger.
      const { sized: sizedBuys, adjustments: sizingAdjustments } = fitNotionalBuysToBudget(decision.buys, buyingPower);

      return Response.json({
        dryRun: true,
        simulateCash: buyingPower,
        influencerSignalsAvailable: influencerCache?.signals.length ?? 0,
        // The ELIGIBLE candidates actually rendered to the model, by NET score — not a re-derivation
        // off tickerCounts, which is how this field came to disagree with the prompt it describes.
        topInfluencerTickers: dryShown,
        offUniverseExcluded: dryExcluded,
        influencerSectionInjected: influencerSection.length > 0,
        decision: { thesis: decision.thesis, sells: decision.sells, buys: annotatedBuys },
        ...(decisionParseError ? { decisionParseError } : {}),
        influencerCap: { keptInfluencer, allowedNew, influencerBuysRequested: influencerBuys.length, wouldTrim: Math.max(0, influencerBuys.length - allowedNew) },
        buySizing: { settledBuyingPower: buyingPower, adjustments: sizingAdjustments, sizedBuys: sizedBuys.map(b => ({ symbol: b.symbol, dollarAmount: b.dollarAmount })) },
        thesisPreview: analysisText.slice(0, 1200),
      });
    }

    console.log("TRADE_START");
    // Fetch market data and previous run in parallel — no Robinhood REST calls
    // (the Claude MCP client token only works for the MCP endpoint, not direct REST API)
    const accessToken = await getValidAccessToken();
    console.log("TOKEN_OK");
    const anthropic = createAnthropic("trade");
    const [marketData, spyPrice, previousRun, previousDayRun, agenticBalance, livePositions, influencerCache, recentStopouts, recentSells] = await Promise.all([
      getMarketData(),
      fetchCurrentPrice("SPY"),
      getLatestRun(),
      getPreviousDayRun(today),
      fetchAgenticBuyingPower(anthropic, accessToken),
      fetchAgenticPositions(anthropic, accessToken),
      getInfluencerSignals(),
      getRecentStopouts(today),
      getRecentSells(today),
    ]);
    console.log("MARKET_DATA_OK", { stocks: marketData.stocks.length });
    // An empty analyst map is ambiguous — a quiet day or a dead feed. Recorded on EVERY run where the
    // feed failed, not only when the sell rail has exits to bound (its own note is gated on that), so
    // a bad key or a spent quota shows up in the report the first morning instead of as silence.
    // The DECISION (sell rail stands down) keys on status !== "ok" below; the CLAIM made here is chosen
    // separately, because "unavailable" is false for a truncated feed — it returned data, just not
    // the window. Same separation as lib/valuation's askedSec (CLAUDE.md, widening a predicate).
    if (marketData.analystFeedStatus === "truncated") {
      contextWarnings.push(
        `⚠️ Analyst feed truncated (FMP: ${marketData.analystFeedCoverage ?? "partial"}) — ↑FIRM/↓FIRM tags are a partial sample, and the sell rail still runs on that partial sample (whether a truncated feed should stand it down is an open owner decision). ` +
        `Analyst upgrades still reach the agent via ⚡NEWS headlines.`,
      );
    } else if (marketData.analystFeedStatus !== "ok") {
      contextWarnings.push(
        `⚠️ Analyst feed unavailable (FMP: ${marketData.analystFeedStatus}) — no ↑FIRM/↓FIRM tags this run, and the sell rail cannot verify downgrade exits. ` +
        `If this repeats, check the FMP key, plan and quota.`,
      );
    }
    if (agenticBalance) {
      console.log("AGENTIC_BALANCE_OK", { buyingPower: agenticBalance.buyingPower, totalValue: agenticBalance.totalValue });
    } else {
      // getValidAccessToken refreshes a token Robinhood REJECTS (401) and throws if it cannot, but its
      // check passes on a timeout too, so an empty balance read does not establish the cause. Say
      // so: on 2026-12-03 a confident "token expired" sent the diagnosis the wrong way.
      console.error("AGENTIC_BALANCE_MISSING — balance read returned nothing, aborting to avoid a 5min hang");
      await sendAlert("Trade cron aborted: Robinhood balance read failed", "The balance read returned nothing, so the run stopped before deciding anything. No orders were placed. Cause not established: the token check at the start of the run found no rejection, but that check cannot tell a healthy token from a Robinhood timeout, so this is either a Robinhood timeout or a token problem the check could not see. Re-run /api/trade once Robinhood responds; if it fails again, check /api/debug?mcpToolSchema=1.");
      return Response.json({ skipped: true, reason: "balance_read_failed" });
    }

    const priceMap = new Map<string, number>(marketData.stocks.map(s => [s.symbol, s.price]));
    // The decision-time quote, stamped on every trade so execution cost is measurable at all.
    // Omitted rather than zeroed when unknown — a 0 reference would compute as -100% slippage.
    const refPriceOf = (sym: string): { refPrice?: string } => {
      const px = priceMap.get(sym);
      return px != null && px > 0 ? { refPrice: String(px) } : {};
    };

    // Fetch live prices + 5-day momentum for top influencer tickers (downtrend screen)
    let influencerSection = "";
    const influencerMomentum = new Map<string, MomentumSignal>();
    // Built with the candidate list (far above influencerGuardNotes) and flushed into the run notes
    // where that array is declared, so the exclusion is recorded without reordering either block.
    let sleeveOffUniverseNote: string | null = null;
    const influencerCandidateSet = new Set<string>(); // symbols the LLM may buy as INFLUENCER picks (the rails allow these off-shortlist)
    // Net influencer conviction (weighted-buy − avoid) per ticker, computed once. Also surfaced as a
    // CROSS-SIGNAL onto MAIN-book shortlist rows (🎬INFL✓/⚠) so a main buy is aware the YouTube crowd
    // corroborates or warns against it. Built even when there are no BUYS (avoid-only names still flag).
    const influencerNet: Record<string, number> = influencerCache ? netScores(influencerCache) : {};
    const influencerChannels: Record<string, number> = influencerCache ? buyChannelCounts(influencerCache) : {};
    // EARNED channels only (owner decision 2026-12-02, lib/influencer-signals EARNED CHANNELS): the
    // count every SLEEVE BUY decision uses. Fails closed — no fresh list = no channel = no sleeve buy.
    // influencerChannels (all channels) is kept for sorting the OWNER's manual buys: gating that would
    // re-label an owner pick a misfit, which the agent may then sell.
    const earnedSet = await readEarnedChannels(today);
    const influencerChannelsEarned: Record<string, number> = influencerCache ? buyChannelCounts(influencerCache, earnedSet) : {};
    if (influencerCache) console.log("SLEEVE_EARNED_CHANNELS", { earned: [...earnedSet] });
    const influencerX = new Map<string, { net: number; avoid: number }>();
    if (influencerCache) {
      const avoids = influencerCache.avoidCounts ?? {};
      for (const s of new Set([...Object.keys(influencerNet), ...Object.keys(avoids)])) {
        influencerX.set(s, { net: influencerNet[s] ?? 0, avoid: avoids[s] ?? 0 });
      }
    }
    if (influencerCache && Object.keys(influencerCache.tickerCounts).length > 0) {
      // Rank by NET score (buy − avoid), matching formatInfluencerSignals exactly, so every name the
      // LLM is SHOWN is also in the buy-allowlist (no "shown but silently dropped" mismatch).
      const topInfluencerTickers = Object.keys(influencerCache.tickerCounts)
        // SAME eligibility rule the formatter uses, so the shown rows and the buy-allowlist are the
        // same set of names (that is the invariant the comment above claims). Filtered BEFORE the
        // slice so all 12 slots go to names the sleeve can act on. Previously the only expression of
        // the S&P-only rule was fetchMomentum returning null below, which left the name in this set
        // with its price and momentum blank — see SLEEVE_BUY_UNIVERSE in lib/influencer-signals.
        .filter(isSleeveEligible)
        .sort((a, b) => (influencerNet[b] ?? 0) - (influencerNet[a] ?? 0))
        .slice(0, 12)
        .map((t) => t);
      // SAY what the universe rule removed. Silence here is how "why did the sleeve buy nothing?"
      // became unanswerable from the run record — the question that started this fix. On the live
      // 2026-10-22 cache the TOP-ranked name (net=7) was off-index, so this fires on ordinary days,
      // and without a note classifyNoTradeState would read such a day as "unexplained".
      const offUniverse = Object.keys(influencerCache.tickerCounts)
        .filter(t => !isSleeveEligible(t))
        .sort((a, b) => (influencerNet[b] ?? 0) - (influencerNet[a] ?? 0))
        .slice(0, 6);
      if (offUniverse.length > 0) {
        const listed = offUniverse.map(t => `${t} (net=${influencerNet[t] ?? 0})`).join(", ");
        console.log("SLEEVE_OFF_UNIVERSE_EXCLUDED", { excluded: offUniverse });
        sleeveOffUniverseNote =
          `Influencer candidates EXCLUDED as non-S&P-500: ${listed}. The sleeve buys index members `
          + `only, so these were never shown to the model or added to the buy-allowlist. This is the `
          + `universe rule working, not missing data`
          + (topInfluencerTickers.length === 0
              ? " — and NO eligible candidate remained, so the sleeve had nothing to consider today."
              : ".");
      }
      topInfluencerTickers.forEach(t => influencerCandidateSet.add(t));
      await fetchMomentumInto(topInfluencerTickers, influencerMomentum, priceMap);
      // Section is BUILT once below, after recentEarnings is fetched, so the 📊REPORTED flag is included.
    }

    // Always inject portfolio state so Claude never needs to call get_portfolio or get_equity_positions.
    // Use live Haiku-fetched data when available; fall back to previous run estimate.
    let portfolioCtx: PortfolioContext | undefined;
    if (agenticBalance) {
      let positions: Array<{ symbol: string; quantity: string; avgCost: string }>;
      if (livePositions !== null) {
        positions = livePositions;
        console.log("LIVE_POSITIONS_OK", { count: positions.length });
      } else {
        // Fall back to estimating from previous run
        const prevTrades = previousRun?.trades ?? [];
        const soldSymbols = new Set(prevTrades.filter(t => t.side === "sell").map(t => t.symbol));
        positions = (previousRun?.positions ?? []).filter(p => !soldSymbols.has(p.symbol));
        console.log("LIVE_POSITIONS_MISSING — using previous run estimate", { count: positions.length });
      }
      // Holding age per position (for the staleness time-stop): how many recent trading days each
      // symbol has been held, from the per-date run history. Wrapped so a bad/legacy history record
      // can never abort the trade run (degrades to no ages → rule omitted). BOTH books now — the
      // sleeve has its own (tighter) staleness rotation too. The streak tolerates an isolated 1-day
      // snapshot gap (routine here) and only breaks on a real exit.
      let heldDaysOf: (symbol: string) => number | undefined = () => undefined;
      try {
        // Fetch RECORDS, count DATES. Several routes write extra records on a date that already has
        // one (drop-check exits, earnings-exit, same-day re-runs), so N records is always FEWER than
        // N distinct dates — at the observed ~1.2 records/date, getRuns(60) yielded only ~50 dates
        // and `heldDays >= STALE_DAYS` (60) was unreachable: the main-book time-stop was dead code
        // while its rule text still rendered into every prompt. Pull the full retained history and
        // say so loudly if it still cannot span the clock.
        const history = mergeRunsByDate(await getRuns(MAX_RUNS)); // newest-first, one run per date
        if (history.length < STALE_DAYS) {
          console.warn("STALE_WINDOW_TOO_SHORT — heldDays cannot reach STALE_DAYS, the main-book time-stop cannot fire", {
            distinctDates: history.length, staleDays: STALE_DAYS, maxRuns: MAX_RUNS,
          });
          contextWarnings.push(`CONTEXT — the main-book TIME-STOP cannot fire: only ${history.length} distinct run dates are retained but STALE_DAYS is ${STALE_DAYS}. Raise MAX_RUNS (currently ${MAX_RUNS} records, shared across dates) or lower STALE_DAYS. No order was affected.`);
        }
        heldDaysOf = (symbol: string) => {
          let held = 0, absent = 0;
          for (const run of history) {
            const inMain = (run.positions ?? []).some(p => p.symbol === symbol);
            const inInfl = (run.influencerPositions ?? []).some(p => p.symbol === symbol);
            if (inMain || inInfl) { held++; absent = 0; continue; }
            // A recorded SELL that day is a real exit, not a data-snapshot gap — stop
            // counting immediately so a same/next-day rebuy starts its age at 0 instead of
            // inheriting the closed lot's age. Without this, the 1-day tolerance below (meant
            // for genuine missing snapshots) also swallows every sell-then-rebuy-next-day
            // transition, since a full close+reopen has at most a 1-day gap in daily runs —
            // this merged ILMN's 08-07 reopen with its 07-28 lot into a false "held 19d" by
            // 08-10, which drove a STALE-rotation sell on what was actually a 1-day-old lot.
            if ((run.trades ?? []).some(t => t.symbol === symbol && t.side === "sell")) break;
            if (++absent >= 2) break; // tolerate one missing day; two = a real exit
          }
          return held;
        };
      } catch (e) {
        console.error("HELD_DAYS_ENRICHMENT_FAILED — skipping time-stop ages", e);
      }
      // priceMap so far only covers the S&P universe + this run's top-12 influencer-momentum
      // tickers (line ~226-234) — a held influencer name that fell out of today's top-12 (or any
      // held main name outside the universe fetch) has no price yet. Without this, `price` below
      // is undefined for that symbol, so strategy.ts's `ret`/⏳STALE computation silently goes null
      // and the staleness tag never renders — the model then reasons blind on a fully-computed
      // heldDays with no return figure (2026-08-18: CAKE hit heldDays=10/INFLUENCER_STALE_DAYS with
      // a real +2.4% gain, but the model's own thesis said "I don't have CAKE's current price in
      // the data" and held it unflagged). enrichPriceMap already exists for the POST-decision
      // snapshot (below); call it here too so the PROMPT the model reads is never missing a price
      // for a symbol it currently holds. No-ops (one Map lookup per symbol) when already populated.
      await enrichPriceMap(positions.map(p => p.symbol), priceMap);
      // Budget the analysis against the USABLE spend limit (broker buffer reserved; notional needs
      // no price cushion — we specify dollars, not shares), not the raw settled figure. fitNotional-
      // BuysToBudget below runs on the raw buyingPower and applies the same broker buffer, so the two
      // stay in sync.
      portfolioCtx = {
        buyingPower: `$${usableNotionalBudget(agenticBalance.spendable).toFixed(2)} (spendable without borrowing, buffer-reserved spend limit)`,
        totalValue: `$${agenticBalance.totalValue.toFixed(2)} (live from Robinhood)`,
        positions: positions.map(p => ({
          symbol: p.symbol, quantity: p.quantity, avgCost: p.avgCost,
          heldDays: heldDaysOf(p.symbol),
          price: priceMap.get(p.symbol),
        })),
      };
    }

    // ── ARE MAIN-BOOK BUYS OPEN TODAY? ─────────────────────────────────────────
    // Computed HERE, not at the top of the handler, because it now depends on live data: settled
    // cash and the market regime. `isRebalanceDay` above stays the pure CALENDAR answer — the
    // dry-run path uses it before any data exists, and the two must not be conflated.
    //
    // Wed-Fri the book opens when idle settled cash clears the floor AND the market is risk-on;
    // the weekly window is unconditional as before. See mainBuysOpen for the full rule and why
    // every unestablished input keeps the extra window SHUT.
    const buysGate = mainBuysOpen({
      date: today,
      isHoliday: isMarketHoliday,
      // The USABLE figure, matching what the prompt budgets against and what fitNotionalBuysToBudget
      // will actually spend — opening the window on a raw number the buffer then eats would offer a
      // buy that cannot be placed.
      settledCash: agenticBalance ? usableNotionalBudget(agenticBalance.spendable) : null,
      // Regime only — no same-day selloff floor. See mainBuysOpen: measured against SPY 1997-2026,
      // a down day INSIDE an uptrend paid more than an up day at every horizon, so a floor blocked
      // the better days. Name-level falling-knife risk is handled by the drop-check bar and the
      // sleeve's momentum screen, which look at the name rather than the index.
      regimeRiskOn: marketData.spyContext?.regime?.riskOn ?? null,
    });
    const buysOpen = buysGate.open;
    // Only worth a note when the live rule DISAGREES with the calendar — that is the new behaviour,
    // and it belongs in the run rather than only in Vercel logs. Held until buySizingAdjustments
    // exists further down.
    const buysGateNote = buysOpen !== isRebalanceDay
      ? `MAIN-BOOK BUYS ${buysOpen ? "OPEN" : "CLOSED"} — ${buysGate.reason}.`
      : null;
    console.log("MAIN_BUYS_GATE", { date: today, calendar: isRebalanceDay, open: buysOpen, reason: buysGate.reason });

    // Current book β + sector exposure → fed into the prompt so the agent can weigh each
    // buy's marginal risk impact and respect the 40% soft cap.
    const sectorSection = buildRiskSection(portfolioCtx?.positions ?? [], priceMap, marketData.stocks);

    // ── V1 quality-momentum shortlist (the main-book rails) ──────────────────────
    // Deterministic: quality-eligible names with positive 12-1 momentum, sector-capped. The LLM may
    // ONLY buy MAIN-book names from this list (enforced by a hard filter after the decision). Falls back
    // to momentum-only (no quality screen) + an alert if SEC/quality data is unavailable, so the strategy
    // still runs. Rotation is NOT keyed on list position: a held name ranking below the cut is still
    // shown (as ◆HELD via `retained`), so it only rotates out when its momentum goes negative or it
    // loses quality-eligibility.
    //
    // ONE REAL SIDE EFFECT of widening the list (2026-09-18), deliberately accepted by the owner:
    // sleeve classification at route.ts ~1079 infers "influencer" from `!v1ShortlistSet.has(sym)`,
    // so a growing shortlist moves overlapping names (e.g. GOOGL, which carries an influencer
    // signal AND ranks on momentum) from influencer to MAIN. Such a name then gets the main book's
    // regime — daily drop-check, -5% SAME-DAY stop, -10%-from-entry loss discipline, STALE
    // time-stop — instead of the sleeve's hourly check and -10%-from-buy stop, and it bypasses the
    // sleeve's pre-buy guards (2-slot cap, downtrend screen, net>=3 floor, rebuy cooldown). The
    // coupling PREDATES this change (MU and TGT already classify main for the same reason); a wider
    // list just enlarges the affected set. Owner's call: an S&P name belongs in the main book's
    // framework. If sleeve membership ever needs to be list-size-independent, key it on
    // SP500_UNIVERSE instead, which matches the documented "non-S&P tickers can ONLY be influencer
    // picks" rule.
    // BUDGETED, and the budget is only tunable because a timeout now FAILS CLOSED. While a failed
    // screen widened `eligible` to every stock, any timeout traded "the run finished" for "the book
    // bought on a weaker strategy", so no value was correct: 120s sat below this module's own
    // ceilings (FRAMES 75s + RECOVERY 45s) and would discard a slow-but-CORRECT refresh, while
    // anything higher pushed a run that also places the risk SELLS toward maxDuration — the
    // partially-executed-trades failure that cut valuation to 20s (see ~line 514).
    // Now a timeout only costs a buy day, so it can be set well below the internal ceilings.
    // CACHE-ONLY. The cold SEC path moved to /api/quality-refresh (its own cron, maxDuration 300),
    // because no budget was correct for it here: big enough to let a cold refresh finish endangered
    // the risk SELLS against maxDuration, small enough to be safe discarded slow-but-correct results
    // — and with the screen failing closed, discarding one stops main-book buying. It also would not
    // self-heal, since a single SEC failure marks the result `degraded` and a degraded result is
    // never cached, so every following run started cold again.
    // What remains here is a Redis GET, so the budget is short on purpose.
    const quality = await withBudget(
      getQualityScores(false, true),
      QUALITY_CALL_BUDGET_MS,
      () => console.error("QUALITY_BUDGET_EXCEEDED", { budgetMs: QUALITY_CALL_BUDGET_MS, date: today }),
    );
    // FAIL CLOSED. Previously a null quality set `eligible` to EVERY stock, so the main book bought
    // on momentum alone — a different and measurably worse strategy (the TTM quality gate is worth
    // +2.36 CAGR / +0.07 Sharpe over 28 survivorship-free years) — and CLAUDE.md's own rule is that
    // a guard which cannot establish a number must WITHHOLD it, not publish it.
    //
    // The withhold is applied to BUYS ONLY, at the execution boundary (see mainBuysBlocked below),
    // NOT by emptying `eligible` — which looks equivalent and is not, in two ways that both end
    // badly:
    //   · `retained` admits a held name only if it is eligible OR quality-unknown. With a null
    //     quality BOTH sets are empty, so every held name would drop off the shortlist — and
    //     "fell off the shortlist" is a reason lib/sell-rail accepts for SELLING. Fail-closed would
    //     have become a liquidation.
    //   · sleeve classification infers "influencer" from `!v1ShortlistSet.has(sym)`, so an empty
    //     allowlist would relabel every main buy as an influencer pick.
    // Risk SELLS are deliberately untouched: the screen decides what may be BOUGHT, and a data
    // outage must never suspend loss discipline.
    const mainBuysBlocked = !quality;
    if (!quality) {
      console.warn("V1_QUALITY_UNAVAILABLE — main-book BUYS withheld this run (fail closed); sells unaffected");
      await sendAlert(
        `⚠️ V1 quality data unavailable — ${today}`,
        `No cached quality data, so the main book is NOT BUYING this run (fail closed — it will not buy on momentum alone). Risk sells and the influencer sleeve are unaffected.\n\nThe trade run reads the cache only; the SEC refresh runs separately at /api/quality-refresh. A miss here means that cron has not landed a good result before the 8-day TTL expired — check its logs/alerts rather than SEC reachability from this run. Main-book buys only run on the first two trading days of the week, so a single occurrence costs a few days at most.`
      ).catch(() => {});
    }
    const eligible = quality
      ? new Set(Object.entries(quality.scores).filter(([, v]) => v.eligible).map(([s]) => s))
      : new Set(marketData.stocks.map(s => s.symbol));
    // Held MAIN-book names (exclude the influencer sleeve, which has its own rails) — fed to the
    // shortlist so the hysteresis band retains them and the table marks them ◆HELD.
    const influencerHeld = new Set((previousRun?.influencerPositions ?? []).map(p => p.symbol));
    const heldMainSymbols = new Set((portfolioCtx?.positions ?? []).map(p => p.symbol).filter(s => !influencerHeld.has(s)));
    // buy = the sector-capped buy-allowlist; retained = ◆HELD render-only names (not buyable).
    // qualityUnknown keeps an unmeasurable name out of BUY without making a HELD one read as
    // "fell off the shortlist" — see buildV1Shortlist and lib/quality's `withheld`.
    const qualityUnknown = new Set(quality?.withheld ?? []);
    // Names reporting within the imminent window are skipped while filling the sector slots, so they
    // do not hide the next eligible name (lib/earnings-skip; held names are never skipped).
    const shortlistEarn = await shortlistAroundEarnings(
      (skip) => buildV1Shortlist(marketData.stocks, eligible, { held: heldMainSymbols, qualityUnknown, skipForBuy: skip }),
      (syms) => fetchEarningsForSymbols(syms),
      heldMainSymbols, today,
      // The bulk-calendar dates too, as the buy gate reads them (earningsDatesMap), so a print known
      // only to the bulk calendar also frees its slot instead of being dropped at the gate.
      Object.fromEntries(marketData.stocks.filter(s => s.earningsDate).map(s => [s.symbol, s.earningsDate as string])),
      undefined,
      // Serial beaters keep their slot (lib/earnings-skip 1b); a failed fetch skips them as before.
      (syms) => fetchEarningsBeatHistory(syms),
    );
    const { buy: v1Buy, retained: v1Retained } = shortlistEarn;
    if (shortlistEarn.serialImminent.size) {
      contextWarnings.push(`CONTEXT — reporting within ${IMMINENT_EARNINGS_DAYS}d but KEPT on the shortlist as serial beaters (buyable into the print): ${[...shortlistEarn.serialImminent].map(([s, r]) => `${s} (${r.beats}/${r.total}, avg ${r.avgSurprisePct >= 0 ? "+" : ""}${r.avgSurprisePct.toFixed(0)}%)`).join(", ")}.`);
      console.log("EARNINGS_SERIAL_KEPT", [...shortlistEarn.serialImminent.keys()]);
    }
    if (shortlistEarn.skipped.length) {
      contextWarnings.push(`CONTEXT — not shortlisted today, earnings ≤${IMMINENT_EARNINGS_DAYS}d without a serial beat record (unbuyable), so the next eligible name in each sector took the slot: ${shortlistEarn.skipped.map(k => `${k.symbol} (${k.earningsDate})`).join(", ")}. Logged to the earnings-skip shadow to measure whether the rule helps.`);
      console.log("EARNINGS_SKIP", shortlistEarn.skipped);
    }
    // buy-allowlist — retained names excluded on purpose. The earnings-SKIPPED names stay in it: they
    // were on the list before the backfill, and the set also classifies an untagged buy as main vs
    // influencer — dropping them would let a skipped name read as a SLEEVE buy and take a sleeve slot
    // before the earnings gate drops it. Keeping them restores the pre-backfill path exactly.
    const v1ShortlistSet = new Set([...v1Buy.map(s => s.symbol), ...shortlistEarn.skipped.map(k => k.symbol)]);

    // ── Owner buys: sort each new holding into a book BEFORE anything judges it (lib/owner-buys) ──
    // Sleeve membership is the previous run's influencerPositions; a name the owner bought since then
    // is in neither, so without this it is judged as main. `sleevePositions` replaces every later
    // read of previousRun.influencerPositions in this run, and is what today's run carries forward.
    let sleevePositions = previousRun?.influencerPositions;
    const ownerMisfits: Array<{ symbol: string; why: string }> = [];
    if (livePositions !== null && previousRun) {
      const hasMomentum = new Set(marketData.stocks.filter(st => typeof st.mom12_1 === "number").map(st => st.symbol));
      const firstSort = sortOwnerBuys({
        heldNow: (portfolioCtx?.positions ?? []).map(p => p.symbol),
        prevHeld: (previousRun.positions ?? []).map(p => p.symbol),
        prevAgentBuys: (previousRun.trades ?? []).filter(t => t.side === "buy" && !notAgentPlaced(t)).map(t => t.symbol),
        onMainList: quality ? (sym) => v1ShortlistSet.has(sym) || v1Retained.some(r => r.symbol === sym) : null,
        // In the universe but unpriced / no momentum this morning: a data gap, not a verdict.
        // v1Buy is in momentum order; its first TARGET_MAIN_POSITIONS are the book's strongest names.
        mainStrong: (sym) => v1Buy.slice(0, TARGET_MAIN_POSITIONS).some(s => s.symbol === sym),
        mainUnknown: (sym) => qualityUnknown.has(sym) || (sp500Set.has(sym) && !hasMomentum.has(sym)),
        influencer: influencerCache && influencerCache.signals.length > 0
          ? {
              qualifies: (sym) => isSleeveEligible(sym) && sleeveBuyQualifies(influencerNet[sym] ?? 0, influencerChannels[sym] ?? 0),
              describe: (sym) => `net ${influencerNet[sym] ?? 0}, ${influencerChannels[sym] ?? 0} channel${(influencerChannels[sym] ?? 0) === 1 ? "" : "s"}${isSleeveEligible(sym) ? "" : ", outside the sleeve universe"}`,
            }
          : null,
      });
      // A misfit is SOLD, so it needs the broker's word that the owner bought it. Fetched only when
      // there is one (rare), so the normal run pays nothing for it. The window starts at the EARLIER of
      // the latest record and the last prior-day run: a 7am drop-check record is dated today.
      const misfitSyms = firstSort.filter(s => s.sleeve === "misfit").map(s => s.symbol);
      const sorted = misfitSyms.length === 0 ? firstSort
        : confirmMisfits(firstSort, await fetchOwnerBuyEvidence(anthropic, accessToken, misfitSyms, [previousRun.date, previousDayRun?.date].filter((d): d is string => !!d).sort()[0]));
      for (const s of sorted) {
        if (s.sleeve === "influencer") {
          const p = (portfolioCtx?.positions ?? []).find(x => x.symbol === s.symbol)!;
          influencerHeld.add(s.symbol);
          heldMainSymbols.delete(s.symbol);
          sleevePositions = [...(sleevePositions ?? []), { symbol: p.symbol, quantity: p.quantity, avgCost: p.avgCost, price: String(p.price ?? priceMap.get(p.symbol) ?? p.avgCost) }];
        } else if (s.sleeve === "misfit") {
          ownerMisfits.push({ symbol: s.symbol, why: s.why });
        }
      }
      if (sorted.length > 0) {
        const label = { main: "→ main book", influencer: "→ influencer sleeve", misfit: "→ fits neither book, sell queued", unknown: "→ left in the main book, not sold" } as const;
        contextWarnings.push(`OWNER BUYS SORTED — ${sorted.map(s => `${s.symbol} ${label[s.sleeve]} (${s.why})`).join("; ")}.`);
        // Valued exactly as buildRiskSection values them for the prompt's SECTOR EXPOSURE block.
        const valuedNow = (portfolioCtx?.positions ?? []).map(p => ({ symbol: p.symbol, value: parseFloat(p.quantity) * (priceMap.get(p.symbol) ?? parseFloat(p.avgCost)) }));
        contextWarnings.push(...ownerBuySectorNotes({
          sorted, slices: computeSectorSlices(valuedNow), sectorOf: (sym) => STOCK_SECTOR[sym],
          valueOf: (sym) => valuedNow.find(v => v.symbol === sym)?.value ?? 0,
          linePctOf: (etf) => sectorSoftTrimPct(etf, TARGET_MAIN_POSITIONS),
        }));
        console.log("OWNER_BUYS_SORTED", sorted);
      }
    }

    // RELIABLE per-symbol earnings for the names that actually drive the ⚠⚠ judgment (shortlist +
    // held). The bulk calendar's 1500-row cap drops near-term dates in peak season (PLTR 08-03 was
    // silently missing 2026-07-31 → the earnings judgment never fired on a held name 3 days out).
    // Patch these onto marketData.stocks so BOTH the shortlist ⚠EARN column and the positions tags
    // are correct. Fail-safe.
    // ONE per-symbol Finnhub pass yields BOTH upcoming (⚠EARN) AND just-reported (📊REPORTED) — for
    // shortlist + held + influencer candidates. Influencer candidates were the blind spot: a fresh
    // post-earnings pop read as durable momentum (PLTR +28% 1d bought via the sleeve). Fail-safe.
    const earnSymbols = [...v1Buy.map(s => s.symbol), ...v1Retained.map(s => s.symbol), ...heldMainSymbols, ...influencerHeld, ...influencerCandidateSet];
    // Names the shortlist pass already asked about are not asked twice; the two answers are merged.
    const mainEarnings = await fetchEarningsForSymbols(earnSymbols.filter(s => !shortlistEarn.attempted.has(s)))
      // An empty `asked` on the failure path is the POINT: it means we established nothing, and the
      // imminent-earnings buy gate below withholds rather than buying blind.
      .catch(() => emptyEarningsLookup());
    const { upcoming: perSymbolEarnings, upcomingHour: perSymbolEarningsHour, recent: recentEarnings, lastReport: perSymbolLastReport, asked: earningsAsked } = mergeEarningsLookups(shortlistEarn.earnings, mainEarnings);
    for (const s of marketData.stocks) {
      const d = perSymbolEarnings.get(s.symbol);
      if (d && (!s.earningsDate || d < s.earningsDate)) s.earningsDate = d; // nearest upcoming wins
    }
    // earnings map for the positions tags — per-symbol (reliable) over the bulk backfill; covers a
    // held name even if it's not in marketData.stocks.
    const earningsDatesMap: Record<string, string> = {
      ...Object.fromEntries(marketData.stocks.filter(s => s.earningsDate).map(s => [s.symbol, s.earningsDate as string])),
      ...Object.fromEntries(perSymbolEarnings),
    };
    // Material per-stock news (Finnhub → Haiku) for the shortlist + ALL held names (main AND
    // influencer) — the event tail (M&A/litigation/guidance/product/regulatory). Held influencer
    // names matter MOST here (high-variance sleeve). Fail-safe: empty map on any failure/missing key.
    const newsSignals = await fetchNewsSignals([
      ...v1Buy.map(s => s.symbol), ...v1Retained.map(s => s.symbol), ...heldMainSymbols, ...influencerHeld, ...influencerCandidateSet,
    ]).catch(() => new Map<string, { direction: string; summary: string }>());
    // change1d for HELD names (for the 📊REPORTED reaction on position lines) — from the universe
    // fetch, then FALL BACK to influencer momentum so non-S&P sleeve holds (PLTR/SPCX/COIN — absent
    // from the S&P universe) still show the 1d magnitude the flag exists to surface.
    const change1dOfHeld: Record<string, number> = Object.fromEntries(
      marketData.stocks.filter(s => typeof s.change1d === "number" && !s.change1dUnknown).map(s => [s.symbol, s.change1d]),
    );
    // Not for a name the universe fetch marked unmeasured, and never a null: either would put back the
    // undated figure the filter above just left out.
    const unmeasured1d = new Set(marketData.stocks.filter(s => s.change1dUnknown).map(s => s.symbol));
    for (const [sym, m] of influencerMomentum) if (!(sym in change1dOfHeld) && !unmeasured1d.has(sym) && m.change1d != null) change1dOfHeld[sym] = m.change1d;
    // ALSO the 5-day move — a few days after a print, change1d is just today's tick, so the pop the
    // 📊REPORTED flag exists to surface lives in the 5d window. Showing both (e.g. "1d -1%, 5d +26%")
    // makes a fading post-earnings gap legible to the HOLD/take-profit decision (PLTR bought AT the
    // pop, -2.7% since entry, showed only "(1d -1%)" on 08-06 and read as re-accelerating → hold).
    const change5dOfHeld: Record<string, number> = Object.fromEntries(
      marketData.stocks.filter(s => typeof s.change5d === "number").map(s => [s.symbol, s.change5d]),
    );
    for (const [sym, m] of influencerMomentum) if (!(sym in change5dOfHeld)) change5dOfHeld[sym] = m.change5d;
    // Earnings-BEAT track record — the base rate that separates a serial beater (ride through /
    // PEAD-drift) from a coin flip. TWO populations need it, for the two rules that name it:
    //   (a) HELD names approaching earnings — the hold-judgment's ride-through exception. PLTR was
    //       sold as "stale + earnings" while a 4/4 beater (+15% avg), the exception the rule couldn't
    //       see (registry 2026-08-04); ≤15d out (registry #18 widened this from ≤10 after ROST @ 12d).
    //   (b) BUY candidates that JUST REPORTED (📊REPORTED, main shortlist or influencer sleeve) — the
    //       post-earnings screen tells the model to skip a fresh gap "unless it's a serial beater with
    //       a strong 📈EARN-RECORD", but the record was only ever fetched for (a), so on a CANDIDATE
    //       the carve-out was unreachable and the screen only ever pointed one way. 2026-09-01: CRM
    //       carried the run's highest influencer net score (5) and was skipped as a "+27% one-time
    //       earnings gap" with its beat record never fetched, shown, or considered.
    // Both sets are small (held ≈ 0-2; just-reported candidates are a handful of the ~12 shortlist +
    // ~12 sleeve names, and only inside recentEarnings' 7-day lookback), batched 10-wide in
    // fetchEarningsBeatHistory. Fail-safe: empty map → rows simply omit the record.
    const heldIntoEarnings = [...heldMainSymbols, ...influencerHeld].filter(sym => {
      const d = earningsDatesMap[sym];
      if (!d) return false;
      const days = Math.round((new Date(d + "T00:00:00Z").getTime() - new Date(today + "T00:00:00Z").getTime()) / 86400000);
      return days >= 0 && days <= 15; // registry #18: surface the beat-record for held names ≤15d from earnings (ROST @ 12d was missed by the earlier ≤10)
    });
    // Buyable candidates only — a name the rails won't let us buy doesn't need the record. v1Retained
    // (◆HELD, render-only) is excluded here since anything held is already covered by (a).
    const reportedCandidates = [...v1Buy.map(s => s.symbol), ...influencerCandidateSet]
      .filter(sym => recentEarnings.has(sym));
    // (c) buyable candidates reporting within the imminent window: since 2026-10-28 a SERIAL beater
    // may be bought into its print, so the record must be on the row the model reads AND in the map
    // the buy gate reads. Records the shortlist backfill already fetched are reused, not refetched.
    // The EARLIER of the two date sources: the shortlist row shows s.earningsDate (nearest of bulk and
    // per-symbol), the gate reads earningsDatesMap (per-symbol first). Fetching for either keeps the
    // row and the gate from disagreeing about whether a record is needed.
    const stockDate = new Map(marketData.stocks.filter(x => x.earningsDate).map(x => [x.symbol, x.earningsDate as string]));
    const dteOf = (sym: string) => {
      const ds = [earningsDatesMap[sym], stockDate.get(sym)].filter((x): x is string => !!x).sort();
      if (!ds.length) return null;
      return Math.round((Date.parse(ds[0] + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
    };
    const imminentCandidates = [...v1Buy.map(s => s.symbol), ...influencerCandidateSet]
      .filter(sym => { const d = dteOf(sym); return d != null && d >= 0 && d <= IMMINENT_EARNINGS_DAYS; });
    const beatSymbols = [...new Set([...heldIntoEarnings, ...reportedCandidates, ...imminentCandidates])]
      .filter(sym => !shortlistEarn.beats.has(sym));
    const beatHistory = new Map<string, EarningsBeatRecord>(shortlistEarn.beats);
    if (beatSymbols.length) {
      for (const [k, v] of await fetchEarningsBeatHistory(beatSymbols).catch(() => new Map<string, EarningsBeatRecord>())) beatHistory.set(k, v);
    }
    console.log("EARN_RECORD_SCOPE", { held: heldIntoEarnings, reportedCandidates, imminentCandidates, fetched: beatSymbols.length, reused: shortlistEarn.beats.size });

    // Which holdings the table may call ◆HELD·TOP-UP OK: held names a top-up of passes the gates we
    // can know before the decision — on the buy-allowlist (off-rails guard), main buys open today
    // (cadence gate), quality measured (quality gate), not blocked by the imminent-earnings gate run
    // with the SAME inputs it uses at execution, and with at least MIN_BUY_DOLLARS of room under the
    // per-position cap (the same maxPos/heldValue arithmetic as applyPerPositionCap). Not modelled:
    // the sector dollar budget and the re-buy cooldown, which depend on the whole decision. Claiming
    // more re-creates 2026-12-15 (LLY): the model tops up what the table calls buyable, code drops it,
    // and the window's cash sits idle.
    const topUpOk = (() => {
      if (!buysOpen || mainBuysBlocked) return new Set<string>();
      const beats = new Map(beatHistory);
      for (const k of shortlistEarn.skipped) beats.delete(k.symbol);
      const capRoom = maxPositionDollars(agenticBalance ? `$${agenticBalance.totalValue}` : portfolioCtx?.totalValue);
      const heldValue = (sym: string) => {
        const p = (portfolioCtx?.positions ?? []).find(pp => pp.symbol === sym);
        return p ? (parseFloat(p.quantity) || 0) * (priceMap.get(sym) ?? (parseFloat(p.avgCost) || 0)) : 0;
      };
      const held = [...heldMainSymbols]
        .filter(sym => v1ShortlistSet.has(sym) && capRoom - heldValue(sym) >= MIN_BUY_DOLLARS)
        .map(symbol => ({ symbol }));
      return new Set(screenImminentEarningsBuys(held, earningsDatesMap, earningsAsked, today, IMMINENT_EARNINGS_DAYS, beats).kept.map(b => b.symbol));
    })();
    const shortlistTable = formatV1Shortlist([...v1Buy, ...v1Retained], quality?.scores ?? {}, marketData.insiderBuys, marketData.analystRatings, heldMainSymbols, newsSignals, recentEarnings, influencerX, beatHistory, today, topUpOk);
    // Build the influencer section HERE (once) — after recentEarnings/news, so candidates carry the
    // SAME universal risk flags as the main book: 📊REPORTED, ⚠EARN/⚠⚠ IMMINENT (upcoming), ⚡NEWS.
    influencerSection = formatInfluencerSignals(influencerCache, priceMap, influencerMomentum, recentEarnings, perSymbolEarnings, today, newsSignals, beatHistory, earnedSet);
    console.log("V1_SHORTLIST", { buy: v1Buy.length, retained: v1Retained.map(s => s.symbol), held: [...heldMainSymbols], qualityAvailable: !!quality, universe: marketData.stocks.length, symbols: v1Buy.map(s => s.symbol) });

    // ── V1 DEGENERATE-DATA GUARD ──────────────────────────────────────────────
    // If the universe fetch came back badly partial (Yahoo throttling on the heavier 2y fetch) or the
    // shortlist is too small to form a book, DO NOT trade — a data glitch must NEVER drive a mass
    // rotation/liquidation. Skip the run, leaving the existing book (and its −5% stops) untouched.
    const UNIVERSE_FLOOR = 350;   // normal ~432
    const SHORTLIST_FLOOR = 4;    // absolute floor; normal is ≤15 at N=7 under the 3x-S&P sector cap (derived), so this trips on a ~75% collapse
    // Count the BUY candidates only — retained ◆HELD names must not pad this floor (they could
    // mask a collapsed opportunity set and let the run trade on degenerate data).
    if (marketData.stocks.length < UNIVERSE_FLOOR || v1Buy.length < SHORTLIST_FLOOR) {
      console.error("V1_DEGENERATE_DATA_SKIP", { universe: marketData.stocks.length, shortlist: v1Buy.length });
      await sendAlert(
        `⚠️ V1 skipped trading — degenerate market data (${today})`,
        `Universe=${marketData.stocks.length} (floor ${UNIVERSE_FLOOR}), shortlist=${v1Buy.length} (floor ${SHORTLIST_FLOOR}). Likely a Yahoo/SEC hiccup, not a real signal. Skipped the run to avoid a data-driven mass rotation; existing book untouched.`
      ).catch(() => {});
      return Response.json({ skipped: true, reason: "degenerate market data", universe: marketData.stocks.length, shortlist: v1Buy.length });
    }

    // Earnings RELEASE context — what these names actually said and guided, for the same population
    // the beat-record covers. Placed AFTER the degenerate-data return above on purpose: a run that
    // trades nothing must not pay for EDGAR fetches or Sonnet calls. getEarningsReleaseAnalyses
    // serves cache hits free, caps fresh analyses per run, and reports any name it could not cover.
    // Fail-safe end to end: a failure yields no section and never reaches the outer catch.
    const releaseCtrl = new AbortController();
    const releaseTimer = setTimeout(() => releaseCtrl.abort(), 90_000);
    let earningsReleaseSection = "";
    const releaseNotes: string[] = [];
    try {
      const { analyses, notes } = await getEarningsReleaseAnalyses(beatSymbols, recentEarnings, releaseCtrl.signal);
      // INSIDE the try: formatting a cached blob from an older schema could throw, and this block
      // must never be the reason a trade run 500s with zero trades.
      earningsReleaseSection = formatEarningsReleases(analyses);
      releaseNotes.push(...notes);
      console.log("EARNINGS_RELEASE_SCOPE", { considered: beatSymbols.length, analysed: analyses.size, notes: notes.length });
    } catch (e) {
      console.warn("EARNINGS_RELEASE_FAILED — continuing without it", e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(releaseTimer);
    }

    // VALUATION — the only price-based check in the system. Everything else the model sees is
    // profitability (quality = ROE/ROA/leverage, no price term) or trend (12-1 momentum asks whether
    // a name went UP, never whether it is EXPENSIVE). Scoped to names it can actually act on, EPS
    // cached (it changes only on a filing) while the P/E is recomputed from the live price.
    // Fail-safe: a failure yields no section rather than reaching the outer catch.
    let valuationSection = "";
    // Hoisted only so the Phase-0 feature capture can record the P/E it already computed.
    // NOTE it covers valSymbols (shortlist + held), not the universe, so most captured rows will
    // have a null P/E — that is accurate, not a gap to paper over.
    let valuationsForCapture: Map<string, import("@/lib/valuation").Valuation> | null = null;
    const valuationNotes: string[] = [];
    try {
      const valCtrl = new AbortController();
      // 20s, not 60: maxDuration is 300 and the declared caps (earnings 90 + analysis 150 + the
      // sell session's 120) already exceed it. Valuation is the most expendable input here — a run
      // that times out DURING order placement leaves partially-executed trades, which is far worse
      // than a run with no P/E block.
      const valTimer = setTimeout(() => valCtrl.abort(), 20_000);
      try {
        const valSymbols = [...v1Buy.map(s => s.symbol), ...heldMainSymbols];
        // recentEarnings is already in hand: pass it so EPS cached BEFORE a fresh print is discarded
        // rather than divided into a post-print price.
        // Built from lastReport, NOT recentEarnings: 📊REPORTED is a 7-day flag, but the filing
        // that makes a post-print P/E safe lands 23-38 days after the press release. Keying
        // suppression to the 7-day flag stops guarding weeks before the fix arrives.
        // Normalised, never dropped — dropping un-suppresses. See normalizeReportDate.
        const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
        const reportedOn = new Map(
          [...perSymbolLastReport].map(([sym, r]) => [sym.toUpperCase(), normalizeReportDate(r.date)] as const),
        );
        for (const [sym, date] of perSymbolEarnings) {
          const norm = normalizeReportDate(date);
          // An unreadable date folds in rather than being skipped: on the largest-divergence day,
          // "not sure whether it printed" must resolve to withholding the P/E, not to showing one.
          if (!ISO_DATE.test(norm) || hasPrintedBySession(norm, perSymbolEarningsHour.get(sym), today)) {
            reportedOn.set(sym.toUpperCase(), norm);
          }
        }
        const { valuations, notes } = await getValuations(valSymbols, (sym) => priceMap.get(sym), valCtrl.signal, { reportedOn });
        valuationsForCapture = valuations;
        valuationSection = formatValuations(valuations);
        // The notes travel WITH the block into the prompt. They used to go only to
        // buySizingAdjustments, which is recorded and emailed but never rendered to any model — so
        // the one reader who acts on this saw a withheld name as silently absent, with no way to
        // tell "we withheld this on purpose" from "this name has no P/E". Absence is exactly what
        // the block warns must not be read as cheap, so the explanation has to reach the reader.
        // Rendered even when the block itself is empty: that case is the most misleading of all.
        if (notes.length) {
          valuationSection += `${valuationSection ? "\n" : "\n\nVALUATION (P/E from SEC filings):\n"}`
            + `Why some names carry no P/E this run — absence here is a GAP IN OUR DATA, never a verdict on the company:\n`
            + notes.map(n => `  ${n}`).join("\n") + "\n";
        }
        valuationNotes.push(...notes);
        console.log("VALUATION_SCOPE", { considered: valSymbols.length, priced: valuations.size, notes: notes.length });
      } finally { clearTimeout(valTimer); }
    } catch (e) {
      console.warn("VALUATION_FAILED — continuing without it", e instanceof Error ? e.message : String(e));
    }

    // CONVICTION RESEARCH — advisory only. The buyable set is exactly the off-rails filter's own
    // allowlist, so a pick is labelled "usable" only when a buy for it would actually survive; the
    // block can never nudge the model toward a buy that code will drop.
    let convictionSection = "";
    const convictionNotes: string[] = [];
    try {
      // The cadence gate, not just the off-rails filter: outside the weekly window EVERY main-book
      // buy is dropped, so a pick labelled "usable" would contradict the BUY: CLOSED line in the
      // same prompt on 3 of 5 weekdays.
      const convictionRun = loadConvictionRun();
      // Filter to the names that would actually clear the hard net-score floor: the candidate set
      // is the top 12 by net REGARDLESS of value, but a buy below the floor is rejected in code.
      const convictionInfluencer = new Set(
        [...influencerCandidateSet].filter(t => sleeveBuyQualifies(influencerNet[t] ?? 0, influencerChannelsEarned[t] ?? 0)));
      // The SHOWN shortlist, not v1ShortlistSet: that set also holds the earnings-skipped names (for
      // buy classification), and labelling one "buyable this run" here would nudge the model into a
      // buy the earnings gate drops — after it has already used up sector budget.
      const convictionCtx = {
        mainShortlist: new Set(v1Buy.map(s => s.symbol)), influencerCandidates: convictionInfluencer, isRebalanceDay: buysOpen,
        earningsBlocked: new Map(shortlistEarn.skipped.map(k => [k.symbol, k.earningsDate])),
      };
      convictionSection = formatConviction(convictionRun, today, convictionCtx);
      const auditNote = convictionAuditNote(convictionRun, today, convictionCtx);
      if (auditNote) convictionNotes.push(auditNote);   // so the run records WHAT research it saw
    } catch (e) {
      // Fail-safe: research is a nice-to-have, never a reason to skip a trading run.
      console.warn("CONVICTION_LOAD_FAILED — continuing without it", e instanceof Error ? e.message : String(e));
    }

    const runTimestamp = new Date().toISOString();
    let textContent = "";
    let trades: TradeSnapshot[] = [];
    // Exit-ledger rows gathered as sells confirm; written once, after the orders settle.
    const exitsToLog: ExitRecord[] = [];

    // ── SESSION 1: Analysis (Sonnet, no MCP) ────────────────────────────────
    // Pure reasoning — no tool calls. Should complete in ~30-60s.
    const analysisController = new AbortController();
    const analysisKillTimer = setTimeout(() => analysisController.abort(), 150_000);
    let analysisText = "";
    try {
      // Wrap the decision call in a gen_ai.invoke_agent span so the child gen_ai.chat
      // span nests under it — this is what populates Sentry's AI Agents dashboard
      // ("trade-analyst" runs). Plain messages.create only shows in Traces.
      const analysisResp = await Sentry.startSpan(
        {
          op: "gen_ai.invoke_agent",
          name: "invoke_agent trade-analyst",
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.system": "anthropic",
            "gen_ai.request.model": "claude-sonnet-4-6",
            "gen_ai.agent.name": "trade-analyst",
          },
        },
        () => (anthropic.beta.messages as any).create({
          model: "claude-sonnet-4-6",
          max_tokens: ANALYSIS_MAX_TOKENS,
          system: buildV1AnalysisPrompt(today, shortlistTable, portfolioCtx!, influencerSection, sectorSection, (sleevePositions ?? []).map(p => p.symbol), recentStopouts, marketData.headlines, earningsDatesMap, newsSignals, beatHistory, recentEarnings, change1dOfHeld, change5dOfHeld, recentSells, formatMarketContext(marketData.sectors, marketData.spyContext?.regime ?? null), earningsReleaseSection, buysOpen, valuationSection + convictionSection, marketData.analystRatings),
          messages: [{ role: "user", content: "Analyze and decide. Output your thesis then the TRADE_DECISION line." }],
        }, { signal: analysisController.signal }),
      );
      analysisText = analysisResp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
      console.log("ANALYSIS_DONE", { length: analysisText.length });
    } finally {
      clearTimeout(analysisKillTimer);
    }
    textContent = analysisText;

    // Parse TRADE_DECISION
    // Buys are NOTIONAL (dollarAmount). Sells express INTENT (exit:"all" for a full exit, fraction
    // for a trim) resolved to a concrete share qty from the LIVE held position below — the model
    // never types a fractional share count. `quantity` kept optional as a legacy fallback.
    let decision: TradeDecision = { thesis: "", sells: [], buys: [] };
    // Extraction is deliberately tolerant of markdown around the marker (lib/trade-decision.ts) —
    // on 2026-09-01 a bolded `**TRADE_DECISION:**{...}` silently cancelled a whole run under the old
    // strict regex. `unparsed` (marker present, payload unreadable) is a CODE bug, not a quiet
    // no-trade day, so it alerts and leaves a run-visible note rather than logging into the void.
    let decisionParseNote = "";
    const parsed = parseTradeDecision(analysisText);
    if (parsed.status === "parsed") {
      decision = parsed.decision;
      console.log("DECISION_PARSED", { sells: decision.sells.length, buys: decision.buys.length });
    } else if (parsed.status === "unparsed") {
      console.error("DECISION_UNPARSED", { reason: parsed.reason });
      decisionParseNote = `NO ORDERS PLACED — the analysis emitted a TRADE_DECISION but it could not be read (${parsed.reason}). NOT a decision to stand pat: either the model\u2019s output was truncated mid-payload or the parser met an unknown shape.`;
      await sendAlert(
        "Trade run placed NO orders — TRADE_DECISION could not be parsed",
        `The model produced a TRADE_DECISION payload but it could not be read (${parsed.reason}), so no sells or buys were executed. The run's own decision is in its summary. If the reason says the braces never close, the analysis hit its max_tokens cap mid-payload; otherwise check lib/trade-decision.ts against the raw analysis text.`,
      );
    } else {
      console.warn("DECISION_MISSING — no TRADE_DECISION found in analysis output");
    }

    // Snapshot the model's RAW decision before the guards/sizer mutate decision.buys/sells below,
    // so the Braintrust trace records what the model actually DECIDED (executed trades are logged
    // separately), not the post-guard/post-sizing orders.
    const decidedRaw = { thesis: decision.thesis, buys: decision.buys.map(b => ({ ...b })), sells: decision.sells.map(s => ({ ...s })) };

    // Deterministic re-entry audit (the "verify" half): the model was shown its recent
    // stop-outs and told to justify any re-buy — this FLAGS when it did so anyway, so a
    // whipsaw (or a weak "it's high quality" justification) is never silent. Uses the
    // DECIDED buys (the model's judgment), not post-sizing, so intent is audited even if
    // the buy is later dropped for budget.
    // These flags audit INTENT, so they deliberately read decidedRaw.buys and still fire for a buy
    // later dropped for budget or rails. The ONE exception is the rebalance gate: off-cycle, a main
    // buy is dropped for a calendar reason with no bearing on churn, so flagging it would warn about
    // a trade that could never have happened today. Such a buy still gets a DEFERRED note, which
    // carries its own churn-intent marker.
    const flagBuys = buysOpen ? decidedRaw.buys : decidedRaw.buys.filter(b => !v1ShortlistSet.has(b.symbol));
    let reentryNote = "";
    const reentries = flagBuys.filter(b => recentStopouts.some(s => s.symbol === b.symbol));
    if (reentries.length > 0) {
      const notes = reentries.map(b => {
        const s = recentStopouts.find(x => x.symbol === b.symbol)!;
        return `${b.symbol} (stopped ${s.date} at ${s.changePct.toFixed(1)}%)`;
      }).join(", ");
      console.warn("REENTRY_DETECTED", { reentries: notes });
      reentryNote = `\n\n⚠️ RE-ENTRY FLAG: re-bought recently-stopped name(s): ${notes}. Confirm the thesis justifies re-entry (a confirmed reversal / fresh catalyst — not just shortlist membership), else this is a whipsaw.`;
    }
    // Rotation-churn audit (companion to the stop re-entry flag): the model re-bought a name it
    // DISCRETIONARILY sold within the last few days (ILMN 08-06→08-07). Deterministic membership flag;
    // whether a genuine fresh catalyst justifies it is the reviewer's judgment.
    const churnRebuys = flagBuys.filter(b => recentSells.some(s => s.symbol === b.symbol));
    if (churnRebuys.length > 0) {
      const notes = churnRebuys.map(b => {
        const s = recentSells.find(x => x.symbol === b.symbol)!;
        return `${b.symbol} (sold ${s.date} @ $${s.price.toFixed(2)})`;
      }).join(", ");
      console.warn("ROTATION_CHURN_DETECTED", { churn: notes });
      reentryNote += `\n\n⚠️ ROTATION-CHURN FLAG: re-bought recently-SOLD name(s): ${notes}. Confirm a SPECIFIC fresh reason the discretionary exit no longer applies (a real new catalyst — ★INS / ⚡↑ / ⚡NEWS↑), not just shortlist membership; otherwise this is churn — sold and re-bought at ~the same price for no strategic gain.`;
    }

    // Sizing adjustments (buys shrunk/dropped by ANY guard below) — surfaced in the run + email so a
    // trim/drop is never silent, AND so the skeptical reviewer's decided-vs-executed reconciliation
    // finds a note for every buy that didn't execute. Declared BEFORE the first guard (the within-rails
    // filter) so its drops are recorded too — 2026-08-31: an off-rails AMAT buy was dropped correctly
    // but only console.error'd + alerted separately, leaving NO buySizingAdjustments note, so the
    // reviewer flagged "decided buy absent, no explanation" (registry #19). Every drop belongs here.
    // Seeded with earnings-release coverage gaps gathered above, so a per-run cap or an EDGAR
    // miss is visible on the stored run. Prefixed CONTEXT — these are not dropped orders.
    let buySizingAdjustments: string[] = [...releaseNotes, ...contextWarnings, ...valuationNotes, ...convictionNotes, ...(buysGateNote ? [buysGateNote] : [])];
    if (decisionParseNote) buySizingAdjustments.push(decisionParseNote);
    // Influencer-sleeve guard drops (position cap, downtrend screen). Collected separately because
    // those guards run before buySizingAdjustments' own guards, then merged in below.
    const influencerGuardNotes: string[] = [];
    if (sleeveOffUniverseNote) influencerGuardNotes.push(sleeveOffUniverseNote);

    // ── V1 WITHIN-RAILS HARD FILTER ───────────────────────────────────────────
    // The main book may ONLY buy from the pre-screened quality-momentum shortlist. Soft prompt guidance
    // does not reliably bind (see the regime-overlay + SCHW incidents), so enforce it in code: drop any
    // MAIN buy whose symbol is not in the shortlist. Pre-execution, so dropping is safe (no order placed).
    // Influencer buys are governed by their own cap/downtrend guards below, not this filter.
    // A buy is allowed iff it is on the quality-momentum shortlist (a MAIN pick) OR is an actual
    // influencer candidate (a symbol shown in the INFLUENCER SIGNALS section). Anything else — an
    // off-shortlist S&P name, a hallucinated/off-universe ticker, or a mislabeled buy — is dropped.
    // Do NOT infer "influencer" from `!sp500Set.has(symbol)`: that let hallucinated tickers through.
    {
      const offList: string[] = [];
      const qualityBlocked: string[] = [];
      decision.buys = decision.buys.filter(b => {
        // Quality unavailable → no MAIN buys. Checked before the shortlist test, because with a null
        // quality the shortlist was built on an UNSCREENED universe and must not authorise anything.
        //
        // The exemption uses the SAME predicate as every other sleeve site (cap, cadence gate,
        // recording). The first version exempted anything in influencerCandidateSet, which is NOT
        // the same thing and left a hole: on a quality outage the unscreened shortlist can contain a
        // name that is ALSO a recurring influencer candidate (MU is the standing example). Untagged
        // and on the shortlist, it is classified MAIN downstream — so it would be sized and railed
        // as a main position, with no quality screen, while the alert email said "the main book is
        // NOT BUYING this run". Only a genuine sleeve buy is exempt.
        const sleeveExempt = b.strategy === "influencer"
          || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
        if (mainBuysBlocked && !sleeveExempt) { qualityBlocked.push(b.symbol); return false; }
        if (v1ShortlistSet.has(b.symbol)) return true;           // main buy on the rails
        if (influencerCandidateSet.has(b.symbol)) return true;   // legit influencer pick (in the real signal set)
        offList.push(b.symbol);
        return false;
      });
      // Never silent: a run that bought nothing because of a DATA outage must be distinguishable
      // from one that simply found nothing worth buying.
      if (qualityBlocked.length > 0) {
        console.warn("MAIN_BUYS_BLOCKED_NO_QUALITY", { date: today, dropped: qualityBlocked });
        // Also a SIZING NOTE, not just a log. lib/autopilot-review.ts feeds buySizingAdjustments to
        // the skeptical reviewer precisely so a missing buy has a citable reason — without it, a
        // quality-outage run shows zero buys against material settled cash and reads as the
        // "broken guardrail / idle capital" false positive that field exists to prevent.
        buySizingAdjustments.push(`main-book buys WITHHELD (quality screen unavailable — fail closed): ${qualityBlocked.join(", ")}`);
      }

      // ── Weekly rebalance gate (main book only) ────────────────────────────────
      // 12-1 momentum is a months-horizon signal; re-deciding it every morning turned the book over
      // ~2x in five weeks and made 18% of round-trips profitable. The strategy doc always specified a
      // WEEKLY rebalance — this enforces it. Deliberately BUYS ONLY: sells stay available every day
      // so risk exits (loss discipline, a bearish event, a downgrade) are never delayed, and the
      // influencer sleeve keeps its own cadence. A sell without a re-buy simply holds cash until the
      // next rebalance, which is the conservative direction.
      //
      // TWO KNOWN INTERACTIONS, accepted deliberately:
      //  · IDLE PROCEEDS. SELLS run every day while main buys run in the window, so a Wednesday
      //    stop-out or loss-discipline exit waits for the next window (or the off-window idle-cash
      //    opening) just as a rotation does. Since limited margin (2026-10-24) proceeds are spendable
      //    the same day, so inside an open window a sale funds that run's buys; off-window they wait.
      //    Positions run $400-$750, so an exit idle for up to three sessions costs order-of-$1.
      //  · NOT "one event". The Tuesday prompt is identical to Monday's — nothing tells the model the
      //    week's rebalance already happened, so a ⏳STALE rotate-or-justify call can be re-litigated
      //    on day two. Bounded by hysteresis/◆HELD and by buying power, and the churn diagnosis is
      //    still materially addressed (2 open days of 5, main buys hard-dropped in code on the other
      //    3, vs 26 buys in 25 days before). Enforcing it would need a mainBookRebalancedThisWeek
      //    flag in the prompt; deliberately not built yet.
      //  · RE-BUY COOLDOWN. lib/stopouts RECENT_SELL_DAYS=7 was tuned for daily buys; with buys only
      //    on the rebalance day, a name sold in week N is still inside the window at week N+1, so an
      //    exit effectively blocks re-entry for two rebalances. That is MORE anti-churn, which is the
      //    direction this change wants — left as-is on purpose, not overlooked.
      if (!buysOpen) {
        // DELIBERATELY NARROWER than the file's other influencer classifiers, which are all
        // `tag || (candidate && !shortlist)`. Here the `!shortlist` guard also applies to the
        // EXPLICIT-TAG branch, so a name that is both a main-shortlist entry and a sleeve pick
        // (PLTR, GOOGL) is treated as MAIN and deferred — the owner's 2026-09-18 decision that an
        // S&P name belongs to the main book's framework. Every other use of that predicate is
        // RESTRICTIVE (they add constraints to influencer buys) except the recording site, which is
        // pure accounting; this one is PERMISSIVE, so the looser form would let a shortlist name
        // through the gate on any weekday. PROVENANCE, not shortlist membership, decides this — and
        // it now matches the cap's predicate exactly, resolving an inconsistency this comment used to
        // merely record: a name tagged strategy:"influencer" was MAIN to this gate (so deferred on
        // 3 of 5 weekdays) while still booking as influencer and charging the 2-slot sleeve cap.
        // One name was MAIN to the gate and SLEEVE to P&L.
        //
        // The old `!v1ShortlistSet.has(...)` conjunct inferred "is a sleeve pick" from "is not an
        // S&P pick", which is only true while the universe is incomplete. It is already wrong for
        // MU and TGT, and the Sharadar drift report shows 118 index members currently outside
        // STOCK_SECTOR — adding them would silently remove sleeve access to all 118 on non-rebalance
        // days. An S&P name the channels are pushing is a legitimate sleeve pick; the sleeve's own
        // rails (2-slot cap, downtrend screen, net>=3 floor, re-buy cooldown) are what govern it.
        //
        // Precedence is unchanged where it matters: an EXPLICIT tag wins, and an untagged name that
        // is on the shortlist is still MAIN, so this cannot quietly reclassify ordinary main buys.
        const isSleeveBuy = (b: { symbol: string; strategy?: string }) =>
          b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
        const deferred = decision.buys.filter(b => !isSleeveBuy(b));
        if (deferred.length > 0) {
          decision.buys = decision.buys.filter(isSleeveBuy);
          console.log("MAIN_BUYS_DEFERRED_OFF_REBALANCE_DAY", { deferred: deferred.map(b => b.symbol), nextWindow: "first two trading days of next week" });
          buySizingAdjustments.push(...deferred.map(b => {
            // Preserve the churn signal: without this, a re-buy attempted 2 days after selling the
            // same name reads as a neutral deferral and the intent is lost from the audit trail.
            const churn = recentSells.some(x => x.symbol === b.symbol) ? " ⚠ this was also a re-buy of a name sold in the last few days (churn intent)." : "";
            return `${b.symbol} main-book buy DEFERRED — outside the weekly rebalance window (main-book buys run on the first two trading days of the week; sells and risk exits still run daily). Re-evaluated at the next window.${churn}`;
          }));
        }
      }
      if (offList.length > 0) {
        console.error("V1_OFF_RAILS_BUYS_DROPPED", offList);
        // Record in the run so decided-vs-executed reconciles (not just a separate alert email). A
        // ◆HELD retained name (held, but squeezed off the buyable shortlist by the sector cap) is the
        // common case — the model tried to ADD to it, which the rails correctly forbid.
        buySizingAdjustments.push(...offList.map(s => `${s} buy DROPPED — off-rails (not on the quality-momentum shortlist or influencer signal set; e.g. a ◆HELD name not on the buyable list)`));
        await sendAlert(
          `⚠️ V1 off-rails buys dropped — ${today}`,
          `The model tried to buy names on neither the quality-momentum shortlist nor the influencer signal set: ${offList.join(", ")}. Dropped before execution (within-rails guard). Investigate if this recurs.`
        ).catch(() => {});
      }
    }

    // ── Notional buy sanitation ───────────────────────────────────────────────
    // A buy MUST carry a positive numeric dollarAmount ≥ the $50 min. Enforce it deterministically:
    // (a) a missing/NaN dollarAmount would otherwise crash the notional buy-line builder (which runs
    // before its try block) AFTER sells already executed; (b) a sub-$50 amount violates the
    // min-position rule the prompt states. Runs on the RAW model output, before cap/budget sizing.
    {
      const dropped = decision.buys.filter(b => !(typeof b.dollarAmount === "number" && isFinite(b.dollarAmount) && b.dollarAmount >= MIN_BUY_DOLLARS));
      if (dropped.length > 0) {
        decision.buys = decision.buys.filter(b => typeof b.dollarAmount === "number" && isFinite(b.dollarAmount) && b.dollarAmount >= MIN_BUY_DOLLARS);
        console.warn("NOTIONAL_BUYS_DROPPED_INVALID_OR_DUST", { dropped });
        buySizingAdjustments.push(...dropped.map(b =>
          `${b.symbol} buy DROPPED — dollarAmount ${typeof b.dollarAmount === "number" ? `$${b.dollarAmount.toFixed(2)}` : String(b.dollarAmount)} is invalid or below the $${MIN_BUY_DOLLARS} min`
        ));
      }
    }

    // ── Pre-buy DATA gate: a sleeve pick whose momentum never resolved is not buyable ──────
    // The downtrend screen below is only as good as its input, and its input fails SILENTLY:
    // isInfluencerDowntrend(undefined) === false, so a name with no momentum reading passes every
    // price-trend check by having no price. The per-position cap is dollar-based and passes it too.
    // Withhold instead: we cannot establish that this name is not a falling knife, and a sleeve buy
    // is exactly where that matters (2026-10-22, SPCX — see SLEEVE_BUY_UNIVERSE in
    // lib/influencer-signals for the full incident). The off-index case is now removed upstream, so
    // what reaches here is a FETCH FAILURE on an eligible name — a fact about us, not about the
    // company, and never a reason to buy. Runs BEFORE the downtrend guard so the recorded reason is
    // the real one ("no data") rather than the screen it silently skipped.
    {
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) =>
        b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
      // A name ON the main shortlist that the model tagged "influencer" (MU and TGT are standing
      // examples of names in BOTH lists) is booked into the SLEEVE — sleeve stop, sleeve slot — but
      // influencerMomentum only ever holds the top-12 sleeve candidates, so it usually has no
      // reading. It used to be waved through here on the grounds that the main rails had screened
      // it; they screen LONG-horizon momentum, not the short-term falling knife the ⛔DOWNTREND
      // screen below exists for, and that screen reads a missing entry as a pass. Fetch its reading
      // instead, so the screen runs on real data; only a fetch that fails drops it, like any other
      // sleeve name. (Dropping without fetching would withhold a screenable buy for a reason that
      // is not true — the reason the exemption existed.)
      //
      // Scoped to shortlist names ABOVE the net floor. A sub-floor shortlist name keeps its old pass
      // here: the net-floor guard below rejects it with the true reason, whereas fetching it could
      // turn an ineligible buy into a "could NOT establish" data-failure day. (Moving the net-floor
      // guard ahead of this gate was tried and reverted 2026-10-23: it frees sleeve slots and
      // sector budget for other buys, which changes WHAT is bought and how big — an owner decision,
      // not part of this fix.)
      const aboveFloor = (b: { symbol: string }) => sleeveBuyQualifies(influencerNet[b.symbol] ?? 0, influencerChannelsEarned[b.symbol] ?? 0);
      const shortlistSleeveBuys = decision.buys
        .filter(b => isInfluencerBuy(b) && v1ShortlistSet.has(b.symbol) && aboveFloor(b) && !influencerMomentum.has(b.symbol))
        .map(b => b.symbol);
      // Parallel, each fetch with its own 5s timeout — at most a couple of names.
      await fetchMomentumInto(shortlistSleeveBuys, influencerMomentum);
      const unpriced: string[] = [];
      decision.buys = decision.buys.filter(b => {
        if (!isInfluencerBuy(b)) return true;              // main buys are railed by the shortlist
        if (v1ShortlistSet.has(b.symbol) && !aboveFloor(b)) return true; // net-floor guard rejects it below
        if (influencerMomentum.has(b.symbol)) return true; // momentum established — screens can run
        unpriced.push(b.symbol);
        influencerGuardNotes.push(
          `${b.symbol} buy DROPPED — could NOT establish a momentum/trend reading, so the ⛔DOWNTREND `
          + `screen could not run. This says our momentum fetch failed for ${b.symbol}, NOT that `
          + `${b.symbol} is in a downtrend (a last-trade price may well be known). Withheld rather `
          + `than bought unscreened.`);
        return false;
      });
      if (unpriced.length > 0) {
        console.error("INFLUENCER_UNPRICED_DROPPED", { unpriced });
        await sendAlert(
          `⚠️ Sleeve buy dropped — no momentum reading — ${today}`,
          `No momentum/trend reading could be established for: ${unpriced.join(", ")}. The buy was withheld `
          + `because the downtrend screen cannot run without it. If this recurs for an S&P member, the `
          + `market-data fetch is failing; if the name is off-index it should never have been a candidate.`
        ).catch(() => {});
      }
    }

    // ── Hard cap: per-position TOP-UP guard (main book) ──────────────────────────
    // The prompt's per-position cap (max_qty = floor(maxPos/price)) checks each BUY ORDER in
    // isolation, so ADDING to an existing holding can push the position past the cap: on 2026-07-29
    // the model topped up ROST to 3sh = $749 (30.2%) and APA sat at $617 (24.9%) vs the ~$496 (20%)
    // cap. Soft prompt guidance doesn't reliably bind, so enforce the cap in code against
    // existing-holding value + new-buy value. Reduce the buy qty to fit, or drop it. Buy-time guard
    // only — it stops the breach GROWING; it never force-sells an already-over-cap position.
    // Applies to INFLUENCER buys too: the sleeve caps the NUMBER of names (2 slots) but had no
    // per-position dollar ceiling, so a single influencer buy — or a shortlist name laundered
    // through strategy:"influencer" — could take ~the whole book past the 20% cap. The same maxPos
    // ceiling now binds EVERY buy regardless of tag (security audit 2026-08-18, finding [3]).
    {
      const maxPos = maxPositionDollars(agenticBalance ? `$${agenticBalance.totalValue}` : portfolioCtx?.totalValue);
      const heldValueOf = (sym: string) => {
        const p = (portfolioCtx?.positions ?? []).find(pp => pp.symbol === sym);
        if (!p) return 0;
        const price = priceMap.get(sym) ?? (parseFloat(p.avgCost) || 0);
        return (parseFloat(p.quantity) || 0) * price;
      };
      const { buys: cappedBuys, notes: capNotes } = applyPerPositionCap(decision.buys, maxPos, heldValueOf);
      decision.buys = cappedBuys;
      if (capNotes.length > 0) {
        console.log("V1_POSITION_CAP_GUARD", { maxPos, notes: capNotes });
        buySizingAdjustments.push(...capNotes); // surface in the run/email like other sizing adjustments
      }

      // ── SECTOR BUDGET, counting BOTH sleeves ────────────────────────────────
      // Until 2026-10-14 the only sector control on buys was <=floor(0.4*N) buyable NAMES inside
      // buildV1Shortlist: a count standing in for a value cap, blind to what is already held, and
      // scoped to the MAIN shortlist. The sleeve picks on a YouTube signal with no sector awareness
      // and its own 2 slots, so XLK reached 44.5% of the book (NVDA + AVGO in the sleeve, MRVL in
      // main, every dollar of it semiconductors) with no guard breached by any single path.
      //
      // Runs AFTER the per-position cap so it budgets the dollars that will actually be spent, and
      // applies to sleeve buys and top-ups alike — a top-up adds no NAME but it adds DOLLARS, and
      // repeated top-ups are exactly how the largest XLK position got there.
      const heldValueBySector = new Map<string, number>();
      let unsectored = 0;
      for (const p of portfolioCtx?.positions ?? []) {
        const price = priceMap.get(p.symbol) ?? (parseFloat(p.avgCost) || 0);
        const value = (parseFloat(p.quantity) || 0) * price;
        const sec = STOCK_SECTOR[p.symbol];
        if (!sec) { unsectored += value; continue; }   // grandfathered off-index sleeve holds
        heldValueBySector.set(sec, (heldValueBySector.get(sec) ?? 0) + value);
      }
      // agenticBalance.totalValue is a NUMBER (live broker read); portfolioCtx.totalValue is a
      // FORMATTED STRING ("$2,399.87"). Prefer the broker. A 0 or NaN flows through on purpose —
      // applySectorBudget withholds the whole batch when it cannot establish a budget.
      const totalForSector = agenticBalance?.totalValue
        ?? parseFloat((portfolioCtx?.totalValue ?? "0").replace(/[$,]/g, ""));
      if (unsectored > 0) {
        // Stated, not swallowed: value we cannot attribute makes every sector share an UNDERSTATEMENT,
        // so the guard is weaker than it looks and the reader should know by how much.
        buySizingAdjustments.push(
          `CONTEXT — $${unsectored.toFixed(0)} of holdings have no sector mapping (off-index names predating the S&P-only sleeve rule). They are excluded from the sector budget, so every sector share below is an UNDERSTATEMENT by up to that amount.`);
      }
      const { buys: sectorBuys, notes: sectorNotes } = applySectorBudget(decision.buys, {
        heldValueBySector, sectorOf: (sym) => STOCK_SECTOR[sym] ?? null,
        // Per-sector cap, 3x its S&P weight (lib/sector-cap) — the SAME rule buildV1Shortlist uses
        // for its per-sector name count, so the shortlist and this dollar gate cannot disagree.
        // (The 40% SECTOR_CAP_PCT in risk-metrics is the separate SELL-side soft nudge, unchanged.)
        totalValue: totalForSector,
        capPctOf: (sec) => sectorBudgetFraction(sec, TARGET_MAIN_POSITIONS),
      });
      decision.buys = sectorBuys;
      if (sectorNotes.length > 0) {
        console.log("V1_SECTOR_BUDGET_GUARD", { totalForSector, notes: sectorNotes });
        buySizingAdjustments.push(...sectorNotes);
      }
    }

    // ── CLAIM GUARDS (2026-11-16 BE, 2026-11-19 AAPL) ──────────────────────────
    // Verify the model's "free a slot" and "stale" claims from run data. HERE, before any buy-side
    // step reads decision.sells: the slot caps below count a full exit as freeing a slot, so a sell
    // dropped AFTER them left its buy admitted for a slot that never opened (sleeve past 2, book past
    // 7). Runs on the model's own sells only. Code-added exits (concentration trims, owner misfits)
    // still join later, AFTER the caps — they only ADD exits, so the caps undercount free slots and
    // proceeds (the safe direction); a future code-added exit must not be inserted here unguarded.
    // Neither guard stands down on degraded evidence (see each function's note).
    // ONE derivation of "is this holding stale", from the SAME inputs the prompt's ⏳STALE tag reads
    // (buildV1AnalysisPrompt): heldDays and price vs avgCost. null = unknown (no position/age/price).
    const staleOf = (sym: string, sleeve: boolean): boolean | null => {
      const p = (portfolioCtx?.positions ?? []).find(x => x.symbol === sym);
      const avg = p ? parseFloat(p.avgCost) : NaN;
      if (!p || p.heldDays == null || p.price == null || !(avg > 0)) return null;   // as the rail read it before
      return staleReasonOf(sleeve, p.heldDays, ((p.price - avg) / avg) * 100) != null;
    };
    const mainHeldForRail = (portfolioCtx?.positions ?? []).filter(p => !influencerHeld.has(p.symbol)).length;
    // OWNERSHIP decides the book, never the model's strategy tag (2026-11-23): a main exit the model
    // tagged "influencer" used to skip the sell rail's cap entirely. influencerHeld already includes
    // the owner's buys the sort placed in the sleeve this run.
    // Fallback only when the sleeve list itself is missing (no previous run): then the tag is the
    // best evidence left, and ignoring it would judge real sleeve exits on the main book's rules.
    const sleeveListKnown = Array.isArray(sleevePositions);
    const isSleeveOwned = (x: { symbol: string; strategy?: string }) =>
      influencerHeld.has(x.symbol) || (!sleeveListKnown && x.strategy === "influencer");
    const railCtx = {
      positionOf: (sym: string) => {
        const p = (portfolioCtx?.positions ?? []).find(x => x.symbol === sym);
        return p ? { avgCost: parseFloat(p.avgCost), price: p.price, quantity: parseFloat(p.quantity) } : undefined;
      },
      stillRanked: (sym: string) => v1ShortlistSet.has(sym) || v1Retained.some(r => r.symbol === sym),
      hasBearishNews: (sym: string) => newsSignals.get(sym)?.direction === "-",
      hasDowngrade: (sym: string) => (marketData.analystRatings[sym] ?? []).some(r => r.action === "downgrade" || r.action === "lower_pt"),
      daysToEarnings: (sym: string) => {
        const ed = earningsDatesMap[sym];
        if (!ed) return null;
        const d = Math.round((new Date(ed).getTime() - new Date(today).getTime()) / 86_400_000);
        return Number.isFinite(d) ? d : null;
      },
      // The prompt MANDATES reducing a ⚠CONCEN name and authorises a full exit when its thesis
      // has weakened — and such a name is a WINNER that grew past the cap, so no distress test
      // fires. Without this the rail could block an exit the prompt required.
      isOverConcentrationCap: (sym: string) => {
        const p = (portfolioCtx?.positions ?? []).find(x => x.symbol === sym);
        const val = p?.price != null ? p.price * (parseFloat(p.quantity) || 0) : null;
        // The SAME trigger the ⚠CONCEN flag and applyConcentrationTrim use (maxPos x 1.25), not
        // bare maxPos — otherwise the rail justifies an exit for a name never shown ⚠CONCEN.
        return val != null && val > maxPositionDollars(portfolioCtx?.totalValue) * 1.25;
      },
      // A post-print DROP can be well under 10% below entry and so invisible to loss discipline,
      // while the prompt tells the model to reassess or exit on exactly that. Gated on the
      // direction: "reported at all" would exempt any name in a 7-day window, and through
      // earnings season that is most of an 11-name book — the rail would quietly become a no-op
      // in the regime that produces mass restructuring.
      reportedRecently: (sym: string) =>
        recentEarnings.has(sym) && ((change1dOfHeld[sym] ?? 0) < -3 || (change5dOfHeld[sym] ?? 0) < -5),
          // Unknown staleness reads as NOT stale here, as before: the rail must not wave an exit through on a gap.
      isStale: (sym: string) => staleOf(sym, false) === true,
    };
    {
      // OWNERSHIP (isSleeveOwned), never the model's tag. These run BEFORE the sell rail: a bogus claim
      // dropped after the rail would have used up one of its discretionary slots and cost a real exit.
      const proposed = decision.sells.filter(x => !isSleeveOwned(x));
      // The book is counted exactly as the prompt's "NEW MAIN NAMES YOU CAN ADD TODAY" and the main
      // slot cap count it (owner misfits included): the guard must not disagree with the number the
      // model was shown, nor claim a slot is free that the slot cap will not see.
      const rotation = buysOpen
        ? applyNoRotationBelowTarget(proposed, railCtx, { mainHeld: mainHeldForRail, target: TARGET_MAIN_POSITIONS })
        : { sells: proposed, dropped: [] as string[], notes: [] as string[] };
      // No sleeve list (no previous run): which clock applies is unknown, so the stale guard stands
      // down rather than judge a sleeve name on the main book's 60-day clock.
      const staleClaims = !sleeveListKnown
        ? { sells: [...rotation.sells, ...decision.sells.filter(isSleeveOwned)], dropped: [] as string[], notes: [] as string[] }
        : dropUnverifiedStaleSells(
        [...rotation.sells, ...decision.sells.filter(isSleeveOwned)],
        // A TRIM labelled "stale" passes: only a full exit is the rotation the stale clock governs.
        (s) => { const p = railCtx.positionOf(String(s.symbol ?? "")); return !!p && isFullExit(s, p.quantity); },
        (sym) => staleOf(sym, influencerHeld.has(sym)),
        // Another PROVABLE exit reason. Bearish news is left out on purpose (dropUnverifiedStaleSells).
        (sym) => {
          const d = railCtx.daysToEarnings(sym);
          // Sleeve: the prompt's earnings exception. Main: any provable reason (earnings included).
          if (influencerHeld.has(sym)) {
            // Sleeve: the prompt's earnings exception, or past the sleeve's own stop from its buy price
            // (a real exit the model mislabelled — drop-check would sell it anyway).
            if (d != null && d >= 0 && d <= IMMINENT_EARNINGS_DAYS) return true;
            const p = railCtx.positionOf(sym);
            return !!p && p.price != null && p.avgCost > 0 && ((p.price - p.avgCost) / p.avgCost) * 100 <= INFLUENCER_DROP_THRESHOLD_PCT;
          }
          return justifiedReason(sym, { ...railCtx, hasBearishNews: () => false, isStale: () => false }) != null;
        },
      );
      const claimDropped = [...rotation.dropped, ...staleClaims.dropped];
      if (claimDropped.length > 0) {
        // Keep the MODEL'S order (a filter, not the two halves concatenated): the rail after this counts
        // discretionary exits in order, and execution follows it.
        const keptSells = new Set(staleClaims.sells);
        decision.sells = decision.sells.filter(x => keptSells.has(x));
        buySizingAdjustments.push(...rotation.notes, ...staleClaims.notes);
        console.error("SELL_CLAIM_GUARD_DROPPED", { rotation: rotation.dropped, stale: staleClaims.dropped });
        await sendAlert(
          `⚠️ Sell claim guard dropped ${new Set(claimDropped).size} sell(s) — ${today}`,
          `The decision's sell(s) ${[...new Set(claimDropped)].join(", ")} claimed a reason the run data does not support ` +
          `(a "free a slot" swap with a slot already free, or "stale" on a holding the code does not call stale). ` +
          `They were not placed; the notes are in the run. Investigate if this recurs.`,
        ).catch(() => {});
      }
    }


    // ── SELL VOLUME RAIL ──────────────────────────────────────────────────────
    // Bounds DISCRETIONARY main-book full exits. Measured 2026-09-29: the model proposed selling
    // the entire main book in 1 of 4 runs. Sells previously passed one filter (is it held) while
    // buys passed six. Provable risk exits are never capped, and the automatic stop path
    // (/api/drop-check, its own cron) does not come through here at all. Fails OPEN.
    // Runs HERE, before the slot caps and buy sizing read decision.sells (moved 2026-11-23 with the
    // claim guards): a sell the rail drops after them leaves its buy admitted for a slot that never
    // opened and sized on proceeds that never arrive. It therefore sees the MODEL's sells only —
    // code-added concentration trims (partial, exempt anyway) and owner-misfit exits come later.
    {
      // Both news and analyst ratings fail to an EMPTY map on an outage or a missing key, which
      // would make every bearish-news/downgrade exit unverifiable — the rail tightening exactly
      // when its evidence is weakest.
      // A failed feed (status) OR an empty map: "ok" only means a 200 with a list, and a plan change can
      // return an empty or all-filtered list — with no downgrade data the rail must not bound exits.
      // Computed HERE, before the claim guards, so the shortlist-drop guard can stand down on the
      // same evidence the rail does.
      const evidenceDegraded =
        // "truncated" is EXCLUDED on purpose: it was reported as "ok" before 2026-11-23, and relabelling
        // it must not silently switch this live guard off on every run (the capped FMP plan truncates
        // daily). Whether a truncated feed should stand the rail down is the OWNER's call, flagged
        // 2026-11-23 — a label change is not that decision (CLAUDE.md: keep the decision and the claim
        // separate). The empty-map test below still catches the usual all-filtered day, as before.
        (marketData.analystFeedStatus !== "ok" && marketData.analystFeedStatus !== "truncated") || Object.keys(marketData.analystRatings ?? {}).length === 0 || newsSignals.size === 0;
      // "Fell off the shortlist" is checkable: drop a sell that claims it for a name still on the list.
      // Stands down when news/analyst evidence is degraded, like the rail: a mislabelled sell with a
      // real news or downgrade reason would otherwise look unprovable and be blocked.
      const falseDrop = evidenceDegraded
        ? { sells: decision.sells.filter(x => !isSleeveOwned(x)), dropped: [] as string[], notes: [] as string[] }
        : dropFalseShortlistDrops(decision.sells.filter(x => !isSleeveOwned(x)), railCtx);
      if (falseDrop.dropped.length > 0) {
        const stillSelling = new Set(falseDrop.sells);
        decision.sells = decision.sells.filter(x => isSleeveOwned(x) || stillSelling.has(x));
        buySizingAdjustments.push(...falseDrop.notes);
        console.error("SELL_FALSE_SHORTLIST_DROP", { dropped: falseDrop.dropped });
        await sendAlert(
          `⚠️ Sell blocked: ${falseDrop.dropped.join(", ")} still on the shortlist — ${today}`,
          falseDrop.notes.join("\n"),
        ).catch(() => {});
      }
      // A held index name whose market-data FETCH failed is absent from the shortlist by DATA GAP.
      // Runs before the rail, which would otherwise accept that absence as a proven, uncapped exit.
      // "Fetched" = present in marketData.stocks at all (getMarketData drops failed fetches). NOT
      // "has a mom12_1": a fetched name with under 253 closes (recent listing, split-blanked bars)
      // has mom12_1 null for MONTHS, and treating that as a passing gap would block every exit of it.
      const fetched = new Set(marketData.stocks.map(st => st.symbol));
      const gap = dropUnmeasuredExits(
        decision.sells.filter(x => !isSleeveOwned(x)), railCtx, (sym) => sp500Set.has(sym) && !fetched.has(sym));
      if (gap.dropped.length > 0) {
        const keptGap = new Set(gap.sells);
        decision.sells = decision.sells.filter(x => isSleeveOwned(x) || keptGap.has(x));
        buySizingAdjustments.push(...gap.notes);
        console.error("SELL_UNMEASURED_DROPPED", { dropped: gap.dropped });
        await sendAlert(
          `⚠️ Sell blocked: no market data for ${gap.dropped.join(", ")} — ${today}`,
          gap.notes.join("\n"),
        ).catch(() => {});
      }
      // Ownership, not the model's tag. The tag is model-emitted and never validated, so an
      // untagged sleeve exit would route to the MAIN rail and be judged on the 60-day main clock —
      // while the sleeve's clocks are 10/25 days and the prompt makes that rotation a MUST.
      const mainSells = decision.sells.filter(x => !isSleeveOwned(x));
      const sleeveSells = decision.sells.filter(isSleeveOwned);
      // Scaled on the rebalance day: the prompt explicitly adds "free a slot for a clearly
      // higher-conviction NEW name" to the valid-sell list there, and the book holds ~11 against a
      // 6-name target, so a legitimate consolidation is larger than 3. Off-window that trigger is
      // withdrawn, so the tighter cap is the right one.
      const railMax = buysOpen
        ? Math.max(MAX_DISCRETIONARY_EXITS, Math.ceil((mainHeldForRail - TARGET_MAIN_POSITIONS) / 2))
        : MAX_DISCRETIONARY_EXITS;
      // evidenceDegraded: computed at the top of this block (the claim guards read it too).
      // RECORDED, not just logged. Standing down is correct — but it disables a live guard, and a
      // guard that switches itself off silently is indistinguishable from one that is working. A
      // persistent provider failure (plan change → 403, expired key) degrades evidence on EVERY
      // run, so without this the rail would be permanently off with nothing to show for it. Gated
      // on there actually being exits to bound, so a quiet day does not emit noise.
      if (evidenceDegraded && mainSells.length > 0) {
        console.error("SELL_RAIL_STOOD_DOWN", {
          proposedExits: mainSells.length,
          analystSymbols: Object.keys(marketData.analystRatings ?? {}).length,
          newsSignals: newsSignals.size,
        });
        // "proposed", not "executed": mainSells is the DECIDED count here. Downstream, an unheld
        // name is dropped (SELL_SKIPPED_NOT_HELD) and placement can fail, so claiming execution
        // would assert something this line cannot know — the decision and the claim stay separate.
        buySizingAdjustments.push(
          `⚠️ Sell-volume rail STOOD DOWN — evidence degraded (analyst ratings: ` +
          `${Object.keys(marketData.analystRatings ?? {}).length} symbols, news signals: ${newsSignals.size}). ` +
          `${mainSells.length} main-book exit(s) proposed, none bounded by the rail. It stands down when it ` +
          `cannot verify bearish-news/downgrade reasons, so it does not tighten hardest when it sees least — ` +
          `but if this repeats daily, a provider is down and the guard is effectively off.`,
        );
      }
      const rail = applySellRail(mainSells, railCtx, railMax, { evidenceDegraded });
      if (rail.dropped.length > 0) {
        const railKept = new Set([...rail.sells, ...sleeveSells]);
        decision.sells = decision.sells.filter(x => railKept.has(x));   // the model's order, kept
        buySizingAdjustments.push(...rail.notes);
        console.error("SELL_RAIL_TRIMMED", { dropped: rail.dropped, kept: rail.sells.length });
        await sendAlert(
          `⚠️ Sell-volume rail trimmed ${rail.dropped.length} exit(s) — ${today}`,
          `The decision proposed more discretionary full exits than the rail allows: ${rail.dropped.join(", ")}. ` +
          `Exits with a code-checkable reason (underwater, stale, off-shortlist, a downgrade on record, bearish news, imminent earnings) are never capped — the code checks that the reason exists, not that it passed the NEWS SELL TEST — ` +
          `so these had no code-verifiable reason. Investigate if this recurs — it is the shape that preceded a proposed full liquidation on 2026-09-29.`,
        ).catch(() => {});
      }
    }

    // ── Hard cap: max concurrent influencer positions ─────────────────────────
    // The influencer bucket is high-risk by design; limit concentration regardless
    // of what the model decides. Count positions we'd KEEP plus NEW influencer buys.
    const MAX_INFLUENCER_POSITIONS = 2;
    {
      // A slot only frees up on a FULL exit — a partial trim (fraction/legacy-qty) still HOLDS the
      // position, so counting it as sold would wrongly raise allowedNew and admit a 3rd influencer name.
      // NOT `.filter(isFullExit)` — Array.filter passes (value, INDEX, array), so the index would
      // arrive as `heldQty` and at index 0 make `quantity >= 0` always true, turning a numeric-
      // quantity trim into a "full exit", freeing an influencer slot and admitting a 3rd position
      // past MAX_INFLUENCER_POSITIONS (security-audit finding [3]).
      const heldInflQtyExec = new Map((sleevePositions ?? []).map(p => [p.symbol, parseFloat(p.quantity) || 0]));
      const soldSet = new Set(
        decision.sells.filter(s => isFullExit(s, heldInflQtyExec.get(String(s.symbol)))).map(s => s.symbol),
      );
      const keptInfluencer = (sleevePositions ?? []).filter(p => !soldSet.has(p.symbol)).length;
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) =>
        b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
      // ── SLEEVE SECTOR DIVERSIFICATION ──────────────────────────────────────
      // Runs BEFORE the slot cap, so a buy blocked for concentration never consumes one of the two
      // scarce slots on its way to being dropped. Granularity is INDUSTRY, not sector: 60% of
      // influencer mentions are XLK, so a sector rule would cap the sleeve at one position most of
      // the time and would block PLTR+NVDA or MSFT+AMD — different businesses. industryOf splits
      // semiconductors out of XLK, which is the concentration that actually occurred (NVDA+AVGO).
      {
        const keptSectors = (sleevePositions ?? [])
          .filter(p => !soldSet.has(p.symbol))
          .map(p => industryOf(p.symbol));
        const { buys: diversified, notes: sectorNotes } = applySleeveSectorRule(decision.buys, {
          heldSectors: keptSectors, sectorOf: industryOf, isSleeveBuy: isInfluencerBuy,
        });
        decision.buys = diversified;
        if (sectorNotes.length > 0) {
          console.log("SLEEVE_SECTOR_GUARD", { keptSectors, notes: sectorNotes });
          influencerGuardNotes.push(...sectorNotes);
        }
      }

      const allowedNew = Math.max(0, MAX_INFLUENCER_POSITIONS - keptInfluencer);
      let kept = 0;
      const trimmed: string[] = [];
      decision.buys = decision.buys.filter(b => {
        if (!isInfluencerBuy(b)) return true;       // main picks unaffected
        if (kept < allowedNew) { kept++; return true; }
        trimmed.push(b.symbol);
        return false;
      });
      if (trimmed.length > 0) {
        // Recorded, not just logged: every other guard writes a note, and the autopilot's
        // decided-vs-executed check treats an absent buy WITHOUT one as an unexplained anomaly —
        // which raises an issue and dispatches the paid cloud agent at a guard doing its job.
        influencerGuardNotes.push(...trimmed.map(sym =>
          `${sym} buy DROPPED — influencer sleeve already at its ${MAX_INFLUENCER_POSITIONS}-position cap (${keptInfluencer} kept, ${allowedNew} new slot(s) available)`));
        console.log("INFLUENCER_CAP_TRIMMED", { keptInfluencer, allowedNew, trimmed });
      }
    }

    // ── IMMINENT-EARNINGS BUY GATE (code, not prompt) ────────────────────────────
    // buildV1AnalysisPrompt has carried "HARD RULE: Never buy a stock marked ⚠⚠ IMMINENT (earnings
    // ≤3 days away). No exceptions regardless of momentum." since the earnings flags shipped, and
    // the influencer prompt repeats it — but it lived ONLY in those prompt strings. Nothing in this
    // route enforced it, so the one guard described as absolute was the one guard a model could
    // talk itself past. (The sole other dte<=3 test here is inside the zero-capital mean-reversion
    // shadow logger, which cannot affect an order.) Found 2026-10-13, when the skeptical reviewer
    // asserted "the imminent-earnings screen should block it" for a screen that did not exist, and
    // used ≤7 days for a ≤3-day rule. A prompt sentence is not an enforcement point.
    //
    // FAILS CLOSED, and the distinction is the whole guard: `earningsAsked` holds the symbols we
    // actually got an answer for. Absence from the DATE map is ambiguous — "nothing upcoming" and
    // "the lookup failed" look identical, because fetchEarningsForSymbols swallows !res.ok, a
    // timeout and a parse error per symbol. Keying on the date map alone would therefore let a buy
    // through precisely when the data is broken. So: asked + date ≤3d → block as IMMINENT; asked +
    // no date → allow (we asked, nothing reports inside 30 days); NOT asked → block as UNKNOWN.
    // The two notes are deliberately different sentences: one asserts a print is imminent, the
    // other asserts only that we could not establish it, and collapsing them would make the email
    // claim a fact about the company that we do not have.
    //
    // Applies to MAIN and INFLUENCER buys, and to TOP-UPS as well as new names — the gap risk is
    // identical for added shares, and neither prompt carves out a top-up. Runs BEFORE the position
    // cap on purpose, so a buy that cannot execute never consumes a slot the next name could use.
    {
      // beatHistory: a SERIAL beater may be bought into its print (owner decision 2026-10-28).
      // A name the shortlist SKIPPED (record not serial, or its lookup failed) stays blocked even if a
      // later fetch came back serial: its sector slot already went to the next name.
      const gateBeats = new Map(beatHistory);
      for (const k of shortlistEarn.skipped) gateBeats.delete(k.symbol);
      const screen = screenImminentEarningsBuys(decision.buys, earningsDatesMap, earningsAsked, today, IMMINENT_EARNINGS_DAYS, gateBeats);
      decision.buys = screen.kept;
      if (screen.notes.length > 0) {
        buySizingAdjustments.push(...screen.notes);
        console.log("EARNINGS_BUY_GATE", {
          imminent: screen.imminent, unknown: screen.unknown, asked: earningsAsked.size,
        });
      }
    }

    // ── MAIN-BOOK POSITION CAP (buy-side) ────────────────────────────────────────
    // The strategy targets ~6 concentrated names; nothing bounded the count, so buys added,
    // hysteresis retained, and the book drifted to 12 half-size positions across seven sectors —
    // an index clone. TARGET_MAIN_POSITIONS was only ever used to DERIVE the sector cap
    // (0.4 x 6 = 2); it never limited the book.
    //
    // Shipped on the 28-year survivorship-free backtest, which is unambiguous about the DESIGN
    // (scripts/full-period.ts --positions 4,6,8,10,12, same rules otherwise):
    //        4 → CAGR +11.88%  Sharpe 0.51  IR 0.24  maxDD -84.3%  7,475 trades
    //        6 → CAGR +11.75%  Sharpe 0.53  IR 0.22  maxDD -71.9% 10,954
    //        8 → CAGR +11.41%  Sharpe 0.55  IR 0.20  maxDD -68.2% 14,451
    //       10 → CAGR  +9.54%  Sharpe 0.50  IR 0.10  maxDD -66.7% 17,834
    //       12 → CAGR  +8.12%  Sharpe 0.46  IR 0.01  maxDD -66.6% 21,138
    // Monotonic: 12 → 6 is +3.6pp CAGR and takes IR from 0.01 to 0.22, and HALVES trade count, so
    // it improves returns and cuts execution cost together. 4 wins on CAGR but at a -84.3%
    // drawdown; 6 is the design target and the knee of the curve.
    //
    // WHAT THIS DOES NOT PROVE: that run is the mechanical screen, not the live book with LLM
    // selection on top. It says the design rewards concentration, not that capping fixes the live
    // -5.9% alpha. The live book holding 12 with near-zero alpha is CONSISTENT with the backtest's
    // 12-position row, which is what moved this from "do not ship" to "ship".
    //
    // BUY-SIDE ONLY, mirroring MAX_INFLUENCER_POSITIONS exactly: at the cap a new main buy is
    // dropped unless a FULL EXIT frees a slot in the same decision. It can never force a sale, so
    // it cannot manufacture churn.
    // The existing 12 therefore drain only through ordinary exits (stops, loss discipline,
    // time-stop, hysteresis failure), which with hysteresis retaining names may be SLOW. That is
    // the known weakness: if the count has not fallen in a month, the cap alone was not enough.
    {
      const heldMainQty = new Map(
        (portfolioCtx?.positions ?? [])
          .filter(p => !influencerHeld.has(p.symbol))
          .map(p => [p.symbol, parseFloat(p.quantity) || 0]),
      );
      const mainSoldSet = new Set(
        decision.sells.filter(s => isFullExit(s, heldMainQty.get(String(s.symbol)))).map(s => s.symbol),
      );
      const keptMain = [...heldMainQty.keys()].filter(sym => !mainSoldSet.has(sym)).length;
      const allowedNewMain = Math.max(0, TARGET_MAIN_POSITIONS - keptMain);
      // A buy is MAIN unless it is a sleeve buy — same predicate as the cap, cadence gate and
      // recording site, so one name cannot be MAIN here and SLEEVE there.
      const isMainBuy = (b: { symbol: string; strategy?: string }) =>
        !(b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol)));
      let keptNew = 0;
      const cappedOut: string[] = [];
      decision.buys = decision.buys.filter(b => {
        if (!isMainBuy(b)) return true;              // sleeve picks have their own cap
        // A TOP-UP of a name already held does not add a position, so it must not consume a slot.
        // buildV1Shortlist does not exclude held names from `buy` — a holding that still ranks is
        // buyable — and once the book is AT the cap every slot is taken, so counting top-ups would
        // block the one action that still concentrates the book. That is the opposite of the point:
        // it would leave proceeds sitting in cash at exactly the moment we want them redeployed
        // into the remaining names.
        if (heldMainQty.has(b.symbol) && !mainSoldSet.has(b.symbol)) return true;
        if (keptNew < allowedNewMain) { keptNew++; return true; }
        cappedOut.push(b.symbol);
        return false;
      });
      if (cappedOut.length > 0) {
        // Recorded, not just logged — the autopilot's decided-vs-executed check reads an absent buy
        // WITHOUT a note as an unexplained anomaly and dispatches the paid cloud agent at a guard
        // doing its job.
        // States what was left AT THE DROP, not the batch's starting allowance. Reporting the
        // opening figure read as a contradiction — on 2026-10-12 the note said "1 new slot(s)
        // available" on a DROP, because ROST had taken that slot earlier in the same filter. The
        // numbers were right and the sentence was unreadable; the reviewer raised it, correctly.
        const openedWith = allowedNewMain === 0
          ? "no slots were open"
          : `${allowedNewMain} slot(s) opened this run and ${keptNew} were taken first`;
        buySizingAdjustments.push(...cappedOut.map(sym =>
          `${sym} buy DROPPED — main book at its ${TARGET_MAIN_POSITIONS}-position cap `
          + `(${keptMain} held at the start; ${openedWith}; 0 left for ${sym})`));
        console.log("MAIN_CAP_TRIMMED", { keptMain, allowedNewMain, cappedOut });
      }
    }

    // ── Pre-buy momentum guard: reject influencer picks in a clear downtrend ──────
    // The influencer signal measures popularity, not price trend — a stock can be the
    // most-talked-about one precisely because it's crashing (SPCX bought mid-decline).
    // Don't buy a falling knife; the stop is cleanup, not a substitute for this — and for the sleeve that net is now −10%, i.e. half as tight, which strengthens the case for this screen.
    {
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) =>
        b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
      const rejected: string[] = [];
      decision.buys = decision.buys.filter(b => {
        if (!isInfluencerBuy(b)) return true; // main strategy already screens momentum
        const mom = influencerMomentum.get(b.symbol);
        if (isInfluencerDowntrend(mom)) {
          rejected.push(`${b.symbol} (5d ${mom!.change5d.toFixed(0)}%, ${mom!.distFromHigh.toFixed(0)}% off high)`);
          // Note carries the FULL momentum reading, not just the verdict, so the screen's value can
          // eventually be measured: it records what was rejected, at what price, on what date. Until
          // now a downtrend rejection was console.log-only, leaving no record of what the screen
          // blocked and therefore no way to ask whether those names actually went on to fall.
          influencerGuardNotes.push(
            `${b.symbol} buy REJECTED — ⛔DOWNTREND screen (5d ${mom!.change5d.toFixed(1)}%, ${mom!.distFromHigh.toFixed(1)}% off recent high, $${(priceMap.get(b.symbol) ?? 0).toFixed(2)})`);
          return false;
        }
        return true;
      });
      if (rejected.length > 0) {
        console.log("INFLUENCER_DOWNTREND_REJECTED", { rejected });
      }
    }

    // ── Pre-buy net-score guard: reject influencer picks below the mandatory net≥3 floor ──
    // The influencer-signals prompt tells the model "if ANY ticker has NET score ≥ 3, you SHOULD
    // buy 1-2 of them" and lists only price-cap / imminent-earnings / no-settled-cash as valid
    // reasons to skip the sleeve — a sub-floor net score has no stated exception, including a
    // rumor-driven catalyst. Soft prompt guidance doesn't reliably bind (2026-08-19: PYPL bought at
    // net=2 on an unconfirmed Stripe/Advent acquisition rumor, below its own mandatory floor).
    // Enforce the floor in code, same pattern as the downtrend guard above.
    {
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) =>
        b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
      const rejected: string[] = [];
      decision.buys = decision.buys.filter(b => {
        if (!isInfluencerBuy(b)) return true; // main strategy has no net-score floor
        const net = influencerNet[b.symbol] ?? 0;
        if (net < INFLUENCER_BUY_FLOOR) {
          rejected.push(`${b.symbol} (net=${net}, below the ${INFLUENCER_BUY_FLOOR} floor)`);
          return false;
        }
        // Corroboration bar (2026-10-29): one creator is not consensus. Missing count = 0 = rejected.
        const ch = influencerChannelsEarned[b.symbol] ?? 0;
        if (!sleeveBuyQualifies(net, ch)) {
          rejected.push(`${b.symbol} (net=${net} but only ${ch} EARNED channel${ch === 1 ? "" : "s"} of ${influencerChannels[b.symbol] ?? 0}; needs ≥${MIN_BUY_CHANNELS} channels that beat their sector)`);
          return false;
        }
        return true;
      });
      if (rejected.length > 0) {
        console.log("INFLUENCER_NET_FLOOR_REJECTED", { rejected });
        buySizingAdjustments.push(...rejected.map(r => `Influencer buy REJECTED — ${r}`));
      }
    }

    // ── Anti-churn re-buy cooldown (MAIN book): drop a re-buy of a recently sold/stopped name
    // unless a catalyst (bullish ⚡NEWS / analyst upgrade / ★INS insider buy) is dated AFTER the exit.
    // Promotes the advisory RE-ENTRY / ROTATION-CHURN flags above into an ENFORCED gate — measured
    // 2026-08-25: 9 re-entries in 30 runs (ILMN ×3); ROST sold 08-20 then re-bought citing earnings
    // dated 08-19, a "catalyst" that PREDATED the sale. A catalyst already public when it sold can't
    // justify the round-trip. Influencer buys are skipped (they have their own net-floor/downtrend guards).
    {
      const cooldownOf = (sym: string): CooldownExit | null => {
        const sold = recentSells.find(s => s.symbol === sym);
        const stopped = recentStopouts.find(s => s.symbol === sym);
        if (!sold && !stopped) return null;
        // If in both registries, the catalyst must beat the MOST RECENT exit.
        if (sold && stopped) return sold.date >= stopped.date
          ? { symbol: sym, date: sold.date, kind: "sold" }
          : { symbol: sym, date: stopped.date, kind: "stopped" };
        return sold
          ? { symbol: sym, date: sold.date, kind: "sold" }
          : { symbol: sym, date: stopped!.date, kind: "stopped" };
      };
      const catalystOf = (sym: string, exitDate: string) => findPostSaleCatalyst(exitDate, {
        news: newsSignals.get(sym),
        analyst: marketData.analystRatings[sym],
        insider: marketData.insiderBuys[sym],
      });
      // Same influencer classification as the net-floor guard above (tag OR off-shortlist candidate).
      const isInfluencerBuy = (b: { symbol: string; strategy?: string }) =>
        b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol));
      const { buys: cooled, notes: cooldownNotes } = applyRebuyCooldown(decision.buys, isInfluencerBuy, cooldownOf, catalystOf);
      decision.buys = cooled;
      if (cooldownNotes.length > 0) {
        console.log("REBUY_COOLDOWN_BLOCKED", { blocked: cooldownNotes });
        buySizingAdjustments.push(...cooldownNotes);
      }
      // Flushed UNCONDITIONALLY. These were briefly pushed inside the net-score-floor guard's
      // `if (rejected.length > 0)` block — but the downtrend guard runs FIRST and removes its
      // rejects from decision.buys, so those symbols can never reach the net-floor guard and the
      // two conditions are near-mutually-exclusive on a single-buy day. The notes were therefore
      // discarded in exactly the common case, leaving the run with no record of the drop and
      // dispatching the paid cloud agent at a guard doing its job.
      if (influencerGuardNotes.length > 0) {
        buySizingAdjustments.push(...influencerGuardNotes);
      }
    }

    // ── Pre-flight buy sizing: fit NOTIONAL buys into spendable cash + ESTIMATED sale proceeds ────
    // Limited margin (2026-10-24): a sale's proceeds are spendable once it fills, so this run's sells
    // may fund this run's buys. No sell has filled yet, so the proceeds here are an estimate
    // (estimateSellProceeds); the authoritative fit is the RE-READ after the sells, just before the
    // buy session. Notional has no indivisible whole-share to strand — cash deploys down to ~$50.
    let estProceeds = 0;   // read again by the post-sell refit
    if (decision.buys.length > 0 && agenticBalance) {
      // `spendable`, not `buyingPower`: the never-borrow limit (lib/robinhood-balance).
      const heldQty = new Map((portfolioCtx?.positions ?? []).map(p => [p.symbol, p.quantity] as const));
      estProceeds = estimateSellProceeds(decision.sells, sym => heldQty.get(sym), sym => priceMap.get(sym));
      const { sized, adjustments } = fitNotionalBuysToBudget(decision.buys, agenticBalance.spendable + estProceeds);
      if (adjustments.length > 0) {
        console.log("BUY_SIZING_ADJUSTED", { spendable: agenticBalance.spendable, estProceeds, adjustments });
        buySizingAdjustments.push(...adjustments); // append — don't clobber the cap-guard notes above
      }
      decision.buys = sized;
    }

    // ── Owner buys that fit neither book: sold by code (lib/owner-buys) ─────────────
    // The owner's standing rule (2026-10-29): his buys are meant to fit main or influencer, and one
    // that fits neither may be sold. Only declared when BOTH checks ran, so an outage never sells.
    // If the model already sells the name, its intent stands.
    {
      const alreadySelling = new Set(decision.sells.map(s => s.symbol));
      for (const m of ownerMisfits) {
        if (alreadySelling.has(m.symbol)) continue;
        decision.sells.push({ symbol: m.symbol, exit: "all", strategy: "main", reason: "owner-misfit" });
        buySizingAdjustments.push(`${m.symbol} SELL QUEUED — your buy fits neither book: ${m.why}.`);
      }
      if (ownerMisfits.length > 0) console.log("OWNER_MISFIT_SELLS", ownerMisfits);
    }

    // ── Concentration trim-on-drift (code-enforced risk cap on HELD value) ─────────
    // A code trim is a RISK reduction of a STILL-HELD name — NOT a discretionary exit — so it must be
    // kept out of the recent-sells registry (else the next run's rebuy-cooldown would block adding to a
    // name we still own, and the prompt would mislabel a held winner as "rotated OUT"). Tracked here.
    const trimmedSymbols = new Set<string>();
    // The buy cap only bounds new buys; a winner can appreciate past it (APA drifted to 28% with the
    // 20% cap never trimming, then was >half the −4% week when Energy sold off 2026-08-27). Enforce
    // the cap on held value too: a MAIN name over ~25% of the book is trimmed back to the 20% cap.
    // The LLM chooses exit-vs-trim (it's shown the flag); code enforces the CEILING — if the LLM
    // already sells the name (exit/fraction), we DON'T double-trim (respect its decision).
    {
      const trimMaxPos = maxPositionDollars(agenticBalance ? `$${agenticBalance.totalValue}` : portfolioCtx?.totalValue);
      const trimHeldValueOf = (sym: string) => {
        const p = (portfolioCtx?.positions ?? []).find(pp => pp.symbol === sym);
        if (!p) return 0;
        return (parseFloat(p.quantity) || 0) * (priceMap.get(sym) ?? (parseFloat(p.avgCost) || 0));
      };
      // MAIN-book holds only (influencer sleeve has its own sizing/stops), and only names the LLM
      // hasn't ALREADY put a sell on — so a model exit/trim takes precedence over the code trim.
      const alreadySelling = new Set(decision.sells.map(s => s.symbol));
      const mainHeld = (portfolioCtx?.positions ?? [])
        .map(p => p.symbol)
        .filter(sym => !influencerHeld.has(sym) && !alreadySelling.has(sym));
      const { trims, notes: trimNotes } = applyConcentrationTrim(mainHeld, trimMaxPos, trimHeldValueOf);
      if (trims.length > 0) {
        decision.sells.push(...trims); // flow through the normal sell resolve → execute → verify path
        for (const t of trims) trimmedSymbols.add(t.symbol);
        console.log("CONCENTRATION_TRIM", { trims: trimNotes });
        buySizingAdjustments.push(...trimNotes);
      }
    }

    // ── Resolve sell INTENT → concrete share quantity from the LIVE held position ──
    // The model emits intent (exit:"all" / fraction), NEVER a fractional share count, so it can't
    // mistype and over/under-sell. A full exit sells the EXACT held qty (no dust remainder); a trim
    // sells fraction × held. A legacy numeric `quantity` is clamped to what's held. Names we don't
    // actually hold are dropped. Fractional quantities are fine (market + regular_hours sells).

    const sellsToExecute: Array<{ symbol: string; quantity: string; strategy?: string; reason?: string }> = [];
    for (const s of decision.sells) {
      const pos = (portfolioCtx?.positions ?? []).find(p => p.symbol === s.symbol);
      if (!pos) { console.warn("SELL_SKIPPED_NOT_HELD", { symbol: s.symbol }); continue; }
      const qtyStr = resolveSellQuantity(s, pos.quantity);
      if (qtyStr && (parseFloat(qtyStr) || 0) > 0) sellsToExecute.push({ symbol: s.symbol, quantity: qtyStr, strategy: s.strategy, reason: s.reason });
      else console.warn("SELL_SKIPPED_NOT_HELD", { symbol: s.symbol });
    }
    if (sellsToExecute.length !== decision.sells.length) {
      console.log("SELLS_RESOLVED", { requested: decision.sells.length, executable: sellsToExecute.length });
    }

    const mcpServer = rhOrderServer(accessToken); // place/review + 2 reads, no cancel — see lib/robinhood-balance

    // ── SESSION 2: Execute sells (Haiku, MCP) — sequential + verify + retry ───
    // Placing orders ONE AT A TIME (not "simultaneously") avoids the model dropping
    // an order from a batched multi-tool-call. Then we verify each decided sell
    // actually hit Robinhood and retry any that didn't, so a silent drop can't pass.
    // Was: find the symbol's BUY in the PREVIOUS RUN. A position is bought days or weeks before it
    // is sold, so that run almost never holds it — 67 of 81 historical sells ended up untagged,
    // which makes per-sleeve realised P&L uncomputable because nothing ever nets to closed.
    // influencerPositions on the prior run is the authoritative record and is what
    // computeSleeveReturns already partitions on.
    const sellStrategyTag = (sym: string) =>
      inferSellStrategy(sym, sleevePositions, previousRun?.trades ?? []);

    async function runSellSession(sells: Array<{ symbol: string; quantity: string }>, timeoutMs: number): Promise<boolean> {
      if (sells.length === 0) return true;
      const lines = sells.map(s => `- sell ${s.quantity} shares of ${s.symbol}`).join("\n");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const resp = await (anthropic.beta.messages as any).create({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          system: `Place these market sell orders one at a time for account ${ACCOUNT} using place_equity_order. Use type=market, time_in_force=gfd, market_hours=regular_hours. Quantities may be fractional (e.g. 2.37) — pass the exact quantity given. Place each order sequentially and wait for confirmation before the next. Do not skip any. Do not analyze — just execute.\n${lines}\nOutput: SELLS_DONE`,
          messages: [{ role: "user", content: "Execute the sells now, one at a time." }],
          mcp_servers: [mcpServer],
          betas: ["mcp-client-2025-04-04"],
        }, { signal: ctrl.signal });
        const txt = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        console.log("SELLS_DONE", { count: sells.length, result: txt.slice(0, 100) });
        return true;
      } catch (e) {
        console.warn("SELLS_FAILED", e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        clearTimeout(timer);
      }
    }

    type VerifiedSell = { symbol: string; quantity: string; avgPrice: string; state: string };
    async function verifySells(): Promise<Map<string, VerifiedSell> | null> {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      try {
        const resp = await (anthropic.beta.messages as any).create({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 512,
          system: `Call get_equity_orders for account ${ACCOUNT} filtered to today (${today}). Output exactly one line:
VERIFIED_SELLS:[{"symbol":<TICKER>,"quantity":<QTY>,"avgPrice":<PRICE>,"state":<STATE>}]
Every value must be a quoted JSON string — the <...> above are placeholders, not literals.
Include only SELL orders placed today that are filled or pending (not cancelled/rejected). If none, output VERIFIED_SELLS:[]. Output nothing else.`,
          messages: [{ role: "user", content: "Verify today's sell orders." }],
          mcp_servers: [rhReadServer(accessToken, ["get_equity_orders"])],
          betas: ["mcp-client-2025-04-04"],
        }, { signal: ctrl.signal });
        const txt = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const m = txt.match(/^VERIFIED_SELLS:(.+)$/m);
        // null, NOT an empty Map. "Verified: nothing filled" and "could not verify" are different
        // facts: the first means those orders are genuinely absent from the broker and may be
        // re-placed; the second is unknown state, where re-placing could duplicate a fill that
        // already went through. Collapsing them is what made a parse failure re-place everything.
        if (!m) return null;
        const orders = JSON.parse(m[1]) as VerifiedSell[];
        // Reject a TEMPLATE ECHO. Unparseable <...> placeholders stop a verbatim echo, but a model
        // that also obeys "every value must be a quoted JSON string" emits {"symbol":"<TICKER>"} —
        // valid JSON, which parses to a map keyed "<TICKER>". Every real symbol then reads as
        // missing, i.e. "nothing of yours filled", and the whole decided list gets re-placed.
        // Treat any placeholder-shaped row as a failure to verify, not as a result.
        const good = orders.filter(o => typeof o?.symbol === "string" && o.symbol.length > 0 && !o.symbol.startsWith("<"));
        // A pure echo leaves nothing behind, so it still degrades to unknown state — but one bad
        // row no longer discards confirmations that ARE real. Recording what filled is always safe.
        if (good.length === 0 && orders.length > 0) return null;
        return new Map(good.map(o => [o.symbol, o]));
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    if (sellsToExecute.length > 0) {
      const ok = await runSellSession(sellsToExecute, 120_000);
      // VERIFY regardless of ok — the executor places orders ONE AT A TIME, so an aborted or
      // timed-out session can leave earlier orders already filled at the broker. Gating this on
      // `ok` meant such a fill was never recorded, never alerted, and the position existed with no
      // trade record. RETRY, by contrast, stays gated on `ok` below: recording what filled is
      // always safe, re-placing an order is not.
      if (!ok) console.warn("SELL_SESSION_ABORTED — verifying anyway (an order may have filled before the abort)");
      const verifiedOrNull = await verifySells();
      if (verifiedOrNull === null) {
        // Unknown broker state. Record nothing, place nothing, and say so on the run itself —
        // sendAlert alone is a side-channel the stored run, dashboard and reviewer never see.
        console.warn("SELL_VERIFY_FAILED — unknown broker state, no retry");
        buySizingAdjustments.push(...sellsToExecute.map(s =>
          `${s.symbol} sell UNVERIFIABLE — the broker order-list check failed, so this run cannot tell whether it filled. No retry attempted (it could duplicate a fill). Reconcile manually.`
        ));
        await sendAlert(
          `⚠️ Could not verify sell orders — ${today}`,
          `The broker order-list check failed after the sell session, so this run cannot tell which of these filled: ${sellsToExecute.map(s => s.symbol).join(", ")}.\nNo retry was attempted. Check the account and reconcile manually.`,
        );
      } else {
        let verified = verifiedOrNull;
        let missing = sellsToExecute.filter(s => !verified.has(s.symbol));
        // What we can actually claim afterwards: whether a retry ran at all, and whether the
        // follow-up check settled it. Without these the notes assert non-execution on the abort
        // path — the one path where an order may still be in flight at the broker.
        let retried = false, reverified = true, retryReached = true;
        if (missing.length > 0 && ok) {
          retried = true;
          console.warn("SELL_VERIFY_MISSING — retrying", { missing: missing.map(s => s.symbol) });
          const retryPlaced = await runSellSession(missing, 90_000); // retry only the dropped orders
          const second = await verifySells();
          if (second) { verified = second; missing = sellsToExecute.filter(s => !verified.has(s.symbol)); }
          else { reverified = false; retryReached = retryPlaced; }
        }
        // Record ONLY confirmed sells. A decided sell with no confirmed order didn't
        // execute — leave it unrecorded (the position stays held) and alert.
        for (const s of sellsToExecute) {
          const v = verified.get(s.symbol);
          if (!v) continue;
          const fill = parseFloat(v.avgPrice) > 0 ? v.avgPrice : String(priceMap.get(s.symbol) ?? 0);
          trades.push({ symbol: s.symbol, side: "sell", quantity: v.quantity, avgPrice: fill, state: v.state, actor: "agent", strategy: sellStrategyTag(s.symbol), ...refPriceOf(s.symbol) });
          // Record a MAIN-book discretionary sell so a next-run re-buy trips the rotation-churn flag.
          // (Influencer-sleeve sells have their own rotation logic; the churn concern is the main book.)
          // EXCLUDE a concentration TRIM — it's a risk reduction of a still-held name, not an exit, so
          // it must not enter the recent-sells registry (would poison the rebuy-cooldown + mislabel it).
          if (sellStrategyTag(s.symbol) !== "influencer" && !trimmedSymbols.has(s.symbol)) await recordSell(s.symbol, today, parseFloat(fill) || 0);
          // EXIT LEDGER. A concentration TRIM reduces a still-held name rather than closing it, so
          // it is labelled as such instead of being filed under whatever the model said. Note the
          // limit of that: a trim IS still rolled up as its own trigger, and "what holding would
          // have cost us" reads differently for a position we partly still hold — read the
          // `concentration` row as risk-reduction timing, not as an exit decision.
          exitsToLog.push({
            symbol: s.symbol, date: today, strategy: sellStrategyTag(s.symbol) ?? "main",
            priceAtExit: parseFloat(fill) || 0,
            trigger: trimmedSymbols.has(s.symbol) ? "concentration" : triggerFromReason(s.reason),
          });
        }
        if (missing.length > 0) {
          console.warn("SELL_STILL_MISSING_AFTER_RETRY", { missing: missing.map(s => s.symbol) });
          // Persist the drop on the run itself — sendAlert is a side-channel email the stored
          // run/dashboard/reviewer never see, so without this a decided-but-unconfirmed sell
          // looked identical to a silently-bypassed guard (2026-08-31: same gap on the buy side).
          buySizingAdjustments.push(...missing.map(s =>
            !reverified
              ? `${s.symbol} sell UNVERIFIABLE — ${retryReached ? "a retry WAS placed" : "a retry was attempted but may not have reached the broker"} and the follow-up check failed. Do NOT assume still-held; reconcile manually.`
              : retried
                ? `${s.symbol} sell DID NOT CONFIRM after retry — still held; broker never verified the order filled`
                : `${s.symbol} sell NOT CONFIRMED (no retry attempted — the place session aborted, so an order may still be in flight). Verify before assuming still-held.`
          ));
          await sendAlert(
            `⚠️ Sell orders not confirmed — ${today}`,
            !reverified
              ? `A retry was ${retryReached ? "placed" : "attempted (it may not have reached the broker)"} for these sells and the follow-up check failed, so their state is unknown: ${missing.map(s => s.symbol).join(", ")}.\nDo not assume they are still held — reconcile in Robinhood before the next run.`
              : retried
                ? `These decided sells did NOT execute even after a retry: ${missing.map(s => s.symbol).join(", ")}.\nThey are still held. The next run will re-attempt, or place them manually in Robinhood.`
                : `These decided sells were not confirmed and NO retry was attempted (the place session aborted, so an order may still be in flight): ${missing.map(s => s.symbol).join(", ")}.\nVerify in Robinhood before assuming they are still held.`,
          );
        }
      }
    }

    // ── SESSION 3: Execute buys (Haiku, MCP) — sequential + verify + retry ────
    // Mirrors the sell flow: place one at a time, verify each decided buy actually hit
    // Robinhood, retry any that didn't ONCE, then record ONLY confirmed buys with real
    // fill data. A buy that never confirms (insufficient buying power, or a dropped
    // order) is left unrecorded + alerted. The buy-sizing pre-flight already prevents
    // most buying-power rejections; this catches dropped orders (the buy-side BAX case).
    type VerifiedBuy = { symbol: string; quantity: string; avgPrice: string; state: string };
    async function runBuySession(buys: typeof decision.buys, timeoutMs: number): Promise<boolean> {
      if (buys.length === 0) return true;
      // Each buy is NOTIONAL ($ amount). Include a per-share price hint so the executor can compute
      // the whole-share FALLBACK if a name turns out not to be fractional/dollar-eligible.
      const lines = buys.map(b => {
        const px = priceMap.get(b.symbol) ?? 0;
        const hint = px > 0 ? ` (fallback if not fractional-eligible: buy ${Math.floor(b.dollarAmount / px)} whole shares at ~$${px.toFixed(2)})` : "";
        return `- buy $${b.dollarAmount.toFixed(2)} of ${b.symbol}${hint}`;
      }).join("\n");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const resp = await (anthropic.beta.messages as any).create({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          system: `Place these market buy orders one at a time for account ${ACCOUNT} using place_equity_order. For each: type=market, dollar_amount=<the $ amount>, time_in_force=gfd, market_hours=regular_hours (a dollar-based/notional order — the broker fills fractional shares). If a dollar_amount order is REJECTED because the stock is not eligible for fractional/dollar-based orders, retry that SAME symbol as a whole-share order instead: type=market, quantity=<the fallback whole-share count shown for it>, time_in_force=gfd (skip it only if the fallback count is 0). Place each order sequentially and wait for confirmation before the next. Do not skip any. Do not analyze — just execute.\n${lines}\nOutput: BUYS_DONE`,
          messages: [{ role: "user", content: "Execute the buys now, one at a time." }],
          mcp_servers: [mcpServer],
          betas: ["mcp-client-2025-04-04"],
        }, { signal: ctrl.signal });
        const txt = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        console.log("BUYS_DONE", { count: buys.length, result: txt.slice(0, 100) });
        return true;
      } catch (e) {
        console.warn("BUYS_FAILED", e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        clearTimeout(timer);
      }
    }
    async function verifyBuys(): Promise<Map<string, VerifiedBuy> | null> {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25_000);
      try {
        const resp = await (anthropic.beta.messages as any).create({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 512,
          system: `Call get_equity_orders for account ${ACCOUNT} filtered to today (${today}). Output exactly one line:
VERIFIED_BUYS:[{"symbol":<TICKER>,"quantity":<QTY>,"avgPrice":<PRICE>,"state":<STATE>}]
Every value must be a quoted JSON string — the <...> above are placeholders, not literals.
Include only BUY orders placed today that are filled or pending (not cancelled/rejected). If none, output VERIFIED_BUYS:[]. Output nothing else.`,
          messages: [{ role: "user", content: "Verify today's buy orders." }],
          mcp_servers: [rhReadServer(accessToken, ["get_equity_orders"])],
          betas: ["mcp-client-2025-04-04"],
        }, { signal: ctrl.signal });
        const txt = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const m = txt.match(/^VERIFIED_BUYS:(.+)$/m);
        // null, NOT an empty Map. "Verified: nothing filled" and "could not verify" are different
        // facts: the first means those orders are genuinely absent from the broker and may be
        // re-placed; the second is unknown state, where re-placing could duplicate a fill that
        // already went through. Collapsing them is what made a parse failure re-place everything.
        if (!m) return null;
        const orders = JSON.parse(m[1]) as VerifiedBuy[];
        // Reject a TEMPLATE ECHO. Unparseable <...> placeholders stop a verbatim echo, but a model
        // that also obeys "every value must be a quoted JSON string" emits {"symbol":"<TICKER>"} —
        // valid JSON, which parses to a map keyed "<TICKER>". Every real symbol then reads as
        // missing, i.e. "nothing of yours filled", and the whole decided list gets re-placed.
        // Treat any placeholder-shaped row as a failure to verify, not as a result.
        const good = orders.filter(o => typeof o?.symbol === "string" && o.symbol.length > 0 && !o.symbol.startsWith("<"));
        // A pure echo leaves nothing behind, so it still degrades to unknown state — but one bad
        // row no longer discards confirmations that ARE real. Recording what filled is always safe.
        if (good.length === 0 && orders.length > 0) return null;
        return new Map(good.map(o => [o.symbol, o]));
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    // ── Re-fit buys to the LIVE balance after the sells (same-day proceeds, never borrow) ────
    // The pre-flight above spent ESTIMATED sale proceeds. Now that the sells have run, read what is
    // actually spendable and fit the buys to that — this is the number that decides. A sell that did
    // not fill, filled lower, or is still pending simply is not in the balance, so its proceeds are
    // not spent. If the re-read FAILS we fall back to the pre-sell spendable cash alone: unknown means
    // spend only what we knew we had (never borrow), at the cost of leaving proceeds idle to the next
    // run. Re-reads when a sell was placed OR proceeds were assumed; with neither, the pre-flight
    // already used the live figure. With NO opening balance every buy is dropped (refitBuysAfterSells).
    if (decision.buys.length > 0) {
      const needsReread = agenticBalance != null && (sellsToExecute.length > 0 || estProceeds > 0);
      const after = needsReread ? await fetchAgenticBuyingPower(anthropic, accessToken).catch(() => null) : null;
      const refit = refitBuysAfterSells(decision.buys, {
        preSellSpendable: agenticBalance ? agenticBalance.spendable : null,
        estProceeds, sellsPlaced: sellsToExecute.length, after,
      });
      if (refit.basis !== "unchanged") {
        console.log("BUY_REFIT_AFTER_SELLS", { basis: refit.basis, budgetNow: after?.spendable ?? agenticBalance?.spendable ?? null, preSell: agenticBalance?.spendable ?? null, estProceeds, notes: refit.notes });
      }
      buySizingAdjustments.push(...refit.notes);
      decision.buys = refit.buys;
    }

    if (decision.buys.length > 0) {
      const ok = await runBuySession(decision.buys, 120_000);
      // Verify regardless of ok; retry only when the session completed cleanly. See the sell path.
      if (!ok) console.warn("BUY_SESSION_ABORTED — verifying anyway (an order may have filled before the abort)");
      const verifiedOrNull = await verifyBuys();
      if (verifiedOrNull === null) {
        console.warn("BUY_VERIFY_FAILED — unknown broker state, no retry");
        buySizingAdjustments.push(...decision.buys.map(b =>
          `${b.symbol} buy UNVERIFIABLE — decided $${b.dollarAmount.toFixed(2)}; the broker order-list check failed, so this run cannot tell whether it filled. No retry attempted (it could duplicate a fill). Reconcile manually.`
        ));
        await sendAlert(
          `⚠️ Could not verify buy orders — ${today}`,
          `The broker order-list check failed after the buy session, so this run cannot tell which of these filled: ${decision.buys.map(b => b.symbol).join(", ")}.\nNo retry was attempted — it could duplicate a fill that already went through. Check the account and reconcile manually.`,
        );
      } else {
        let verified = verifiedOrNull;
        let missing = decision.buys.filter(b => !verified.has(b.symbol));
        let retried = false, reverified = true, retryReached = true;   // see the sell path
        if (missing.length > 0 && ok) {
          retried = true;
          console.warn("BUY_VERIFY_MISSING — retrying", { missing: missing.map(b => b.symbol) });
          const retryPlaced = await runBuySession(missing, 90_000); // retry only the dropped/unconfirmed buys
          const second = await verifyBuys();
          if (second) { verified = second; missing = decision.buys.filter(b => !verified.has(b.symbol)); }
          else { reverified = false; retryReached = retryPlaced; }
        }
        // Record ONLY confirmed buys with real fill data (preserve strategy tag).
        // Any non-S&P 500 ticker (expanded universe) can ONLY belong to the influencer bucket.
        for (const b of decision.buys) {
          const real = verified.get(b.symbol);
          if (!real) continue;
          const strategy: "main" | "influencer" =
            (b.strategy === "influencer" || (influencerCandidateSet.has(b.symbol) && !v1ShortlistSet.has(b.symbol))) ? "influencer" : "main";
          trades.push({ symbol: b.symbol, side: "buy", quantity: real.quantity, avgPrice: real.avgPrice, state: real.state, actor: "agent", strategy, ...refPriceOf(b.symbol) });
        }
        if (missing.length > 0) {
          console.warn("BUY_STILL_MISSING_AFTER_RETRY", { missing: missing.map(b => b.symbol) });
          // Persist the drop on the run itself (2026-08-31: AMAT's decided $200 top-up passed every
          // pre-flight sizing/cap guard with no adjustment note, then silently never confirmed —
          // the only record of it was this sendAlert, a side-channel email the stored run, dashboard,
          // and skeptical reviewer never see). Without this, a genuine execution failure is
          // indistinguishable from a silently-bypassed guardrail.
          buySizingAdjustments.push(...missing.map(b =>
            !reverified
              ? `${b.symbol} buy UNVERIFIABLE — ${retryReached ? "a retry WAS placed" : "a retry was attempted but may not have reached the broker"} and the follow-up check failed. Do NOT assume unbought; reconcile manually.`
              : retried
                ? `${b.symbol} buy DID NOT CONFIRM after retry — decided $${b.dollarAmount.toFixed(2)} but broker never verified a fill; remains unbought, next run re-evaluates`
                : `${b.symbol} buy NOT CONFIRMED (no retry attempted — the place session aborted, so an order may still be in flight). Verify before assuming unbought.`
          ));
          await sendAlert(
            `⚠️ Buy orders not confirmed — ${today}`,
            !reverified
              ? `A retry was ${retryReached ? "placed" : "attempted (it may not have reached the broker)"} for these buys and the follow-up check failed, so their state is unknown: ${missing.map(b => b.symbol).join(", ")}.\nDo not assume they are unbought — reconcile in Robinhood before the next run.`
              : retried
                ? `These decided buys did NOT execute even after a retry: ${missing.map(b => b.symbol).join(", ")}.\nThe broker never verified a fill; the cause is not determined here. Check the Robinhood order history before placing manually; the next run re-evaluates.`
                : `These decided buys were not confirmed and NO retry was attempted (the place session aborted, so an order may still be in flight): ${missing.map(b => b.symbol).join(", ")}.\nVerify in Robinhood before assuming they are unbought.`,
          );
        }
      }
    }

    // Build portfolio snapshot — prefer a live re-fetch from Robinhood so the saved
    // record can never silently drift from the real account (e.g. if a trade was
    // missed by verification, or the account was touched outside this run). Only
    // fall back to reconstructing from the decision delta if the live fetch fails.
    const [liveBalanceAfter, livePositionsAfter] = await Promise.all([
      fetchAgenticBuyingPower(anthropic, accessToken),
      fetchAgenticPositions(anthropic, accessToken),
    ]);

    let positions: PositionSnapshot[];
    let cashAfter: number;
    // Did cashAfter come from the LIVE post-trade balance? Only then is a measured unsettled the
    // complement of it. The reconstruction branch below starts from the PRE-trade balance and adds
    // this run's sell proceeds itself (proceedsInCash), so a measured unsettled must not be added on top.
    let cashFromLiveAfter = false;
    let proceedsInCash = false;   // set when the fallback snapshot already folded this run's sale proceeds into cash

    if (liveBalanceAfter !== null && livePositionsAfter !== null) {
      // Fill in a live MARKET price for any held symbol the priceMap doesn't already carry
      // (influencer name outside the top-12 momentum set, or a failed Yahoo fetch) so the
      // recorded `price` is never silently the position's avgCost — a price==avgCost
      // placeholder injects a phantom day-over-day move into the sleeve-return series.
      const unresolved = await enrichPriceMap(livePositionsAfter.map(p => p.symbol), priceMap);
      if (unresolved.length > 0) console.warn("POSITION_PRICE_UNRESOLVED — snapshot falling back to avgCost", { symbols: unresolved });
      positions = livePositionsAfter.map(p => ({
        symbol: p.symbol,
        quantity: p.quantity,
        avgCost: p.avgCost,
        price: String(priceMap.get(p.symbol) ?? parseFloat(p.avgCost)),
      }));
      cashAfter = liveBalanceAfter.buyingPower;
      cashFromLiveAfter = true;

      // Infer sells that executed on Robinhood but weren't recorded (e.g. sell session
      // timed out after orders were already placed). Compare pre-trade vs post-trade positions.
      if (livePositions !== null) {
        const afterSymbols = new Set(livePositionsAfter.map(p => p.symbol));
        const recordedSells = new Set(trades.filter(t => t.side === "sell").map(t => t.symbol));
        const missingSells = livePositions.filter(p => !afterSymbols.has(p.symbol) && !recordedSells.has(p.symbol));

        if (missingSells.length > 0) {
          // Use current market price as best estimate of the fill price.
          // The cash-flow identity (cashAfter - cashBefore + buyCost) is unreliable
          // here because cashAfter includes T+1 settlement from the previous day's
          // sells, which has nothing to do with today's inferred sell proceeds.
          for (const pos of missingSells) {
            const avgPrice = priceMap.get(pos.symbol) ?? parseFloat(pos.avgCost);
            // Tagged like any other sell — an inferred sell is still a real disposal, and leaving it
            // untagged is one of the ways the sleeve accounting lost track of closed positions.
            trades.push({ symbol: pos.symbol, side: "sell", quantity: pos.quantity, avgPrice: avgPrice.toFixed(2), state: "inferred", strategy: sellStrategyTag(pos.symbol) });  // no actor: a reconstruction does not know who placed it
            console.log("INFERRED_SELL", { symbol: pos.symbol, quantity: pos.quantity, avgPrice: avgPrice.toFixed(2) });
          }
        }
      }

      console.log("POST_TRADE_LIVE_SNAPSHOT_OK", { positions: positions.length, cash: cashAfter });
    } else {
      console.warn("POST_TRADE_LIVE_SNAPSHOT_MISSING — falling back to reconstructed snapshot");
      // Reconstruct by QUANTITY, not by symbol. Dropping every symbol that appears in a sell
      // deletes the remainder of a TRIM — the same damage the merge layer was fixed for on
      // 2026-09-15, except here it corrupts what gets STORED, so no downstream fix can recover it
      // (heldDaysOf reads 0 and the 15-day STALE clock silently resets). Buys are folded into an
      // existing row rather than appended, so a top-up doesn't leave two rows for one symbol and
      // make `find(p => p.symbol === X)` consumers see only part of the holding.
      const qtyDelta = new Map<string, number>();
      const boughtCost = new Map<string, number>(); // Σ(qty × price) over PRICED buys only
      const pricedQty = new Map<string, number>();  // qty backing boughtCost (excludes pending)
      for (const t of trades) {
        const q = parseFloat(t.quantity) || 0;
        qtyDelta.set(t.symbol, (qtyDelta.get(t.symbol) ?? 0) + (t.side === "sell" ? -q : q));
        if (t.side === "buy") {
          // verifyBuys deliberately includes PENDING orders, which carry no fill price. Folding a
          // 0 into the weighted average would drag a real basis toward zero (1 @ $100 + a pending
          // 1 @ unknown => $50), corrupting the very number /api/verify diffs against Robinhood.
          const px = parseFloat(t.avgPrice) || 0;
          if (px > 0) {
            pricedQty.set(t.symbol, (pricedQty.get(t.symbol) ?? 0) + q);
            boughtCost.set(t.symbol, (boughtCost.get(t.symbol) ?? 0) + q * px);
          }
        }
      }
      const startingPositions = portfolioCtx?.positions ?? [];
      const merged: Array<{ symbol: string; quantity: string; avgCost: string }> = [];
      for (const p of startingPositions) {
        const startQty = parseFloat(p.quantity) || 0;
        const remaining = startQty + (qtyDelta.get(p.symbol) ?? 0);
        qtyDelta.delete(p.symbol); // consumed — anything left is a brand-new position
        if (remaining <= 1e-6) continue; // fully exited
        // A top-up moves the cost basis. Keeping the old avgCost while the quantity grows stores a
        // basis that /api/verify then compares against live Robinhood's own avgCost, and that the
        // P&L/ledger code reads — e.g. 1 @ $100 topped up with 1 @ $150 must store 2 @ $125, not $100.
        const startCost = parseFloat(p.avgCost) || 0;
        const priced = pricedQty.get(p.symbol) ?? 0;
        // Only priced buys move the basis; an unpriced (pending) top-up leaves it as-is, which is
        // roughly right and never actively wrong.
        const avgCost = priced > 0 && startQty + priced > 0
          ? ((startQty * startCost + (boughtCost.get(p.symbol) ?? 0)) / (startQty + priced)).toFixed(6)
          : p.avgCost;
        merged.push({ symbol: p.symbol, quantity: remaining.toFixed(6), avgCost });
      }
      for (const [symbol, delta] of qtyDelta) {
        if (delta <= 1e-6) continue; // a sell of something not in startingPositions — nothing to add
        const priced = pricedQty.get(symbol) ?? 0;
        merged.push({ symbol, quantity: delta.toFixed(6), avgCost: priced > 0 ? ((boughtCost.get(symbol) ?? 0) / priced).toFixed(6) : "0" });
      }
      // Same guard as the live path: resolve a real market price for any held symbol missing
      // from the priceMap rather than silently stamping avgCost as the snapshot price.
      const unresolved = await enrichPriceMap(merged.map(p => p.symbol), priceMap);
      if (unresolved.length > 0) console.warn("POSITION_PRICE_UNRESOLVED — reconstructed snapshot falling back to avgCost", { symbols: unresolved });
      positions = merged.map(p => ({
        symbol: p.symbol,
        quantity: p.quantity,
        avgCost: p.avgCost,
        price: String(priceMap.get(p.symbol) ?? parseFloat(p.avgCost)),
      }));
      const startingCash = agenticBalance.buyingPower;
      // `|| 0` on BOTH factors: verifyBuys deliberately includes PENDING orders, which carry no
      // fill price, and a single NaN here propagates through cashAfter to serialize the whole run's
      // portfolioAfter.cash as null.
      // Falling back to 0 here would be worse than a NaN: an unpriced (pending) buy still lands in
      // `merged` and picks up a real market price for equityAfter, so charging $0 for it keeps cash
      // that was actually spent and overstates totalValue by the full notional — which then becomes
      // tomorrow's return baseline. Use the market price, same source equityAfter uses.
      const buyCost = trades.filter(t => t.side === "buy")
        .reduce((s, t) => {
          const px = parseFloat(t.avgPrice) || priceMap.get(t.symbol) || 0;
          return s + (parseFloat(t.quantity) || 0) * px;
        }, 0);
      // Limited margin: this run's sale proceeds are CASH as soon as they fill (they can fund this
      // run's buys), so they belong here, not in the unsettled estimate below. Without them a buy
      // funded by proceeds clamps cash to 0 and the proceeds re-enter as "unsettled", overstating
      // totalValue by the overspend — a phantom deposit in tomorrow's baseline.
      const runSellProceeds = trades.filter(t => t.side === "sell")
        .reduce((s, t) => s + (parseFloat(t.quantity) || 0) * (parseFloat(t.avgPrice) || priceMap.get(t.symbol) || 0), 0);
      cashAfter = Math.max(0, startingCash + (isFinite(runSellProceeds) ? runSellProceeds : 0) - buyCost);
      proceedsInCash = true;
    }

    // Unsettled sell proceeds (T+1): this run's sell proceeds are locked until the
    // next trading day. Computed from the sell trades (deterministic) — NOT Robinhood's
    // unsettled_funds field, which returns 0. Included in totalValue so the account
    // value isn't understated by this amount on sell days (settled cash excludes it and
    // equity already dropped). The daily RETURN is position-based, so this only corrects
    // the displayed value and the impliedTransfer diagnostic — it can't distort returns.
    // Prefer the LIVE unsettled (total cash − settled buying power) from the post-trade
    // balance — it's the ground truth and captures sells that filled today from a prior
    // run (e.g. a queued stop that filled at the open). Fall back to summing this run's
    // sell proceeds only if the live balance is unavailable.
    const sellProceeds = trades
      .filter(t => t.side === "sell")
      // Symmetric with buyCost above: Robinhood's unsettled_funds returns 0, so this IS the live
      // path. A sell stored at avgPrice "0" would understate unsettledAfter and totalValue by the
      // full proceeds, which becomes tomorrow's baseline and reads as a phantom deposit.
      .reduce((s, t) => s + (parseFloat(t.quantity) || 0) * (parseFloat(t.avgPrice) || priceMap.get(t.symbol) || 0), 0);
    // A MEASURED live unsettled — including a measured 0 — is the answer. On limited margin
    // (2026-10-24) sell proceeds are already inside cashAfter and unsettled is genuinely 0; adding
    // sellProceeds on top double-counted them into totalValue, and the next run read the excess
    // back out as a phantom withdrawal. The estimate is for when the live cash was NOT read.
    const unsettledMeasured = cashFromLiveAfter && liveBalanceAfter?.cashKnown === true;
    const unsettledAfter = unsettledMeasured
      ? liveBalanceAfter!.unsettled
      : proceedsInCash ? 0   // fallback already folded this run's proceeds into cash — never add them again
      : (liveBalanceAfter?.unsettled ?? 0) > 0
        ? liveBalanceAfter!.unsettled
        : (isFinite(sellProceeds) && sellProceeds > 0 ? sellProceeds : 0);

    const equityAfter = positions.reduce((s, p) => s + parseFloat(p.quantity) * parseFloat(p.price), 0);
    const portfolioAfter = {
      totalValue: (cashAfter + unsettledAfter + equityAfter).toFixed(2),
      cash: cashAfter.toFixed(2),
      equity: equityAfter.toFixed(2),
      unsettledCash: unsettledAfter.toFixed(2),
      ...(unsettledMeasured ? { unsettledMeasured: true } : {}),
    };
    console.log("SNAPSHOT_BUILT", { cash: cashAfter, unsettled: unsettledAfter, positions: positions.length, trades: trades.length });

    // Holdings-based book β vs SPY of the FINAL (post-trade) positions — put on baseRun so
    // BOTH the initial saveRun and the later updateLatestRun (which each spread baseRun and
    // overwrite index 0 wholesale) persist it. Gives the dashboard's "Swings vs. Market" card
    // a meaningful-day-one number instead of a noisy realized regression. Same β source
    // (marketData.stocks) buildRiskSection uses.
    const bookBeta = computeBookBetaForPositions(
      marketData.stocks,
      positions.map(p => ({ symbol: p.symbol, value: parseFloat(p.quantity) * parseFloat(p.price) })),
    );

    const baseRun = {
      timestamp: runTimestamp,
      date: today,
      summary: textContent + reentryNote,
      market: {
        stocksLoaded: marketData.stocks.length,
        headlinesLoaded: marketData.headlines.length,
      },
      bookBeta,
      // The DECISION, not the calendar — see TradeRun.mainBuysOpen.
      mainBuysOpen: buysOpen,
      ...(buySizingAdjustments.length > 0 ? { buySizingAdjustments } : {}),
      ...(spyPrice != null ? { spyPrice } : {}),
    };

    // Save core run so orders + positions are persisted even if a later step fails.
    // (Personal-account comparison removed: the agentic MCP token is sandboxed to the
    // agentic account — agentic_allowed:false on the individual account — so the personal
    // snapshot could never be read; the fetch just hung ~25s every run.)
    const saved = await saveRun({ ...baseRun, portfolioAfter, positions, trades, personal: null });
    // Not fatal to the trades — they are already placed — but the run IS the ledger, so a failed
    // write means today's fills exist only at the broker. Say so loudly; /api/verify?capture=1 is
    // what recovers it.
    if (!saved) {
      console.error("TRADE_RUN_NOT_PERSISTED", { date: today, trades: trades.length });
      await sendAlert(
        `🚨 Trade run NOT RECORDED — ${today}`,
        `The orders were placed but the run could not be written to the store, so today's fills are `
        + `missing from the ledger. They will surface as "uncaptured orders" in /api/verify; the next `
        + `autopilot run should capture them.`,
      ).catch(() => {});
    }
    console.log("CORE_RUN_SAVED");

    // Signal-attribution ledger: snapshot the signals present on each confirmed BUY, so their
    // forward returns can be measured per signal over time. Fail-safe — never break the trade run.
    try {
      const buyPicks: SignalPick[] = trades
        .filter((t) => t.side === "buy")
        .map((t) => {
          const s = marketData.stocks.find((x) => x.symbol === t.symbol);
          const ratings = marketData.analystRatings[t.symbol];
          const act = ratings?.length ? [...ratings].sort((a, b) => b.date.localeCompare(a.date))[0].action : null;
          const nw = newsSignals.get(t.symbol);
          const beat = beatHistory.get(t.symbol);
          return {
            symbol: t.symbol,
            date: today,
            strategy: t.strategy ?? "main",
            priceAtBuy: parseFloat(t.avgPrice) || s?.price || 0,
            signals: {
              mom12_1: s?.mom12_1 ?? null,
              quality: quality?.scores?.[t.symbol]?.quality ?? null,
              beta: s?.beta ?? null,
              insider: (marketData.insiderBuys[t.symbol]?.length ?? 0) > 0,
              analyst: act === "upgrade" || act === "raise_pt" ? "up" : act === "downgrade" || act === "lower_pt" ? "down" : null,
              news: nw ? (nw.direction === "+" ? "up" : nw.direction === "-" ? "down" : null) : null,
              earnBeatRate: beat && beat.total > 0 ? beat.beats / beat.total : null,
              influencerNet: influencerNet[t.symbol] ?? null,
            },
          };
        });
      const rec = await recordSignalPicks(buyPicks);
      console.log("SIGNAL_LEDGER", { buys: buyPicks.length, recorded: rec.recorded, skipped: rec.skipped ?? false });
    } catch (e) {
      console.warn("SIGNAL_LEDGER_SKIP", e);
    }

    // ── Mean-reversion SHADOW capture (Phase 1: ZERO capital) ──────────────────────────────────────
    // Log what an oversold-quality "buy the dip" sleeve WOULD pick today, so we can later MEASURE
    // whether it is uncorrelated with the momentum book (the diversification thesis) BEFORE committing
    // any capital. Reuses this run's already-fetched marketData / quality / news / earnings — no extra
    // I/O. FAIL-SAFE: pure observability, can never affect the trade.
    try {
      if (quality) {
        const mrEligible = new Set(Object.entries(quality.scores).filter(([, v]) => v.eligible).map(([s]) => s));
        const qualityOf = (sym: string) => quality.scores[sym]?.quality ?? 0;
        const isBroken = (sym: string) => {
          if (newsSignals.get(sym)?.direction === "-") return true;                    // bearish material news
          if ((marketData.analystRatings[sym] ?? []).some(r => r.action === "downgrade" || r.action === "lower_pt")) return true; // analyst downgrade/PT-cut
          const ed = earningsDatesMap[sym];
          if (ed) { const d = (new Date(ed).getTime() - new Date(today).getTime()) / 86_400_000; if (d >= 0 && d <= 3) return true; } // imminent earnings
          return false;
        };
        const mrCands = screenMeanReversionCandidates(marketData.stocks, mrEligible, qualityOf, isBroken);
        const mrRec = await recordMeanRevShadow(mrCands, today);
        console.log("MEANREV_SHADOW", { candidates: mrCands.length, symbols: mrCands.map(c => c.symbol), logged: mrRec.logged, skipped: mrRec.skipped ?? false });
      }
    } catch (e) {
      console.warn("MEANREV_SHADOW_SKIP", e);
    }

    // CLAUDE CONVICTION PICKS — paper sleeve, zero capital (lib/conviction-shadow). Once per week,
    // on the first run of a buy window; idempotent per ISO week. Has no tools and no Robinhood
    // token, and nothing reads its output back into a decision. Scheduled with after(): it runs once
    // the response is sent, so its model call (up to ~60s) can never delay orders or the stored
    // return. after() still counts against maxDuration, so on a run already near its limit the pick
    // may be cut off — that loses only this attempt (the per-week "pending" key expires within
    // minutes, so the next run retries), never the trade run's own records.
    if (buysOpen) {
      const csContext = formatMarketContext(marketData.sectors, marketData.spyContext?.regime ?? null);
      const csHeadlines = marketData.headlines;
      after(async () => {
        try {
          const cs = await runConvictionShadow(createAnthropic("conviction-shadow"), today, csContext, csHeadlines);
          console.log("CONVICTION_SHADOW", cs);
        } catch (e) {
          console.warn("CONVICTION_SHADOW_SKIP", e instanceof Error ? e.message : String(e));
        }
      });
    }

    // FEATURE CAPTURE (Phase 0, docs/experiment-nori-tail-risk.md). Writes down the per-name
    // feature vector this run already computed and would otherwise discard. Zero capital, zero new
    // I/O, no model. A SIBLING of the meanrev shadow, deliberately not nested inside it: a meanrev
    // throw would otherwise skip the capture for that day, and this asset cannot be backfilled.
    try {
      const peOf = (sym: string) => {
        const v = valuationsForCapture?.get(sym);
        return { peTTM: v?.peTTM ?? null, peFY: v?.peFY ?? null };
      };
      const daysToEarningsOf = (sym: string) => {
        const ed = earningsDatesMap[sym];
        if (!ed) return null;
        const d = Math.round((new Date(ed).getTime() - new Date(today).getTime()) / 86_400_000);
        return Number.isFinite(d) ? d : null;
      };
      const rows = buildFeatureRows(
        marketData.stocks,
        (sym) => quality?.scores[sym]?.quality ?? null,
        peOf,
        daysToEarningsOf,
      );
      const cap = await recordFeatureCapture(rows, today, {
        capturedAt: new Date().toISOString(),
        spyPrice: spyPrice ?? null,
      });
      console.log("FEATURE_CAPTURE", { rows: cap.written, bytes: cap.bytes, verified: cap.verified, skipped: cap.skipped ?? false });
    } catch (e) {
      console.warn("FEATURE_CAPTURE_SKIP", e instanceof Error ? e.message : String(e));
    }

    // ── Give-back stop SHADOW capture (Phase 1: ZERO capital) ──────────────────────────────────────
    // The −5% intraday stop misses SLOW BLEEDS (APA/LLY/AMAT bled 4–8% over 5d, none fired, 2026-08-27).
    // Log which MAIN holdings WOULD trip a give-back stop (down ≥5% over 5d) + their price, so we can
    // later measure the forward outcome: did shadow-cut names keep falling (a stop helps) or bounce (it
    // whipsaws)? MAIN book only (the sleeve has its own stop). FAIL-SAFE observability, cannot trade.
    try {
      const stockBySym = new Map(marketData.stocks.map(s => [s.symbol, s]));
      const gbHoldings = (portfolioCtx?.positions ?? [])
        .filter(p => !influencerHeld.has(p.symbol) && stockBySym.has(p.symbol)) // MAIN, priced in the S&P universe
        .map(p => {
          const s = stockBySym.get(p.symbol)!;
          const px = priceMap.get(p.symbol) ?? s.price;
          const avg = parseFloat(p.avgCost) || 0;
          return { symbol: p.symbol, price: px, change5d: s.change5d, distFromHigh: s.distFrom52wHigh, retFromCostPct: avg > 0 ? (px - avg) / avg * 100 : null };
        });
      const gbTrig = screenGivebackStops(gbHoldings);
      const gbRec = await recordGivebackShadow(gbTrig, today);
      console.log("GIVEBACK_SHADOW", { triggered: gbTrig.length, symbols: gbTrig.map(h => `${h.symbol}(${h.change5d.toFixed(1)}%)`), logged: gbRec.logged, skipped: gbRec.skipped ?? false });
    } catch (e) {
      console.warn("GIVEBACK_SHADOW_SKIP", e);
    }

    // EARNINGS-SKIP SHADOW (lib/earnings-skip): log the names the imminent-earnings rule kept off the
    // shortlist, with today's price, so /api/earnings-skip-shadow can score whether skipping helped.
    // Only on days main-book buys were OPEN and not quality-blocked — otherwise the rule cost nothing.
    // Since 2026-10-28 serial beaters are NOT skipped; they are logged as `kept` on the same day so the
    // exception itself is measured (kept vs skipped), instead of vanishing from the shadow.
    if (buysOpen && !mainBuysBlocked && (shortlistEarn.skipped.length || shortlistEarn.serialImminent.size)) {
      try {
        // Records come from the shortlist's own lookup (the one that decided skip vs keep); only the
        // names it could not fetch are asked again. Fail-safe: no records → logged untagged.
        const missing = shortlistEarn.skipped.map(k => k.symbol).filter(s => !shortlistEarn.beats.has(s));
        const esBeat = new Map<string, EarningsBeatRecord>(shortlistEarn.beats);
        if (missing.length) for (const [k, v] of await fetchEarningsBeatHistory(missing).catch(() => new Map<string, EarningsBeatRecord>())) esBeat.set(k, v);
        const priceOfStock = (sym: string) => marketData.stocks.find(x => x.symbol === sym)?.price ?? 0;
        const kept = [...shortlistEarn.serialImminent].map(([symbol, beat]) => ({ symbol, earningsDate: earningsDatesMap[symbol] ?? "", price: priceOfStock(symbol), beat }))
          .filter(k => k.price > 0);
        const esRec = await recordEarningsSkipShadow(tagBeatRecords(shortlistEarn.skipped, esBeat), today, kept);
        console.log("EARNINGS_SKIP_SHADOW", { logged: esRec.logged, skipped: esRec.skipped ?? false });
      } catch (e) {
        console.warn("EARNINGS_SKIP_SHADOW_SKIP", e);
      }
    }

    // Compute transfer-adjusted daily return.
    // Gather ALL of today's trades (from any earlier same-day runs + this run) so that
    // when multiple cron firings happen on one day, portfolio rotations don't look like transfers.
    const earlierTodayRuns = (await getRuns(20)).filter(
      (r) => r.date === today && r.timestamp < runTimestamp
    );
    // Collected during execution, written once after the orders settle — the ledger must never sit
    // between a decision and an order.
    await recordExits(exitsToLog).catch(() => 0);

    const allTradesToday: TradeSnapshot[] = [
      ...earlierTodayRuns.flatMap((r) => r.trades ?? []),
      ...trades,
    ];

    // DOES THE BOOK ADD UP BEFORE WE PUBLISH A NUMBER FROM IT? The owner trades this account by
    // hand, and those fills are not in the store until the 8am autopilot captures them from the
    // broker — so at 07:30 the previous day's snapshot can disagree with today's by whatever the
    // owner did in between. computeDailyReturn cannot tell: it just divides, and on 2026-10-08 it
    // published +12.63% for the account and +23.93% for the main book, with a -$316 implied
    // transfer, because an unrecorded MU buy made the agent's own MU sale look like proceeds out of
    // nowhere. Both sat on the dashboard until capture ran half an hour later. Neither tripped the
    // |return| > 30% alarm.
    //
    // Same identity patchTrades uses. WITHHOLD rather than publish — a null for thirty minutes is a
    // visible gap that capture then fills, while a wrong number is indistinguishable from a real
    // day. Deliberately NOT locked: capture has not run yet, so the day is expected to be repaired,
    // and locking would be the one thing that stops that.
    const unreconciled = portfolioAfter && previousDayRun?.portfolioAfter
      ? (() => {
          const plan = buildInferredSells(previousDayRun, { positions, trades: allTradesToday });
          return plan.sells.length > 0 || plan.unreconstructable.length > 0
            ? [...plan.sells.map(t => `${t.symbol} -${t.quantity}`),
               ...plan.unreconstructable.map(u => `${u.symbol} (${u.reason})`)]
            : null;
        })()
      : null;
    if (unreconciled) {
      console.warn("RETURN_WITHHELD_BOOK_UNRECONCILED", { date: today, unreconciled });
      buySizingAdjustments.push(
        `Return WITHHELD — holdings disagree with the trade records (${unreconciled.join(", ")}). `
        + `Almost always the owner's own manual fills, which /api/verify?capture=1 records from the `
        + `broker in the 8am run; the day's return is computed then rather than published now from a `
        + `book that does not add up.`);
    }

    const agenticResult = !unreconciled && portfolioAfter && previousDayRun?.portfolioAfter
      ? computeDailyReturn(
          parseFloat(portfolioAfter.totalValue),
          parseFloat(previousDayRun.portfolioAfter.totalValue),
          positions,
          previousDayRun.positions,
          allTradesToday
        )
      : null;

    // A null return WITH trades on the books means computeDailyReturn found a trade it could not
    // price from either day's snapshot. That is a PERMANENT hole: /api/debug?patchDate recomputes
    // from the same stored trades and never re-derives avgPrice, so it can never repair it, and the
    // |return| > 30% alarm only fires on a non-null return. Meanwhile the dashboard keeps
    // compounding SPY across the gap, biasing the headline AI-vs-SPY figure by a full day's move.
    // Make it loud at the moment it happens, while the prices are still recoverable.
    // The SAME predicate computeDailyReturn uses, so the alert names the trades that actually
    // blocked it — a looser filter also lists buys and partial sells it priced successfully.
    //
    // GATED ON !unreconciled, and that gate is the whole correctness of this block. `agenticResult`
    // is null for TWO unrelated reasons: computeDailyReturn could not compute one, or the code
    // above DELIBERATELY WITHHELD it because the book does not add up. Both alerts below describe
    // the first and prescribe a manual repair ("fix the prior run's stored total value", "patchDate
    // cannot repair this"), which is actively wrong advice for the second — withholding is
    // self-healing, the 8am capture records the owner's fills and the return is computed then, and
    // the withholding note already says exactly that two lines up.
    //
    // 2026-10-15 is the worked case and it emailed the owner: the agent sold 1.190290 MRVL against
    // a stored baseline of 1.111172, because the owner's 10-14 fills were not yet captured. The run
    // carried BOTH "Return WITHHELD ... computed [at 8am] rather than published now" AND "DAILY
    // RETURN NOT COMPUTED — an unknown condition ... a permanent gap unless the prior run's total
    // value is corrected." Nothing was wrong with the prior run's total value.
    //
    // THE CLASS, fourth instance in four days (autopilot banner, uncaptured-after-capture, capture
    // reconciles, this): a nullable value with SEVERAL possible causes, reported by a branch that
    // assumes one of them. The fix is always the same — establish the cause before describing it,
    // and never let one branch narrate a state another branch owns.
    const unpricedTrades = findUnpriceableTrades(positions, allTradesToday)
      .map(t => `${t.side} ${t.symbol} x${t.quantity}`);
    if (unreconciled) {
      // Already explained by the withholding note, and resolved by the 8am capture. Logged so the
      // path is visible in traces, never emailed.
      console.log("RETURN_NULL_BY_WITHHOLDING — not an alert", { date: today, unreconciled });
    } else if (agenticResult === null && unpricedTrades.length > 0 && portfolioAfter && previousDayRun?.portfolioAfter) {
      buySizingAdjustments.push(
        `DAILY RETURN NOT COMPUTED — ${unpricedTrades.join(", ")} has no usable price in either day's snapshot; today's return is a permanent gap unless the fill price is supplied.`);
      await sendAlert(
        "Daily return could not be computed — permanent track-record gap",
        `computeDailyReturn returned null with ${allTradesToday.length} trade(s) recorded. Unpriced: ${unpricedTrades.join(", ")}. patchDate CANNOT repair this (it recomputes from the same trades), so the fill price must be corrected in the stored run.`,
      ).catch(() => {});
    } else if (agenticResult === null && allTradesToday.length > 0 && portfolioAfter && previousDayRun?.portfolioAfter) {
      // The other null path: computeDailyReturn bails when yesterdayValue <= 0. Reachable — a
      // drop-check that liquidated everything with a failed balance fetch stores totalValue "0.00".
      // Gating the price alert on unpriced trades removed this case's ONLY signal, leaving the same
      // silent permanent gap under a different cause.
      const why = !(parseFloat(previousDayRun.portfolioAfter.totalValue) > 0)
        ? `the previous run's portfolioAfter.totalValue is ${previousDayRun.portfolioAfter.totalValue}`
        : "an unknown condition";
      buySizingAdjustments.push(
        `DAILY RETURN NOT COMPUTED — ${why}, so there is no baseline to measure today against. Today's return is a permanent gap unless the prior run's total value is corrected.`);
      await sendAlert(
        "Daily return could not be computed — no usable baseline",
        `computeDailyReturn returned null with ${allTradesToday.length} trade(s) recorded, and no trade was unpriceable — ${why}. Fix the prior run's stored total value; patchDate cannot derive it.`,
      ).catch(() => {});
    }

    // Derive influencer sub-portfolio: positions that had a buy trade tagged "influencer"
    const influencerBoughtSymbols = new Set(
      trades.filter(t => t.side === "buy" && t.strategy === "influencer").map(t => t.symbol)
    );
    // Also carry forward influencer positions from previous run that weren't sold today
    const prevInfluencerSymbols = new Set(
      (sleevePositions ?? []).map(p => p.symbol)
    );
    const soldSymbolsSet = new Set(trades.filter(t => t.side === "sell").map(t => t.symbol));
    const influencerSymbols = new Set([
      ...influencerBoughtSymbols,
      ...[...prevInfluencerSymbols].filter(s => !soldSymbolsSet.has(s)),
    ]);
    const influencerPositions = positions.filter(p => influencerSymbols.has(p.symbol));

    // Influencer + main sleeve daily returns — one shared definition (computeSleeveReturns)
    // so the sell of a position leaving the sleeve is reconciled in the right book instead of
    // booking as a phantom loss. Stored at trade time in the clean context; the same helper
    // backfills history via /api/debug?recomputeSleeves.
    const prevInfluencerPositions = previousDayRun?.influencerPositions ?? [];
    // Use allTradesToday (incl. earlier same-day runs — e.g. a drop-check that stopped out an
    // influencer name), NOT just this run's trades: else that sell's PROCEEDS aren't credited and the
    // name's value books as a phantom loss (PYPL stopped −11% by the 7am drop-check → sleeve read
    // −51.25% instead of −6.29% on 2026-08-28). The agentic return above already uses allTradesToday.
    const rawSleeves = computeSleeveReturns(
      positions,
      allTradesToday,
      influencerPositions,
      prevInfluencerPositions,
      previousDayRun?.positions ?? [],
    );
    // Clamp an extreme single-day sleeve move at the LIVE write too (not just the recompute), so a
    // residual artifact from any source is nulled here rather than stored raw + shown on the dashboard
    // until a manual recompute. Matches backfillSleeveReturns' sanity clear.
    // Inherit the account-level verdict: if computeDailyReturn withheld the day, the sleeves are
    // withheld too. See sleeveReturnsForStorage — on 2026-10-16 the account return was correctly
    // null while main published +39.4% off the owner's uncaptured manual buys.
    const { influencerDailyReturn, mainDailyReturn } = sleeveReturnsForStorage(agenticResult, rawSleeves);

    // Patch the run already saved at index 0 with return metrics.
    const finalRun = {
      ...baseRun,
      // Re-attached HERE, not inherited from baseRun. baseRun snapshotted the array ~170 lines
      // earlier via a conditional spread, so any note pushed afterwards — including the
      // "DAILY RETURN NOT COMPUTED" alert above — was silently dropped whenever no OTHER sizing
      // adjustment had fired, which is the routine case.
      ...(buySizingAdjustments.length > 0 ? { buySizingAdjustments } : {}),
      portfolioAfter,
      positions,
      trades,
      personal: null,
      influencerPositions,
      agenticDailyReturn: agenticResult?.dailyReturn ?? null,
      agenticImpliedTransfer: agenticResult?.impliedTransfer ?? null,
      influencerDailyReturn,
      mainDailyReturn,
    };
    await updateLatestRun(finalRun);

    console.log("TRADE_RUN_COMPLETE", { date: today, summary: textContent.slice(0, 300) });
    // Online observability: log the completed run to Braintrust. Fail-safe — runs AFTER the trade is
    // saved + executed; the helper can't throw, and the .catch() decouples tracing from the trade
    // response entirely (a logging problem must never affect the trade's success/500 path).
    await logTradeRun({ run: finalRun, decision: decidedRaw, buyingPower: agenticBalance ? String(agenticBalance.buyingPower) : null }).catch(() => {});
    return Response.json({ success: true, date: today, summary: textContent });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("TRADE_RUN_ERROR", message);
    await sendAlert(
      `🚨 Robinhood Agent failed — ${new Date().toISOString().split("T")[0]}`,
      `The daily trade run failed with the following error:\n\n${message}\n\nCheck Vercel logs for details:\nhttps://vercel.com/ali-daftarians-projects/robinhood-agent/logs`
    );
    return Response.json({ error: message }, { status: 500 });
  }
}
