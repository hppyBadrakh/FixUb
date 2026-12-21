// What a notification says and where it leads: one place for the bell (in the browser) and for
// push messages (put together on the server, src/server/push.ts). A text never names a person.
import type { AppNotification } from "@/lib/api/types";
import { PRIORITY_META, STATUS_META } from "@/lib/meta";
import type { Bi, Lang, Priority, ReportStatus, Role } from "@/lib/types";

type NotificationLike = Pick<AppNotification, "type" | "reportId" | "reportRef" | "ownReport" | "data">;

/** How much of a staff note a notification quotes; the report page has all of it. */
const NOTE_CHARS = 120;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * The sentence for one notification. `organizationName` finds an organization by slug, for
 * "assigned to …"; without a match the text says "an organization".
 */
export function notificationText(n: NotificationLike, lang: Lang, organizationName: (slug: string) => Bi | undefined = () => undefined): string {
  const t = (mn: string, en: string) => (lang === "mn" ? mn : en);
  const ref = n.reportRef ?? t("устгагдсан мэдээлэл", "a deleted report");
  const what = n.ownReport ? t(`Таны ${ref} мэдээлэл`, `Your report ${ref}`) : ref;
  switch (n.type) {
    case "report.status": {
      const status = STATUS_META[n.data.to as ReportStatus];
      const moved = status ? t(`${what}: ${status.label.mn.toLowerCase()}`, `${what} is now: ${status.label.en.toLowerCase()}`) : what;
      const note = typeof n.data.note === "string" && n.data.note ? ` — “${clip(n.data.note, NOTE_CHARS)}”` : "";
      const photo = n.data.photo ? t(" · засварын зураг хавсаргасан", " · with a photo of the repair") : "";
      return moved + note + photo;
    }
    case "report.reviewed": {
      const priority = PRIORITY_META[n.data.priority as Priority];
      return t(
        `${what}-г FixUB баг хянаж, ач холбогдлыг тогтоолоо${priority ? `: ${priority.label.mn.toLowerCase()}` : ""}`,
        `${what} was reviewed by the FixUB team${priority ? ` (priority: ${priority.label.en.toLowerCase()})` : ""}`,
      );
    }
    case "report.assigned": {
      const org = typeof n.data.organizationId === "string" ? organizationName(n.data.organizationId) : undefined;
      return n.ownReport
        ? t(`${what}-г ${org ? org.mn : "байгууллага"}-д хуваарилалаа`, `${what} was assigned to ${org ? org.en : "an organization"}`)
        : t(`${ref} танай байгууллагад хуваарилагдлаа`, `${ref} was assigned to your organization`);
    }
    case "report.confirmed": {
      const total = typeof n.data.total === "number" ? n.data.total : 1;
      return total > 1
        ? t(`${what}: өөр ${total} иргэн мөн энэ асуудлыг харсан байна`, `${what}: ${total} other people saw this problem too`)
        : t(`${what}: өөр нэг иргэн мөн энэ асуудлыг харсан байна`, `${what}: someone else saw this problem too`);
    }
    case "report.disputed":
      return t(`${what}: иргэд засаагүй хэвээр гэж хариулж байна`, `${what}: citizens say it is still broken`);
    case "report.hidden":
      return n.data.automatic
        ? t(`${what} хэд хэдэн хүн мэдэгдсэн тул хянагч шалгах хүртэл нуугдлаа`, `${what} was hidden until a moderator reviews it, because several people flagged it`)
        : t(`${what}-г хянагч нуулаа`, `${what} was hidden by a moderator`);
    case "report.restored":
      return t(`${what} дахин нийтэд харагдаж байна`, `${what} is public again`);
    default:
      return what;
  }
}

/** The page a notification opens: the person's own report, or the report in their console. */
export function notificationHref(n: Pick<AppNotification, "reportId" | "ownReport">, role: Role): string | null {
  if (!n.reportId) return null;
  if (n.ownReport) return `/reports/${n.reportId}`;
  if (role === "admin") return `/admin/reports/${n.reportId}`;
  if (role === "org_staff" || role === "org_manager") return `/staff/reports/${n.reportId}`;
  return `/reports/${n.reportId}`;
}
