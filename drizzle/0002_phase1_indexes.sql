CREATE INDEX `report_images_report_idx` ON `report_images` (`report_id`);--> statement-breakpoint
CREATE INDEX `report_status_events_to_status_idx` ON `report_status_events` (`to_status`,`created_at`,`report_id`);--> statement-breakpoint
CREATE INDEX `reports_public_status_idx` ON `reports` (`status`,`created_at`) WHERE "reports"."visibility" = 'visible';