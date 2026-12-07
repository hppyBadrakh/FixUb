// Pure part of the Neon → D1 import (scripts/db/import-neon.ts): which rows to read from
// Postgres, how each value changes to fit SQLite, and the SQL file that loads them into D1.
// No database access here, so tests can run it against a local D1 without Neon.
//
// What changes: timestamps become integer milliseconds, booleans 0/1, jsonb JSON text, bigint
// (which the Neon driver returns as a string) a number, and a report's PostGIS point becomes
// two plain columns. `users.name_search` is new and is filled from `name`.

export type SqlValue = string | number | null;

export const TABLE_ORDER = [
  "users",
  "organizations",
  "organization_units",
  "organization_members",
  "categories",
  "subcategories",
  "reports",
  "report_status_events",
  "report_images",
  "report_confirmations",
  "resolution_feedback",
  "moderation_flags",
  "audit_events",
  "notifications",
  "push_subscriptions",
  "rate_limit_buckets",
  "sessions",
  "accounts",
  "verifications",
] as const;

export type TableName = (typeof TABLE_ORDER)[number];

// The D1 columns of each table. Anything else in a Postgres row (reports.location) is dropped.
const COLUMNS: Record<TableName, string[]> = {
  users: [
    "id", "name", "email", "email_verified", "image", "created_at", "updated_at",
    "platform_role", "banned_at", "consented_at", "consent_version", "name_search",
  ],
  organizations: ["id", "slug", "name_mn", "name_en", "is_active", "created_at"],
  organization_units: ["id", "organization_id", "slug", "name_mn", "name_en", "is_active", "sort_order", "created_at"],
  organization_members: ["organization_id", "user_id", "role", "unit_id", "created_at"],
  categories: ["id", "slug", "name_mn", "name_en", "icon", "default_organization_id", "is_active", "sort_order"],
  subcategories: ["id", "category_id", "slug", "name_mn", "name_en", "is_active", "sort_order"],
  reports: [
    "id", "ref", "reporter_id", "client_request_id", "category_id", "subcategory_id", "priority",
    "priority_set_by", "priority_set_at", "priority_note", "description", "description_en", "lng", "lat",
    "location_accuracy_m", "address_hint", "address_hint_en", "district", "status", "closure_reason",
    "duplicate_of_id", "visibility", "assigned_organization_id", "assigned_unit_id", "confirmation_count",
    "version", "created_at", "updated_at", "status_changed_at", "resolved_at", "disputed_at",
  ],
  report_status_events: [
    "id", "report_id", "from_status", "to_status", "closure_reason", "actor_id", "actor_kind",
    "actor_organization_id", "public_note", "created_at",
  ],
  report_images: [
    "id", "report_id", "uploaded_by", "status_event_id", "storage_key", "content_type", "width", "height",
    "bytes", "position", "created_at",
  ],
  report_confirmations: ["report_id", "user_id", "created_at"],
  resolution_feedback: ["resolution_event_id", "user_id", "verdict", "created_at"],
  moderation_flags: [
    "id", "report_id", "flagger_id", "reason", "details", "status", "handled_by", "handled_at", "created_at",
  ],
  audit_events: ["id", "actor_id", "action", "target_type", "target_id", "metadata", "created_at"],
  notifications: ["id", "user_id", "type", "report_id", "data", "read_at", "created_at"],
  push_subscriptions: ["id", "user_id", "endpoint", "p256dh", "auth", "lang", "created_at", "updated_at"],
  rate_limit_buckets: ["key", "window_start", "count"],
  sessions: ["id", "user_id", "token", "expires_at", "ip_address", "user_agent", "created_at", "updated_at"],
  accounts: [
    "id", "user_id", "account_id", "provider_id", "access_token", "refresh_token", "id_token",
    "access_token_expires_at", "refresh_token_expires_at", "scope", "password", "created_at", "updated_at",
  ],
  verifications: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"],
};

// Postgres bigint columns: the driver hands them over as strings.
const BIGINT_COLUMNS = new Set([
  "report_status_events.id",
  "report_images.status_event_id",
  "resolution_feedback.resolution_event_id",
  "audit_events.id",
  "notifications.id",
  "push_subscriptions.id",
]);

const JSON_COLUMNS = new Set(["audit_events.metadata", "notifications.data"]);

export function columnsOf(table: TableName): readonly string[] {
  return COLUMNS[table];
}

/** The Postgres SELECT for a table: exactly the D1 columns, with a report's point as lng and lat. */
export function sourceSelect(table: TableName): string {
  const list = COLUMNS[table]
    .map((c) => {
      if (table === "reports" && c === "lng") return "ST_X(location) AS lng";
      if (table === "reports" && c === "lat") return "ST_Y(location) AS lat";
      if (table === "users" && c === "name_search") return null; // computed, not stored in Postgres
      return `"${c}"`;
    })
    .filter(Boolean)
    .join(", ");
  return `SELECT ${list} FROM "${table}"`;
}

function toValue(key: string, value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (JSON_COLUMNS.has(key)) return JSON.stringify(value);
  if (BIGINT_COLUMNS.has(key)) return Number(value);
  if (typeof value === "number" || typeof value === "string") return value;
  throw new Error(`Cannot convert ${key}: ${typeof value}`);
}

export function toD1Row(table: TableName, row: Record<string, unknown>): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const column of COLUMNS[table]) {
    if (column in row) out[column] = toValue(`${table}.${column}`, row[column]);
  }
  if (table === "users" && typeof row.name === "string") out.name_search = row.name.toLowerCase();
  return out;
}

/** Puts a report that duplicates another after its target, so the foreign key holds at every insert. */
export function orderReports<T extends { id: string; duplicate_of_id: string | null }>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const done = new Set<string>();
  const out: T[] = [];
  const visit = (row: T, path: Set<string>) => {
    if (done.has(row.id)) return;
    if (path.has(row.id)) throw new Error(`Reports ${row.id} are duplicates of each other in a loop`);
    path.add(row.id);
    const target = row.duplicate_of_id ? byId.get(row.duplicate_of_id) : undefined;
    if (target) visit(target, path);
    done.add(row.id);
    out.push(row);
  };
  for (const row of rows) visit(row, new Set());
  return out;
}

/** What the counter must hold so that the next report gets the number the Postgres sequence would give. */
export function counterValue(seq: { last_value: string | number; is_called: boolean }): number {
  const last = Number(seq.last_value);
  return seq.is_called ? last : last - 1;
}

// A string as SQL text. A line break becomes char(10) / char(13) so that every statement is one
// line, which every D1 loader copes with.
function quote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`.replace(/\r/g, "' || char(13) || '").replace(/\n/g, "' || char(10) || '");
}

function literal(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cannot write ${value} as SQL`);
    return String(value);
  }
  return quote(value);
}

export function toSqlFile(
  rows: Partial<Record<TableName, Record<string, SqlValue>[]>>,
  counter: number,
  opts: { replace: boolean },
): string {
  const lines = ["PRAGMA defer_foreign_keys = on;"];
  if (opts.replace) {
    for (const table of [...TABLE_ORDER].reverse()) lines.push(`DELETE FROM ${table};`);
  }
  for (const table of TABLE_ORDER) {
    for (const row of rows[table] ?? []) {
      const columns = Object.keys(row);
      lines.push(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => literal(row[c])).join(", ")});`);
    }
  }
  lines.push(`UPDATE counters SET value = ${counter} WHERE name = 'report_ref';`);
  return lines.join("\n") + "\n";
}
