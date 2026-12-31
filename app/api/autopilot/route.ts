import { isMainRebalanceDay } from "@/lib/strategy";
import { requireCronAuth } from "@/lib/auth";
import { requireCronEtWindow } from "@/lib/cron-clock";
import { parseTradeDecision, isFullExit } from "@/lib/trade-decision";
import { dashboardPublicUrl, dashboardLoginUrl, mintLoginToken, EMAIL_LOGIN_TOKEN_TTL_SECONDS } from "@/lib/dashboard-auth";
import { createAnthropic } from "@/lib/anthropic";
import { getRuns, hasAutopilotSentToday, markAutopilotSent, storeAutopilotConcerns, getStoredAutopilotConcerns, formatSummaryForEmail, escapeHtml, buildInferredSells, recentDaysMissingReturn, MAX_RUNS } from "@/lib/run-store";
import { V1_TRACK_START } from "@/lib/risk-metrics";
import { getUsage, usageDatesSince, type UsageRow } from "@/lib/llm-usage";
import { spyTrendLine } from "@/lib/spy-trend";
import { getConvictionShadowOrNull, getLastConvictionSkip, scoreConvictionWeeks, CONVICTION_HOLD_DAYS } from "@/lib/conviction-shadow";
import { isMarketHoliday } from "@/lib/holidays";
import { reviewRun, type ReviewConcern } from "@/lib/autopilot-review";
import { reconcileDashboard, type ReconcileFinding } from "@/lib/dashboard-reconcile";
import { computeAttribution, type ChannelStats, type PendingSummary } from "@/lib/influencer-ledger";
import { computeSlippage, type SlippageStats } from "@/lib/slippage";
import { computeSignalAttribution, type SignalStat } from "@/lib/signal-ledger";
import { computeExitAttribution, type TriggerStat } from "@/lib/exit-ledger";
import { getInfluencerSignals, buyChannelCounts, MIN_BUY_CHANNELS, earnedChannels, saveEarnedChannels, EARNED_MIN_PICKS } from "@/lib/influencer-signals";
import { logReviewResult } from "@/lib/braintrust-trace";
import { sendAlert } from "@/lib/alert";

interface VerifyResult {
  status: string;
  discrepancies: string[];
  /** Hint only: uncaptured buys that look like the owner's own post-run trades. */
  ownerTradeHints?: string[];
  diff: {
    cashDiff: number | null;
    valueDiff: number | null;
    positionIssues: Array<{ type: string; symbol: string }>;
    uncapturedOrders: unknown[];
  };
  mcpAvailable: { balance: boolean; positions: boolean; orders: boolean };
}

// verify (up to 60s) + the skeptical-reviewer Sonnet pass (up to 45s) run
// sequentially, plus several debug self-fetches — give the function headroom so
// the reviewer can't push the whole autopilot over the limit (Pro allows it).
export const maxDuration = 200;

// How many of a channel's picks the ledger table lists. Enough to audit a hit rate against the
// actual names, few enough that one watchlist video (Everything Money named 17 tickers in a single
// video) does not swamp the email. The overflow is always counted, never silently truncated.
import { classifyNoTradeState, dataFailureMessage, GUARD_DROP } from "@/lib/no-trade-cause";
import { findReportContradictions } from "@/lib/report-consistency";

const LEDGER_PICKS_SHOWN = 14;


function todayPT(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
}

async function sendEmail(subject: string, html: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "Robinhood Agent <alerts@agent.dencredible.com>",
      to: [process.env.ALERT_EMAIL ?? ""],
      subject,
      html,
    }),
  });
  return res.ok;
}

// Fire the GitHub Actions cloud autopilot NOW instead of waiting for its own
// schedule. GitHub delays cron-triggered runs by up to ~1.5h; triggering it here
// — right after today's report email goes out — makes the code-fixer run as soon
// as the data is ready (~8:01am PT). The 8:45am workflow cron stays as a fallback.
// Non-fatal: a dispatch failure never breaks the autopilot response. Retries on TRANSIENT errors
// (5xx / network) — GitHub's dispatch endpoint occasionally 503s — so a brief GitHub blip doesn't
// silently skip the cloud autopilot for the day. A 4xx (esp. 401/403) is a real token/perms problem
// and is NOT retried. Returns the final HTTP status so the caller can tell transient from token.
async function dispatchCloudAgent(): Promise<{ ok: boolean; detail: string; status: number }> {
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) return { ok: false, detail: "no GH_DISPATCH_TOKEN", status: 0 };
  let status = -1, detail = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(
        "https://api.github.com/repos/alidaftar1/robinhood-agent/actions/workflows/autopilot.yml/dispatches",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "robinhood-agent-autopilot",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ref: "main" }),
        },
      );
      status = res.status;
      if (res.status === 204) return { ok: true, detail: "HTTP 204", status: 204 }; // dispatched
      if (res.status < 500) return { ok: false, detail: `HTTP ${res.status}`, status: res.status }; // client/token error — don't retry
      detail = `HTTP ${res.status}`; // 5xx — transient, retry
    } catch (e) {
      status = -1;
      detail = e instanceof Error ? e.message : String(e); // network — transient, retry
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  return { ok: false, detail: `${detail} (after 3 tries)`, status };
}

export async function GET(request: Request) {
  const unauth = requireCronAuth(request);
  if (unauth) return unauth;
  const offHour = await requireCronEtWindow(request);
  if (offHour) return offHour;

  const today = todayPT();

  if (isMarketHoliday(today)) {
    return Response.json({ skipped: true, reason: "market holiday" });
  }

  // Idempotency guard FIRST — the cron can retry, and everything below (auto-repair, live verify, the
  // Sonnet skeptical-reviewer + its Braintrust trace, reconcile) is expensive. If today's report
  // already went out, short-circuit before doing any of it. The "sent" mark is only set AFTER a
  // successful email, so a retry following a genuine pre-email failure still falls through and runs
  // fully. force=true bypasses the guard for a deliberate manual re-run.
  const force = new URL(request.url).searchParams.get("force") === "true";
  if (!force && await hasAutopilotSentToday(today)) {
    // Return the STORED concerns from this morning's run — the cloud fixer calls this endpoint after
    // the email already sent, and it needs the reviewConcerns/issues as its work list (not a bare skip).
    const stored = await getStoredAutopilotConcerns(today);
    return Response.json({ skipped: true, reason: "autopilot already sent today", date: today, ...(stored ?? {}) });
  }

  // Use the stable public alias for internal self-fetches. Under the Vercel cron,
  // request.url is the internal deployment URL and self-fetches to it fail (which
  // silently broke auto-repair + live verify). APP_URL/alias resolves correctly.
  const host = process.env.APP_URL || "https://robinhood-agent.vercel.app";
  const secret = process.env.CRON_SECRET ?? "";

  /** Debug responses mix prose with one structured field, so read messages through this. */
  const msgOf = (r: Record<string, unknown> | null, key: string): string =>
    typeof r?.[key] === "string" ? (r[key] as string) : "";

  async function callDebug(param: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(`${host}/api/debug?${param}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      if (!res.ok) return null;
      return res.json() as Promise<Record<string, unknown>>;
    } catch {
      return null;
    }
  }

  let runs = await getRuns(30);
  let todayRun = runs.find((r) => r.date === today) ?? null;

  // CONCRETE anomalies — a specific thing demonstrably went wrong (cron missing, verify
  // discrepancy, decided-vs-executed gap, extreme/impossible derived number). These gate the
  // paid cloud fixer.
  const issues: string[] = [];
  // SOFT heuristics — "this looks like it might warrant a glance." They belong in the email
  // (unchanged) but must NOT spin up a Claude Code session: they fire on perfectly normal
  // behaviour, so they held the cost gate permanently open (see cloudWorthDispatching below).
  const softIssues: string[] = [];
  const autoFixed: string[] = [];
  let selfHealed = false;

  // ─── Self-heal: trigger trade cron if today's run is missing ─────────────────

  if (!todayRun) {
    let triggerOk = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt === 2) await new Promise((r) => setTimeout(r, 15_000));
      try {
        const tradeRes = await fetch(`${host}/api/trade`, {
          headers: { Authorization: `Bearer ${secret}` },
        });
        if (tradeRes.ok) { triggerOk = true; break; }
        if (attempt === 2)
          issues.push(`Trade cron missing — auto-trigger failed after 2 attempts (${tradeRes.status}).`);
      } catch {
        if (attempt === 2)
          issues.push("Trade cron missing — auto-trigger threw an error after 2 attempts.");
      }
    }
    if (triggerOk) {
      selfHealed = true;
      runs = await getRuns(30);
      todayRun = runs.find((r) => r.date === today) ?? null;
    }
    if (!todayRun) {
      issues.push("Trade cron missing and auto-trigger failed — manual intervention needed.");
    }
  }

  // ─── Live Robinhood verification ─────────────────────────────────────────────
  // /api/verify runs Haiku+MCP server-side — compares live state to stored run.
  //
  // RUNS BEFORE THE AUTO-REPAIR PHASE, and the order is the whole point. ?capture=1 records the
  // owner's manual fills from the broker at their REAL prices; patchTrades can only ESTIMATE the
  // sells at the previous snapshot's mark and must REFUSE outright on the buys. Ground truth first,
  // reconstruction for whatever is left over.
  //
  // It was the other way round on 2026-10-07 and the consequence was not merely a worse estimate:
  // patchTrades ran first, found four unexplained arrivals (the owner's TRGP/LLY/HWM/MRVL top-ups),
  // withheld the day's return and LOCKED it — and capture then declined, because declining on a
  // locked run is exactly what it should do. The repair that could have fixed the day was shut out
  // by the repair that could not. Do not move this back below the auto-repair phase.
  let verifyResult: VerifyResult | null = null;

  try {
    const verifyRes = await fetch(`${host}/api/verify?capture=1`, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(90_000),
    });
    if (verifyRes.ok) {
      verifyResult = await verifyRes.json() as VerifyResult;
    }
  } catch {
    // Verification failed — non-fatal, note in email
  }

  {
    const cap = (verifyResult as { capture?: { recorded?: number; reconciles?: boolean; trades?: string[]; residual?: unknown[]; agentMarked?: string[] } } | null)?.capture;
    // The broker says the AGENT placed these, yet no run recorded them: a crash or lost save after an
    // order went out. Live money — an issue, never a routine auto-fix (a rerun could double-buy).
    if (cap?.agentMarked?.length) {
      issues.push(`Broker shows order(s) placed by the agent that no run recorded: ${cap.agentMarked.join(", ")}. Likely a crash or lost save after placing — check the trade run's logs, and that a rerun did not place them twice.`);
    }
    if (cap?.recorded) {
      autoFixed.push(`Recorded ${cap.recorded} broker fill(s) missing from the run records: ${(cap.trades ?? []).join(", ")}.`);
      // Refetch so the auto-repair phase below sees the captured trades and does not re-derive a
      // discrepancy that no longer exists.
      runs = await getRuns(30);
      todayRun = runs.find(r => r.date === today) ?? todayRun;
    }
    if (cap && cap.recorded !== undefined && cap.reconciles === false && (cap.residual?.length ?? 0) > 0) {
      // Writing something is not the same as the book adding up. Say so, or a partial capture reads
      // as a completed repair.
      issues.push(`Holdings still disagree with the records after capturing broker fills: `
        + `${JSON.stringify(cap.residual)}. Reconcile against Robinhood.`);
    }
  }

  // ─── Auto-repair phase ────────────────────────────────────────────────────────
  // Fix issues mechanically before deciding what to alert on.

  if (todayRun) {
    // Fix 1: Positions that disappeared without a recorded sell.
    // Happens when the sell session times out after orders already landed on Robinhood.
    const prevRun = runs.find(r => r.date < today);
    if (prevRun?.positions?.length) {
      // Ask the REPAIR what needs repairing, rather than re-deriving the condition here. This used
      // to be its own symbol-membership test (prevDay symbol absent from today's), which silently
      // excluded the case patchTrades was taught to handle on 2026-10-05: a PARTIAL sale leaves the
      // symbol present, so nothing was ever orphaned and patchTrades was never called. Two
      // implementations of "did something leave the book" will drift, and the one that gates the
      // fix is the one that decides whether the fix exists at all.
      // Existing inferred sells are stripped, exactly as patchTrades strips them, so a prior
      // estimate cannot mask the discrepancy it was written for.
      const needsRepair = (run: NonNullable<typeof todayRun>) => buildInferredSells(prevRun, {
        positions: run.positions,
        trades: (run.trades ?? []).filter(t => !(t.side === "sell" && t.state === "inferred")),
      });
      const probe = needsRepair(todayRun);
      if (probe.sells.length > 0 || probe.unreconstructable.length > 0) {
        const result = await callDebug("patchTrades=1");
        const msg = msgOf(result, "patchTrades");
        // Always refetch, even on "no missing sells detected" — that message doesn't mean nothing
        // changed, it can mean patchTrades' OWN independent read (a separate /api/debug call, a beat
        // later) already found the sell recorded, because a concurrently-running cron (e.g. the
        // influencer drop-check, scheduled the same 11:00 ET minute as this route) landed its
        // saveRun between this route's initial getRuns() and the patchTrades call. Without a refetch,
        // the stale in-memory todayRun (still missing the sell) flows into verify/the reviewer below,
        // producing a false "silently dropped position" concern for a position that is, in the store,
        // already correctly reconciled. Re-derive orphaned against fresh data before flagging anything.
        runs = await getRuns(30);
        todayRun = runs.find(r => r.date === today) ?? todayRun;
        // A REFUSAL IS NOT A FIX. Checked FIRST and structurally: patchTrades withholds the day's
        // return when the inventory disagrees with the records, and its message passed the
        // "looks like a successful fix" test below — so the refusal was filed under auto-fixes, the
        // subject line stayed HEALTHY, this branch's own orphan alert was cancelled, and the
        // refusal never reached the cloud fixer's work list. Branch on the field, not the prose.
        const refused = result?.patchTradesRefused;
        if (Array.isArray(refused) && refused.length > 0) {
          const detail = (refused as Array<{ symbol?: string; reason?: string }>)
            .map(u => `${u.symbol} (${u.reason})`).join(", ");
          issues.push(
            `Holdings disagree with trade records on ${detail}. ${todayRun.date}'s return was WITHHELD and locked `
            + `rather than computed from a book that does not add up — reconcile against Robinhood, then `
            + `/api/debug?patchDate=${todayRun.date}&unlock=1. Auto-patch: ${msg || "none"}.`,
          );
        } else if (msg && !msg.startsWith("error") && !msg.includes("no missing")) {
          autoFixed.push(`Inferred missing sells: ${msg}`);
        } else {
          // Re-derive against FRESH data by the same rule, so a concurrent cron that already
          // recorded the sell doesn't show up as an unexplained disappearance.
          const stillBroken = needsRepair(todayRun);
          if (stillBroken.sells.length > 0) {
            issues.push(
              `Positions left the book without sell records: `
              + `${stillBroken.sells.map(t => `${t.symbol} x${t.quantity}`).join(", ")}. Auto-patch: ${msg || "failed"}.`,
            );
          }
        }
      }
    }

    // Fix 2: Today's return is null but all data needed to compute it is present.
    if (todayRun.agenticDailyReturn == null && todayRun.portfolioAfter) {
      const prevRun2 = runs.find(r => r.date < today);
      if (prevRun2?.portfolioAfter) {
        const result = await callDebug(`patchDate=${today}`);
        const msg = msgOf(result, "patchDate");
        if (result?.patchDateRefused === true) {
          // A REFUSAL IS NOT A FIX: the holdings do not add up, so no return is published from them.
          issues.push(`Today's return is still WITHHELD: ${msg} Do not retry with unreconciled=1; that is the owner's call.`);
        } else if (msg && /return = -?\d/.test(msg)) { // "skipped — locked" and "return = null" are not repairs
          autoFixed.push(`Computed missing return: ${msg}`);
          runs = await getRuns(30);
          todayRun = runs.find(r => r.date === today) ?? todayRun;
        }
      }
    }
  }

  // A null return is repaired only on its own day (Fix 2); once that passes nothing looked again, and
  // 2026-11-20 sat blank while the dashboard compounded over a -7.58% day. SOFT and 3 dates only: it
  // must not dispatch the cloud fixer, and it prescribes no repair, because an older null may have
  // been withheld on purpose. The dashboard's warning stays. Guarded: an old malformed record must
  // never stop the daily report.
  try {
    const all = await getRuns(MAX_RUNS); // swallows a store error into []
    if (all.length === 0) softIssues.push("Could not check for days with no stored return (run history read came back empty).");
    const missing = recentDaysMissingReturn(all, V1_TRACK_START, today);
    if (missing.length > 0) {
      softIssues.push(`No return stored for ${missing.join(", ")}: the dashboard skips it while SPY's line does not. `
        + `It may be withheld on purpose; the owner should decide whether the day can be established.`);
    }
  } catch (e) {
    softIssues.push(`Could not check for days with no stored return: ${String(e).slice(0, 120)}`);
  }

  // Fix 3: Bogus 0% return on the oldest run (first-ever run had same-day baseline).
  {
    const chronological = [...runs].reverse();
    const oldest = chronological[0];
    if (oldest && oldest.agenticDailyReturn === 0) {
      const hasPrior = runs.some(r => r.date < oldest.date);
      if (!hasPrior) {
        const result = await callDebug(`clearReturnForDate=${oldest.date}`);
        const msg = msgOf(result, "clearReturnForDate");
        if (msg && !msg.startsWith("error")) {
          autoFixed.push(`Cleared bogus 0% inception return on ${oldest.date}`);
        }
      }
    }
  }

  if (verifyResult) {
    if (verifyResult.status === "discrepancy") {
      // Auto-fix: if position issues include missing-sell, run patchTrades
      const posIssues = verifyResult.diff?.positionIssues ?? [];
      const hasMissingSell = posIssues.some((p: any) => p.type === "missing_from_live_no_sell_record");
      if (hasMissingSell) {
        const result = await callDebug("patchTrades=1");
        const msg = msgOf(result, "patchTrades");
        if (msg && !msg.startsWith("error")) {
          autoFixed.push(`Live verify found missing sells — re-patched: ${msg}`);
          runs = await getRuns(30);
          todayRun = runs.find(r => r.date === today) ?? todayRun;
        }
      }
      // Surface remaining discrepancies as issues
      const remaining = verifyResult.discrepancies.filter((d: string) => {
        if (hasMissingSell && d.includes("no sell record")) return false;
        return true;
      });
      for (const d of remaining) {
        issues.push(`Live verify: ${d}`);
      }
    } else if (verifyResult.status === "partial") {
      const missing = Object.entries(verifyResult.mcpAvailable ?? {})
        .filter(([, v]) => !v).map(([k]) => k).join(", ");
      autoFixed.push(`Live verify partial (MCP timeout on: ${missing || "unknown"}) — comparison incomplete.`);
    }
  } else {
    autoFixed.push("Live verify skipped — /api/verify unavailable.");
  }

  // A fill made during a session lands on the NEXT run, because runs snapshot at 07:30. Correct for
  // the return window, misleading as a date — so say so when the broker told us it differs.
  const whenFilled = (t: { tradedOn?: string; actor?: string }) =>
    (t.actor === "human" ? " 👤manual" : t.actor === "dividend" ? " 💰dividend reinvested" : "")
    + (t.tradedOn && t.tradedOn !== today ? ` (filled ${t.tradedOn})` : "");

  // ─── Derive display data from (possibly repaired) run ────────────────────────

  const trades = todayRun?.trades ?? [];
  const buyingPower = todayRun?.portfolioAfter?.cash ?? null;
  const totalValue = todayRun?.portfolioAfter?.totalValue ?? null;
  const positions = todayRun?.positions ?? [];
  const agenticReturn = todayRun?.agenticDailyReturn;
  const personalReturn = todayRun?.personalDailyReturn;
  const impliedTransfer = todayRun?.agenticImpliedTransfer;

  // ─── Validation phase (post-repair) ──────────────────────────────────────────

  // SOFT: standing pat with cash on hand is an explicitly VALID outcome (the prompt tells the
  // model buys=[] is correct on a day with no qualifying signal), so this fires on ordinary days.
  // Worth surfacing in the email, never worth a paid agentic run on its own.
  if (trades.length === 0 && buyingPower && parseFloat(buyingPower) > 50) {
    // Cadence-aware: main-book buys only run inside the weekly rebalance window, so on the other
    // three weekdays "no trades + cash" is the DESIGNED state, not a signal. Saying "possible
    // analysis issue" there is a false alarm in the email and in the cloud fixer's work list.
    // Only an ISSUE when buys were actually open. Outside the window this is the designed state on
    // 3 weekdays in 5 — pushing it regardless would flip the email to "NEEDS ATTENTION" on most days
    // (softIssues feeds allIssues -> needsAttention -> the stored work list), desensitising the
    // banner for real problems. Logged, not raised.
    // Second gate, same principle as the per-symbol `explained()` below: if a guard DROPPED every
    // decided buy and recorded why, the empty trade list is explained and "possible analysis issue"
    // is false — the analysis produced buys, the code refused them. 2026-10-13 is the worked case:
    // GOOGL and TGT were dropped at the 6-position cap, both notes present, and this soft issue
    // still flipped the whole report to NEEDS ATTENTION. That is the banner desensitisation the
    // comment above warns about, caused from inside. Logged with the note so it stays visible.
    // Which of the three it is lives in lib/no-trade-cause, as a pure function, because the
    // ORDERING between "a guard decided this" and "an input was missing" is the whole guard and a
    // source-structure test cannot see a disabled branch. See its comment.
    const noTrade = classifyNoTradeState(todayRun?.buySizingAdjustments ?? []);
    if (noTrade.cause === "data-failure") {
      issues.push(dataFailureMessage(parseFloat(buyingPower), noTrade));
    } else if (noTrade.cause === "explained") {
      console.log("NO_TRADES_EXPLAINED_BY_GUARD — not an issue", { buyingPower, note: noTrade.note });
    } else if (isMainRebalanceDay(today, isMarketHoliday)) {
      softIssues.push(
        `No trades executed but buying power is $${parseFloat(buyingPower).toFixed(2)} — possible analysis issue (main-book buys were OPEN today).`,
      );
    } else {
      console.log("NO_TRADES_OUTSIDE_REBALANCE_WINDOW — expected", { buyingPower });
    }
  }

  if (agenticReturn != null && Math.abs(agenticReturn) > 0.30) {
    issues.push(
      `Extreme return (${(agenticReturn * 100).toFixed(1)}%) — likely a data error. Check implied transfer and sell records.`,
    );
  }

  if (impliedTransfer != null && Math.abs(impliedTransfer) > 300) {
    const direction = impliedTransfer > 0 ? "deposit" : "withdrawal";
    autoFixed.push(
      `Detected large ${direction} (~$${Math.abs(impliedTransfer).toFixed(0)}) — return is transfer-adjusted.`,
    );
  }

  // Intent-vs-execution: the agent DECIDED to trade something but it didn't happen.
  // Catches a silently dropped/rejected order that data-consistency checks miss —
  // the BAX case on the SELL side, the GPN case on the BUY side. Flag only; the next
  // run re-attempts (sells auto-retry in the pipeline; buys retry + shrink-to-fit).
  if (todayRun?.summary) {
    // Shared tolerant extraction (lib/trade-decision.ts). This check is the deterministic half of
    // the decided-vs-executed safety net; on 2026-09-01 its own strict regex was defeated by a
    // markdown-bolded marker at the same moment the executor's was, so the run that placed zero of
    // its three decided sells raised nothing here. Never re-inline a regex for this.
    const parsedDecision = parseTradeDecision(todayRun.summary);
    if (parsedDecision.status === "unparsed") {
      // The run's own summary contains a decision the executor could not read — meaning nothing it
      // decided was placed, for a formatting reason. Louder than any single dropped order.
      issues.push(
        `Run emitted a TRADE_DECISION that could not be read (${parsedDecision.reason}) — NO orders were placed for it. NOT a stand-pat day: either the model\u2019s output was truncated mid-payload or lib/trade-decision.ts met a shape it cannot parse.`,
      );
    } else if (parsedDecision.status === "parsed") {
      const decided = parsedDecision.decision;
      const heldSyms = new Set(todayRun.positions.map((p) => p.symbol));
      const boughtSyms = new Set((todayRun.trades ?? []).filter((t) => t.side === "buy").map((t) => t.symbol));
      // Only a FULL exit should have emptied the position. A trim deliberately leaves the symbol
      // held, so filtering on "still held" alone flagged every concentration trim as a dropped
      // order (TRGP, 2026-09-15) — and, since this list gates the paid cloud dispatch, paid for a
      // Claude Code run to investigate a non-event.
      // PRE-trade quantity: the executor clamps a numeric `quantity` against what was held BEFORE
      // the sale. Reading the post-trade snapshot instead made any numeric sell of >=50% look like
      // a full exit (10 held, sell 6, snapshot 4 -> "6 >= 4" -> full exit -> "still held!"), which
      // false-alarms a correctly executed trim and dispatches the paid cloud agent for it.
      const soldTodayQty = new Map<string, number>();
      for (const t of todayRun.trades ?? []) {
        if (t.side !== "sell") continue;
        soldTodayQty.set(t.symbol, (soldTodayQty.get(t.symbol) ?? 0) + (parseFloat(t.quantity) || 0));
      }
      const heldQtyOf = new Map(
        todayRun.positions.map((p) => [p.symbol, (parseFloat(p.quantity) || 0) + (soldTodayQty.get(p.symbol) ?? 0)]),
      );
      // A buy that a guard dropped ON PURPOSE already explains itself in buySizingAdjustments
      // (off-rails, cap, budget, dust, cooldown, did-not-confirm). Re-reporting it as an unexplained
      // anomaly is the noise registry entries #19/#25 exist to prevent — and it dispatches the paid
      // cloud agent at a guard doing its job. Only an absent buy with NO note is a real anomaly.
      // Match only notes recording a DELIBERATE guard drop. Matching "any note mentioning the
      // symbol" silently swallowed the opposite case: "<SYM> buy DID NOT CONFIRM after retry" and
      // "<SYM> $200→$150 (shrunk to fit budget)" both mention the symbol, so a genuine execution
      // failure — the AMAT 2026-08-31 case — would be suppressed by the very note added to make it
      // visible. The symbol is matched with a boundary so a note about AAPL cannot explain away a
      // dropped buy of ticker L.
      // Case-SENSITIVE on purpose: the guards emit uppercase verbs ("<SYM> buy DROPPED —",
      // "Influencer buy REJECTED —", "<SYM> re-buy BLOCKED —"), while lib/buy-sizing.ts also emits
      // lowercase prose that merely SPECULATES ("...may be rejected or crowd out later buys") for a
      // buy that was NOT dropped. Matching that case-insensitively would explain away a genuine
      // execution failure.
      const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const explained = (sym: string) => {
        // `symbol` comes straight from model output and is never validated, so an unescaped `(` or
        // `[` would throw SyntaxError here — uncaught, that 500s the whole autopilot GET and kills
        // the morning report. `BRK.B` would also compile to a wildcard matching `BRK-B`.
        const symRe = new RegExp(`(^|[^A-Z0-9.])${escapeRe(sym)}([^A-Z0-9.]|$)`);
        return (todayRun.buySizingAdjustments ?? []).some((note) => GUARD_DROP.test(note) && symRe.test(note));
      };
      // A DEFERRED off-window buy is explained (above), but off-window the trade route skips its
      // re-entry/churn flags and relies on the DEFERRED note's own marker — so surface that marker
      // here or it reaches no one. Soft: email only, nothing to fix in code.
      const deferredChurn = decided.buys.map((b) => String(b.symbol)).filter((sym) => {
        const symRe = new RegExp(`(^|[^A-Z0-9.])${escapeRe(sym)}([^A-Z0-9.]|$)`);
        return (todayRun.buySizingAdjustments ?? []).some((note) => symRe.test(note) && /\bDEFERRED\b/.test(note) && /churn intent/.test(note));
      });
      if (deferredChurn.length > 0) {
        softIssues.push(
          `Off-window buy of ${deferredChurn.join(", ")} was DEFERRED (nothing placed), but it was a re-buy of a name sold in the last few days (churn intent). Check the re-buy reasoning before the next rebalance window.`,
        );
      }

      const notSold = decided.sells
        .filter((s) => isFullExit(s, heldQtyOf.get(String(s.symbol))))
        .map((s) => String(s.symbol))
        .filter((sym) => heldSyms.has(sym))
        // Same treatment buys already got. A sell a guard dropped ON PURPOSE explains itself in
        // buySizingAdjustments; re-reporting it as an anomaly dispatches the paid cloud agent at a
        // guard doing its job AND tells the owner to manually place the exact sell that was
        // deliberately blocked. The sell-volume rail made that reachable — before it, no guard
        // dropped a sell, which is why this filter existed on one side only.
        .filter((sym) => !explained(sym));
      if (notSold.length > 0) {
        issues.push(
          `Decided to sell ${notSold.join(", ")} but still held — sell order(s) dropped. Next run should re-attempt; place manually if it persists.`,
        );
      }

      const notBought = decided.buys
        .map((b) => String(b.symbol))
        .filter((sym) => !boughtSyms.has(sym) && !explained(sym));
      if (notBought.length > 0) {
        issues.push(
          `Decided to buy ${notBought.join(", ")} but no confirmed buy. Cause not determined here — check the run's buy-sizing notes first (WITHHELD means it was never placed; UNVERIFIABLE / NOT CONFIRMED means it may have filled — do not re-place it blind), then the broker order history and the Vercel logs. Flag if it persists.`,
        );
      }
    }
  }

  // ─── Skeptical-reviewer pass ───────────────────────────────────────────────
  // The deterministic checks above verify the END STATE. This Sonnet pass forms a
  // JUDGMENT on the (recovered) run — falling-knife buys, derived metrics that
  // don't add up, silent self-heals, sector drift — reading a registry of things
  // the owner has caught before. Non-fatal: a failure just notes itself.

  let reviewConcerns: ReviewConcern[] = [];
  if (todayRun) {
    const anthropic = createAnthropic("autopilot");
    // Hand the reviewer verify's reconciliation so it doesn't re-flag (or hallucinate)
    // cash/position/composition mismatches the deterministic layer already confirmed.
    const verifyContext = verifyResult
      ? {
          status: verifyResult.status,
          cashDiff: verifyResult.diff?.cashDiff ?? null,
          valueDiff: verifyResult.diff?.valueDiff ?? null,
          positionIssues: (verifyResult.diff?.positionIssues ?? []).length,
          uncapturedOrders: (verifyResult.diff?.uncapturedOrders ?? []).length,
          ownerTradeHints: verifyResult.ownerTradeHints ?? [],
        }
      : null;
    const review = await reviewRun(anthropic, todayRun, runs, verifyContext);
    reviewConcerns = review.concerns;
    if (review.error) {
      autoFixed.push(`Skeptical-reviewer pass could not run (${review.error}).`);
    }
    // Surface the reviewer's verdict + scores in Braintrust (fail-safe, never blocks the report).
    await logReviewResult({ run: todayRun, result: review }).catch(() => {});
  }
  // high/medium concerns are actionable → they flip the status; low are FYI only.
  const seriousConcerns = reviewConcerns.filter((c) => c.severity !== "low");

  // Deterministic audit of the dashboard's derived numbers — the presentation layer no other
  // reviewer checks (sleeve-return artifacts, stale sleeve membership, gaps, the influencer squat).
  // Wrapped so a bad record can never break the daily report.
  let reconcileFindings: ReconcileFinding[] = [];
  try { reconcileFindings = reconcileDashboard(runs); }
  catch (e) { autoFixed.push(`Dashboard reconciliation could not run (${e}).`); }
  const seriousReconcile = reconcileFindings.filter((f) => f.severity !== "low");

  // Influencer-pick attribution: which YouTubers' picks are actually working. Read-only,
  // fail-safe (an observability aid — must never break the report). Meaningful only once
  // picks have some age; day-0 picks read ~0% by construction.
  let ledgerChannels: ChannelStats[] = [];
  let ledgerBelowFloor: ChannelStats[] = [];
  // Credits whose 30-day window is still open. Without this the section vanishes entirely during
  // the warm-up — a working ledger looks exactly like a broken or empty one.
  let ledgerPending: PendingSummary = { credits: 0, channels: 0, nextMaturity: null };
  // A read/compute failure must not be reported as "nothing is pending": that is the silence this
  // whole block exists to remove.
  let ledgerFailed = false;
  // Execution cost. The one live measure that resolves in WEEKS rather than years, and the only one
  // nothing was tracking — a persistent 50bp/yr would swamp anything the ranking logic argues about
  // while being invisible in every return number, because it is already baked into the fill.
  let slippage: SlippageStats[] = [];
  try { slippage = computeSlippage(runs); } catch { /* best-effort */ }
  let ledgerGaps: { ledgerReadFailed: boolean; missingTickerBars: string[]; missingSectorBars: string[] } | null = null;
  try { ({ channels: ledgerChannels, channelsBelowFloor: ledgerBelowFloor, pending: ledgerPending, dataGaps: ledgerGaps } = await computeAttribution(today)); }
  catch { ledgerFailed = true; /* best-effort, but SAID — see the block below */ }
  const agedChannels = ledgerChannels.filter((c) => c.avgReturnPct !== 0 || c.hitRatePct !== 0);
  // EARNED CHANNELS for tomorrow's sleeve buys (lib/influencer-signals). Saved ONLY from a complete
  // measurement: a failed ledger read, or any pick or sector ETF without price data, would drop
  // picks out of the averages (a channel's losers can vanish), so the list is not refreshed — the
  // old one ages out after EARNED_MAX_AGE_DAYS and the sleeve stops buying. Judged on the BUY-FLOOR
  // cohort only (ledgerChannels): the sub-floor cohort is a control the sleeve never buys, and the
  // ledger keeps the two apart on purpose.
  let earnedLine = "";
  const gaps = ledgerGaps ? [...ledgerGaps.missingTickerBars, ...ledgerGaps.missingSectorBars] : [];
  if (ledgerFailed || !ledgerGaps || ledgerGaps.ledgerReadFailed) {
    earnedLine = "YouTube earned-channel list NOT refreshed: the influencer ledger could not be read. The sleeve buys nothing until it is.";
  } else if (gaps.length > 0) {
    earnedLine = `YouTube earned-channel list NOT refreshed: no price data for ${gaps.slice(0, 8).join(", ")}${gaps.length > 8 ? ` and ${gaps.length - 8} more` : ""}, so some picks could not be scored. The sleeve buys nothing until a complete measurement.`;
  } else {
    const earned = earnedChannels(ledgerChannels);
    try {
      await saveEarnedChannels(earned, today);
      earnedLine = earned.length > 0
        ? `YouTube channels that have earned a vote (≥${EARNED_MIN_PICKS} buyable picks beating their own sector): ${earned.join(", ")}.`
        : `No YouTube channel has earned a vote yet (needs ≥${EARNED_MIN_PICKS} buyable picks beating their own sector), so the sleeve does not buy.`;
    } catch (e) {
      console.warn("EARNED_CHANNELS_SAVE_FAILED", String(e));
      earnedLine = "YouTube earned-channel list could not be SAVED; the sleeve buys nothing until it is.";
    }
  }

  // Signal-attribution ledger: which entry signals (★INS, ⚡NEWS, ↓FIRM, earnings record, …) have
  // predicted, from our own buys. Best-effort; empty until buys accumulate.
  let signalStats: SignalStat[] = [];
  // Claude conviction picks — PAPER sleeve (lib/conviction-shadow). Information only: never an
  // issue, never a trading input. Capped at 15s (scoring fetches one quote per distinct pick).
  let paperLine = "";
  let paperTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    paperLine = await Promise.race([
      (async () => {
        const weeks = await getConvictionShadowOrNull();
        if (weeks === null) return "Claude paper picks: the record could not be read today.";
        const skip = await getLastConvictionSkip();
        const skipNote = skip ? ` Last attempt (${skip.date}) stored nothing: ${skip.why}.` : "";
        if (weeks.length === 0) return `Claude paper picks (no money): no picks recorded yet.${skipNote}`;
        const latest = weeks[weeks.length - 1];
        // Each pick is held on paper for CONVICTION_HOLD_DAYS sessions from its stored entry close,
        // then frozen; SPY is measured between the same two closes (lib/conviction-shadow).
        const score = await scoreConvictionWeeks(weeks);
        const total = weeks.reduce((n, w) => n + w.picks.length, 0);
        const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;
        const vs = (x: number) => `${Math.abs(x).toFixed(1)} pts ${x >= 0 ? "ahead of" : "behind"} SPY`;
        const closedPart = score.closed
          ? `${score.closed.n} finished their ${CONVICTION_HOLD_DAYS}-day hold: avg ${pct(score.closed.avgReturnPct)} vs SPY ${pct(score.closed.avgSpyPct)} (${vs(score.closed.avgExcessPct)}), beat SPY on ${score.closed.beatSpyPct.toFixed(0)}%`
          : `none has finished its ${CONVICTION_HOLD_DAYS}-day hold yet`;
        const runningPart = score.running ? `; ${score.running.n} still running, ${vs(score.running.avgExcessPct)} so far` : "";
        const unscoredPart = score.unscored ? `; ${score.unscored} could not be priced today` : "";
        return `Claude paper picks (no money): ${total} picks over ${weeks.length} week${weeks.length === 1 ? "" : "s"} since ${weeks[0].date}; ${closedPart}${runningPart}${unscoredPart}. Latest (${latest.date}): ${latest.picks.map(p => p.symbol).join(", ") || "none scored"}.${skipNote}`;
      })(),
      new Promise<string>((_, rej) => { paperTimer = setTimeout(() => rej(new Error("timeout")), 15000); }),
    ]);
  } catch { paperLine = "Claude paper picks: scoring unavailable today."; }
  finally { clearTimeout(paperTimer); }
  // SPY vs its 100-day average, for the OWNER (lib/spy-trend). Information only: never an issue,
  // never a trading input. "" when SPY is above and nothing changed. Capped at 8s — its Redis calls
  // have no timeout of their own, and this line must never cost the whole report.
  let spyLine = "";
  try {
    spyLine = await Promise.race([
      spyTrendLine(today),
      new Promise<string>((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
    ]);
  } catch { spyLine = "SPY trend check unavailable today."; }
  // Model spend since the previous report (lib/llm-usage): yesterday, or Friday-Sunday on a Monday.
  // Informational only: never an issue, never blocks (getUsage is time-bounded).
  let usageLine = "";
  try {
    const dates = usageDatesSince(today);
    const rows: UsageRow[] = (await Promise.all(dates.map(getUsage))).flat();
    if (rows.length > 0) {
      const total = rows.reduce((s, r) => s + (r.costUsd ?? 0), 0);
      const byJob = new Map<string, number>();
      for (const r of rows) byJob.set(r.label, (byJob.get(r.label) ?? 0) + (r.costUsd ?? 0));
      const top = [...byJob].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l, c]) => `${l} $${c.toFixed(2)}`).join(" · ");
      usageLine = `Model spend ${dates.length > 1 ? `${dates[0]} to ${dates[dates.length - 1]}` : dates[0]}: ~$${total.toFixed(2)} across ${rows.reduce((s, r) => s + r.calls, 0)} calls (${top})`
        + `${rows.some(r => r.costUsd == null) ? "; some models unpriced" : ""}. A floor: excludes the eval suite, the cloud autopilot, and aborted or streamed calls.`;
    }
  } catch { /* metering is optional */ }
  let signalBuysLogged = 0;
  let suspectSplits: string[] = [];
  // Exits, the mirror of the above: which REASONS for selling actually beat holding.
  let exitTriggers: TriggerStat[] = [];
  let exitsLogged = 0;
  try { const a = await computeExitAttribution(today); exitTriggers = a.triggers; exitsLogged = a.exits.length; }
  catch { /* best-effort, like the other ledgers */ }
  try { const a = await computeSignalAttribution(today); signalStats = a.signals; signalBuysLogged = a.picks.length;
    suspectSplits = a.picks.filter((p) => p.suspectSplit).map((p) => `${p.symbol} ${p.date} (${(p.returnPct ?? 0).toFixed(0)}%)`); }
  catch { /* best-effort */ }

  // This week's raw influencer signals (buys / avoids / insights) from the 6am cache refresh —
  // informational visibility into what the creators are actually saying. Fail-safe.
  const influencerCache = await getInfluencerSignals().catch(() => null);
  const buyScores = influencerCache?.tickerCounts ?? {};
  const avoidScores = influencerCache?.avoidCounts ?? {};
  const buyChannels = influencerCache ? buyChannelCounts(influencerCache) : {};
  // De-duplicated by ticker+reason: one mis-read ticker repeated across videos is one finding.
  const rejectedBuys = [...new Map((influencerCache?.rejectedBuys ?? []).map((r) => [`${r.ticker}|${r.reason}`, r])).values()].slice(0, 6);
  const topBuys = Object.entries(buyScores)
    .sort(([, a], [, b]) => b - a).slice(0, 8);
  // A ticker can be BOTH bought and avoided across DIFFERENT creators (legit disagreement — the
  // per-video extractor already bars a single video from listing it in both). Show it in Avoid ONLY
  // when the bearish signal is NET dominant (avoid count > buy score) — otherwise a strong buy with
  // one lone dissenter (MU 10-buy/1-avoid) reads as a contradictory "buy AND avoid".
  const topAvoids = Object.entries(avoidScores)
    .filter(([t, a]) => a > (buyScores[t] ?? 0))
    .sort(([, a], [, b]) => b - a).slice(0, 6);
  const insights = (influencerCache?.signals ?? [])
    .filter((s) => s.insight && s.insight.length > 0)
    .sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0))
    .slice(0, 5)
    .map((s) => ({ channel: s.channelName, text: s.insight as string }));
  const hasInfluencerDigest = topBuys.length > 0 || topAvoids.length > 0 || insights.length > 0;
  // When the digest is empty, say WHY — a silently-omitted section can't distinguish "creators said
  // nothing actionable" from "the transcript pipeline is down/quota-exhausted" (they both render as
  // nothing). Coverage is the tell: 0 candidate videos = upstream YouTube fetch problem; LOW coverage
  // (transcripts on < half the videos — normally ~all, since Supadata auto-Whispers captionless ones)
  // = the transcript source is down or over quota, whether it fails from the start or trips mid-run.
  const cov = influencerCache?.transcriptCoverage;
  const yt = influencerCache?.youtubeHealth;
  // The OUTAGE reasons are computed apart from the empty-digest fallback because title-only insights
  // still render when transcripts are down (2026-10-27: Supadata plan quota exhausted, 0/25 transcripts,
  // 0 tickers, yet 5 insights made the digest non-empty and the outage never showed). An outage must
  // be shown whether or not anything else in the section rendered.
  const influencerOutage: string | null = !influencerCache
    ? "the weekly cache is unavailable — the 6am refresh may have failed"
    // Only claim the emptiness is UNINFORMATIVE when the quota actually starved the run. A partial
    // exhaustion (3 of 9 channels) can still leave 40 videos seen, in which case an empty sleeve
    // really does say something about what creators posted.
    : yt?.quotaExceeded && (cov?.videos === 0 || yt.failed === yt.channels)
      // "quota or rate limit": the same 403 family covers a daily-quota burn and a seconds-long
      // rate limit, and telling the owner their whole day is gone when it is not sends them to
      // fix nothing. Both self-clear; that is the part they need.
      ? `the YouTube Data API returned a quota/rate-limit 403 on ${yt.quotaFailed}/${yt.channels} channels and no videos were retrieved — an empty sleeve here says nothing about what creators posted. This self-clears (a short rate limit in seconds, a spent daily quota at the reset). NOTE the quota is per-GCP-project, so it can be consumed by something that is not this system.`
      : (() => {
          // The ticker check fails CLOSED, so a name-lookup outage drops every buy and leaves an empty
          // sleeve that would otherwise read as "creators named nothing". Say what actually happened.
          const rej = influencerCache.rejectedBuys ?? [];
          const unchecked = rej.filter(x => !x.mismatch).length;
          const kept = Object.keys(influencerCache.tickerCounts ?? {}).length;
          return unchecked > 0 && unchecked >= kept;
        })()
        ? `the ticker check could not run for ${(influencerCache.rejectedBuys ?? []).filter(x => !x.mismatch).length} buy mention(s) (company-name lookup or verifier failed), and they were dropped — treat an empty or thin sleeve as an outage, not a quiet week`
      : yt && yt.channels > 0 && yt.failed > yt.channels / 2
        ? `${yt.failed}/${yt.channels} YouTube channel fetches FAILED${yt.quotaFailed ? ` (${yt.quotaFailed} quota/rate-limit)` : " (non-quota)"} — treat this as an outage, not as a quiet week`
        : cov && cov.videos === 0
          ? "no candidate videos were found this week — verify the upstream YouTube fetch isn't failing"
          : cov && cov.withTranscript < cov.videos / 2
            ? `low transcript coverage (${cov.withTranscript}/${cov.videos} videos) — the transcript source (Supadata) looks down or over its plan quota, so the sleeve ran mostly blind on titles only`
            : null;
  const influencerEmptyReason = influencerOutage ?? "creators named no qualifying picks this week — an empty sleeve is a valid outcome";

  // ─── Email ────────────────────────────────────────────────────────────────────

  // Email status — deliberately BROAD and unchanged: anything worth your glance flips the banner.
  // ── REPORT SELF-CONSISTENCY ──────────────────────────────────────────────────
  // Runs LAST, on the assembled report rather than on the data, because the defect it looks for is
  // in what we are about to SAY. Four times in three days this report asserted two things that
  // could not both be true and three of them were emailed before anything noticed; the registry
  // made the reviewer catch the fourth, but that is a model reading a prompt AFTER the fact. These
  // particular contradictions are deterministic, so they get a deterministic check.
  //
  // Raised as a hard issue, never soft: a report that contradicts itself is worth more attention
  // than most of what it describes, because every other number in it is now suspect.
  const contradictions = findReportContradictions({
    notes: todayRun?.buySizingAdjustments ?? [],
    issues, autoFixed,
    discrepancies: verifyResult?.discrepancies ?? [],
    captureReconciles: (verifyResult as { capture?: { reconciles?: boolean } } | null)?.capture?.reconciles ?? null,
  });
  for (const c of contradictions) {
    console.warn("REPORT_CONTRADICTION", { id: c.id, detail: c.detail });
    issues.push(`REPORT CONTRADICTS ITSELF (${c.id}) — ${c.detail} Fix the report before acting on it.`);
  }

  // The trade run records a dead analyst feed on every run (app/api/trade). Email-only: it needs the
  // owner's FMP account, not a code fix, so it must not dispatch the cloud fixer.
  // Today's LATEST TRADE run (its summary carries the TRADE_DECISION): drop-check/earnings-exit runs carry
  // no trade-route notes, and an earlier failed attempt's note must not outlive a later healthy run.
  const latestTradeRun = runs
    .filter((r) => r.date === today && (r.summary ?? "").includes("TRADE_DECISION"))
    .sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""))[0];
  const analystFeedNote = (latestTradeRun?.buySizingAdjustments ?? []).find((n) => n.startsWith("⚠️ Analyst feed unavailable"));
  if (analystFeedNote) softIssues.push(analystFeedNote);

  const allIssues = [...issues, ...softIssues];
  const needsAttention = allIssues.length > 0 || seriousConcerns.length > 0 || seriousReconcile.length > 0;
  const statusLabel = needsAttention ? "⚠️ NEEDS ATTENTION" : "✅ HEALTHY";
  const statusColor = needsAttention ? "#f59e0b" : "#10b981";

  const buys = trades.filter((t) => t.side === "buy");
  const sells = trades.filter((t) => t.side === "sell");

  const fmt = (r: number | null | undefined) =>
    r != null ? `${r >= 0 ? "+" : ""}${(r * 100).toFixed(2)}%` : "—";

  const row = (label: string, value: string, bg = "transparent") =>
    `<tr style="background:${bg}">
      <td style="padding:5px 10px;color:#6b7280;white-space:nowrap">${label}</td>
      <td style="padding:5px 10px">${value}</td>
    </tr>`;

  const dashboardUrl = dashboardPublicUrl(host);
  // One-click login for the PRIVATE dashboard. mintLoginToken returns null if Redis is unavailable
  // or the write fails, in which case the private link is simply omitted — never a broken link, and
  // never a fallback that puts DASHBOARD_SECRET in an email. The token is single-use (GETDEL on
  // redeem), scrubbed from Sentry, and grants dashboard READ access only.
  // BOUNDED. redisCommand carries no timeout, so a hung Upstash would stall this await and take
  // the 8am digest with it — trading a convenience link for the day's report. On timeout we fall
  // back to exactly the documented null path: no private link, email still sends.
  const loginToken = await Promise.race([
    mintLoginToken(EMAIL_LOGIN_TOKEN_TTL_SECONDS),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 4_000)),
  ]).catch(() => null);
  const privateUrl = loginToken ? dashboardLoginUrl(loginToken, host) : null;

  const html = `
<div style="font-family:monospace;max-width:600px;margin:0 auto;padding:24px;color:#111">
  <h2 style="margin:0 0 4px">Robinhood Agent — ${today} Report</h2>
  <p style="color:${statusColor};font-size:18px;font-weight:bold;margin:8px 0">${statusLabel}</p>
  ${selfHealed ? `<p style="color:#6b7280;font-size:13px;margin:4px 0">⚡ Trade cron was missing — auto-triggered and recovered.</p>` : ""}
  ${spyLine ? `<p style="font-size:13px;margin:8px 0;color:${spyLine.startsWith("⚠") ? "#b45309" : "#374151"}${spyLine.startsWith("⚠") ? ";font-weight:bold" : ""}">${escapeHtml(spyLine)}</p>` : ""}
  <hr style="border:1px solid #e5e7eb;margin:16px 0"/>

  <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
    ${row("Portfolio value", totalValue ? `$${parseFloat(totalValue).toFixed(2)}` : "—")}
    ${row("Buying power", buyingPower ? `$${parseFloat(buyingPower).toFixed(2)}` : "—", "#f9fafb")}
    ${row("Agentic return", fmt(agenticReturn))}
    ${row("Personal return", fmt(personalReturn), "#f9fafb")}
    ${row("Buys", buys.length > 0 ? buys.map((t) => `${t.symbol} ×${t.quantity} @$${t.avgPrice}${whenFilled(t)}`).join(", ") : "none")}
    ${row("Sells", sells.length > 0 ? sells.map((t) => `${t.symbol} ×${t.quantity} @$${t.avgPrice}${t.state === "inferred" ? " (inferred)" : ""}${whenFilled(t)}`).join(", ") : "none", "#f9fafb")}
    ${row("Positions", positions.length > 0 ? positions.map((p) => p.symbol).join(", ") : "none")}
  </table>

  ${autoFixed.length > 0
    ? `<div style="background:#ecfdf5;border-left:4px solid #10b981;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🔧 Auto-repaired:</strong>
    <ul style="margin:8px 0 0;padding-left:20px">${autoFixed.map((f) => `<li>${f}</li>`).join("")}</ul>
  </div>`
    : ""}

  ${allIssues.length > 0
    ? `<div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>⚠️ Needs attention:</strong>
    <ul style="margin:8px 0 0;padding-left:20px">${allIssues.map((i) => `<li>${i}</li>`).join("")}</ul>
  </div>`
    : ""}

  ${reviewConcerns.length > 0
    ? `<div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🔍 Skeptical-reviewer concerns:</strong>
    <ul style="margin:8px 0 0;padding-left:20px">${reviewConcerns
      .map((c) => {
        const tag = c.severity === "high" ? "🔴" : c.severity === "medium" ? "🟠" : "⚪";
        // escaped: both fields are LLM prose that quotes the run summary back (see escapeHtml)
        return `<li><strong>${tag} ${escapeHtml(c.title)}</strong> — ${escapeHtml(c.detail)}</li>`;
      })
      .join("")}</ul>
  </div>`
    : ""}

  ${reconcileFindings.length > 0
    ? `<div style="background:#f5f3ff;border-left:4px solid #8b5cf6;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>📊 Dashboard reconciliation:</strong>
    <ul style="margin:8px 0 0;padding-left:20px">${reconcileFindings
      .map((f) => {
        const tag = f.severity === "high" ? "🔴" : f.severity === "medium" ? "🟠" : "⚪";
        // deterministic text today, but it interpolates symbols and free-form detail — same rule
        return `<li><strong>${tag} ${escapeHtml(f.title)}</strong> — ${escapeHtml(f.detail)}</li>`;
      })
      .join("")}</ul>
  </div>`
    : ""}

  ${hasInfluencerDigest
    ? `<div style="background:#fefce8;border-left:4px solid #eab308;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🎬 Influencer signals this week:</strong>
    ${influencerOutage ? `<p style="margin:6px 0 0;font-size:13px;color:#b45309"><strong>⚠ Degraded:</strong> ${escapeHtml(influencerOutage.replace(/\.$/, ""))}. Buys/avoids may be missing or incomplete — read this as an outage, not a quiet week.</p>` : ""}
    ${topBuys.length > 0 ? `<p style="margin:6px 0 0;font-size:13px"><strong style="color:#059669">Buys:</strong> ${topBuys.map(([t, s]) => `${t} (${s}${(buyChannels[t] ?? 0) < MIN_BUY_CHANNELS ? ", 1 channel" : ""})`).join(", ")}</p>` : ""}
    ${rejectedBuys.some((r) => r.mismatch) ? `<p style="margin:6px 0 0;font-size:13px;color:#b45309"><strong>Dropped — ticker did not match the company named:</strong> ${rejectedBuys.filter((r) => r.mismatch).map((r) => escapeHtml(`${r.ticker} (${r.reason})`)).join("; ")}</p>` : ""}
    ${rejectedBuys.some((r) => !r.mismatch) ? `<p style="margin:6px 0 0;font-size:13px;color:#b45309"><strong>Dropped — could not be checked:</strong> ${rejectedBuys.filter((r) => !r.mismatch).map((r) => escapeHtml(`${r.ticker} (${r.reason})`)).join("; ")}</p>` : ""}
    ${topAvoids.length > 0 ? `<p style="margin:6px 0 0;font-size:13px"><strong style="color:#dc2626">Avoid:</strong> ${topAvoids.map(([t, s]) => `${t} (${s})`).join(", ")}</p>` : ""}
    ${insights.length > 0 ? `<p style="margin:8px 0 2px;font-size:13px"><strong>Insights:</strong></p><ul style="margin:0;padding-left:20px;font-size:13px">${insights.map((i) => `<li><span style="color:#6b7280">[${escapeHtml(i.channel)}]</span> ${escapeHtml(i.text)}</li>`).join("")}</ul>` : ""}
    <p style="margin:6px 0 0;font-size:11px;color:#9ca3af">Informational — buys feed the sleeve (score ≥ 3 AND buy calls from ≥ 2 different channels; \"1 channel\" names are not buyable); avoids/insights are visibility only, not wired into trades.</p>
  </div>`
    : `<div style="background:#f9fafb;border-left:4px solid #9ca3af;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🎬 Influencer signals this week:</strong>
    <p style="margin:6px 0 0;font-size:13px;color:#6b7280">None — ${influencerEmptyReason.replace(/\.$/, "")}.</p>
  </div>`}

  ${ledgerChannels.length === 0 && (ledgerPending.credits > 0 || ledgerFailed)
    ? `<div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🎬 Influencer-pick ledger — ${ledgerFailed ? "could not be computed" : "warming up"}:</strong>
    <p style="margin:6px 0 0;font-size:13px;color:#6b7280">${ledgerFailed
      ? "The attribution read failed this morning. The ledger itself is unaffected — this is a reporting gap, not lost data."
      : `Tracking <strong>${ledgerPending.credits}</strong> channel-credit${ledgerPending.credits === 1 ? "" : "s"} `
        + `across <strong>${ledgerPending.channels}</strong> channel${ledgerPending.channels === 1 ? "" : "s"}. `
        + `No 30-day window has closed yet${ledgerPending.nextMaturity ? `; the first matures <strong>${escapeHtml(ledgerPending.nextMaturity)}</strong>` : ""}. `
        + `Returns are deliberately withheld until then — a few days of a 30-day window is noise, not signal.`}</p>
  </div>`
    : ""}

  ${ledgerChannels.length > 0
    ? `<div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🎬 Influencer-pick ledger — which channels' picks work:</strong>
    ${agedChannels.length === 0
      ? `<p style="margin:6px 0 0;font-size:13px;color:#6b7280">Tracking ${ledgerChannels.length} channels — picks logged recently still read ~0%; forward returns accumulate over the coming days.</p>`
      : `<table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:13px">
      <tr style="color:#6b7280"><td style="padding:3px 8px">Channel</td><td style="padding:3px 8px;text-align:right">Picks</td><td style="padding:3px 8px;text-align:right">Hit</td><td style="padding:3px 8px;text-align:right">Avg ret</td><td style="padding:3px 8px;text-align:right">vs SPY</td><td style="padding:3px 8px;text-align:right">vs sector</td><td style="padding:3px 8px;text-align:right">vs peers</td></tr>
      ${agedChannels.slice(0, 8).map((c) =>
        `<tr><td style="padding:3px 8px">${escapeHtml(c.channel)}${c.picks < 4 ? ` <span style="color:#9ca3af;font-size:11px">thin</span>` : ""}${c.inheritedPicks > 0 ? ` <span style="color:#9ca3af;font-size:11px" title="credited from the ticker's first sighting, not this channel's own first mention">${c.inheritedPicks}/${c.picks} inherited</span>` : ""}${c.alphaPicks < c.picks ? ` <span style="color:#9ca3af;font-size:11px" title="picks with a SPY baseline; the rest are excluded from vs SPY">${c.alphaPicks}/${c.picks} vs-SPY</span>` : ""}${c.closedPicks > 0 ? ` <span style="color:#9ca3af;font-size:11px" title="credits frozen at the channel's own AVOID call — measured to that close, not to today">${c.closedPicks} closed</span>` : ""}${c.pendingPicks > 0 ? ` <span style="color:#9ca3af;font-size:11px" title="window not finished (no avoid yet, under 30 days old) — excluded from every stat on this row">${c.pendingPicks} pending</span>` : ""}${c.medianHoldDays != null ? ` <span style="color:#9ca3af;font-size:11px" title="median days held; earliest-wins means windows are NOT uniform, capped at 30">~${c.medianHoldDays}d</span>` : ""}</td><td style="padding:3px 8px;text-align:right">${c.picks}</td><td style="padding:3px 8px;text-align:right">${c.hitRatePct.toFixed(0)}%</td><td style="padding:3px 8px;text-align:right;color:${c.avgReturnPct >= 0 ? "#059669" : "#dc2626"}">${c.avgReturnPct >= 0 ? "+" : ""}${c.avgReturnPct.toFixed(1)}%</td><td style="padding:3px 8px;text-align:right;font-weight:bold;color:${c.avgAlphaPct == null ? "#9ca3af" : c.avgAlphaPct >= 0 ? "#059669" : "#dc2626"}">${c.avgAlphaPct != null ? `${c.avgAlphaPct >= 0 ? "+" : ""}${c.avgAlphaPct.toFixed(1)}%` : "—"}</td>` +
        `<td style="padding:3px 8px;text-align:right;font-weight:bold;color:${c.avgSectorAlphaPct == null ? "#9ca3af" : c.avgSectorAlphaPct >= 0 ? "#059669" : "#dc2626"}">${c.avgSectorAlphaPct != null ? `${c.avgSectorAlphaPct >= 0 ? "+" : ""}${c.avgSectorAlphaPct.toFixed(1)}%` : "—"}${c.sectorPicks > 0 && c.sectorPicks < c.picks ? `<span style="color:#9ca3af;font-size:10px"> ${c.sectorPicks}/${c.picks}</span>` : ""}</td>` +
        `<td style="padding:3px 8px;text-align:right;color:${c.avgPeerRelPct == null ? "#9ca3af" : c.avgPeerRelPct >= 0 ? "#059669" : "#dc2626"}">${c.avgPeerRelPct != null ? `${c.avgPeerRelPct >= 0 ? "+" : ""}${c.avgPeerRelPct.toFixed(1)}%` : "—"}</td></tr>` +
        // The constituents, so a hit rate can be checked against what the channel actually named.
        // Winners first; green/red per pick. Capped so one watchlist video naming 17 tickers cannot
        // swamp the email — the overflow count stays visible rather than the list silently ending.
        `<tr><td colspan="7" style="padding:0 8px 6px 8px;font-size:11px;color:#6b7280;line-height:1.6">${
          c.tickerReturns.slice(0, LEDGER_PICKS_SHOWN).map(t =>
            `<span style="color:${t.retPct >= 0 ? "#059669" : "#dc2626"}">${escapeHtml(t.ticker)} ${t.retPct >= 0 ? "+" : ""}${t.retPct.toFixed(0)}%${t.closed ? "⏹" : ""}</span>`
          ).join(" · ")
        }${c.tickerReturns.length > LEDGER_PICKS_SHOWN ? ` <span style="color:#9ca3af">+${c.tickerReturns.length - LEDGER_PICKS_SHOWN} more</span>` : ""}</td></tr>`
      ).join("")}
    </table>
    <p style="margin:6px 0 0;font-size:11px;color:#9ca3af"><strong>vs SPY</strong> = average return above/below the S&amp;P over each pick's own window — the real edge, stripped of the market's move (channels are ranked by it). Each pick is measured from the first close after the channel named it until the EARLIER of its own ⏹avoid call or 30 days, so a channel is neither charged for moves after it said get out nor credited for drift it never called. Unfinished windows are excluded and shown as "pending". <strong>Below the buy floor</strong> (net 1-2, tracked but never bought): ${(() => {
      const rows = ledgerBelowFloor;
      const n = rows.reduce((a, c) => a + c.picks, 0);
      if (n === 0) return "no picks yet";
      const w = (sel: (c: ChannelStats) => number | null) => {
        let num = 0, den = 0;
        for (const c of rows) { const v = sel(c); if (v != null) { num += v * c.picks; den += c.picks; } }
        return den ? num / den : null;
      };
      const sec = w(c => c.avgSectorAlphaPct);
      const above = ledgerChannels.reduce((a, c) => a + c.picks, 0);
      return `${n} picks vs ${above} at or above it; vs sector ${sec != null ? `${sec >= 0 ? "+" : ""}${sec.toFixed(1)}%` : "—"}. If this is not clearly WORSE than the ranked rows above, the floor is not earning its keep.`;
    })()}<br/><br/><strong>vs sector</strong> = the same, against the pick's OWN sector ETF — these picks are mostly AI/semis, so vs-SPY leaves a large common factor in, which is both why the noise is high and why the picks are correlated. Channels are RANKED by it. <strong>vs peers</strong> = against the average pick whose window overlaps, which differences out the regime entirely. Small, correlated samples — a ranking hint, not a verdict; "thin" = very few picks.</p>`}
  </div>`
    : ""}

  ${usageLine ? `<p style="margin:0 0 16px;font-size:12px;color:#6b7280">💲 ${escapeHtml(usageLine)}</p>` : ""}
  ${earnedLine ? `<p style="margin:0 0 16px;font-size:12px;color:#6b7280">📺 ${escapeHtml(earnedLine)}</p>` : ""}
  ${paperLine ? `<p style="margin:0 0 16px;font-size:12px;color:#6b7280">🧪 ${escapeHtml(paperLine)}</p>` : ""}

  ${signalBuysLogged > 0
    ? `<div style="background:#f0fdf4;border-left:4px solid #10b981;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🔬 Signal ledger — which entry signals work:</strong>
    ${suspectSplits.length ? `<p style="margin:6px 0 0;font-size:13px;color:#b45309">⚠️ Possible unadjusted split — counted, but check and set its factor (scripts/set-split-factor.ts): ${suspectSplits.join(", ")}</p>` : ""}
    ${signalStats.length === 0
      ? `<p style="margin:6px 0 0;font-size:13px;color:#6b7280">Logged ${signalBuysLogged} buy${signalBuysLogged === 1 ? "" : "s"} — forward returns accumulate over the coming days.</p>`
      : `<table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:13px">
      <tr style="color:#6b7280"><td style="padding:3px 8px">Signal at buy</td><td style="padding:3px 8px;text-align:right">Buys</td><td style="padding:3px 8px;text-align:right">Hit</td><td style="padding:3px 8px;text-align:right">Avg ret</td><td style="padding:3px 8px;text-align:right">vs avg pick</td></tr>
      ${signalStats.slice(0, 8).map((s) =>
        `<tr><td style="padding:3px 8px">${s.signal}${s.picks < 4 ? ` <span style="color:#9ca3af;font-size:11px">thin</span>` : ""}</td><td style="padding:3px 8px;text-align:right">${s.picks}</td><td style="padding:3px 8px;text-align:right">${s.hitRatePct.toFixed(0)}%</td><td style="padding:3px 8px;text-align:right;color:${s.avgReturnPct >= 0 ? "#059669" : "#dc2626"}">${s.avgReturnPct >= 0 ? "+" : ""}${s.avgReturnPct.toFixed(1)}%</td><td style="padding:3px 8px;text-align:right;font-weight:bold;color:${s.vsBaselinePct >= 0 ? "#059669" : "#dc2626"}">${s.vsBaselinePct >= 0 ? "+" : ""}${s.vsBaselinePct.toFixed(1)}%</td></tr>`
      ).join("")}
    </table>
    <p style="margin:6px 0 0;font-size:11px;color:#9ca3af"><strong>vs avg pick</strong> = a signal's buys' average forward return minus the average over ALL buys (positive = the signal beat the typical pick; ranked by it). From our own trades, measured forward — small, mixed-horizon samples early, so a hint not a verdict.</p>`}
  </div>`
    : ""}

  ${exitsLogged > 0
    ? `<div style="background:#fef2f2;border-left:4px solid #ef4444;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🚪 Exit ledger — which reasons for SELLING work:</strong>
    ${exitTriggers.length === 0
      ? `<p style="margin:6px 0 0;font-size:13px;color:#6b7280">Logged ${exitsLogged} exit${exitsLogged === 1 ? "" : "s"} — post-exit moves accumulate over the coming days.</p>`
      : `<table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:13px">
      <tr style="color:#6b7280"><td style="padding:3px 8px">Reason for selling</td><td style="padding:3px 8px;text-align:right">Exits</td><td style="padding:3px 8px;text-align:right">Avoided</td><td style="padding:3px 8px;text-align:right">Move after</td><td style="padding:3px 8px;text-align:right">Best / worst</td></tr>
      ${exitTriggers.slice(0, 8).map((t) =>
        // COLOURS ARE INVERTED vs every other table in this email, on purpose: a fall AFTER we sold
        // is a GOOD exit. Getting this wrong would flip the meaning of the whole block.
        `<tr><td style="padding:3px 8px">${escapeHtml(t.trigger)}${t.exits < 4 ? ` <span style="color:#9ca3af;font-size:11px">thin</span>` : ""}</td><td style="padding:3px 8px;text-align:right">${t.exits}</td><td style="padding:3px 8px;text-align:right">${t.avoidedRatePct.toFixed(0)}%</td><td style="padding:3px 8px;text-align:right;font-weight:bold;color:${t.avgReturnPct <= 0 ? "#059669" : "#dc2626"}">${t.avgReturnPct >= 0 ? "+" : ""}${t.avgReturnPct.toFixed(1)}%</td><td style="padding:3px 8px;text-align:right;color:#6b7280">${escapeHtml(t.bestExit)} / ${escapeHtml(t.worstExit)}</td></tr>`
      ).join("")}
    </table>
    <p style="margin:6px 0 0;font-size:11px;color:#9ca3af"><strong>READ THIS TABLE BACKWARDS from the others.</strong> <strong>Move after</strong> is the name's return SINCE we sold, so NEGATIVE (green) is a GOOD exit — the fall was avoided — and positive (red) means the name ran away after we left. <strong>Avoided</strong> is the share of that reason's exits the price fell after. The counterfactual is HOLDING, not whatever the proceeds bought instead, so this says whether a REASON to sell has edge, not whether the rotation paid. No horizon yet: a months-old exit and a days-old one are pooled, which flatters nothing but makes every trigger look worse in a rising market. Small samples — a hint, not a verdict.</p>`}
  </div>`
    : ""}

  ${verifyResult ? `<div style="background:${verifyResult.status === "ok" ? "#ecfdf5" : verifyResult.status === "discrepancy" ? "#fef3c7" : "#f3f4f6"};border-left:4px solid ${verifyResult.status === "ok" ? "#10b981" : verifyResult.status === "discrepancy" ? "#f59e0b" : "#9ca3af"};padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>Live Robinhood verify: ${verifyResult.status.toUpperCase()}</strong>
    ${verifyResult.diff?.cashDiff != null ? `<p style="margin:6px 0 0;font-size:13px">Cash diff: ${verifyResult.diff.cashDiff >= 0 ? "+" : ""}$${verifyResult.diff.cashDiff.toFixed(2)} | Value diff: ${verifyResult.diff.valueDiff != null ? `${verifyResult.diff.valueDiff >= 0 ? "+" : ""}$${verifyResult.diff.valueDiff.toFixed(2)}` : "—"}</p>` : ""}
    ${verifyResult.status !== "ok" && verifyResult.discrepancies.length > 0 ? `<ul style="margin:8px 0 0;padding-left:20px;font-size:13px">${verifyResult.discrepancies.map(d => `<li>${d}</li>`).join("")}</ul>` : ""}
    ${verifyResult.ownerTradeHints?.length ? `<p style="margin:8px 0 0;font-size:13px;color:#374151"><strong>Probably your own trade:</strong></p><ul style="margin:4px 0 0;padding-left:20px;font-size:13px;color:#374151">${verifyResult.ownerTradeHints.map(d => `<li>${d}</li>`).join("")}</ul>` : ""}
    <p style="margin:6px 0 0;font-size:11px;color:#6b7280">MCP: balance=${verifyResult.mcpAvailable?.balance} positions=${verifyResult.mcpAvailable?.positions} orders=${verifyResult.mcpAvailable?.orders}</p>
  </div>` : `<div style="background:#f3f4f6;border-left:4px solid #9ca3af;padding:12px 16px;margin-bottom:16px;border-radius:4px"><strong>Live verify:</strong> skipped — endpoint unavailable</div>`}

  ${slippage.length > 0 ? `<div style="background:#f8fafc;border-left:4px solid #64748b;padding:12px 16px;margin-bottom:16px;border-radius:4px">
    <strong>🧾 Execution cost (slippage):</strong>
    <table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:13px">
      <tr style="color:#6b7280"><td style="padding:3px 8px">Side</td><td style="padding:3px 8px;text-align:right">Fills</td><td style="padding:3px 8px;text-align:right">Mean</td><td style="padding:3px 8px;text-align:right">Median</td><td style="padding:3px 8px;text-align:right">± SE</td><td style="padding:3px 8px;text-align:right">Worst</td></tr>
      ${slippage.map(x => `<tr><td style="padding:3px 8px">${x.side}${x.significant ? ` <span style="color:#dc2626;font-size:11px">real</span>` : ` <span style="color:#9ca3af;font-size:11px">noise</span>`}</td><td style="padding:3px 8px;text-align:right">${x.fills}</td><td style="padding:3px 8px;text-align:right;font-weight:bold;color:${x.meanBps > 0 ? "#dc2626" : "#059669"}">${x.meanBps >= 0 ? "+" : ""}${x.meanBps.toFixed(1)}bp</td><td style="padding:3px 8px;text-align:right">${x.medianBps >= 0 ? "+" : ""}${x.medianBps.toFixed(1)}bp</td><td style="padding:3px 8px;text-align:right;color:#6b7280">${Number.isFinite(x.seBps) ? `${x.seBps.toFixed(1)}` : "—"}</td><td style="padding:3px 8px;text-align:right;color:#6b7280">${escapeHtml(x.worst)}</td></tr>`).join("")}
    </table>
    <p style="margin:6px 0 0;font-size:11px;color:#9ca3af">POSITIVE = worse execution, on both sides (a buy filled above the decision price, or a sell filled below it). Measured fill vs the quote the decision was made on. "real" = mean is more than 1.96 SE from zero; until then it is noise and should not be acted on. Inferred sells are excluded — their price is our own reconstruction, not a broker fill.</p>
  </div>` : ""}

  ${todayRun?.summary
    ? `<div style="background:#f3f4f6;padding:12px 16px;border-radius:4px;margin-bottom:16px">
    <strong>Run summary:</strong>
    <p style="margin:8px 0 0;white-space:pre-wrap;font-size:13px">${formatSummaryForEmail(todayRun.summary)}</p>
  </div>`
    : ""}

  <p style="font-size:12px;color:#9ca3af;margin-top:24px">
    Sent by Vercel cron at 8am PT — no Mac required.<br/>
    ${privateUrl
      ? `<a href="${privateUrl}">Open private dashboard</a> &nbsp;·&nbsp; <a href="${dashboardUrl}">public view</a><br/>
    <span style="color:#9ca3af">One-time login link — works once, expires in 12 hours. If it shows a login screen, the link was already used (a mail scanner or preview fetch can consume it) — use your dashboard key that time.</span>`
      : `<a href="${dashboardUrl}">Open dashboard</a>`}
  </p>
</div>`;

  // The already-sent short-circuit + force are handled at the top of the handler. If we reach here we
  // either haven't emailed today or force=true — so always send.
  const subject = `Robinhood Agent — ${today} ${needsAttention ? "⚠️ NEEDS ATTENTION" : "✅ HEALTHY"}`;
  const emailSent = await sendEmail(subject, html);
  if (emailSent && !force) await markAutopilotSent(today);
  // Persist the reviewer output as the cloud fixer's work list (it reads this endpoint AFTER the
  // email sent → the skip path returns these). Store regardless of email success so it's never lost.
  // allIssues, not `issues` — the cloud fixer's work list keeps the SAME contents it always had.
  // Only the dispatch DECISION is narrowed (see cloudWorthDispatching); on the days the agent does
  // run, withholding the soft heuristic would just deprive it of context it used to have.
  await storeAutopilotConcerns(today, { date: today, status: statusLabel, reviewConcerns, issues: allIssues, autoFixed, verifyStatus: verifyResult?.status ?? "skipped" });

  // Trigger the cloud code-fixer immediately, but ONLY on the scheduled cron run
  // (vercel.json sets ?cloudDispatch=1) and ONLY when a fresh email just went out.
  // The once-per-day email dedup makes this fire at most once/day, and the cloud
  // agent's own bare-path reads of this endpoint never re-trigger it (no loop).
  // Cost gate: the cloud agent is a full (Sonnet) Claude Code run — by far the largest line on
  // the Anthropic bill, and API-billed separately from the Max subscription.
  //
  // 2026-09-02 RECALIBRATION. This gate was written to fire "~1-in-5 days". It actually fired on
  // 30 of ~30 trading days (Jul 16 – Sep 1), i.e. every weekday, because it keyed off
  // `needsAttention` — which is deliberately broad for the EMAIL and was held permanently true by
  // two things that occur on ordinary days:
  //   1. `seriousConcerns` = every reviewer concern above "low". The skeptical reviewer is an LLM
  //      asked to be skeptical; it reliably produces a medium every single run. Medium is "worth
  //      your glance", not "a machine should go rewrite code about it."
  //   2. The "no trades executed but buying power > $50" heuristic, which fires whenever the agent
  //      correctly stands pat — an explicitly valid outcome. Now in `softIssues` (email only).
  // Combined with run length growing 2.4-5min (July) to 19-45min (late Aug), that is the bill.
  //
  // The gate now requires something CONCRETE: a deterministic issue (cron missing, verify
  // discrepancy, decided-vs-executed gap, impossible derived number), a HIGH-severity judgment
  // from the reviewer or reconciler, live data that doesn't match, or a self-healed morning.
  // Medium/low concerns still reach you in the email and are still recorded — they just no longer
  // spend money by themselves. If a medium turns out to matter, it recurs, and a recurring one is
  // exactly what gets promoted to high (or handled by you) rather than silently re-worked daily.
  const highConcerns = reviewConcerns.filter((c) => c.severity === "high");
  const highReconcile = reconcileFindings.filter((f) => f.severity === "high");
  const cloudWorthDispatching =
    issues.length > 0 ||
    highConcerns.length > 0 ||
    highReconcile.length > 0 ||
    (verifyResult != null && verifyResult.status !== "ok") ||
    selfHealed;
  const cloudDispatch = new URL(request.url).searchParams.get("cloudDispatch") === "1";
  let cloudDispatched: { ok: boolean; detail: string; status: number } | null = null;
  if (cloudDispatch && emailSent && cloudWorthDispatching) {
    cloudDispatched = await dispatchCloudAgent();
    console.log("CLOUD_DISPATCH", cloudDispatched);
    // Make a dispatch failure LOUD. It's otherwise swallowed (non-fatal by design) and there's
    // no schedule fallback, so an expired/revoked GH_DISPATCH_TOKEN would silently kill the cloud
    // autopilot with no warning (the "silent self-heal masks a failure" class). Alert instead.
    if (!cloudDispatched.ok) {
      // Distinguish a TRANSIENT GitHub blip (5xx / network — already retried 3×) from a real TOKEN
      // problem (401/403), so a GitHub hiccup doesn't cry "regenerate the PAT".
      const transient = cloudDispatched.status >= 500 || cloudDispatched.status < 0;
      await sendAlert(
        transient
          ? "ℹ️ Autopilot cloud-dispatch skipped (transient GitHub error)"
          : "⚠️ Autopilot cloud-dispatch FAILED — check GH_DISPATCH_TOKEN",
        transient
          ? `GitHub's workflow-dispatch API returned a transient error (${cloudDispatched.detail}) even after 3 retries — GitHub Actions was briefly unavailable. Today's cloud autopilot (deep verification, skeptical reviewer, Autopilot Journal, propose-mode PRs) did NOT run; it resumes automatically on the next weekday cron. NO ACTION NEEDED unless this recurs across multiple days — then check https://www.githubstatus.com and the GH_DISPATCH_TOKEN.`
          : `The Vercel /api/autopilot cron could not trigger the GitHub autopilot workflow (dispatch result: ${cloudDispatched.detail}). Until fixed, the cloud autopilot — deep verification, skeptical reviewer, Autopilot Journal, and propose-mode PRs — will NOT run, and there is no schedule fallback. A 4xx here is a token/perms problem: most likely GH_DISPATCH_TOKEN expired/revoked (HTTP 401/403) or the env var is missing. Fix: regenerate the PAT with the 'repo' scope, update GH_DISPATCH_TOKEN in the Vercel project env (Production) + .env.local, then redeploy.`,
      );
    }
  } else if (cloudDispatch && emailSent) {
    // Clean HEALTHY run — deliberately skipped the cloud agent to save cost. Logged so the
    // skip is visible (not a silent dispatch failure) and distinguishable in the logs.
    console.log("CLOUD_DISPATCH_SKIPPED", { reason: "clean run, nothing actionable for the cloud agent" });
  }

  return Response.json({
    date: today,
    status: statusLabel,
    ranToday: todayRun !== null,
    selfHealed,
    autoFixed,
    trades: trades.length,
    buys: buys.length,
    sells: sells.length,
    totalValue,
    issues: allIssues, // unchanged response surface — see storeAutopilotConcerns above
    reviewConcerns,
    verifyStatus: verifyResult?.status ?? "skipped",
    emailSent,
    cloudDispatched,
    cloudDispatchSkipped: cloudDispatch && emailSent && !cloudWorthDispatching,
  });
}
