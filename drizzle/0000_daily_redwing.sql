CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `accounts_user_idx` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_provider_account_key` ON `accounts` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE TABLE `audit_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`metadata` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `audit_events_target_idx` ON `audit_events` (`target_type`,`target_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`name_mn` text NOT NULL,
	`name_en` text NOT NULL,
	`icon` text DEFAULT 'ellipsis' NOT NULL,
	`default_organization_id` text,
	`is_active` integer DEFAULT true NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`default_organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "categories_slug_check" CHECK(length("categories"."slug") BETWEEN 1 AND 60 AND "categories"."slug" NOT GLOB '*[^a-z0-9_-]*'),
	CONSTRAINT "categories_name_mn_check" CHECK(length("categories"."name_mn") BETWEEN 1 AND 120),
	CONSTRAINT "categories_name_en_check" CHECK(length("categories"."name_en") BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `categories_slug_unique` ON `categories` (`slug`);--> statement-breakpoint
CREATE TABLE `counters` (
	`name` text PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `guards` (
	`ok` integer NOT NULL,
	CONSTRAINT "guard_failed" CHECK("guards"."ok" = 1)
);
--> statement-breakpoint
CREATE TABLE `moderation_flags` (
	`id` text PRIMARY KEY NOT NULL,
	`report_id` text NOT NULL,
	`flagger_id` text,
	`reason` text NOT NULL,
	`details` text,
	`status` text DEFAULT 'open' NOT NULL,
	`handled_by` text,
	`handled_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`report_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`flagger_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`handled_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "moderation_flags_reason_check" CHECK("moderation_flags"."reason" IN ('spam','offensive','personal_info','not_infrastructure','other')),
	CONSTRAINT "moderation_flags_status_check" CHECK("moderation_flags"."status" IN ('open','actioned','dismissed')),
	CONSTRAINT "moderation_flags_details_check" CHECK(length("moderation_flags"."details") <= 500),
	CONSTRAINT "moderation_flags_handled_check" CHECK(("moderation_flags"."status" = 'open') = ("moderation_flags"."handled_at" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `moderation_flags_open_idx` ON `moderation_flags` (`created_at`) WHERE "moderation_flags"."status" = 'open';--> statement-breakpoint
CREATE INDEX `moderation_flags_report_idx` ON `moderation_flags` (`report_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `moderation_flags_report_flagger_key` ON `moderation_flags` (`report_id`,`flagger_id`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`report_id` text,
	`data` text DEFAULT '{}' NOT NULL,
	`read_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`report_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notifications_user_idx` ON `notifications` (`user_id`,"created_at" desc);--> statement-breakpoint
CREATE TABLE `organization_members` (
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`unit_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`organization_id`, `user_id`),
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`unit_id`) REFERENCES `organization_units`(`organization_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "organization_members_role_check" CHECK("organization_members"."role" IN ('org_staff','org_manager'))
);
--> statement-breakpoint
CREATE INDEX `organization_members_user_idx` ON `organization_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `organization_units` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`slug` text NOT NULL,
	`name_mn` text NOT NULL,
	`name_en` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "organization_units_slug_check" CHECK(length("organization_units"."slug") BETWEEN 2 AND 60 AND "organization_units"."slug" NOT GLOB '*[^a-z0-9-]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organization_units_org_slug_key` ON `organization_units` (`organization_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `organization_units_org_id_key` ON `organization_units` (`organization_id`,`id`);--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name_mn` text NOT NULL,
	`name_en` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT "organizations_slug_check" CHECK(length("organizations"."slug") BETWEEN 2 AND 60 AND "organizations"."slug" NOT GLOB '*[^a-z0-9-]*'),
	CONSTRAINT "organizations_name_mn_check" CHECK(length("organizations"."name_mn") BETWEEN 2 AND 120),
	CONSTRAINT "organizations_name_en_check" CHECK(length("organizations"."name_en") BETWEEN 2 AND 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_slug_unique` ON `organizations` (`slug`);--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`lang` text DEFAULT 'mn' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "push_subscriptions_lang_check" CHECK("push_subscriptions"."lang" IN ('mn','en'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);--> statement-breakpoint
CREATE INDEX `push_subscriptions_user_idx` ON `push_subscriptions` (`user_id`);--> statement-breakpoint
CREATE TABLE `rate_limit_buckets` (
	`key` text NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`key`, `window_start`)
);
--> statement-breakpoint
CREATE TABLE `report_confirmations` (
	`report_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`report_id`, `user_id`),
	FOREIGN KEY (`report_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `report_confirmations_user_idx` ON `report_confirmations` (`user_id`);--> statement-breakpoint
CREATE TABLE `report_images` (
	`id` text PRIMARY KEY NOT NULL,
	`report_id` text,
	`uploaded_by` text,
	`status_event_id` integer,
	`storage_key` text NOT NULL,
	`content_type` text DEFAULT 'image/jpeg' NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`bytes` integer NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`report_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`uploaded_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`status_event_id`) REFERENCES `report_status_events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "report_images_width_check" CHECK("report_images"."width" > 0),
	CONSTRAINT "report_images_height_check" CHECK("report_images"."height" > 0),
	CONSTRAINT "report_images_bytes_check" CHECK("report_images"."bytes" > 0),
	CONSTRAINT "report_images_position_check" CHECK("report_images"."position" BETWEEN 0 AND 2)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `report_images_storage_key_unique` ON `report_images` (`storage_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `report_images_report_position_key` ON `report_images` (`report_id`,`position`) WHERE "report_images"."status_event_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `report_images_status_event_key` ON `report_images` (`status_event_id`) WHERE "report_images"."status_event_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `report_status_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`report_id` text NOT NULL,
	`from_status` text,
	`to_status` text NOT NULL,
	`closure_reason` text,
	`actor_id` text,
	`actor_kind` text NOT NULL,
	`actor_organization_id` text,
	`public_note` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`report_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`actor_organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "report_status_events_from_check" CHECK("report_status_events"."from_status" IN ('reported','investigating','in_progress','resolved','closed')),
	CONSTRAINT "report_status_events_to_check" CHECK("report_status_events"."to_status" IN ('reported','investigating','in_progress','resolved','closed')),
	CONSTRAINT "report_status_events_reason_check" CHECK("report_status_events"."closure_reason" IN ('duplicate','invalid','out_of_scope')),
	CONSTRAINT "report_status_events_actor_kind_check" CHECK("report_status_events"."actor_kind" IN ('citizen','org_staff','org_manager','admin','system')),
	CONSTRAINT "report_status_events_note_check" CHECK(length("report_status_events"."public_note") <= 500)
);
--> statement-breakpoint
CREATE INDEX `report_status_events_report_idx` ON `report_status_events` (`report_id`,`id`);--> statement-breakpoint
CREATE TABLE `reports` (
	`id` text PRIMARY KEY NOT NULL,
	`ref` text NOT NULL,
	`reporter_id` text,
	`client_request_id` text NOT NULL,
	`category_id` integer NOT NULL,
	`subcategory_id` integer NOT NULL,
	`priority` text,
	`priority_set_by` text,
	`priority_set_at` integer,
	`priority_note` text,
	`description` text NOT NULL,
	`description_en` text,
	`lng` real NOT NULL,
	`lat` real NOT NULL,
	`location_accuracy_m` real,
	`address_hint` text,
	`address_hint_en` text,
	`district` text NOT NULL,
	`status` text DEFAULT 'reported' NOT NULL,
	`closure_reason` text,
	`duplicate_of_id` text,
	`visibility` text DEFAULT 'visible' NOT NULL,
	`assigned_organization_id` text,
	`assigned_unit_id` text,
	`confirmation_count` integer DEFAULT 0 NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`status_changed_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`resolved_at` integer,
	`disputed_at` integer,
	FOREIGN KEY (`reporter_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`priority_set_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`assigned_organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`duplicate_of_id`) REFERENCES `reports`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`,`subcategory_id`) REFERENCES `subcategories`(`category_id`,`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assigned_organization_id`,`assigned_unit_id`) REFERENCES `organization_units`(`organization_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reports_ref_check" CHECK("reports"."ref" GLOB 'FX-[0-9][0-9]-[0-9][0-9][0-9][0-9][0-9]*' AND substr("reports"."ref", 7) NOT GLOB '*[^0-9]*'),
	CONSTRAINT "reports_description_check" CHECK(length("reports"."description") BETWEEN 10 AND 1000),
	CONSTRAINT "reports_address_hint_check" CHECK(length("reports"."address_hint") <= 200),
	CONSTRAINT "reports_accuracy_check" CHECK("reports"."location_accuracy_m" >= 0),
	CONSTRAINT "reports_district_check" CHECK("reports"."district" IN ('sukhbaatar','chingeltei','bayanzurkh','khan_uul','bayangol','songinokhairkhan')),
	CONSTRAINT "reports_status_check" CHECK("reports"."status" IN ('reported','investigating','in_progress','resolved','closed')),
	CONSTRAINT "reports_closure_reason_check" CHECK("reports"."closure_reason" IN ('duplicate','invalid','out_of_scope')),
	CONSTRAINT "reports_visibility_check" CHECK("reports"."visibility" IN ('visible','hidden')),
	CONSTRAINT "reports_priority_check" CHECK("reports"."priority" IN ('low','medium','high','critical')),
	CONSTRAINT "reports_priority_decision_check" CHECK(("reports"."priority" IS NULL) = ("reports"."priority_set_at" IS NULL)),
	CONSTRAINT "reports_priority_note_check" CHECK(length("reports"."priority_note") <= 500),
	CONSTRAINT "reports_confirmation_count_check" CHECK("reports"."confirmation_count" >= 0),
	CONSTRAINT "reports_closed_reason_check" CHECK(("reports"."status" = 'closed') = ("reports"."closure_reason" IS NOT NULL)),
	CONSTRAINT "reports_duplicate_link_check" CHECK(("reports"."closure_reason" IS 'duplicate') = ("reports"."duplicate_of_id" IS NOT NULL)),
	CONSTRAINT "reports_not_own_duplicate_check" CHECK("reports"."duplicate_of_id" IS NOT "reports"."id"),
	CONSTRAINT "reports_resolved_at_check" CHECK(("reports"."status" = 'resolved') = ("reports"."resolved_at" IS NOT NULL)),
	CONSTRAINT "reports_unit_needs_org_check" CHECK("reports"."assigned_unit_id" IS NULL OR "reports"."assigned_organization_id" IS NOT NULL),
	CONSTRAINT "reports_location_range_check" CHECK("reports"."lng" BETWEEN -180 AND 180 AND "reports"."lat" BETWEEN -90 AND 90)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reports_ref_unique` ON `reports` (`ref`);--> statement-breakpoint
CREATE INDEX `reports_location_idx` ON `reports` (`lng`,`lat`) WHERE "reports"."visibility" = 'visible';--> statement-breakpoint
CREATE INDEX `reports_org_queue_idx` ON `reports` (`assigned_organization_id`,`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `reports_reporter_idx` ON `reports` (`reporter_id`,"created_at" desc);--> statement-breakpoint
CREATE INDEX `reports_duplicate_of_idx` ON `reports` (`duplicate_of_id`) WHERE "reports"."duplicate_of_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `reports_reporter_request_key` ON `reports` (`reporter_id`,`client_request_id`);--> statement-breakpoint
CREATE TABLE `resolution_feedback` (
	`resolution_event_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`verdict` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`resolution_event_id`, `user_id`),
	FOREIGN KEY (`resolution_event_id`) REFERENCES `report_status_events`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "resolution_feedback_verdict_check" CHECK("resolution_feedback"."verdict" IN ('fixed','not_fixed'))
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token` text NOT NULL,
	`expires_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token`);--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `subcategories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`category_id` integer NOT NULL,
	`slug` text NOT NULL,
	`name_mn` text NOT NULL,
	`name_en` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "subcategories_slug_check" CHECK(length("subcategories"."slug") BETWEEN 1 AND 60 AND "subcategories"."slug" NOT GLOB '*[^a-z0-9_-]*'),
	CONSTRAINT "subcategories_name_mn_check" CHECK(length("subcategories"."name_mn") BETWEEN 1 AND 120),
	CONSTRAINT "subcategories_name_en_check" CHECK(length("subcategories"."name_en") BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subcategories_category_slug_key` ON `subcategories` (`category_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `subcategories_category_id_key` ON `subcategories` (`category_id`,`id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`platform_role` text DEFAULT 'citizen' NOT NULL,
	`banned_at` integer,
	`consented_at` integer,
	`consent_version` text,
	`name_search` text DEFAULT '' NOT NULL,
	CONSTRAINT "users_platform_role_check" CHECK("users"."platform_role" IN ('citizen','admin'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verifications_identifier_idx` ON `verifications` (`identifier`);