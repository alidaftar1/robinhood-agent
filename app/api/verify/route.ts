import { spendableFromPortfolio, rhReadServer, type RH_READ_TOOLS } from "@/lib/robinhood-balance";
import { verifyStatus } from "@/lib/verify-status";
import { requireCronAuth } from "@/lib/auth";
import { recordSell } from "@/lib/stopouts";
import Anthropic from "@anthropic-ai/sdk";
import { createAnthropic } from "@/lib/anthropic";
import { getValidAccessToken } from "@/lib/robinhood-auth";
import { captureSourceLabel, getRuns, mergeRunsByDate, planCapture, findUncapturedOrders, likelyOwnerBuys, type LiveOrder, updateRunByDate, computeDailyReturn, computeSleeveReturns, sleeveReturnsForStorage } from "@/lib/run-store";

export const maxDuration = 90;

const ACCOUNT = process.env.AGENTIC_ACCOUNT_ID ?? "";

function todayPT(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
}

async function haiku(
  anthropic: Anthropic,
  accessToken: string,
  system: string,
  user: string,
  maxTokens: number,
  timeoutMs: number,
  tools: ReadonlyArray<(typeof RH_READ_TOOLS)[number]>,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await (anthropic.beta.messages as any).create(
      {
        model: "claude-haiku-4-5-20251001",
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: user }],
        mcp_servers: [rhReadServer(accessToken, tools)],
        betas: ["mcp-client-2025-04-04"],
      },
      { signal: controller.signal }
    );
    clearTimeout(timer);
    return res.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(request: Request) {
  const unauth = requireCronAuth(request);
  if (unauth) return unauth;

  const today = todayPT();

  let accessToken: string;
  try {
    accessToken = await getValidAccessToken();
  } catch {
    return Response.json({ error: "Failed to get Robinhood access token" }, { status: 503 });
  }

  const anthropic = createAnthropic("verify");

  // Three read-only Haiku+MCP calls in parallel
  const [balanceText, positionsText, ordersText] = await Promise.all([
    haiku(
      anthropic, accessToken,
      `Call get_portfolio for account ${ACCOUNT}. Output exactly one line:
LIVE_BALANCE:{"buyingPower":"XX.XX","totalValue":"XX.XX","cash":"XX.XX"}
Use buying_power.buying_power for buyingPower, total_value for totalValue, and the top-level cash field for cash (total cash incl. unsettled). Output nothing else.`,
      `Fetch live balance for account ${ACCOUNT}.`,
      256, 25_000, ["get_portfolio"],
    ),
    haiku(
      anthropic, accessToken,
      `Call get_equity_positions for account ${ACCOUNT}. Output exactly one line:
LIVE_POSITIONS:[{"symbol":"XX","quantity":"X.XX","avgCost":"XX.XX"}]
Use instrument_symbol, quantity, average_buy_price. If none, output LIVE_POSITIONS:[]. Output nothing else.`,
      `Fetch live positions for account ${ACCOUNT}.`,
      1024, 30_000, ["get_equity_positions"],
    ),
    haiku(
      anthropic, accessToken,
      // created_at_gte: unfiltered, the tool returns up to 500 orders (~67k input tokens, measured
      // 2026-12-01) for a check that reads the 20 newest. 31 days covers the capture window (from the
      // previous stored run) unless the agent was down for over a month — then capture cannot
      // explain the gap and the day stays withheld, which is the safe side.
      `Call get_equity_orders for account ${ACCOUNT} with created_at_gte=${new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 10)} to get the most recent orders. Output exactly one line:
LIVE_ORDERS:[{"symbol":"XX","side":"buy|sell","quantity":"X.XX","avgPrice":"XX.XX","state":"filled|cancelled|pending","createdAt":"YYYY-MM-DD","createdAtTs":"<created_at exactly as returned>","placedBy":"<placed_agent exactly as returned>"}]
Include only the 20 most recent orders. Use instrument_symbol, side, quantity, average_price, state fields. For createdAt, use the date portion of created_at (first 10 chars). For createdAtTs, copy the full created_at value unchanged. For placedBy, copy placed_agent unchanged (empty string if absent). Output nothing else.`,
      `Fetch recent orders for account ${ACCOUNT}.`,
      // 2048, not 1024: with createdAtTs, 20 orders run ~1,100-1,300 tokens. A truncated line fails
      // JSON.parse → liveOrders null → NO uncaptured-order checks and NO capture, silently.
      // 3072 since placedBy (2026-11-17): ~10 more tokens per order on a line measured at ~1,100-1,300.
      3072, 30_000, ["get_equity_orders"],
    ),
  ]);

  // Parse MCP responses
  const liveBalance = (() => {
    const m = balanceText?.match(/^LIVE_BALANCE:(.+)$/m);
    if (!m) return null;
    try { return JSON.parse(m[1]) as { buyingPower: string; totalValue: string; cash?: string }; } catch { return null; }
  })();

  const livePositions = (() => {
    const m = positionsText?.match(/^LIVE_POSITIONS:(.+)$/m);
    if (!m) return null;
    try { return JSON.parse(m[1]) as Array<{ symbol: string; quantity: string; avgCost: string }>; } catch { return null; }
  })();

  const liveOrders = (() => {
    const m = ordersText?.match(/^LIVE_ORDERS:(.+)$/m);
    if (!m) return null;
    try { return JSON.parse(m[1]) as LiveOrder[]; } catch { return null; }
  })();

  // Fetch stored run data. Reconcile orders/positions against the MERGED run (unions all
  // of today's trades + reconciled positions) so a thin intraday stop-loss run doesn't make
  // the morning rebalance's fills look "uncaptured". Compare cash/unsettled against the
  // latest run by timestamp — the current snapshot the dashboard shows for Cash Clearing.
  // 10, not 5: mergeRunsByDate can only reconcile a date against the PREVIOUS date's snapshot, and
  // on a busy day all 5 most-recent runs can be from today — making today the oldest date in the
  // window, leaving no baseline and no reconciliation.
  const runs = await getRuns(10);
  const merged = mergeRunsByDate(runs);
  const storedRun = merged.find(r => r.date === today) ?? merged[0] ?? null;
  const cashRun = [...runs].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).find(r => r.portfolioAfter) ?? storedRun;

  // ─── Compare live vs stored ───────────────────────────────────────────────────

  const discrepancies: string[] = [];

  // Cash discrepancy
  let cashDiff: number | null = null;
  if (liveBalance && cashRun?.portfolioAfter) {
    // Same normalisation the snapshot writer uses (lib/robinhood-balance): min(buying_power, cash),
    // so margin capacity in buying_power can never read as a cash mismatch.
    const liveCash = spendableFromPortfolio(liveBalance)?.buyingPower ?? parseFloat(liveBalance.buyingPower);
    const storedCash = parseFloat(cashRun.portfolioAfter.cash);
    cashDiff = liveCash - storedCash;
    if (Math.abs(cashDiff) > 10) {
      discrepancies.push(`Cash mismatch: live $${liveCash.toFixed(2)} vs stored $${storedCash.toFixed(2)} (diff $${cashDiff.toFixed(2)})`);
    }
  }

  // Total value diff — informational only (stored is a 10:30am snapshot; live price is current market)
  let valueDiff: number | null = null;
  if (liveBalance && cashRun?.portfolioAfter) {
    const liveValue = parseFloat(liveBalance.totalValue);
    const storedValue = parseFloat(cashRun.portfolioAfter.totalValue);
    valueDiff = liveValue - storedValue;
    // Not flagged as a discrepancy — market price drift since snapshot is expected
  }

  // Unsettled-cash reconciliation — what the dashboard's "T+1 settling" / unsettled
  // figure shows vs the live Robinhood truth. Robinhood has no clean unsettled_funds
  // field, so unsettled = total cash − settled buying power is the only correct source.
  // This is the class reconciliation on settled cash alone misses (the dashboard once
  // showed $354 unsettled when live was $505).
  let unsettledDiff: number | null = null;
  if (liveBalance?.cash != null && cashRun?.portfolioAfter) {
    const liveCash = parseFloat(liveBalance.cash);
    const liveBP = parseFloat(liveBalance.buyingPower);
    const liveUnsettled = isFinite(liveCash) && liveCash > liveBP ? liveCash - liveBP : 0;
    const storedUnsettled = parseFloat(cashRun.portfolioAfter.unsettledCash ?? "0");
    unsettledDiff = liveUnsettled - storedUnsettled;
    if (Math.abs(unsettledDiff) > 10) {
      discrepancies.push(
        `Unsettled cash mismatch: live $${liveUnsettled.toFixed(2)} (cash $${liveCash.toFixed(2)} − buying power $${liveBP.toFixed(2)}) vs dashboard $${storedUnsettled.toFixed(2)} (diff $${unsettledDiff.toFixed(2)}). Likely a queued order that filled, or a stale/derived figure on the dashboard.`,
      );
    }
  }

  // Total-value composition — the dashboard composes totalValue = settled cash +
  // unsettled + equity. If the parts don't sum to the stored total, the displayed
  // account value is STRUCTURALLY wrong (distinct from intraday price drift, which the
  // live valueDiff above absorbs). Catches the understated-total bug.
  let compositionGap: number | null = null;
  if (cashRun?.portfolioAfter) {
    const pa = cashRun.portfolioAfter;
    const sCash = parseFloat(pa.cash ?? "0");
    const sUnsettled = parseFloat(pa.unsettledCash ?? "0");
    const sEquity = parseFloat(pa.equity ?? "0");
    const sTotal = parseFloat(pa.totalValue ?? "0");
    if ([sCash, sUnsettled, sEquity, sTotal].every(isFinite)) {
      compositionGap = sTotal - (sCash + sUnsettled + sEquity);
      if (Math.abs(compositionGap) > 5) {
        discrepancies.push(
          `Dashboard total value doesn't add up: totalValue $${sTotal.toFixed(2)} ≠ settled $${sCash.toFixed(2)} + unsettled $${sUnsettled.toFixed(2)} + equity $${sEquity.toFixed(2)} (gap $${compositionGap.toFixed(2)}).`,
        );
      }
    }
  }

  // Position discrepancies
  const positionIssues: Array<{ type: string; symbol: string; liveQty?: string; storedQty?: string }> = [];
  if (livePositions && storedRun) {
    const liveMap = new Map(livePositions.map(p => [p.symbol, p.quantity]));
    const storedMap = new Map(storedRun.positions.map(p => [p.symbol, p.quantity]));
    const storedTrades = storedRun.trades ?? [];
    const recordedSells = new Set(storedTrades.filter(t => t.side === "sell").map(t => t.symbol));

    // In stored but not in live
    for (const [sym, qty] of storedMap) {
      if (!liveMap.has(sym)) {
        if (!recordedSells.has(sym)) {
          positionIssues.push({ type: "missing_from_live_no_sell_record", symbol: sym, storedQty: qty });
          discrepancies.push(`${sym}: in stored positions (qty ${qty}) but not in Robinhood — no sell record. Possible unrecorded sell.`);
        }
        // If there IS a sell record, it's expected to be gone — no issue
      }
    }

    // In live but not in stored
    for (const [sym, qty] of liveMap) {
      if (!storedMap.has(sym)) {
        const recordedBuys = storedTrades.filter(t => t.side === "buy" && t.symbol === sym);
        if (recordedBuys.length === 0) {
          positionIssues.push({ type: "in_live_not_stored_no_buy_record", symbol: sym, liveQty: qty });
          discrepancies.push(`${sym}: live position (qty ${qty}) not in stored run — no buy record. Possible unrecorded buy.`);
        }
        // If buy was recorded, just wasn't in positions yet — no issue
      }
    }

    // Quantity mismatch
    for (const [sym, storedQty] of storedMap) {
      const liveQty = liveMap.get(sym);
      if (liveQty !== undefined) {
        const diff = Math.abs(parseFloat(liveQty) - parseFloat(storedQty));
        if (diff > 0.01) {
          positionIssues.push({ type: "quantity_mismatch", symbol: sym, liveQty, storedQty });
          discrepancies.push(`${sym}: quantity mismatch — live ${liveQty} vs stored ${storedQty}`);
        }
      }
    }
  }

  // Order reconciliation: filled orders from today that aren't in stored trades.
  // ASKED AGAIN after ?capture=1 writes (see below) — this list is only final if nothing is
  // captured in this same request.
  const uncapturedLine = (o: LiveOrder) =>
    `Uncaptured order: ${o.side} ${o.symbol} ×${o.quantity} @$${o.avgPrice} (${o.state})`;
  let uncapturedOrders: LiveOrder[] = storedRun
    ? findUncapturedOrders(liveOrders, storedRun.trades ?? [], today)
    : [];
  for (const order of uncapturedOrders) discrepancies.push(uncapturedLine(order));

  // ── ?capture=1 — record the owner's own trades ─────────────────────────────
  // Read-only by DEFAULT. This endpoint is an audit, and an audit that writes on every call cannot
  // be trusted to tell you what it found; the flag makes the write explicit at the call site.
  //
  // Everything above merely REPORTS fills that exist at the broker and not in the run. The owner
  // trades manually in this account, so those reports recur daily, and until now nothing acted on
  // them: patchTrades estimated the sells at the previous snapshot's mark and REFUSED on the buys,
  // withholding the whole day's return. Here the real fills become real records.
  let capture: Record<string, unknown> | null = null;
  const wantCapture = new URL(request.url).searchParams.get("capture") === "1";
  if (wantCapture && storedRun && liveOrders) {
    const prevRun = merged.find(r => r.date < storedRun.date);
    if (!prevRun) {
      capture = { ok: false, reason: "no previous run to use as a baseline" };
    } else {
      const plan = planCapture(prevRun, storedRun, liveOrders, { from: prevRun.date, to: storedRun.date });
      if (plan.record.length === 0) {
        // SCOPE, stated because the bare flag misleads. `reconciles` asks only whether the STORED
        // records are internally consistent — planCapture compares prevRun to storedRun, both
        // snapshots. Live positions never enter that identity. So on a day the owner trades AFTER
        // the 07:30 snapshot, this reports true while `discrepancies` above simultaneously reports
        // live != stored, and a reader sees the response claim both. 2026-10-14: the owner bought
        // 0.69 and sold 0.28 MRVL intraday; capture said "reconciles: true, recorded: 0" next to
        // "MRVL: quantity mismatch - live 1.523460 vs stored 1.111172".
        //
        // The one-day lag itself is accepted design (the fills are captured tomorrow, when today's
        // run becomes the baseline and carries the new quantity). What was NOT acceptable is a
        // field that reads as "the book matches the broker" when it means something narrower.
        // Semantics deliberately UNCHANGED — the withholding lock depends on this exact meaning,
        // and tightening it to include live drift would strand a day's return every time the owner
        // trades after the snapshot. Only the claim is bounded.
        const liveVsStored = discrepancies.filter(d => !d.startsWith("Uncaptured order:")).length;
        capture = {
          ok: true, recorded: 0, reconciles: plan.reconciles,
          scope: "stored-records-only",
          liveVsStoredDiscrepancies: liveVsStored,
          note: liveVsStored > 0 || uncapturedOrders.length > 0
            ? `no live order matched an unexplained change in the STORED records. This does NOT mean the book matches the broker: ${uncapturedOrders.length} uncaptured order(s) and ${liveVsStored} live-vs-stored difference(s) are listed in discrepancies. Fills made after today's snapshot are captured on the NEXT run, when today's run becomes the baseline.`
            : "no live order matched an unexplained position change",
        };
      } else {
        const trades = [...(storedRun.trades ?? []).filter(t => !plan.supersede.includes(t)), ...plan.record];
        const agentic = storedRun.portfolioAfter && prevRun.portfolioAfter
          ? computeDailyReturn(
              parseFloat(storedRun.portfolioAfter.totalValue), parseFloat(prevRun.portfolioAfter.totalValue),
              storedRun.positions, prevRun.positions, trades)
          : null;
        const rawSleeves = computeSleeveReturns(
          storedRun.positions ?? [], trades,
          storedRun.influencerPositions ?? [], prevRun.influencerPositions ?? [], prevRun.positions ?? []);
        // THE LOCK CLEARS ONLY IF THE BOOK NOW ADDS UP. patchTrades withholds and locks a day whose
        // inventory disagrees with its records; that lock exists to stop patchDate recomputing from
        // a book known to be wrong. Capture supplies the very records that were missing, so once
        // `reconciles` is true the reason for the lock is gone and holding it would strand the day
        // permanently — the owner would have to unlock by hand after every manual trade. If capture
        // could NOT explain everything, the lock stays exactly where it was.
        const written = await updateRunByDate(storedRun.date, (run) => ({
          ...run, trades,
          agenticDailyReturn: agentic?.dailyReturn ?? null,
          agenticImpliedTransfer: agentic?.impliedTransfer ?? null,
          // Sleeves inherit the account-level verdict (sleeveReturnsForStorage): capture can supply
          // the missing records, but if the day is STILL unpriceable afterwards the halves must not
          // publish a number the whole refused.
          ...sleeveReturnsForStorage(agentic, rawSleeves),
          ...(plan.reconciles ? { returnLocked: false } : {}),
        }));
        // A captured SELL is still an exit: feed it to the re-buy cooldown so the agent cannot buy
        // back next week what the owner sold this week. recordSell was previously called only from
        // the trade route's own sell loop, so every owner exit was invisible to the guard built to
        // stop exactly this — and on 2026-10-12 the agent decided to re-buy KO, sold by the owner
        // seven days earlier. Influencer-sleeve names are excluded, matching the trade route: the
        // sleeve has its own rotation rules and the churn concern is the main book.
        await Promise.all(
          plan.record
            .filter(t => t.side === "sell" && t.strategy !== "influencer" && parseFloat(t.avgPrice) > 0)
            .map(t => recordSell(t.symbol, t.tradedOn ?? storedRun.date, parseFloat(t.avgPrice)).catch(() => {})),
        );

        console.log("CAPTURED_UNCAPTURED_ORDERS", {
          date: storedRun.date, recorded: plan.record.length, superseded: plan.supersede.length,
          reconciles: plan.reconciles, residual: plan.residual,
        });
        // RE-ASK, now that records exist. `discrepancies` was built before this block and `status`
        // is computed after it, so without this an order captured by THIS request is still reported
        // as uncaptured and still sets the banner — which is what happened on 2026-10-14, with
        // "Recorded 1 of your own fill(s)" and "Uncaptured order:" naming the same MRVL fill in one
        // email. Only recompute when something was actually WRITTEN: a planned-but-unwritten capture
        // must keep reporting.
        if (written && plan.record.length > 0) {
          const after = findUncapturedOrders(liveOrders, [...(storedRun.trades ?? []), ...plan.record], today);
          const stillOpen = new Set(after.map(uncapturedLine));
          for (let i = discrepancies.length - 1; i >= 0; i--) {
            const d = discrepancies[i];
            if (d.startsWith("Uncaptured order:") && !stillOpen.has(d)) discrepancies.splice(i, 1);
          }
          uncapturedOrders = after;
        }
        capture = {
          ok: written, recorded: plan.record.length, superseded: plan.supersede.length,
          // reconciles=false means something is STILL unexplained — the day is not clean just
          // because records were written, and the caller must keep reporting it.
          reconciles: plan.reconciles, residual: plan.residual,
          trades: plan.record.map(t => `${t.side} ${t.symbol} x${t.quantity} @$${t.avgPrice}[${t.strategy ?? "?"}] (${captureSourceLabel(t.actor)})`),
          ...(plan.agentMarked.length ? { agentMarked: plan.agentMarked } : {}),
          dailyReturn: agentic?.dailyReturn ?? null,
        };
      }
    }
  }

  // HINT ONLY (lib/run-store likelyOwnerBuys): which still-uncaptured buys look like the owner's own
  // trade. Changes no discrepancy and no status — read by the email and the reviewer as context.
  // Anchored to today's TRADE run — the only route that places buys (mainBuysOpen is written only by
  // /api/trade). If that run did not save, there is no anchor and no hint: a drop-check run saved
  // earlier would otherwise date the agent's own unrecorded buys as "after the run".
  const tradeRun = [...runs].filter(r => r.date === today && typeof r.mainBuysOpen === "boolean")
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0] ?? null;
  const ownerTradeHints = likelyOwnerBuys(uncapturedOrders, tradeRun, today).map(({ order: o, at }) =>
    `${o.side} ${o.symbol} ×${o.quantity} @$${o.avgPrice} was placed at ${at} ET, after today's run could place orders — most likely your own trade, which is recorded on the next run (the cash and ${o.symbol} share differences above would then be that trade). If you did not trade, it is a capture gap.`);

  const status = verifyStatus(discrepancies.length,
    { balance: liveBalance !== null, positions: livePositions !== null, orders: liveOrders !== null });

  return Response.json({
    date: today,
    status,
    capture,
    live: {
      balance: liveBalance,
      positions: livePositions,
      recentOrders: liveOrders,
    },
    stored: storedRun ? {
      date: storedRun.date,
      cash: storedRun.portfolioAfter?.cash ?? null,
      unsettledCash: storedRun.portfolioAfter?.unsettledCash ?? null,
      equity: storedRun.portfolioAfter?.equity ?? null,
      totalValue: storedRun.portfolioAfter?.totalValue ?? null,
      positions: storedRun.positions.map(p => ({ symbol: p.symbol, quantity: p.quantity })),
      trades: storedRun.trades ?? [],
    } : null,
    diff: {
      cashDiff,
      valueDiff,
      unsettledDiff,
      compositionGap,
      positionIssues,
      uncapturedOrders,
    },
    discrepancies,
    ownerTradeHints,
    mcpAvailable: {
      balance: liveBalance !== null,
      positions: livePositions !== null,
      orders: liveOrders !== null,
    },
  });
}
