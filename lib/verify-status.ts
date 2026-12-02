/**
 * /api/verify's headline status.
 *
 *   - Nothing found and every read worked → "ok".
 *   - Nothing found but a read failed → "partial". An unread order book finds no uncaptured orders,
 *     so "ok" would claim a reconciliation that never looked at them (orders were ignored here until
 *     2026-12-01).
 *   - Something found → "discrepancy", EXCEPT when balance or positions could not be read (the
 *     comparison itself is incomplete) → "partial", as before.
 *
 * Direction matters: the autopilot turns "discrepancy" into issues but "partial" into a note only.
 * So a failed ORDERS read must never move a found mismatch from "discrepancy" to "partial" — that
 * would silently downgrade a real problem. Only the balance/positions case does, unchanged.
 */
export type VerifyStatus = "ok" | "partial" | "discrepancy";

export function verifyStatus(
  discrepancyCount: number,
  read: { balance: boolean; positions: boolean; orders: boolean },
): VerifyStatus {
  if (discrepancyCount === 0) return read.balance && read.positions && read.orders ? "ok" : "partial";
  return read.balance && read.positions ? "discrepancy" : "partial";
}
