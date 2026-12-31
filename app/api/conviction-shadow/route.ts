import { requireCronAuth } from "@/lib/auth";
import { getConvictionShadowOrNull, scoreConvictionWeeks, CONVICTION_HOLD_DAYS } from "@/lib/conviction-shadow";

// Read-only view of the Claude conviction-picks PAPER sleeve (lib/conviction-shadow). Zero capital.
// Each pick is held on paper for CONVICTION_HOLD_DAYS trading days from its stored entry close, then
// frozen; SPY is measured between the same two closes. Unfinished holds are shown as running.
export const maxDuration = 60;

export async function GET(request: Request) {
  const unauth = requireCronAuth(request);
  if (unauth) return unauth;

  const weeks = await getConvictionShadowOrNull();
  if (weeks === null) return Response.json({ error: "conviction-shadow read failed" }, { status: 503 });

  let scoring: unknown = null;
  try {
    scoring = { holdDays: CONVICTION_HOLD_DAYS, ...(await scoreConvictionWeeks(weeks)) };
  } catch {
    scoring = { error: "scoring unavailable" };
  }

  return Response.json({ weeksCaptured: weeks.length, from: weeks[0]?.date ?? null, to: weeks.at(-1)?.date ?? null, scoring, weeks });
}
