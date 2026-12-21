CREATE INDEX `audit_events_type_created_idx` ON `audit_events` (`target_type`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `moderation_flags_created_idx` ON `moderation_flags` (`created_at`);--> statement-breakpoint
CREATE INDEX `report_confirmations_created_idx` ON `report_confirmations` (`created_at`);--> statement-breakpoint
CREATE INDEX `report_status_events_created_idx` ON `report_status_events` (`created_at`,`id`);