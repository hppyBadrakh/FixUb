// GET /api/v1/changes: "has anything changed?" One number that goes up with every write a console
// shows. The consoles ask for it every 15 s, and read their lists again only when it differs from
// the number those lists carry (src/server/changes.ts, src/lib/api/console.ts).
//
// Admins and organization staff only: 401 when signed out, 403 for everyone else.
import type { ChangesResponse } from "@/lib/api/types";
import { getActor, requireRole } from "@/server/actor";
import { api } from "@/server/api";
import { lastChange } from "@/server/changes";
import { withDb } from "@/server/db";

export async function GET() {
  return api<ChangesResponse>(() =>
    withDb(async (db) => {
      const [actor, changes] = await Promise.all([getActor(db), lastChange(db)]);
      requireRole(actor, "admin", "org_staff", "org_manager");
      return { changes };
    }),
  );
}
