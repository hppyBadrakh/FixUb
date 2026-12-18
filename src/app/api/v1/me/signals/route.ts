// GET /api/v1/me/signals: what the signed-in user confirmed ("me too") and answered ("is it
// fixed?"). It is the viewer-specific part of the report list: /api/v1/reports is the same for
// everyone so that it can be cached, and the screens put this on top of it.
import type { MySignalsResponse } from "@/lib/api/types";
import { getActor, requireActor } from "@/server/actor";
import { api } from "@/server/api";
import { withDb } from "@/server/db";
import { loadMySignals } from "@/server/queries/my-signals";

export async function GET() {
  return api<MySignalsResponse>(() =>
    withDb(async (db) => loadMySignals(db, requireActor(await getActor(db)).id)),
  );
}
