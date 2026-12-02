#!/usr/bin/env bash
# Build the Sharadar extracts the backtests read, from the bulk API.
#
#   SHARADAR_API_KEY=... bash scripts/sharadar-extract.sh
#
# Idempotent: skips any extract that already exists and is non-empty, so a warm cache costs nothing.
#
# LICENSING: everything this writes is licensed per-subscriber vendor data. It goes to
# ~/.cache/sharadar — OUTSIDE the repo — so it can never be committed. Do not move it inside the
# working tree, do not upload it as a CI artifact, and do not add it to a container image.
#
# The bulk endpoints 302-redirect to a presigned URL, hence -L. The archives are large (~944MB
# prices, ~631MB fundamentals) so each is streamed through the filter and then deleted, keeping peak
# disk around 1.5GB rather than 5GB.
set -euo pipefail

: "${SHARADAR_API_KEY:?SHARADAR_API_KEY is required}"
API="https://api.sharadar.com/v1.0/data"
DIR="${SHARADAR_CACHE_DIR:-$HOME/.cache/sharadar}"
mkdir -p "$DIR"
cd "$DIR"

have() { [ -s "$1" ]; }
# Downloads land in <file>.part and are renamed only after curl succeeds. Writing straight to the
# final name meant a dropped connection left a truncated file that have() then served as "cached"
# on every later run (2026-11-22: fundamentals reset at 561MB of ~631MB).

fetch_csv() {  # fetch_csv <table> <outfile> <extra-query>
  local table="$1" out="$2" extra="${3:-}"
  if have "$out"; then echo "  ✓ $out (cached)"; return; fi
  echo "  → $out"
  curl -sS -f -L -H "x-api-key: ${SHARADAR_API_KEY}" \
    "${API}/${table}?format=csv${extra}" -o "$out.part"
  mv "$out.part" "$out"
}

fetch_bulk_zip() {  # fetch_bulk_zip <table> <outzip>
  local table="$1" out="$2"
  if have "$out"; then echo "  ✓ $out (cached)"; return; fi
  echo "  → $out (bulk, large)"
  curl -sS -f -L -H "x-api-key: ${SHARADAR_API_KEY}" \
    --retry 3 --retry-all-errors "${API}/${table}?years=full" -o "$out.part"
  mv "$out.part" "$out"
}

echo "[1/6] S&P 500 membership history"
if ! have sp500.csv; then
  fetch_bulk_zip sp500 sp500.csv.zip
  unzip -o -q sp500.csv.zip
  rm -f sp500.csv.zip
fi
echo "  sp500.csv: $(wc -l < sp500.csv) rows"

echo "[2/6] Ticker universe (every name ever in the index, INCLUDING delisted)"
# Delisted tickers carry a suffix (LEHMQ, WB1, SAF2). They must come from this table and never be
# guessed from a modern symbol list, or the failed companies silently vanish from the backtest.
awk -F, 'NR>1 && $3!="" {print $3}' sp500.csv | sort -u > sp500_tickers.txt
echo "  tickers: $(wc -l < sp500_tickers.txt)"

echo "[3/6] SPY benchmark"
# SPY is an ETF, so it lives in `funds` (SFP), NOT `stocks` (SEP). Querying stocks returns an empty
# body with a 200 — which reads exactly like "no data" rather than "wrong table".
fetch_csv funds spy.csv "&ticker=SPY&from=1997-01-01"
echo "  spy.csv: $(wc -l < spy.csv) rows"

echo "[4/6] Daily prices, filtered to index members"
if ! have sp500_prices.csv; then
  fetch_bulk_zip stocks stocks.csv.zip
  unzip -p stocks.csv.zip | awk -F, '
    NR==FNR { T[$1]=1; next }
    FNR==1  { print; next }
    ($1 in T) { print }
  ' sp500_tickers.txt - > sp500_prices.csv.part
  mv sp500_prices.csv.part sp500_prices.csv
  rm -f stocks.csv.zip
fi
echo "  sp500_prices.csv: $(wc -l < sp500_prices.csv) rows"

echo "[5/6] Fundamentals (as-reported annual AND trailing-twelve-months)"
if ! have sp500_fund_all.csv; then
  fetch_bulk_zip fundamentals fundamentals.csv.zip
  # AR* = as reported. MR* (restated) is deliberately EXCLUDED: it embeds revisions made later, so a
  # restatement that corrected a fraud would retroactively improve quality scores on dates before
  # anyone knew.
  unzip -p fundamentals.csv.zip | awk -F, '
    NR==FNR { T[$1]=1; next }
    FNR==1  { print; next }
    { if (($2=="ARY" || $2=="ART") && ($1 in T)) print }
  ' sp500_tickers.txt - > sp500_fund_all.csv.part
  mv sp500_fund_all.csv.part sp500_fund_all.csv
  rm -f fundamentals.csv.zip
fi
echo "  sp500_fund_all.csv: $(wc -l < sp500_fund_all.csv) rows"

echo "[6/6] Ticker metadata (historical SECTOR per ticker; the backtests' sector rules need it)"
# Missing from this script until 2026-11-27, so the Mac migration silently lost it and every backtest
# reading sp500_tickers_meta.csv failed. The tickers endpoint pages at 10,000 rows and rejects long
# ticker lists (400 at 100), so it is fetched 20 index members at a time. One row per ticker: the
# fundamentals row when there is one, else the first other row (it carries the same sector). Keeping
# fundamentals rows ONLY dropped 34 tickers — second share classes (GOOG, FOX, NWS, UA, DISCK) and
# some delisted names are filed under the prices table alone — and the backtests read them as sector
# "?", outside every sector rule.
if ! have sp500_tickers_meta.csv; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  split -l 20 sp500_tickers.txt "$tmp/b_"
  first=1
  for f in "$tmp"/b_*; do
    curl -sS -f -L -H "x-api-key: ${SHARADAR_API_KEY}" \
      "${API}/tickers?format=csv&ticker=$(paste -sd, "$f")" -o "$tmp/out.csv"
    if [ $first = 1 ]; then head -1 "$tmp/out.csv" > "$tmp/header.csv"; first=0; fi
    tail -n +2 "$tmp/out.csv" >> "$tmp/all.csv"
  done
  # table,permaticker,ticker,... — the three leading fields carry no commas, so $1/$3 are safe.
  { cat "$tmp/header.csv"
    awk -F, 'NR==FNR { if ($1=="fundamentals") F[$3]=1; next }
             $1=="fundamentals" { print; next }
             !($3 in F) && !($3 in S) { S[$3]=1; print }' "$tmp/all.csv" "$tmp/all.csv"
  } > sp500_tickers_meta.csv.part
  mv sp500_tickers_meta.csv.part sp500_tickers_meta.csv
fi
echo "  sp500_tickers_meta.csv: $(wc -l < sp500_tickers_meta.csv) rows"
missing=$(comm -23 sp500_tickers.txt <(awk -F, 'NR>1 {print $3}' sp500_tickers_meta.csv | sort -u) | wc -l | tr -d ' ')
echo "  index tickers with no metadata row: $missing"

echo
echo "extracts ready in $DIR"
du -sh "$DIR"/*.csv 2>/dev/null | sort -h || true
