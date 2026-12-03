"use client";

import React, { useState } from "react";

// Dated strategy updates, shown as tabs so the banner stays one note tall. NEWEST FIRST: the first
// entry is the tab selected on load, so a new update goes at the top of this list.
const em = { color: "#e5e5e5", fontWeight: 600 } as const;
const NOTES: { date: string; label: string; body: React.ReactNode }[] = [
  {
    date: "2026-12-02",
    label: "Influencer votes",
    body: <>
      The influencer sleeve used to buy a stock once at least 2 different YouTube channels recommended it. <span style={em}>Now only channels that have earned it count.</span> A channel earns a vote once at least 8 of its strong buy calls (the ones that would have been buyable) have been scored against their own sector, and on average they beat it. A buy still needs 2 such channels. The reason: the picks of all seven channels we follow trail the S&amp;P 500, and a stock that rises with its whole sector says nothing about the channel that picked it. On 12-02 no channel had earned a vote, so <span style={em}>the sleeve is in effect paused</span> and will stay in cash rather than buy. The ledger keeps scoring every channel, and one that builds the record starts counting again on its own. The list is rebuilt each weekday morning, but only from complete price data; a morning with gaps keeps the last complete list, and once that is more than 5 days old no channel counts. Holdings and their stops are unchanged, and the YouTube tag shown on main-book names (🎬INFL) still reflects all channels.
    </>,
  },
  {
    date: "2026-11-05",
    label: "Main-book stops",
    body: <>
      Two changes to when the main book sells a falling stock. <span style={em}>(1) No more selling just for being 10% under cost.</span> The agent used to sell a holding more than 10% below its buy price unless it could name a reason to keep it. In a 1999–2026 backtest that rule cost about 2 points a year, and the stocks it sold went on to beat the S&amp;P 500 over the next 60 days, so it is gone. A loss on its own is no longer a reason to sell; bad news, a downgrade or dropping off the shortlist still are. <span style={em}>(2) The same-day −10% crash stop now looks at the sector.</span> A stock down 10% or more in a day is sold only if it also fell at least 10 points more than the other S&amp;P stocks in its sector. A stock falling along with its whole sector is held. This came from 11-05, when the stop sold MU and BE at the low of a sector-wide drop. In the backtest this version beat the plain −10% stop by roughly 1 point a year, but the result is not statistically reliable and nearly all of the gain came before 2012. The influencer sleeve&apos;s stops are unchanged.
    </>,
  },
  {
    date: "2026-10-28",
    label: "Buying into earnings",
    body: <>
      The agent used to skip buying any stock reporting earnings within 3 days, in both books. A 2004–2026 backtest found that rule made no difference (+7.34% vs +7.39% a year), so a stock with a strong beat record (at least 4 quarters on record, beating estimates in three-quarters or more of them, by +5% or more on average) may now be bought just before it reports. Every other stock is still skipped, including one whose record we cannot fetch. It is the same bar the agent already used as a reason to keep a holding through its report.
    </>,
  },
  {
    date: "2026-10-26",
    label: "Sector caps",
    body: <>
      Each sector may hold at most 3× its weight in the S&amp;P 500, replacing the flat 40%-per-sector cap. In practice Technology may hold up to 3 names (~60% of the book), Financials and Health Care 2, every other sector 1 (~20%). Big sectors loosen and small ones tighten, so a sector the market barely holds (Energy, ~4%) can no longer become 40% of this book. Buy-side only: it limits new buys and never forces a sale. In a 1999–2026 backtest it beat the flat cap (+11.4% vs +9.0% a year, similar worst drop), but all of that edge came from the tech-led 2013–2026 years; in 1999–2012 it did slightly worse. In effect it is a bet that technology keeps leading.
    </>,
  },
  {
    date: "2026-07-09",
    label: "Quality-momentum",
    body: <>
      The main book switched to a <span style={em}>quality-momentum</span> strategy: rank the S&amp;P 500 by 12-month momentum (skipping the most recent month), keep only above-median-quality names (profitability &amp; low debt, from SEC filings), cap each sector (40% at the time — see the 2026-10-26 tab), and hold ~6 high-conviction names chosen from that shortlist with insider buys, analyst actions, fresh news and sector rotation as tie-breakers. The YouTube-influencer sleeve is unchanged.
    </>,
  },
];

export function StrategyNotes() {
  const [active, setActive] = useState(0);
  const note = NOTES[active];
  return (
    <div style={{ background: "#111", border: "1px solid #222", borderLeft: "3px solid #3b6ea5", borderRadius: 8, padding: "10px 16px 12px", marginBottom: 20, fontSize: 13, lineHeight: 1.6, color: "#bbb" }}>
      <div role="tablist" aria-label="Strategy updates" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginBottom: 8 }}>
        <span style={{ color: "#888", fontSize: 12, marginRight: 4 }}>Strategy updates</span>
        {NOTES.map((n, i) => (
          <button
            key={n.date}
            role="tab"
            aria-selected={i === active}
            onClick={() => setActive(i)}
            style={{
              background: i === active ? "#1d2a3a" : "transparent",
              border: `1px solid ${i === active ? "#3b6ea5" : "#2a2a2a"}`,
              color: i === active ? "#e5e5e5" : "#999",
              borderRadius: 6, padding: "2px 10px", fontSize: 12, cursor: "pointer", fontFamily: "inherit",
            }}
          >
            {n.date.slice(5)} · {n.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        <span style={{ color: "#e5e5e5", fontWeight: 700 }}>{note.date} — </span>
        <span style={em}>{note.label}.</span> {note.body}
      </div>
    </div>
  );
}
