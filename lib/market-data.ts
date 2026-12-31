import { sectorMaxNames } from "./sector-cap";
import { SP500_UNIVERSE } from "./strategy";
import { STOCK_INDUSTRY } from "./stock-industry";
import { formatNewsTag } from "./news-tag";
import { formatAnalystTag, ANALYST_LOOKBACK_DAYS } from "./analyst-tag";
import { getInsiderBuys, type InsiderBuy } from "./insider";
import { fetchAnalystRatings, type AnalystRating, type AnalystFeedStatus } from "./analyst";
import { fetchUpcomingEarnings, formatPostEarnings, formatEarningsRecord, IMMINENT_EARNINGS_DAYS } from "./earnings";
import { INFLUENCER_BUY_FLOOR } from "./influencer-signals";
import { isMarketHoliday } from "./holidays";

export type { InsiderBuy, AnalystRating };

export const SECTOR_ETFS: Record<string, string> = {
  XLK:  "Technology",
  XLC:  "Comm Svcs",
  XLF:  "Financials",
  XLV:  "Health Care",
  XLI:  "Industrials",
  XLY:  "Cons Discret",
  XLP:  "Cons Staples",
  XLE:  "Energy",
  XLB:  "Materials",
  XLRE: "Real Estate",
  XLU:  "Utilities",
};

/** Sector, refined to INDUSTRY where the directory has one — the granularity the sleeve's
 *  diversification rule runs at (lib/buy-sizing applySleeveSectorRule).
 *
 *  Was a hand-maintained SEMICONDUCTORS set for a few hours on 2026-10-15; replaced by
 *  lib/stock-industry, generated from Sharadar's `tickers` table, after the owner asked whether a
 *  directory existed. It does, we already pay for it, and it is finer than the list was: it splits
 *  "Semiconductors" from "Semiconductor Equipment & Materials", calls SNDK storage rather than a
 *  semiconductor, and puts FSLR in Solar — three calls my list got wrong.
 *
 *  FAILS OPEN on an unknown symbol by returning null: the caller decides, and the sleeve rule
 *  withholds a BUY it cannot classify while letting an unclassifiable HOLDING block nothing. */
export function industryOf(symbol: string): string | null {
  return STOCK_INDUSTRY[symbol] ?? STOCK_SECTOR[symbol] ?? null;
}

export const STOCK_SECTOR: Record<string, string> = {
  // XLK
  A:"XLK", AAPL:"XLK", ACN:"XLK", ADBE:"XLK", ADI:"XLK", ADSK:"XLK", AKAM:"XLK", AMAT:"XLK",
  AMD:"XLK", ANET:"XLK", APH:"XLK", APP:"XLK", AVGO:"XLK", BR:"XLK", CDNS:"XLK", CDW:"XLK",
  CIEN:"XLK", COHR:"XLK", CPAY:"XLK", CRM:"XLK", CRWD:"XLK", CSCO:"XLK", CTSH:"XLK", DDOG:"XLK",
  DELL:"XLK", FFIV:"XLK", FICO:"XLK", FISV:"XLK", FLEX:"XLK", FSLR:"XLK", FTNT:"XLK", FTV:"XLK",
  GDDY:"XLK", GEN:"XLK", GLW:"XLK", HPE:"XLK", HPQ:"XLK", IBM:"XLK", INTC:"XLK", INTU:"XLK",
  IT:"XLK", JBL:"XLK", JKHY:"XLK", KEYS:"XLK", KLAC:"XLK", LDOS:"XLK", LITE:"XLK", LRCX:"XLK",
  MCHP:"XLK", MPWR:"XLK", MRVL:"XLK", MSFT:"XLK", MSI:"XLK", MU:"XLK", NOW:"XLK", NTAP:"XLK",
  NVDA:"XLK", NXPI:"XLK", ON:"XLK", ORCL:"XLK", P:"XLK", PANW:"XLK", PAYX:"XLK", PLTR:"XLK",
  PTC:"XLK", Q:"XLK", QCOM:"XLK", ROP:"XLK", SMCI:"XLK", SNDK:"XLK", SNPS:"XLK", STX:"XLK",
  SWKS:"XLK", TDY:"XLK", TEL:"XLK", TER:"XLK", TRMB:"XLK", TXN:"XLK", TYL:"XLK", UBER:"XLK",
  VRSN:"XLK", WDAY:"XLK", WDC:"XLK", XYZ:"XLK", ZBRA:"XLK",
  // XLC
  CHTR:"XLC", CMCSA:"XLC", DASH:"XLC", DIS:"XLC", ECHO:"XLC", FOX:"XLC", FOXA:"XLC", GOOG:"XLC",
  GOOGL:"XLC", LYV:"XLC", META:"XLC", NFLX:"XLC", NWS:"XLC", NWSA:"XLC", OMC:"XLC", PSKY:"XLC",
  RDDT:"XLC", T:"XLC", TKO:"XLC", TMUS:"XLC", TTWO:"XLC", VZ:"XLC", WBD:"XLC",
  // XLF
  ACGL:"XLF", AFL:"XLF", AIG:"XLF", AIZ:"XLF", AJG:"XLF", ALL:"XLF", AMP:"XLF", AON:"XLF",
  APO:"XLF", ARES:"XLF", AXP:"XLF", BAC:"XLF", BEN:"XLF", BLK:"XLF", BNY:"XLF", "BRK.B":"XLF",
  BRO:"XLF", BX:"XLF", C:"XLF", CB:"XLF", CBOE:"XLF", CFG:"XLF", CINF:"XLF", CME:"XLF",
  COF:"XLF", COIN:"XLF", EG:"XLF", ERIE:"XLF", FDS:"XLF", FIS:"XLF", FITB:"XLF", GL:"XLF",
  GPN:"XLF", GS:"XLF", HBAN:"XLF", HIG:"XLF", HOOD:"XLF", IBKR:"XLF", ICE:"XLF", IVZ:"XLF",
  JPM:"XLF", KEY:"XLF", KKR:"XLF", L:"XLF", MA:"XLF", MCO:"XLF", MET:"XLF", MRSH:"XLF",
  MS:"XLF", MSCI:"XLF", MTB:"XLF", NDAQ:"XLF", NTRS:"XLF", PFG:"XLF", PGR:"XLF", PNC:"XLF",
  PRU:"XLF", PYPL:"XLF", RF:"XLF", RJF:"XLF", SCHW:"XLF", SPGI:"XLF", STT:"XLF", SYF:"XLF",
  TFC:"XLF", TROW:"XLF", TRV:"XLF", USB:"XLF", V:"XLF", WFC:"XLF", WRB:"XLF", WTW:"XLF",
  // XLV
  ABBV:"XLV", ABT:"XLV", ALGN:"XLV", AMGN:"XLV", BAX:"XLV", BDX:"XLV", BIIB:"XLV", BMY:"XLV",
  BSX:"XLV", CAH:"XLV", CI:"XLV", CNC:"XLV", COO:"XLV", COR:"XLV", CRL:"XLV", CVS:"XLV",
  DGX:"XLV", DHR:"XLV", DVA:"XLV", DXCM:"XLV", ELV:"XLV", EW:"XLV", GEHC:"XLV", GILD:"XLV",
  HCA:"XLV", HSIC:"XLV", HUM:"XLV", IDXX:"XLV", ILMN:"XLV", INCY:"XLV", IQV:"XLV", ISRG:"XLV",
  JNJ:"XLV", LH:"XLV", LLY:"XLV", MCK:"XLV", MDT:"XLV", MRK:"XLV", MRNA:"XLV", MTD:"XLV",
  PFE:"XLV", PODD:"XLV", REGN:"XLV", RMD:"XLV", RVTY:"XLV", SOLV:"XLV", STE:"XLV", SYK:"XLV",
  TECH:"XLV", TMO:"XLV", UHS:"XLV", UNH:"XLV", VEEV:"XLV", VRTX:"XLV", VTRS:"XLV", WAT:"XLV",
  WST:"XLV", ZBH:"XLV", ZTS:"XLV",
  // XLI
  ABNB:"XLI", ADP:"XLI", ALLE:"XLI", AME:"XLI", AOS:"XLI", AXON:"XLI", BA:"XLI", BE:"XLI",
  CARR:"XLI", CAT:"XLI", CHRW:"XLI", CMI:"XLI", CPRT:"XLI", CSX:"XLI", CTAS:"XLI", DAL:"XLI",
  DE:"XLI", DOV:"XLI", EFX:"XLI", EME:"XLI", EMR:"XLI", ETN:"XLI", EXPD:"XLI", FAST:"XLI",
  FDX:"XLI", FDXF:"XLI", FERG:"XLI", FIX:"XLI", GD:"XLI", GE:"XLI", GNRC:"XLI", GWW:"XLI",
  HII:"XLI", HON:"XLI", HONA:"XLI", HUBB:"XLI", HWM:"XLI", IEX:"XLI", IR:"XLI", ITW:"XLI",
  J:"XLI", JBHT:"XLI", LHX:"XLI", LMT:"XLI", LUV:"XLI", MAS:"XLI", MMM:"XLI", NDSN:"XLI",
  NOC:"XLI", NSC:"XLI", ODFL:"XLI", OTIS:"XLI", PCAR:"XLI", PH:"XLI", PNR:"XLI", PWR:"XLI",
  ROK:"XLI", RSG:"XLI", RTX:"XLI", SNA:"XLI", SWK:"XLI", TDG:"XLI", TXT:"XLI", UAL:"XLI",
  UNP:"XLI", UPS:"XLI", URI:"XLI", VLTO:"XLI", VRSK:"XLI", VRT:"XLI", WAB:"XLI", WM:"XLI",
  XYL:"XLI",
  // XLY
  AMCR:"XLY", AMZN:"XLY", APTV:"XLY", AVY:"XLY", AZO:"XLY", BBY:"XLY", BKNG:"XLY", CASY:"XLY",
  CCL:"XLY", CMG:"XLY", CVNA:"XLY", DECK:"XLY", DG:"XLY", DHI:"XLY", DLTR:"XLY", DPZ:"XLY",
  DRI:"XLY", EBAY:"XLY", EL:"XLY", EXPE:"XLY", F:"XLY", GM:"XLY", GPC:"XLY", GRMN:"XLY",
  HAS:"XLY", HD:"XLY", HLT:"XLY", LEN:"XLY", LOW:"XLY", LULU:"XLY", LVS:"XLY", MAR:"XLY",
  MCD:"XLY", MGM:"XLY", NCLH:"XLY", NKE:"XLY", NVR:"XLY", ORLY:"XLY", PHM:"XLY", RCL:"XLY",
  RL:"XLY", ROL:"XLY", ROST:"XLY", SBUX:"XLY", SW:"XLY", TGT:"XLY", TJX:"XLY", TPR:"XLY",
  TSCO:"XLY", TSLA:"XLY", ULTA:"XLY", WSM:"XLY", WYNN:"XLY", YUM:"XLY",
  // XLP
  ADM:"XLP", "BF.B":"XLP", BG:"XLP", CHD:"XLP", CL:"XLP", CLX:"XLP", COST:"XLP", GIS:"XLP",
  HRL:"XLP", HSY:"XLP", KDP:"XLP", KHC:"XLP", KMB:"XLP", KO:"XLP", KR:"XLP", KVUE:"XLP",
  MDLZ:"XLP", MKC:"XLP", MNST:"XLP", MO:"XLP", PEP:"XLP", PG:"XLP", PM:"XLP", SJM:"XLP",
  STZ:"XLP", SYY:"XLP", TSN:"XLP", WMT:"XLP",
  // XLE
  APA:"XLE", BKR:"XLE", COP:"XLE", CVX:"XLE", DVN:"XLE", EOG:"XLE", EQT:"XLE", EXE:"XLE",
  FANG:"XLE", HAL:"XLE", KMI:"XLE", MPC:"XLE", OKE:"XLE", OXY:"XLE", PSX:"XLE", SLB:"XLE",
  TPL:"XLE", TRGP:"XLE", VLO:"XLE", WMB:"XLE", XOM:"XLE",
  // XLB
  ALB:"XLB", APD:"XLB", BALL:"XLB", CF:"XLB", CRH:"XLB", CTVA:"XLB", DD:"XLB", DOW:"XLB",
  ECL:"XLB", FCX:"XLB", IFF:"XLB", IP:"XLB", JCI:"XLB", LII:"XLB", LIN:"XLB", LYB:"XLB",
  MLM:"XLB", MOS:"XLB", NEM:"XLB", NUE:"XLB", PKG:"XLB", PPG:"XLB", SHW:"XLB", STLD:"XLB",
  TT:"XLB", VMC:"XLB",
  // XLRE
  AMT:"XLRE", ARE:"XLRE", BXP:"XLRE", CBRE:"XLRE", CCI:"XLRE", CPT:"XLRE", CSGP:"XLRE", DLR:"XLRE",
  DOC:"XLRE", EQIX:"XLRE", ESS:"XLRE", EXR:"XLRE", FRT:"XLRE", HST:"XLRE", INVH:"XLRE", IRM:"XLRE",
  KIM:"XLRE", MAA:"XLRE", O:"XLRE", PLD:"XLRE", PSA:"XLRE", REG:"XLRE", SBAC:"XLRE", SPG:"XLRE",
  UDR:"XLRE", VICI:"XLRE", VMRK:"XLRE", VTR:"XLRE", WELL:"XLRE", WY:"XLRE",
  // XLU
  AEE:"XLU", AEP:"XLU", AES:"XLU", ATO:"XLU", AWK:"XLU", CEG:"XLU", CMS:"XLU", CNP:"XLU",
  D:"XLU", DTE:"XLU", DUK:"XLU", ED:"XLU", EIX:"XLU", ES:"XLU", ETR:"XLU", EVRG:"XLU",
  EXC:"XLU", FE:"XLU", GEV:"XLU", LNT:"XLU", NEE:"XLU", NI:"XLU", NRG:"XLU", PCG:"XLU",
  PEG:"XLU", PNW:"XLU", PPL:"XLU", SO:"XLU", SRE:"XLU", VST:"XLU", WEC:"XLU", XEL:"XLU",
};

export interface SectorData {
  etf: string;
  name: string;
  change30d: number;
  relStrength30d: number;   // α30d: sector ETF's 30-day return minus SPY's
  sharpe30d: number;
}

// Reclaimed regime + sector-rotation context for the V1 decision prompt (both exist on marketData but
// were dropped from V1). ADVISORY only — it contextualizes the shortlist, it does NOT gate anything.
// Deliberately NOT a hard trend filter: the backtest showed a 200-day cash filter WHIPSAWS and lost to
// buy-and-hold; so risk-off is a "demand more conviction" caution, never a switch to cash.
export function formatMarketContext(
  sectors: SectorData[],
  regime: { riskOn: boolean; spy: number; ma: number } | null,
): string {
  const lines: string[] = [];
  if (regime && regime.ma > 0) {
    const pct = (regime.spy / regime.ma - 1) * 100;
    lines.push(regime.riskOn
      ? `- Regime: RISK-ON — SPY is ${pct.toFixed(1)}% ABOVE its ~100-day average. Momentum TAILWIND; trends tend to persist, new adds are lower-risk.`
      : `- Regime: RISK-OFF — SPY is ${Math.abs(pct).toFixed(1)}% BELOW its ~100-day average. Momentum HEADWIND: reversals/whipsaws more likely, so demand stronger conviction, lean on quality, and size new adds down. (This is a caution, NOT a switch to cash — a hard trend filter whipsaws.)`);
  }
  if (sectors.length) {
    const ranked = [...sectors].sort((a, b) => b.relStrength30d - a.relStrength30d);
    const fmt = (s: SectorData) => `${s.name} ${s.relStrength30d >= 0 ? "+" : ""}${s.relStrength30d.toFixed(1)}%`;
    lines.push(`- Sector rotation (30-day return vs SPY): 🔥 leading — ${ranked.slice(0, 3).map(fmt).join(", ")} · ❄ lagging — ${ranked.slice(-3).reverse().map(fmt).join(", ")}.`);
  }
  if (!lines.length) return "";
  return `\nMARKET REGIME & SECTOR ROTATION:\n${lines.join("\n")}\nADVISORY: prefer buys in LEADING sectors; be cautious ADDING to lagging ones; in a RISK-OFF regime demand stronger conviction (momentum reverses more). This CONTEXTUALIZES the shortlist — it does NOT override the shortlist/caps and is NOT a hard filter. Cite it in your thesis when it tips a decision.\n`;
}

export interface StockData {
  symbol: string;
  price: number;
  change1d: number;        // % 1-day change (0 when change1dUnknown)
  /** No established previous-session close (see resolvePrevClose): change1d is a placeholder 0. */
  change1dUnknown?: true;
  change5d: number;        // % 5-trading-day (~1 week) change
  change14d: number;       // % 14-calendar-day (~10 trading day) change
  change30d: number;       // % 30-day change
  distFrom52wHigh: number; // % below 52-week high
  volatility30d: number;   // annualized vol % (30d window)
  sharpe5d: number;        // momentumScore(change5d, 5, vol) — annualized 5d return ÷ full-window vol; PRIMARY sort signal (labeled "mom5")
  sharpe14d: number;       // momentumScore(change14d, 10, vol) — annualized 14d(≈10td) return ÷ full-window vol; confirmation ("mom14")
  sharpe30d: number;       // momentumScore(change30d, 21, vol) — annualized 30d(≈21td) return ÷ full-window vol
  mom12_1: number | null;  // 12-1 momentum %: return from ~252td ago to ~21td ago (V1 primary signal). null = insufficient history.
  beta: number | null;     // β vs SPY over the ~1mo daily window: cov(stock,spy)/var(spy). >1 swings more than the market, <1 less, negative = inverse. null = insufficient/untrustworthy data.
  earningsDate: string | null;
  relStrength1d: number;   // change1d minus SPY's change1d
  relStrength5d: number;   // change5d minus SPY's change5d (near-term alpha)
  relStrength14d: number;  // change14d minus SPY's change14d
  relStrength30d: number;  // change30d minus SPY's change30d (alpha vs market)
}

export interface MarketData {
  stocks: StockData[];
  sectors: SectorData[];
  headlines: string[];
  fetchedAt: string;
  insiderBuys: Record<string, InsiderBuy[]>;
  analystRatings: Record<string, AnalystRating[]>;
  /** Why analystRatings is what it is — an empty map is ambiguous on its own (lib/analyst). */
  analystFeedStatus: AnalystFeedStatus;
  /** Set when the feed was truncated: what it actually covered, for the run note. */
  analystFeedCoverage?: string;
  spyContext: { change1d: number; change1dUnknown?: true; change30d: number; regime: { riskOn: boolean; spy: number; ma: number } | null } | null;
}

export async function getMarketData(): Promise<MarketData> {
  const [priceResult, headlines, insiderBuys, analystFeed, upcomingEarnings] = await Promise.all([
    getPriceData(),
    getNewsHeadlines(),
    getInsiderBuys(),
    fetchAnalystRatings(),
    fetchUpcomingEarnings(30),
  ]);
  // Backstop earningsDate from FMP. Yahoo's chart API no longer returns
  // meta.earningsTimestamp (verified absent 2026-07-23), which had left the daily
  // analysis blind to earnings (the ⚠EARN / ⚠⚠ IMMINENT flags never fired). This
  // restores that awareness. Union: keep the earliest upcoming date of the two sources.
  for (const s of priceResult.stocks) {
    const fmp = upcomingEarnings.get(s.symbol);
    if (fmp && (!s.earningsDate || fmp < s.earningsDate)) s.earningsDate = fmp;
  }
  return {
    stocks: priceResult.stocks,
    sectors: priceResult.sectors,
    headlines,
    fetchedAt: new Date().toISOString(),
    insiderBuys,
    analystRatings: analystFeed.ratings,
    analystFeedStatus: analystFeed.status,
    analystFeedCoverage: analystFeed.coverage,
    spyContext: priceResult.spyContext,
  };
}

function annualizedVol(closes: number[]): number {
  if (closes.length < 3) return 0;
  const returns = dailyReturns(closes);
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

// Simple daily returns from a close series (r_t = close_t / close_{t-1} − 1).
function dailyReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) out.push(closes[i] / closes[i - 1] - 1);
  }
  return out;
}

// β vs SPY = cov(stock, spy) / var(spy) over daily returns aligned by trading day.
// Returns null when β can't be trusted — too little history, SPY has no variance, OR
// the two return series differ in length (a dropped/halted bar in one but not the other
// would make positional pairing mix non-contemporaneous days and corrupt the covariance).
// null means "unknown", distinct from a real reading of 0 or a negative (inverse) β, both
// of which are legitimate and must flow through to the caller.
// Beta vs SPY from daily returns. Uses the FULL window passed in (now ~1 year) — a 22-day window
// produced noisy, economically-wrong betas (energy names like APA/TRGP showed spurious −1.5 betas
// over a few weeks; over a year they're a sensible −0.6/−0.1). Aligns the two series to the shorter
// one so a name with less history than SPY still resolves; null under ~3 months (too few points for
// a meaningful estimate — the book-β math treats null as "unknown", not a fake 1.0).
/** A price history with one timestamp per close, so two series can be paired by DATE. */
/**
 * Upstream symbol for a class share. The index writes BRK.B / BF.B; Yahoo and SEC both write
 * BRK-B / BF-B. Querying the dotted form returns 404 with nothing distinguishing it from a
 * delisting, so such a name drops out of every price fetch silently — verified live 2026-10-04:
 * BRK.B 404, BRK-B 200. Must be applied at every OUTBOUND lookup, not just in tooling.
 */
export const upstreamSymbol = (s: string) => s.replace(".", "-");

export interface DatedCloses {
  ts: number[];      // Yahoo bar timestamps (epoch seconds), parallel to `closes`
  closes: number[];  // may contain nulls upstream; those bars are dropped when pairing
}

/** UTC calendar day of a bar timestamp — the key two series are paired on. */
function barDay(tsSeconds: number): number {
  return Math.floor(tsSeconds / 86400);
}

/**
 * Beta of a stock vs SPY, over the days BOTH series actually have.
 *
 * WHY PAIRED BY DATE (2026-09-01 incident): this used to align positionally —
 * `n = min(len)` then `slice(-n)` on each — which silently assumes both series END on the same
 * date. They often don't. The trade cron fires 7:30am ET, in pre-market, and Yahoo includes a
 * partial current-day bar only for symbols that have already printed a quote. On 09-01 SPY had
 * today's bar and six of eight held names did not, so `slice(-n)` paired each stock's day T
 * against SPY's day T+1 for the ENTIRE two-year history. Beta is ~the lag-1 cross-correlation of
 * daily returns under that shift — near zero, usually slightly negative — and the book β printed
 * 0.24 instead of ~1.2, with APA at -0.14 (actually 0.84), AMAT at -0.20 (actually 1.93), while GOOGL and TER
 * (liquid enough to have printed a pre-market bar, so still aligned) read correctly. Nothing about
 * the output looked broken enough to fail a range check; only the reviewer's "these positions
 * didn't change, why did β move" caught it.
 *
 * Pairing on the bar DATE makes an unequal tail a non-event: the unmatched bar simply isn't in the
 * intersection. It also fixes a quieter version of the same bug — a stock with a missing day
 * mid-history used to shift every earlier return by one against SPY.
 */
export function computeStockBeta(stock: DatedCloses, spy: DatedCloses): number | null {
  const byDay = (d: DatedCloses) => {
    const map = new Map<number, number>();
    for (let i = 0; i < d.ts.length; i++) {
      const c = d.closes[i];
      if (c != null && isFinite(c) && c > 0) map.set(barDay(d.ts[i]), c);
    }
    return map;
  };
  const sMap = byDay(stock);
  const mMap = byDay(spy);
  const days = [...sMap.keys()].filter(d => mMap.has(d)).sort((a, b) => a - b);
  // Returns are taken over CONSECUTIVE SHARED days, so both sides span the same interval even
  // where one of them had a gap.
  const s = dailyReturns(days.map(d => sMap.get(d)!));
  const m = dailyReturns(days.map(d => mMap.get(d)!));
  const n = Math.min(s.length, m.length);
  if (n < 60) return null; // ~3 months minimum
  const meanS = s.reduce((a, b) => a + b, 0) / n;
  const meanM = m.reduce((a, b) => a + b, 0) / n;
  let cov = 0, varM = 0;
  for (let i = 0; i < n; i++) {
    cov += (s[i] - meanS) * (m[i] - meanM);
    varM += (m[i] - meanM) ** 2;
  }
  if (varM === 0) return null;
  return cov / varM;
}

// Risk-adjusted momentum score: annualized N-day return ÷ volatility^VOL_PENALTY_EXP.
// Annualizing the return (× 252/tradingDays) puts the 5d/14d/30d scores on the SAME
// scale, so the blended rank (0.6×mom5 + 0.4×mom14) weights them as intended — previously
// the un-annualized 14-day return was ~2–3× larger and silently dominated the "primary"
// 5-day signal. Using one stable full-window vol as the denominator (not a noisy ~5-point
// estimate) keeps the risk adjustment meaningful on short windows. Shared with the eval
// fixtures so tests track production.
//
// VOL_PENALTY_EXP controls how hard volatility is penalized in the rank:
//   1.0 = full Sharpe-like adjustment (favors steady low-vol/low-beta names — the book
//         ran beta<1 and went flat on the market's up days)
//   0.5 = HALF penalty (current) — a deliberate tilt toward higher-beta names so the book
//         captures more of the market's green days, while keeping some risk adjustment
//   0.0 = pure raw-momentum (chases the biggest movers; highest beta, riskiest)
// Tune toward 1.0 to calm it down, toward 0.0 to get more aggressive. (2026-06-30: lowered
// 1.0→0.5 per owner.) NOTE: this k knob affects the momentum-scoring vol penalty only — it is
// NOT a book-β target. V1 does NOT target a book β (the β-regime overlay was retired 2026-07);
// low/negative book β is expected (APA's inverse β). Do not read "aim for ~0.9–1.0" here.
export const VOL_PENALTY_EXP = 0.5;

export function momentumScore(changePct: number, tradingDays: number, annualizedVolPct: number): number {
  if (annualizedVolPct <= 0 || tradingDays <= 0) return 0;
  return (changePct * (252 / tradingDays)) / Math.pow(annualizedVolPct, VOL_PENALTY_EXP);
}

// ── V1 Quality-Momentum shortlist (the deterministic "rails") ────────────────────────────────────────
// Given the universe + the quality-eligible set, returns the main-book candidate shortlist the LLM may
// pick from: quality-eligible names with POSITIVE 12-1 momentum, ranked by that momentum, capped so no
// sector exceeds its cap (≤3x its S&P weight in names, lib/sector-cap). Because the shortlist itself is
// sector-capped, ANY N the LLM picks from it respects that cap by construction. See docs/strategy-quality-momentum.md.
// Returns two lists with DIFFERENT roles (kept separate deliberately):
//   buy      = the sector-capped top-`size` candidates. This is the BUY-ALLOWLIST — the ONLY names
//              the main book may buy/add — and it stays sector-capped-by-construction, so buys still
//              respect the sector cap. The degenerate-data floor check must count THIS list only.
//   retained = HELD names still eligible with positive momentum that got squeezed below the buy
//              cutoff. RENDER-ONLY (marked ◆HELD) — shown to the LLM so it does NOT churn-sell them,
//              but NOT buyable (kept out of the buy-allowlist so they can't bypass the sector cap or
//              the influencer downtrend guard). A held name whose momentum went ≤0 or lost quality-
//              eligibility is not in `ranked`, so it appears in NEITHER list → a genuine sell candidate.
// Hysteresis rationale: without retention, held names jostling at the rank cutoff get sold and rebought
// on daily momentum noise (the ILMN↔INCY 2026-07-28/29 whipsaw: sold at 65% momentum as "decayed",
// rebought at 65% the next day). No rank cap on retention — any held name still trending up is kept.


import { TARGET_MAIN_POSITIONS } from "./position-target";
export { TARGET_MAIN_POSITIONS };

export function buildV1Shortlist(
  stocks: StockData[],
  eligible: Set<string>,
  /** `qualityUnknown` — names whose quality could NOT be established (SEC data gap), as distinct from
   *  names that were measured and failed. The two must not be conflated: a HELD name absent from the
   *  shortlist reads as "fell off the shortlist", which lib/sell-rail accepts as a code-verifiable
   *  reason to exit and which lib/strategy names as a valid sell trigger. So an unmeasurable name is
   *  kept out of BUY (it can never be bought on quality we don't have) while still being RETAINED if
   *  already held — unbuyable, but never a liquidation signal. */
  /** `skipForBuy` — names that cannot be bought today (lib/earnings-skip: a KNOWN earnings date
   *  inside the imminent window). Skipped while filling the buy slots so they do not occupy a
   *  sector's few places and hide the next eligible name. NEVER applied to a HELD name: a held name
   *  missing from the shortlist reads as "fell off the shortlist", a sell reason. */
  opts: { N?: number; shortlistSize?: number; held?: Set<string>; qualityUnknown?: Set<string>; skipForBuy?: Set<string> } = {},
): { buy: StockData[]; retained: StockData[] } {
  const N = opts.N ?? TARGET_MAIN_POSITIONS;
  // SECTOR RISK — per sector, ≤3x its S&P weight in names (lib/sector-cap; replaced the flat
  // floor(0.4 x N) = 2/sector on 2026-10-23). Pinned to the TARGET POSITION COUNT, not the list
  // size, and shared with the buy-time dollar budget so the two cannot disagree. At N=7: Tech 3,
  // Financials/Health Care 2, every other sector 1.
  const maxPerSector = (sec: string) => sectorMaxNames(sec, N);
  // CHOICE SET — widened from a hardcoded 12 (2026-09-18). The model could previously pick ~6 names
  // from 12, and half that list was already-held names, so its real latitude was a few slots.
  // DERIVED, not a literal: the list can never hold more than maxPerSector × (number of sectors),
  // so this is the exact saturation point and raising it further changes nothing. Deriving it also
  // keeps that true if N changes — at N=8 the ceiling is 33, and a hardcoded 22 would silently
  // re-truncate. (Since the 3x-S&P cap, 2026-10-23, this sums the per-sector limits: 3+2+2+8x1 = 15 at N=7, down
  // from 22 under the flat 2/sector — fewer candidates, by design, in the small sectors.)
  const size = opts.shortlistSize ?? Object.keys(SECTOR_ETFS).reduce((n, sec) => n + maxPerSector(sec), 0);
  const held = opts.held ?? new Set<string>();
  const skip = opts.skipForBuy ?? new Set<string>();
  const ranked = stocks
    .filter((s) => typeof s.mom12_1 === "number" && (s.mom12_1 as number) > 0 && eligible.has(s.symbol))
    .sort((a, b) => (b.mom12_1 as number) - (a.mom12_1 as number));
  const buy: StockData[] = [];
  const perSector: Record<string, number> = {};
  for (const s of ranked) {
    if (buy.length >= size) break;
    if (skip.has(s.symbol) && !held.has(s.symbol)) continue;
    const sec = STOCK_SECTOR[s.symbol] ?? "?";
    if ((perSector[sec] ?? 0) >= maxPerSector(sec)) continue;
    buy.push(s);
    perSector[sec] = (perSector[sec] ?? 0) + 1;
  }
  const buySet = new Set(buy.map((s) => s.symbol));
  // RETENTION POOL is deliberately wider than the buy pool: it also admits HELD names whose quality
  // is UNKNOWN. `ranked` alone would drop them, and a dropped held name is indistinguishable from one
  // that genuinely lost eligibility — which authorises a sell.
  const unknown = opts.qualityUnknown ?? new Set<string>();
  const retained = stocks
    .filter((s) => typeof s.mom12_1 === "number" && (s.mom12_1 as number) > 0
      && held.has(s.symbol) && !buySet.has(s.symbol)
      && (eligible.has(s.symbol) || unknown.has(s.symbol)))
    .sort((a, b) => (b.mom12_1 as number) - (a.mom12_1 as number));
  return { buy, retained };
}

// Renders the V1 shortlist as a compact table for the analysis prompt. quality is the SEC-derived
// per-symbol quality percentile (0–1). Flags earnings within 30d so the model can avoid imminent ones.
export function formatV1Shortlist(
  shortlist: StockData[],
  quality: Record<string, { quality: number }>,
  insiderBuys: Record<string, InsiderBuy[]> = {},
  analystRatings: Record<string, AnalystRating[]> = {},
  held: Set<string> = new Set(),
  news: Map<string, { direction: string; summary: string; date?: string }> = new Map(),
  recentEarnings: Map<string, import("./earnings").RecentEarnings> = new Map(),
  influencerX: Map<string, { net: number; avoid: number }> = new Map(),
  beatHistory: Map<string, import("./earnings").EarningsBeatRecord> = new Map(),
  /** Needed to age the ⚡NEWS catalyst. Defaults to today so existing callers are unaffected. */
  today: string = new Date().toISOString().slice(0, 10),
  /** The buy-allowlist the off-rails guard in /api/trade enforces. A held name IN it is a legal
   *  top-up and renders ◆HELD·TOP-UP OK; a held name outside it (retained by the hysteresis band
   *  only) renders plain ◆HELD and a buy of it is dropped. Without this every holding rendered the
   *  same ◆HELD while the slot note said "a top-up executes normally", so the model could not tell
   *  which holdings were buyable — 2026-12-15 it topped up LLY (retained-only), the buy was dropped
   *  and the whole window's cash sat idle. Omitted = old rendering, for callers without the set. */
  buyable?: Set<string>,
): string {
  // Material corporate-event news (M&A/litigation/guidance/product/regulatory) — the event tail the
  // structured signals miss. Only material events are in the map (Haiku already filtered the noise).
  // Same renderer as the held-position lines. The shortlist is where BUY decisions read this, so
  // a buy-side tag meaning something different from the hold-side tag is the worst version of drift.
  const newsFlag = (sym: string): string => {
    const tag = formatNewsTag(news.get(sym), today);
    return tag ? ` ${tag}` : "";
  };
  // Re-surface the insider + analyst signals we fetch every run but V1 had dropped
  // from this table. Context flags — the model weighs them among the shortlist (a
  // ↓FIRM is a risk headwind, a ★INS/⚡↑ raises conviction); they do NOT override the
  // rails (still only shortlist names, within the caps). Same intent as ⚠EARN.
  const insFlag = (sym: string) => (insiderBuys[sym]?.length ? " ★INS" : "");
  // Cross-signal from the influencer sleeve onto a MAIN-book candidate: the YouTube creators are an
  // independent, momentum-oriented crowd. When they corroborate a name the quality-momentum screen
  // already likes, that STRENGTHENS the thesis; when they warn against it, that WARRANTS CAUTION.
  // Advisory only (like ★INS/↓FIRM) — it never changes what's eligible or overrides the caps; net is
  // the same weighted-buy − avoid score the sleeve buys on (INFLUENCER_BUY_FLOOR = the sleeve's bar).
  const inflFlag = (sym: string): string => {
    const x = influencerX.get(sym);
    if (!x) return "";
    const netStr = `${x.net > 0 ? "+" : ""}${x.net}`;        // "+N" / "0" / "-N"
    const avoidStr = x.avoid > 0 ? ` (${x.avoid} avoid)` : ""; // always surface dissent, on every tier
    // Three faithful states — net = weighted-buy − avoid, so its SIGN is the real read, not "any avoid":
    if (x.net >= INFLUENCER_BUY_FLOOR) return ` 🎬INFL✓ net ${netStr}${avoidStr}`; // strong buy consensus → strengthens
    if (x.net < 0) return ` 🎬INFL⚠ net ${netStr}${avoidStr}`;                      // avoids OUTWEIGH buys → real caution (MU)
    if (x.avoid > 0) return ` 🎬INFL~ net ${netStr}${avoidStr}`;                    // CONTESTED (net-flat, creators split) → weigh the dissent, not corroboration
    return ""; // mild mention below the buy bar with no dissent — not a signal either way
  };
  // Shared renderer — held-position lines show the same tag, and two copies of the format drift.
  const analystFlag = (sym: string): string => {
    const tag = formatAnalystTag(analystRatings[sym], today);
    return tag ? ` ${tag}` : "";
  };
  const rows = shortlist.map((s) => {
    const q = quality[s.symbol]?.quality;
    const earn = s.earningsDate ? `  ⚠EARN ${s.earningsDate}` : "";
    // Backward-looking: a name that JUST reported (with its 1d/5d reaction) — a fresh pop is a
    // late/risky momentum entry, distinct from the ⚠EARN (upcoming) flag above.
    const re = recentEarnings.get(s.symbol);
    const reportedFlag = re ? formatPostEarnings(re, s.change1dUnknown ? null : s.change1d, s.change5d) : "";
    // Same reason as the influencer rows: the 📊REPORTED buy rule carves out "a serial beater with a
    // strong 📈EARN-RECORD", so a just-reported CANDIDATE needs its record shown to make that
    // reachable. Only on 📊REPORTED names — the record is noise on a name with no fresh print.
    // Also on a name reporting within the imminent window: since 2026-10-28 a SERIAL beater may be
    // bought into its print, so the record that decides it must be on the row the model reads.
    const dteRow = s.earningsDate ? Math.round((Date.parse(`${s.earningsDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) : NaN;
    const imminentRow = dteRow >= 0 && dteRow <= IMMINENT_EARNINGS_DAYS;
    const beatFlag = re || imminentRow ? formatEarningsRecord(beatHistory.get(s.symbol)) : "";
    // ◆HELD marks a name you currently hold that is still eligible + positive-momentum. It is
    // RETAINED by the hysteresis band even if it slipped below the top buy names — do NOT rotate it.
    const heldFlag = !held.has(s.symbol) ? "" : buyable?.has(s.symbol) ? " ◆HELD·TOP-UP OK" : " ◆HELD";
    return `${s.symbol.padEnd(6)} $${s.price.toFixed(0).padStart(5)} | 12-1mom: ${(s.mom12_1 ?? 0).toFixed(0).padStart(5)}% | quality: ${q != null ? q.toFixed(2) : "—"} | β${(s.beta != null ? s.beta.toFixed(2) : "—").padStart(5)} | ${SECTOR_ETFS[STOCK_SECTOR[s.symbol]] ?? STOCK_SECTOR[s.symbol] ?? "?"}${earn}${heldFlag}${insFlag(s.symbol)}${analystFlag(s.symbol)}${newsFlag(s.symbol)}${reportedFlag}${beatFlag}${inflFlag(s.symbol)}`;
  });
  return `sym     price  | 12-mo momentum | quality(0-1) |  β   | sector   [context flags — weigh among the list, they do NOT override the shortlist/caps: ◆HELD = a current holding retained by the hysteresis band (still positive momentum — do NOT rotate it out just for ranking below newer names). ◆HELD·TOP-UP OK = you hold it AND a top-up of it is allowed today (on the buy-allowlist, buys open, room under the per-position cap). A plain ◆HELD row is shown so you do not churn-sell it; a top-up of it is NOT allowed today (off the buy-allowlist, buys closed, too close to the position cap, or blocked by an earnings/quality gate) — this is not a sell signal — so do NOT try to ADD to it — a buy of a ◆HELD name is rejected before execution by the within-rails guard and simply wastes the budget you could have deployed elsewhere · ★INS = recent insider buying (conviction) · ⚡↑/↑FIRM = analyst upgrade/PT-raise, ⚡ = impactful catalyst (≥15% upside) · ↓FIRM = downgrade/PT-cut (a risk headwind even on strong momentum — prefer another name when buying; selling or trimming a holding on it needs the NEWS SELL TEST) · ⚠EARN = earnings ≤30d · ⚡NEWS↑/↓ = a MATERIAL corporate event (M&A/litigation/guidance/product/regulatory) with the event quoted — a bullish event raises conviction; a bearish one is a reason to avoid a new buy, and on a holding a reason to CONSIDER selling under the NEWS SELL TEST (not a sell signal by itself); cite it in your thesis when it drives a decision · 🎬INFL = the influencer YouTubers' read (an independent, momentum-oriented crowd) on a name your screen likes; net = weighted-buy − avoid, "(N avoid)" shows dissent: ✓ (net ≥ the sleeve's buy bar) = they're RECOMMENDING it → a secondary CONFIRMING signal that STRENGTHENS the thesis (it's creator CONVICTION, not price-timing — still apply your own momentum/entry screen; a name the sleeve's own falling-knife rails reject can still show ✓); ⚠ (net < 0, avoids OUTWEIGH buys) = they're NET-BEARISH → an independent avoid signal → WARRANTS CAUTION (size down, prefer an equally-strong un-warned name, or your thesis must say why the caution is wrong); ~ (net-flat with dissent) = CONTESTED, creators split → weigh the avoid, don't read it as corroboration. None of these change eligibility or override the shortlist/caps]\n${rows.join("\n")}`;
}

async function fetchQuote(symbol: string): Promise<(StockData & { _series: DatedCloses }) | null> {
  try {
    // 2y so we have ≥253 trading days for 12-1 momentum (needs the close ~252td before the ~21td-ago
    // anchor). 30d/vol/beta below anchor off the tail, so the wider window doesn't distort them.
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${upstreamSymbol(symbol)}?range=2y&interval=1d`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;

    const data = await res.json() as {
      chart?: {
        result?: Array<{
          meta?: {
            regularMarketPrice?: number;
            regularMarketPreviousClose?: number;
            regularMarketTime?: number;
            chartPreviousClose?: number;
            fiftyTwoWeekHigh?: number;
            earningsTimestamp?: number;
          };
          timestamp?: number[];
          indicators?: { quote?: Array<{ close?: number[] }> };
        }>;
      };
    };

    const result = data?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta ?? {};
    const closes = result.indicators?.quote?.[0]?.close ?? [];
    const timestamps = result.timestamp ?? [];
    // validCloses (nulls squeezed out) drives the WITHIN-symbol metrics below, where compressing a
    // missing bar is harmless. Cross-symbol comparison (beta) must NOT use it — see computeStockBeta.
    const validCloses = closes.filter((c): c is number => c != null);

    const price = meta.regularMarketPrice ?? 0;
    // Previous SESSION close — see resolvePrevClose for the null-field rationale.
    const prevClose = resolvePrevClose(meta, timestamps, closes);
    // Anchor 30d off ~21 trading days back (NOT validCloses[0], which is now ~1yr ago after widening
    // the fetch to 1y for the 12-1 momentum signal).
    const monthAgoClose = validCloses[Math.max(0, validCloses.length - 22)] ?? price;
    const high52w = meta.fiftyTwoWeekHigh ?? price;
    const change30d = monthAgoClose ? ((price - monthAgoClose) / monthAgoClose) * 100 : 0;
    const vol = annualizedVol(validCloses.slice(-22)); // keep vol on the ~1mo window (full 1y would differ)

    // 12-1 momentum (V1 primary signal): return from ~252 trading days ago to ~21 trading days ago
    // (12-month formation, skipping the most recent month per the momentum convention). % ; null if short.
    const n = validCloses.length;
    const mom12_1 = n >= 253 ? (validCloses[n - 22] / validCloses[n - 253] - 1) * 100 : null;

    // 5-trading-day signal (~1 week)
    const closes5d = validCloses.slice(-6); // 5 trading days + anchor
    const fiveDayAgoClose = closes5d[0] ?? monthAgoClose;
    const change5d = fiveDayAgoClose ? ((price - fiveDayAgoClose) / fiveDayAgoClose) * 100 : 0;
    const sharpe5d = momentumScore(change5d, 5, vol);

    // 14-calendar-day signal (~10 trading days back in the closes array)
    const closes14d = validCloses.slice(-11); // last 10 trading days + anchor
    const twoWeekAgoClose = closes14d[0] ?? monthAgoClose;
    const change14d = twoWeekAgoClose ? ((price - twoWeekAgoClose) / twoWeekAgoClose) * 100 : 0;
    const sharpe14d = momentumScore(change14d, 10, vol);

    const nowMs = Date.now();
    const earningsTs = meta.earningsTimestamp;
    const earningsMs = earningsTs ? earningsTs * 1000 : null;
    const daysOut = earningsMs ? (earningsMs - nowMs) / 86_400_000 : null;
    const earningsDate =
      daysOut != null && daysOut >= 0 && daysOut <= 30
        ? new Date(earningsMs!).toISOString().split("T")[0]
        : null;

    return {
      symbol,
      price,
      // 0 keeps every arithmetic consumer finite; change1dUnknown is what says it was not measured.
      change1d: prevClose && price > 0 ? ((price - prevClose) / prevClose) * 100 : 0,
      ...(prevClose == null || !(price > 0) ? { change1dUnknown: true as const } : {}), // no price: a -100% peer would drag the sector mean
      change5d,
      change14d,
      change30d,
      distFrom52wHigh: high52w ? ((price - high52w) / high52w) * 100 : 0,
      volatility30d: vol,
      sharpe5d,
      sharpe14d,
      sharpe30d: momentumScore(change30d, 21, vol),
      mom12_1,
      beta: null,         // set below in getPriceData once SPY closes are known
      _series: { ts: timestamps, closes }, // dated series, retained only for beta vs SPY; stripped before return
      earningsDate,
      relStrength1d: 0,   // set below after SPY fetch
      relStrength5d: 0,   // set below after SPY fetch
      relStrength14d: 0,  // set below after SPY fetch
      relStrength30d: 0,  // set below after SPY fetch
    };
  } catch {
    return null;
  }
}

async function getPriceData(): Promise<{
  stocks: StockData[];
  sectors: SectorData[];
  spyContext: { change1d: number; change1dUnknown?: true; change30d: number; regime: { riskOn: boolean; spy: number; ma: number } | null } | null;
}> {
  const sectorTickers = Object.keys(SECTOR_ETFS);

  const [spyResult, ...rest] = await Promise.allSettled([
    fetchQuote("SPY"),
    ...SP500_UNIVERSE.map(fetchQuote),
    ...sectorTickers.map(fetchQuote),
  ]);

  const stockResults = rest.slice(0, SP500_UNIVERSE.length);
  const sectorResults = rest.slice(SP500_UNIVERSE.length);

  const spy = spyResult.status === "fulfilled" ? spyResult.value : null;
  // An unmeasured SPY move is a placeholder 0 for the arithmetic below; the prompt says n/a.
  const spyChange1d = spy?.change1d ?? 0;
  const spyChange1dUnknown = !spy || spy.change1dUnknown === true;
  const spyChange5d = spy?.change5d ?? 0;
  const spyChange14d = spy?.change14d ?? 0;
  const spyChange30d = spy?.change30d ?? 0;
  const spySeries: DatedCloses = spy?._series ?? { ts: [], closes: [] };

  const stocks = stockResults
    .filter((r): r is PromiseFulfilledResult<StockData & { _series: DatedCloses }> => r.status === "fulfilled" && r.value !== null)
    .map((r) => {
      const { _series, ...s } = r.value!;
      return {
        ...s,
        beta: computeStockBeta(_series, spySeries), // full ~2y window (short 22d windows gave noisy/wrong betas)
        relStrength1d: s.change1dUnknown || spyChange1dUnknown ? 0 : s.change1d - spyChange1d,
        relStrength5d: s.change5d - spyChange5d,
        relStrength14d: s.change14d - spyChange14d,
        relStrength30d: s.change30d - spyChange30d,
      };
    })
    // Primary sort: composite of 5d (near-term) + 14d (confirmation)
    .sort((a, b) => (b.sharpe5d * 0.6 + b.sharpe14d * 0.4) - (a.sharpe5d * 0.6 + a.sharpe14d * 0.4));

  const sectors: SectorData[] = sectorResults
    .map((r, i) => {
      if (r.status !== "fulfilled" || !r.value) return null;
      const s = r.value;
      return {
        etf: sectorTickers[i],
        name: SECTOR_ETFS[sectorTickers[i]],
        change30d: s.change30d,
        relStrength30d: s.change30d - spyChange30d,
        sharpe30d: s.sharpe30d,
      };
    })
    .filter((s): s is SectorData => s !== null)
    .sort((a, b) => b.relStrength30d - a.relStrength30d);

  // Market regime = a slow broad-market trend filter: is SPY above (risk-on) or below
  // (risk-off) its ~100-day moving average? Feeds the sympathy judgment — on a risk-off
  // day a holding's drop is more likely broad-market sympathy (lean hold); on a risk-on
  // day a name cratering while the market's healthy is more likely name-specific (act).
  // Within-SPY metric — no cross-series pairing, so the null-squeezed closes are fine here.
  const spyValidCloses = spySeries.closes.filter((c): c is number => c != null);
  const spyMA100 = spyValidCloses.length >= 20
    ? spyValidCloses.slice(-100).reduce((a, c) => a + c, 0) / Math.min(100, spyValidCloses.length)
    : null;
  const regime = spy && spyMA100 != null
    ? { riskOn: spy.price > spyMA100, spy: spy.price, ma: spyMA100 }
    : null;

  return {
    stocks,
    sectors,
    spyContext: spy ? { change1d: spyChange1d, ...(spyChange1dUnknown ? { change1dUnknown: true as const } : {}), change30d: spyChange30d, regime } : null,
  };
}

async function getNewsHeadlines(): Promise<string[]> {
  const apiKey = process.env.NEWS_API_KEY;
  if (!apiKey) return [];
  try {
    const url = `https://newsapi.org/v2/top-headlines?category=business&language=en&pageSize=20&apiKey=${apiKey}`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json() as {
      articles?: { source?: { name?: string }; title?: string }[];
    };
    return (data.articles ?? [])
      .filter((a) => a.title && !a.title.includes("[Removed]"))
      .map((a) => `[${a.source?.name ?? "News"}] ${a.title}`);
  } catch {
    return [];
  }
}

export async function fetchCurrentPrice(symbol: string): Promise<number | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=1d`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json() as { chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> } };
    return data?.chart?.result?.[0]?.meta?.regularMarketPrice ?? null;
  } catch {
    return null;
  }
}

// Ensure `priceMap` holds a real, positive MARKET price for every symbol in `symbols`,
// fetching a live quote for any that's missing. Used when snapshotting held positions so a
// position's recorded `price` is never silently its avgCost. priceMap is built only from the
// S&P universe (+ top influencer momentum), so a held influencer name (e.g. PLTR outside the
// top-12) or any symbol whose Yahoo fetch failed that run is absent — and the old
// `priceMap.get(sym) ?? avgCost` fallback then stored price == avgCost. That placeholder
// injects a phantom day-over-day move into the sleeve-return series (PLTR 2026-07-08 stored
// its $116.26 cost as "price" while it traded ~$132, so the next day read a bogus +8%).
// Mutates priceMap in place; returns the symbols that STILL couldn't be priced (live fetch
// failed) so the caller can log the last-resort fallback instead of it being silent.
export async function enrichPriceMap(
  symbols: string[],
  priceMap: Map<string, number>,
): Promise<string[]> {
  const missing = [...new Set(symbols)].filter((s) => s.length > 0 && !((priceMap.get(s) ?? 0) > 0));
  if (missing.length === 0) return [];
  const results = await Promise.allSettled(missing.map((s) => fetchCurrentPrice(s).then((p) => ({ s, p }))));
  const unresolved: string[] = [];
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.p != null && r.value.p > 0) {
      priceMap.set(r.value.s, r.value.p);
    } else if (r.status === "fulfilled") {
      unresolved.push(r.value.s);
    }
  }
  return unresolved;
}

// Previous-SESSION close for a 1-day % change, or null when it cannot be ESTABLISHED.
//
// Yahoo's regularMarketPreviousClose is the right value but is intermittently null (SPY 2026-07-24:
// a bogus "+36.9% on the 1d"). The fallback must then be the close of the trading day BEFORE the
// quote's session, found BY DATE. Taking "the second-to-last non-null close" was wrong whenever Yahoo
// blanks bars: after SNDK's 2026-11-20 8:1 split every close from 11-20 on came back null, the
// squeezed list ended at 11-19's pre-split $94, and the drop-check sold SNDK on 11-24 at "-17.7%"
// against its sector on a true -11.6% day, which the sector rule would have held (9.5 points worse,
// bar 10). chartPreviousClose is the close before the FETCH WINDOW, of no particular date, so it is
// never used. null means "not measured": callers must not read it as flat or act on it.
// Shared by getPriceData and fetchQuoteLite so the two paths cannot diverge again (2026-07-27).
const etDate = (epochSec: number) =>
  new Date(epochSec * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export function previousTradingDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  for (let i = 0; i < 10; i++) {
    d.setUTCDate(d.getUTCDate() - 1);
    const s = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !isMarketHoliday(s)) return s;
  }
  return "";
}

export function resolvePrevClose(
  meta: { regularMarketPreviousClose?: number | null; regularMarketTime?: number | null },
  timestamps: ReadonlyArray<number>,
  closes: ReadonlyArray<number | null | undefined>,
): number | null {
  if (timestamps.length !== closes.length) return null; // misaligned arrays: a date could pair with the wrong close
  const rm = meta.regularMarketPreviousClose;
  if (rm != null && Number.isFinite(rm) && rm > 0) return rm;
  if (!(meta.regularMarketTime != null && meta.regularMarketTime > 0)) return null;
  const want = previousTradingDay(etDate(meta.regularMarketTime));
  for (let i = timestamps.length - 1; i >= 0; i--) { // a session can carry two rows; take the last usable one
    if (etDate(timestamps[i]) !== want) continue;
    const c = closes[i];
    if (c != null && Number.isFinite(c) && c > 0) return c;
  }
  return null;
}

// Lightweight single-symbol quote (price + 1-day % change). Lets the stop-check
// detect drops from just the held positions instead of fetching the full universe,
// so it can run frequently (hourly) without hammering Yahoo.
/** A daily bar series keyed for "what was the first close available AFTER time T". */
export interface DatedBars { ts: number[]; closes: (number | null)[] }

/**
 * The first close STRICTLY AFTER `afterEpochSec`, with the session date it belongs to.
 *
 * "Strictly after" is the whole point and is not a rounding detail: a video published at 7pm ET
 * must be baselined against the NEXT session's close, because that is the first price anyone could
 * have acted on. Using the publish day's close instead would credit the recommender with a move
 * that happened BEFORE the recommendation existed — the same look-ahead the per-channel credit fix
 * exists to remove, reintroduced one layer down. A pre-market video correctly baselines at that
 * same day's close, since the session had not happened yet.
 *
 * The bar timestamp is the session OPEN, and the rule is `t > afterEpochSec` — the first session
 * that OPENED after the video. This is deliberately CONSERVATIVE at the two boundaries:
 *   · published exactly AT an open      → that session is skipped, the next one is used
 *   · published MID-session (after open)→ that session is skipped, the next one is used
 * In both cases the close was arguably still actionable, so this can under-credit by one session.
 * That is the safe direction: the entire purpose here is to stop over-crediting, and a baseline one
 * session late can only ever make a recommender look WORSE, never better. Do not "improve" this to
 * compare against the session CLOSE without re-reading that trade-off — loosening it reintroduces
 * look-ahead at exactly the boundary nobody tests by hand.
 *
 * Pure, so the boundary is unit-testable without a network call.
 */
export function firstCloseAfter(bars: DatedBars, afterEpochSec: number): { date: string; close: number } | null {
  // If the moment predates the window we cannot know the first close after it — sessions we do not
  // hold may sit in between, and returning the oldest bar we happen to have would hand back a
  // baseline up to a month AFTER the call while looking like a real publish-date baseline,
  // indistinguishable from a correct one downstream.
  //
  // The test is on the DATE, not the timestamp: a PRE-MARKET moment on the oldest bar's own day is
  // legitimately before that bar's open with no session missed in between, and is the case that
  // must keep working. Only an EARLIER DAY means we may be blind to sessions.
  if (!bars.ts.length) return null;
  const dayOf = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
  if (dayOf(afterEpochSec) < dayOf(bars.ts[0])) return null;
  for (let i = 0; i < bars.ts.length; i++) {
    const t = bars.ts[i];
    const c = bars.closes[i];
    if (t == null || c == null) continue;   // Yahoo holes: skip, never interpolate
    if (t <= afterEpochSec) continue;
    return { date: new Date(t * 1000).toISOString().slice(0, 10), close: c };
  }
  return null; // no session has closed yet after that moment
}

/**
 * The first close on or AFTER a calendar date, with its session date.
 *
 * Distinct from firstCloseAfter, which is strictly after a TIMESTAMP because a video published
 * mid-session must not claim that session's close. A horizon date carries no time-of-day and no
 * look-ahead risk: day 30 lands on a weekend or holiday constantly, and the honest mark is the next
 * session that actually traded. Returns null when no session has closed at or after the date, which
 * is how an IMMATURE pick is detected rather than being marked at a partial window.
 */
export function closeOnOrAfterDate(bars: DatedBars, date: string): { date: string; close: number } | null {
  for (let i = 0; i < bars.ts.length; i++) {
    const c = bars.closes[i];
    if (c == null) continue;
    const d = new Date(bars.ts[i] * 1000).toISOString().slice(0, 10);
    if (d >= date) return { date: d, close: c };
  }
  return null;
}

/** Add calendar days to a YYYY-MM-DD date, returning YYYY-MM-DD. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Daily bars. 1mo is enough to baseline anything published inside the signal lookback; a longer
 * range is needed to resolve a 30-day horizon close for a pick first seen months ago.
 */
export async function fetchDailyBars(symbol: string, range: "1mo" | "6mo" | "2y" = "1mo"): Promise<DatedBars | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${upstreamSymbol(symbol)}?range=${range}&interval=1d`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json() as {
      chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<{ close?: (number | null)[] }> } }> };
    };
    const r = data?.chart?.result?.[0];
    const ts = r?.timestamp ?? [];
    const closes = r?.indicators?.quote?.[0]?.close ?? [];
    if (!ts.length || ts.length !== closes.length) return null; // misaligned → unusable, don't guess
    return { ts, closes };
  } catch {
    return null;
  }
}

/** change1d is null when the previous session's close cannot be established (resolvePrevClose). */
export async function fetchQuoteLite(symbol: string): Promise<{ price: number; change1d: number | null } | null> {
  try {
    // range=5d (not 1d) so a real prior daily close exists to fall back to when Yahoo
    // returns a null regularMarketPreviousClose. Otherwise the ?? chain lands on
    // chartPreviousClose, which can be a stale/far-off reference and yield a bogus
    // change1d — the same null-prev-close bug fixed in getPriceData (SPY-2-year return).
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${upstreamSymbol(symbol)}?range=5d&interval=1d`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json() as {
      chart?: { result?: Array<{
        meta?: { regularMarketPrice?: number; regularMarketPreviousClose?: number; regularMarketTime?: number; chartPreviousClose?: number };
        timestamp?: number[];
        indicators?: { quote?: Array<{ close?: (number | null)[] }> };
      }> };
    };
    const result = data?.chart?.result?.[0];
    const meta = result?.meta;
    if (!meta?.regularMarketPrice) return null;
    const price = meta.regularMarketPrice;
    const prevClose = resolvePrevClose(meta, result?.timestamp ?? [], result?.indicators?.quote?.[0]?.close ?? []);
    const change1d = prevClose ? ((price - prevClose) / prevClose) * 100 : null;
    return { price, change1d };
  } catch {
    return null;
  }
}

// Price + downtrend signals for any single ticker. Used to screen influencer picks
// for falling knives before buying (so the agent doesn't buy a crashing stock on hype,
// the way it bought SPCX mid-decline). Returns BOTH 5-day net change and distance from
// the recent 10-day high — the latter catches pump-and-dump names (e.g. a fresh IPO
// that spiked then fell) where the 5-day net is misleadingly mild.
/**
 * Instrument types the influencer sleeve may buy. EQUITY only, enforced in fetchMomentum because
 * the sleeve's candidate set IS the set of tickers this function returned a value for — so a
 * rejection here means the name can never become a candidate, rather than being filtered at one of
 * the several places that ask "is this an influencer pick".
 *
 * The sleeve was buying ETFs and trusts on YouTube conviction: of 50 tracked picks, QQQ, SCHD and
 * VTWO are index funds, and BTC resolves to the Grayscale Bitcoin Mini Trust. None has fundamentals,
 * none can be quality-screened, and "a creator mentioned the Nasdaq" is not a stock pick. Single
 * stocks off the index (SHOP, CELH, NBIS, SK, SPCX — Yahoo classifies SPCX as EQUITY) PASS this
 * instrument-type check, which is about ETFs and trusts and nothing else.
 *
 * SUPERSEDED on 2026-10-04: off-index single stocks are NO LONGER buyable by the sleeve — see the
 * SP500_SET check in fetchMomentum below and isSleeveEligible in lib/influencer-signals, which is
 * where the universe rule is now enforced. This paragraph used to end "deliberately still allowed:
 * those are real companies the main book cannot reach, which is what the sleeve is for", which has
 * been the opposite of the rule since that date. A stale comment stating the inverse of the live
 * constraint is how the next reader re-opens the hole, so it is corrected here rather than left.
 *
 * Yahoo's own instrumentType is the source, so there is no hand-maintained denylist to go stale.
 */
export const SLEEVE_ALLOWED_INSTRUMENTS = new Set(["EQUITY"]);

/** The sleeve's universe is now the main book's. Built once; SP500_UNIVERSE is a generated constant
 *  kept in lockstep with STOCK_SECTOR by evals/universe-consistency.test.ts. */
const SP500_SET = new Set(SP500_UNIVERSE);

/** An ABSENT type is rejected too: this is the sleeve's only instrument check, so admitting an
 *  untyped instrument on a malformed response is the fail-open direction. */
export function isSleeveEligibleInstrument(instrumentType: string | undefined | null): boolean {
  return !!instrumentType && SLEEVE_ALLOWED_INSTRUMENTS.has(instrumentType);
}

export async function fetchMomentum(symbol: string): Promise<{ price: number; change1d: number | null; change5d: number; distFromHigh: number; aboveShortMA: boolean } | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${upstreamSymbol(symbol)}?range=1mo&interval=1d`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json() as {
      chart?: { result?: Array<{ meta?: { regularMarketPrice?: number; regularMarketPreviousClose?: number; regularMarketTime?: number; instrumentType?: string }; timestamp?: number[]; indicators?: { quote?: Array<{ close?: (number | null)[] }> } }> };
    };
    const r = data?.chart?.result?.[0];
    const price = r?.meta?.regularMarketPrice;
    if (!price) return null;
    // Non-equity → no candidate. An ABSENT type is also rejected: admitting an unknown instrument
    // on a malformed response is the fail-open direction, and a name that cannot be typed cannot be
    // quality-screened either. Kept as defence in depth even though the S&P check below now
    // subsumes it for every realistic case — stating that rather than pretending both are load-
    // bearing.
    const instrument = r?.meta?.instrumentType;
    if (!isSleeveEligibleInstrument(instrument)) {
      console.log("SLEEVE_NON_EQUITY_SKIPPED", { symbol, instrumentType: instrument ?? "(absent)" });
      return null;
    }
    // S&P 500 ONLY. Owner's call 2026-10-04, on the realised split once sell tagging was fixed:
    // closed sleeve positions were +$35.06 on S&P names and -$8.22 off-index. That sample is nine
    // positions and well inside noise, and it is recorded as a judgement rather than a proven edge.
    //
    // What it also buys, independent of the P&L: every sleeve name now inherits the main book's
    // data — a CIK and so a quality score, analyst actions, earnings signals, and a sector for the
    // risk panel. Off-index picks were the sleeve's riskiest AND its blindest, and they were the
    // reason sector metadata for sleeve-only names was an open problem at all. That problem is now
    // moot: the sleeve cannot hold a name STOCK_SECTOR does not cover.
    //
    // This restricts new BUYS only. An existing off-index holding is untouched and exits on its own
    // rails — a universe rule must never force a sale.
    if (!SP500_SET.has(symbol)) {
      console.log("SLEEVE_NON_SP500_SKIPPED", { symbol });
      return null;
    }
    const closes = (r?.indicators?.quote?.[0]?.close ?? []).filter((c): c is number => c != null);
    const fiveAgo = closes.length >= 6 ? closes[closes.length - 6] : closes[0];
    const change5d = fiveAgo ? ((price - fiveAgo) / fiveAgo) * 100 : 0;
    // 1-day move (captures a post-earnings gap when we look the day of/after the print), from the
    // DATED previous-session close (resolvePrevClose) — the squeezed list's second-to-last close is
    // the pre-split close after a split blanks bars. null = not measured.
    const oneAgo = resolvePrevClose(r?.meta ?? {}, r?.timestamp ?? [], r?.indicators?.quote?.[0]?.close ?? []);
    const change1d = oneAgo ? ((price - oneAgo) / oneAgo) * 100 : null;
    const recentHigh = Math.max(price, ...closes.slice(-10));
    const distFromHigh = recentHigh > 0 ? ((price - recentHigh) / recentHigh) * 100 : 0;
    // Confirmed-recovery signal: price above its 5-day moving average = the short-term
    // trend has turned up (a single bounce day off a low is still below the 5d average).
    const last5 = closes.slice(-5);
    const fiveDayAvg = last5.length ? last5.reduce((s, c) => s + c, 0) / last5.length : price;
    const aboveShortMA = price > fiveDayAvg;
    return { price, change1d, change5d, distFromHigh, aboveShortMA };
  } catch {
    return null;
  }
}

export function formatMarketDataForPrompt(data: MarketData): string {
  const isImpactfulUpgrade = (ratings: import("./analyst").AnalystRating[]) =>
    ratings.some((r) => r.action === "upgrade" && (r.pctUpside ?? 0) >= 15);

  // Sort by composite 5d+14d score + boost for impactful analyst upgrades
  const effectiveScore = (s: StockData) => {
    const ratings = data.analystRatings[s.symbol] ?? [];
    return (s.sharpe5d * 0.6 + s.sharpe14d * 0.4) + (isImpactfulUpgrade(ratings) ? 0.3 : 0);
  };

  const bySharpe = [...data.stocks].sort((a, b) => effectiveScore(b) - effectiveScore(a));
  const top10 = bySharpe.slice(0, 10);
  const bottom10 = bySharpe.slice(-10);

  const spyLine = data.spyContext
    ? `SPY (market baseline): 1d ${data.spyContext.change1dUnknown ? "n/a" : `${data.spyContext.change1d >= 0 ? "+" : ""}${data.spyContext.change1d.toFixed(1)}%`} | 30d ${data.spyContext.change30d >= 0 ? "+" : ""}${data.spyContext.change30d.toFixed(1)}%`
    : "SPY: unavailable";

  const hasInsider = (s: StockData) => (data.insiderBuys[s.symbol]?.length ?? 0) > 0;

  const analystFlag = (s: StockData): string => {
    const ratings = data.analystRatings[s.symbol];
    if (!ratings?.length) return "";
    return [...ratings]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 2)
      .map((r) => {
        const isPositive = r.action === "upgrade" || r.action === "raise_pt";
        // An initiation is NEITHER direction. Without this branch the `isPositive ? "↑" : "↓"`
        // fallthrough renders new coverage as a DOWNGRADE — strictly worse than the conflation it
        // replaced. Any two-way arrow on a three-way action has this failure mode.
        const arrow = r.action === "initiate" ? "◦NEW " : isPositive ? "↑" : "↓";
        const pt = r.priceTarget ? `$${r.priceTarget.toFixed(0)}` : "";
        const upside = r.pctUpside != null ? `(${r.pctUpside >= 0 ? "+" : ""}${r.pctUpside.toFixed(0)}%)` : "";
        const impact = r.action === "upgrade" && (r.pctUpside ?? 0) >= 15 ? "⚡" : "";
        return ` ${impact}${arrow}${r.firmShort}${pt}${upside}`;
      })
      .join("");
  };

  // Show top 40 by sharpe + any stock outside the top 40 that has a signal (insider/analyst).
  const TOP_TABLE = 40;
  const signalSet = new Set(
    bySharpe
      .slice(TOP_TABLE)
      .filter(s => hasInsider(s) || (data.analystRatings[s.symbol]?.length ?? 0) > 0)
      .map(s => s.symbol)
  );
  const tableStocks = bySharpe.filter((s, i) => i < TOP_TABLE || signalSet.has(s.symbol));

  const momentumTable = tableStocks
    .map((s) => {
      const d1 = s.change1dUnknown ? "n/a" : (s.change1d >= 0 ? "+" : "") + s.change1d.toFixed(1) + "%";
      const d5 = (s.change5d >= 0 ? "+" : "") + s.change5d.toFixed(1) + "%";
      const alpha5 = (s.relStrength5d >= 0 ? "+" : "") + s.relStrength5d.toFixed(1) + "%";
      const sharpe5 = s.sharpe5d.toFixed(2);
      const d14 = (s.change14d >= 0 ? "+" : "") + s.change14d.toFixed(1) + "%";
      const alpha14 = (s.relStrength14d >= 0 ? "+" : "") + s.relStrength14d.toFixed(1) + "%";
      const d30 = (s.change30d >= 0 ? "+" : "") + s.change30d.toFixed(1) + "%";
      const fromHigh = s.distFrom52wHigh.toFixed(1) + "%";
      const beta = s.beta != null ? s.beta.toFixed(2) : "  —"; // — = unknown; a real 0/negative β still renders (it's a diversifier signal)
      const earnFlag = s.earningsDate ? ` ⚠EARN ${s.earningsDate.slice(5)}` : "";
      const insFlag = hasInsider(s) ? " ★INS" : "";
      const sect = STOCK_SECTOR[s.symbol] ?? "?";
      return `${s.symbol.padEnd(6)} $${s.price.toFixed(0).padStart(5)} | 1d: ${d1.padStart(7)} | 5d: ${d5.padStart(7)} | α5d: ${alpha5.padStart(7)} | mom5: ${sharpe5.padStart(5)} | 14d:${d14.padStart(8)} | α14d: ${alpha14.padStart(7)} | 30d: ${d30.padStart(8)} | vs52wHigh: ${fromHigh} | β${beta.padStart(5)} | ${sect}${earnFlag}${insFlag}${analystFlag(s)}`;
    })
    .join("\n");

  // Earnings warnings section
  const earningsWarnings = data.stocks
    .filter((s) => s.earningsDate != null)
    .sort((a, b) => a.earningsDate!.localeCompare(b.earningsDate!));

  const earningsSection = earningsWarnings.length > 0
    ? `\nUPCOMING EARNINGS (next 30 days):\n` +
      earningsWarnings.map((s) => {
        const daysOut = Math.round((new Date(s.earningsDate!).getTime() - Date.now()) / 86_400_000);
        const urgency = daysOut <= IMMINENT_EARNINGS_DAYS ? "⚠⚠ IMMINENT" : daysOut <= 7 ? "⚠ THIS WEEK" : "  upcoming";
        return `  ${urgency} ${s.symbol} ${s.earningsDate} (${daysOut}d)`;
      }).join("\n")
    : "";

  // Insider buying section
  const insiderEntries = Object.entries(data.insiderBuys).filter(([, buys]) => buys.length > 0);
  const insiderSection = insiderEntries.length > 0
    ? `\nRECENT INSIDER BUYING (last 30 days — open market purchases by officers/directors):\n` +
      insiderEntries
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([symbol, buys]) =>
          buys.map((b) => {
            const total = b.totalValue >= 1_000_000
              ? `$${(b.totalValue / 1_000_000).toFixed(1)}M`
              : `$${Math.round(b.totalValue / 1000)}k`;
            return `  ★ ${symbol}: ${b.ownerName} (${b.ownerTitle}) bought ${b.shares.toLocaleString()} shares @ $${b.pricePerShare.toFixed(2)} (${total}) on ${b.filingDate}`;
          })
        )
        .join("\n")
    : "\nRECENT INSIDER BUYING: None detected in last 30 days.";

  // Analyst ratings section
  const analystEntries = Object.entries(data.analystRatings).filter(([, ratings]) => ratings.length > 0);
  const analystSection = analystEntries.length > 0
    ? `\nANALYST ACTIONS (last ${ANALYST_LOOKBACK_DAYS} days — upgrades ↑, downgrades ↓, ◦ new coverage initiated at an unstated rating (NOT a bullish signal), PT changes with upside/downside vs price at time of rating):\n` +
      analystEntries
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([symbol, ratings]) =>
          [...ratings]
            .sort((a, b) => b.date.localeCompare(a.date))
            .map((r) => {
              const isPositive = r.action === "upgrade" || r.action === "raise_pt";
              // An initiation is new coverage at an unknown rating — neither direction. See parseAction.
              const arrow = r.action === "initiate" ? "◦" : isPositive ? "↑" : "↓";
              const actionLabel = r.action === "upgrade" ? "upgraded" : r.action === "downgrade" ? "downgraded" : r.action === "initiate" ? "initiated coverage" : r.action === "raise_pt" ? "raised PT" : "lowered PT";
              const ptPart = r.priceTarget
                ? `, PT $${r.priceTarget.toFixed(0)}${r.prevPriceTarget ? ` (from $${r.prevPriceTarget.toFixed(0)})` : ""}${r.pctUpside != null ? ` — ${r.pctUpside >= 0 ? "+" : ""}${r.pctUpside.toFixed(0)}% upside vs price at rating` : ""}`
                : "";
              return `  ${arrow} ${symbol}: ${r.firm} ${actionLabel}${ptPart} on ${r.date}`;
            })
        )
        .join("\n")
    : `\nANALYST ACTIONS: No upgrades, downgrades, or PT changes in last ${ANALYST_LOOKBACK_DAYS} days.`;

  const headlines = data.headlines.length > 0
    ? data.headlines.map((h) => `- ${h}`).join("\n")
    : "- No headlines available";

  const sectorTable = data.sectors.length > 0
    ? data.sectors.map((s, i) => {
        const d30 = (s.change30d >= 0 ? "+" : "") + s.change30d.toFixed(1) + "%";
        const alpha = (s.relStrength30d >= 0 ? "+" : "") + s.relStrength30d.toFixed(1) + "%";
        const sharpe = s.sharpe30d.toFixed(2);
        const tag = i === 0 ? " 🔥 HOT" : i >= data.sectors.length - 2 ? " ❄ COLD" : "";
        return `  ${s.etf.padEnd(5)} ${s.name.padEnd(13)} 30d: ${d30.padStart(7)} | α30d: ${alpha.padStart(7)} | mom: ${sharpe.padStart(5)}${tag}`;
      }).join("\n")
    : "  (unavailable)";

  return `
--- REAL-TIME MARKET DATA (fetched ${data.fetchedAt}) ---

${spyLine}

SECTOR ROTATION (sorted by α30d vs SPY — use this to identify macro tailwinds/headwinds):
${sectorTable}

TOP 10 NEAR-TERM MOMENTUM (mom5 = risk-adjusted momentum: annualized 5d return ÷ volatility, higher = stronger & steadier | α5d = alpha vs SPY over 5d):
${top10.map((s) => `${s.symbol} mom5=${s.sharpe5d.toFixed(2)} α5d=${s.relStrength5d >= 0 ? "+" : ""}${s.relStrength5d.toFixed(1)}% mom14=${s.sharpe14d.toFixed(2)}${hasInsider(s) ? " ★INS" : ""}${analystFlag(s)}`).join(", ")}

BOTTOM 10 (weakest near-term risk-adjusted momentum):
${bottom10.map((s) => `${s.symbol} mom5=${s.sharpe5d.toFixed(2)} α5d=${s.relStrength5d >= 0 ? "+" : ""}${s.relStrength5d.toFixed(1)}%`).join(", ")}

FULL TABLE (sorted by 60%×mom5 + 40%×mom14 | 5d = PRIMARY signal | 14d = confirmation | 30d = trend context | α5d/α14d = vs SPY | sect = sector ETF | ★INS = insider bought | ↑/↓FIRM = analyst upgrade/downgrade | ⚠EARN = earnings within 30d):
Symbol Price  | 1d      | 5d      | α5d     | mom5     | 14d      | α14d    | 30d      | vs52wHigh | sect
${momentumTable}
${earningsSection}
${insiderSection}
${analystSection}

RECENT BUSINESS HEADLINES:
${headlines}

--- END MARKET DATA ---
`;
}
