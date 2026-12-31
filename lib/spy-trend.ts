// SPY TREND — the 8am email warning, AND (since 2026-12-31) the trend filter of the rules-only main
// book (lib/rules-book: all cash while SPY is below its 100-day average), which the owner approved
// after it passed the pre-set backtest bar. The email half below is information only; spyTrend() is
// the shared measurement.
//
// The trade model already sees a RISK-OFF line in its prompt (lib/market-data formatMarketContext),
// but nothing told the OWNER. This says, the same day, when SPY closes below its 100-day average,
// when it recovers, and how far below it is while it stays there. It changes no trade: deciding
// whether to do anything about a falling market stays the owner's call (2026-12-02).
//
// Measured on COMPLETED closes only. The autopilot runs at 11:00 ET, mid-session, when Yahoo's last
// daily bar is today's UNFINISHED one: that price is not a close, and storing it would turn a
// midday dip into a remembered "crossing". So any bar dated today (ET) is dropped. A full 100
// closes are required — a shorter window is a different, jumpier average, so it says "unavailable".

import { redisCommand } from "@/lib/run-store";
import { fetchDailyBars, type DatedBars } from "@/lib/market-data";

export const SPY_TREND_DAYS = 100;
const STATE_KEY = "robinhood:spy-trend-state";

export interface SpyTrend { above: boolean; close: number; ma: number; pct: number; date: string }
export interface SpyTrendState { above: boolean; since: string; changedOn: string }

/** Last close vs the average of the last SPY_TREND_DAYS closes. null when there are not enough. */
const etDate = (sec: number) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
export function spyTrend(bars: DatedBars | null, nowSec: number = Date.now() / 1000): SpyTrend | null {
  if (!bars) return null;
  const todayEt = etDate(nowSec);
  const pts: { ts: number; c: number }[] = [];
  bars.ts.forEach((ts, i) => { const c = bars.closes[i]; if (c != null && c > 0 && etDate(ts) < todayEt) pts.push({ ts, c }); });
  if (pts.length < SPY_TREND_DAYS) return null;
  const win = pts.slice(-SPY_TREND_DAYS);
  const ma = win.reduce((s, p) => s + p.c, 0) / win.length;
  const last = win[win.length - 1];
  const date = etDate(last.ts);
  return { above: last.c >= ma, close: last.c, ma, pct: (last.c / ma - 1) * 100, date };
}

/**
 * Next stored state and the email line. `prev` null = no usable memory (first run or a failed read):
 * the line then states where SPY is but never claims it CROSSED, which needs a known previous side.
 * A crossing keeps being reported for the rest of the day it was seen (changedOn), so a re-run of
 * the autopilot after a failed send cannot swallow it.
 */
export function spyTrendReport(now: SpyTrend, prev: SpyTrendState | null, today: string): { state: SpyTrendState; line: string } {
  const pct = `${Math.abs(now.pct).toFixed(1)}%`;
  const crossed = prev != null && prev.above !== now.above;
  const state: SpyTrendState = crossed || !prev
    // since = the close where we SAW it change; "" when it was already on this side at first sight.
    ? { above: now.above, since: crossed ? now.date : "", changedOn: crossed ? today : "" }
    : prev;
  const fresh = crossed || state.changedOn === today;
  let line: string;
  if (!now.above) {
    line = fresh
      ? `⚠ SPY closed BELOW its ${SPY_TREND_DAYS}-day average (${pct} under, close ${now.date}). The market's trend has turned down. The agent does not move to cash on this; whether to do anything is your call.`
      : prev ? `SPY is still below its ${SPY_TREND_DAYS}-day average: ${pct} under${state.since ? ` (below since ${state.since})` : ""}.`
        : `SPY is below its ${SPY_TREND_DAYS}-day average: ${pct} under (close ${now.date}). The agent does not move to cash on this; you will get a ✓ line when it closes back above.`;
  } else {
    line = fresh && prev != null
      ? `✓ SPY closed back ABOVE its ${SPY_TREND_DAYS}-day average (${pct} over, close ${now.date})${prev.since ? `, after being below since ${prev.since}` : ""}.`
      : "";   // above and nothing changed: say nothing
  }
  return { state, line };
}

function parseState(raw: unknown): SpyTrendState | null {
  if (typeof raw !== "string") return null;
  try {
    const s = JSON.parse(raw) as Partial<SpyTrendState>;
    return typeof s.above === "boolean" && typeof s.since === "string" && typeof s.changedOn === "string" ? s as SpyTrendState : null;
  } catch { return null; }
}

/** The email line ("" when SPY is above and nothing changed). Never throws. */
export async function spyTrendLine(today: string): Promise<string> {
  const now = spyTrend(await fetchDailyBars("SPY", "6mo"));
  if (!now) return `SPY trend check unavailable today (could not get ${SPY_TREND_DAYS} daily closes).`;
  // A FAILED read is not "no memory": overwriting the state then would lose a crossing for good and
  // reset "below since". Report the level without a crossing claim, and leave the state untouched.
  let raw: unknown;
  try { raw = await redisCommand("GET", STATE_KEY); } catch { raw = undefined; }
  // An unparseable stored value is treated like a failed read too: overwriting it would drop the
  // "below since" date for good.
  const prev = typeof raw === "string" ? parseState(raw) : null;
  const readOk = raw === null || prev != null;
  const { state, line } = spyTrendReport(now, prev, today);
  if (readOk) { try { await redisCommand("SET", STATE_KEY, JSON.stringify(state)); } catch { /* retried next run */ } }
  return line;
}
