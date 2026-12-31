import { describe, test, expect } from "bun:test";
import { spyTrend, spyTrendReport, SPY_TREND_DAYS, type SpyTrendState } from "@/lib/spy-trend";

const day = (i: number) => Date.UTC(2026, 0, 2, 14, 30) / 1000 + i * 86_400;   // Yahoo stamps a daily bar at the 9:30 ET open
function bars(closes: (number | null)[]) { return { ts: closes.map((_, i) => day(i)), closes }; }
const LATER = day(400);   // "now" well after every synthetic bar
const flat = (n: number, v = 100) => Array(n).fill(v) as number[];

describe("SPY trend warning (owner email, not a trading input)", () => {
  test("needs a full 100 closes; nulls do not count toward them", () => {
    expect(spyTrend(bars(flat(SPY_TREND_DAYS - 1)), LATER)).toBeNull();
    expect(spyTrend(bars([...flat(SPY_TREND_DAYS - 1), null]), LATER)).toBeNull();
    expect(spyTrend(null)).toBeNull();
    const t = spyTrend(bars([...flat(SPY_TREND_DAYS - 1), 90]), LATER)!;
    expect(t.above).toBe(false);
    expect(t.pct).toBeLessThan(0);
  });

  const below = spyTrend(bars([...flat(SPY_TREND_DAYS - 1), 90]), LATER)!;
  const above = spyTrend(bars([...flat(SPY_TREND_DAYS - 1), 110]), LATER)!;
  const wasAbove: SpyTrendState = { above: true, since: "2026-09-01", changedOn: "2026-09-01" };
  const wasBelow: SpyTrendState = { above: false, since: "2026-11-20", changedOn: "2026-11-20" };

  test("today's unfinished bar is never treated as a close", () => {
    // 100 completed closes at 100, then today's live bar at 90 (11:00 ET, mid-session).
    const b = bars([...flat(SPY_TREND_DAYS), 90]);
    const t = spyTrend(b, b.ts[b.ts.length - 1] + 90 * 60)!;
    expect(t.above).toBe(true);
    expect(t.close).toBe(100);
    // and with only 99 completed closes + today's bar, there is not enough history
    const c = bars([...flat(SPY_TREND_DAYS - 1), 90]);
    expect(spyTrend(c, c.ts[c.ts.length - 1] + 90 * 60)).toBeNull();
  });

  test("crossing below is a warning, and stays one on a same-day re-run", () => {
    const r = spyTrendReport(below, wasAbove, "2026-12-03");
    expect(r.line.startsWith("⚠ SPY closed BELOW")).toBe(true);
    expect(r.state).toEqual({ above: false, since: below.date, changedOn: "2026-12-03" });
    expect(spyTrendReport(below, r.state, "2026-12-03").line.startsWith("⚠")).toBe(true);
    expect(spyTrendReport(below, r.state, "2026-12-04").line).toContain("still below");
  });

  test("recovery is reported once; above with no change says nothing", () => {
    const r = spyTrendReport(above, wasBelow, "2026-12-03");
    expect(r.line).toContain("back ABOVE");
    expect(r.line).toContain("below since 2026-11-20");
    expect(spyTrendReport(above, r.state, "2026-12-04").line).toBe("");
    expect(spyTrendReport(above, wasAbove, "2026-12-03").line).toBe("");
  });

  test("no known previous side never claims a crossing (first run / failed read)", () => {
    expect(spyTrendReport(below, null, "2026-12-03").line).not.toContain("closed BELOW");
    expect(spyTrendReport(below, null, "2026-12-03").line).toContain("SPY is below its");
    expect(spyTrendReport(above, null, "2026-12-03").line).toBe("");
    // first sight while below: no invented "since"; the next day still has none
    const first = spyTrendReport(below, null, "2026-12-03").state;
    expect(first.since).toBe("");
    expect(spyTrendReport(below, first, "2026-12-04").line).not.toContain("since");
  });

  test("the email shows it; the trade route reads the trend ONLY for the rules book (2026-12-31)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(import.meta.dir, "..");
    expect(readFileSync(join(root, "app/api/autopilot/route.ts"), "utf8")).toContain("${escapeHtml(spyLine)}");
    // The owner approved the trend filter as a TRADING input for the rules-only book. Every use in
    // the trade route must sit inside the rules-book path, never in the model's decision path.
    const src = readFileSync(join(root, "app/api/trade/route.ts"), "utf8");
    const uses = [...src.matchAll(/spyTrend\(/g)].map(m => m.index!);
    const start = src.indexOf('url.searchParams.get("rulesPreview") === "1"');
    const end = src.indexOf("// ── DRY RUN ──", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(uses.length).toBeGreaterThan(0);
    for (const i of uses) expect(i > start && i < end).toBe(true);
    // Only the measurement is imported — none of the email/state machinery.
    for (const id of ["spyTrendLine", "spyTrendReport", "SPY_TREND_DAYS", "SpyTrendState"]) expect(src).not.toContain(id);
    expect(src).toContain('import { spyTrend } from "@/lib/spy-trend";');
  });
});
