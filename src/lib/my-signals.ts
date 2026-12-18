import type { MySignalsResponse } from "./api/types";
import type { Report } from "./types";

// Nobody is identified in the public report list: every "me too" and verdict in it carries the
// empty id (the same as ANONYMOUS in src/server/queries/reports.ts), so the list is the same for
// everyone and can be cached. The signed-in user's own answers come separately
// (GET /api/v1/me/signals) and are put back here, so `confirmations.includes(userId)` and
// "my verdict" work as if the server had known the viewer.
const ANONYMOUS = "";

/** Swaps one anonymous entry for the user's own (the count stays), or adds it if there is none. */
function claim<T>(list: T[], isMine: (item: T) => boolean, mine: T, isAnonymous: (item: T) => boolean): T[] {
  if (list.some(isMine)) return list;
  const i = list.findIndex(isAnonymous);
  if (i === -1) return [mine, ...list];
  return list.map((item, at) => (at === i ? mine : item));
}

/** `report` with the user's own "me too" and verdict filled in. Returns the same object when nothing changes. */
export function withMySignals(report: Report, userId: string, signals: MySignalsResponse | undefined): Report {
  if (!signals) return report;
  let { confirmations, feedback } = report;
  if (signals.confirmed.includes(report.id)) {
    confirmations = claim(confirmations, (id) => id === userId, userId, (id) => id === ANONYMOUS);
  }
  const verdict = signals.verdicts[report.id];
  if (verdict && report.status === "resolved") {
    feedback = claim(feedback, (f) => f.userId === userId, { userId, verdict }, (f) => f.userId === ANONYMOUS && f.verdict === verdict);
  }
  return confirmations === report.confirmations && feedback === report.feedback ? report : { ...report, confirmations, feedback };
}
