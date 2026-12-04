CREATE TABLE `analytics_coverage` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`state` text NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "analytics_coverage_state" CHECK("analytics_coverage"."state" IN ('analysing', 'paused_talk', 'ptz_moving', 'stream_error', 'daemon_down', 'disabled', 'error')),
	CONSTRAINT "analytics_coverage_end_after_start" CHECK("analytics_coverage"."end_ms" >= "analytics_coverage"."start_ms")
) STRICT;
--> statement-breakpoint
CREATE INDEX `analytics_coverage_camera_start` ON `analytics_coverage` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `analytics_coverage_camera_end` ON `analytics_coverage` (`camera_id`,`end_ms`);--> statement-breakpoint
CREATE INDEX `analytics_coverage_end` ON `analytics_coverage` (`end_ms`);--> statement-breakpoint
CREATE TABLE `detection_settings` (
	`camera_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`overrides` text,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "detection_settings_enabled_bool" CHECK("detection_settings"."enabled" IN (0, 1)),
	CONSTRAINT "detection_settings_overrides_json" CHECK("detection_settings"."overrides" IS NULL OR (json_valid("detection_settings"."overrides") AND json_type("detection_settings"."overrides") = 'object'))
) STRICT;
--> statement-breakpoint
CREATE TABLE `events_in` (
	`id` text PRIMARY KEY NOT NULL,
	`boot_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`received_ms` integer NOT NULL
) STRICT;
--> statement-breakpoint
CREATE INDEX `events_in_received` ON `events_in` (`received_ms`);--> statement-breakpoint
CREATE TABLE `track_samples` (
	`id` integer PRIMARY KEY NOT NULL,
	`track_id` integer NOT NULL,
	`ts_ms` integer NOT NULL,
	`x` real NOT NULL,
	`y` real NOT NULL,
	`w` real NOT NULL,
	`h` real NOT NULL,
	`score` real NOT NULL,
	`stationary` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "track_samples_box" CHECK("track_samples"."x" BETWEEN 0 AND 1 AND "track_samples"."y" BETWEEN 0 AND 1 AND "track_samples"."w" BETWEEN 0 AND 1 AND "track_samples"."h" BETWEEN 0 AND 1),
	CONSTRAINT "track_samples_score" CHECK("track_samples"."score" BETWEEN 0 AND 1),
	CONSTRAINT "track_samples_stationary_bool" CHECK("track_samples"."stationary" IN (0, 1))
) STRICT;
--> statement-breakpoint
CREATE INDEX `track_samples_track_ts` ON `track_samples` (`track_id`,`ts_ms`);--> statement-breakpoint
CREATE INDEX `track_samples_ts` ON `track_samples` (`ts_ms`);--> statement-breakpoint
CREATE TABLE `track_zones` (
	`track_id` integer NOT NULL,
	`zone_id` integer NOT NULL,
	`enter_ms` integer NOT NULL,
	`exit_ms` integer,
	PRIMARY KEY(`track_id`, `zone_id`, `enter_ms`),
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`zone_id`) REFERENCES `zones`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "track_zones_exit_after_enter" CHECK("track_zones"."exit_ms" IS NULL OR "track_zones"."exit_ms" >= "track_zones"."enter_ms")
) STRICT;
--> statement-breakpoint
CREATE INDEX `track_zones_zone_enter` ON `track_zones` (`zone_id`,`enter_ms`);--> statement-breakpoint
CREATE TABLE `tracks` (
	`id` integer PRIMARY KEY NOT NULL,
	`uuid` text NOT NULL,
	`camera_id` text NOT NULL,
	`class` text NOT NULL,
	`boot_id` text NOT NULL,
	`preset_id` integer,
	`pose_log_id` integer,
	`start_ms` integer NOT NULL,
	`end_ms` integer,
	`last_seen_ms` integer NOT NULL,
	`end_reason` text,
	`max_score` real NOT NULL,
	`median_score` real,
	`sample_count` integer DEFAULT 0 NOT NULL,
	`stationary_ms` integer DEFAULT 0 NOT NULL,
	`moving_ms` integer DEFAULT 0 NOT NULL,
	`best_ts_ms` integer NOT NULL,
	`best_x` real NOT NULL,
	`best_y` real NOT NULL,
	`best_w` real NOT NULL,
	`best_h` real NOT NULL,
	`thumb_path` text,
	`thumb_state` text DEFAULT 'pending' NOT NULL,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`preset_id`) REFERENCES `camera_presets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pose_log_id`) REFERENCES `camera_pose_log`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "tracks_class" CHECK("tracks"."class" IN ('dog', 'cat', 'person', 'bird')),
	CONSTRAINT "tracks_end_reason" CHECK("tracks"."end_reason" IS NULL OR "tracks"."end_reason" IN ('lost', 'ptz_move', 'paused', 'stream_lost', 'max_duration', 'shutdown', 'disabled', 'daemon_restart')),
	CONSTRAINT "tracks_end_reason_iff_closed" CHECK(("tracks"."end_ms" IS NULL) = ("tracks"."end_reason" IS NULL)),
	CONSTRAINT "tracks_end_after_start" CHECK("tracks"."end_ms" IS NULL OR "tracks"."end_ms" >= "tracks"."start_ms"),
	CONSTRAINT "tracks_last_seen_after_start" CHECK("tracks"."last_seen_ms" >= "tracks"."start_ms"),
	CONSTRAINT "tracks_thumb_state" CHECK("tracks"."thumb_state" IN ('pending', 'done', 'failed', 'none')),
	CONSTRAINT "tracks_max_score" CHECK("tracks"."max_score" BETWEEN 0 AND 1),
	CONSTRAINT "tracks_median_score" CHECK("tracks"."median_score" IS NULL OR "tracks"."median_score" BETWEEN 0 AND 1),
	CONSTRAINT "tracks_counts" CHECK("tracks"."sample_count" >= 0 AND "tracks"."stationary_ms" >= 0 AND "tracks"."moving_ms" >= 0),
	CONSTRAINT "tracks_best_box" CHECK("tracks"."best_x" BETWEEN 0 AND 1 AND "tracks"."best_y" BETWEEN 0 AND 1 AND "tracks"."best_w" BETWEEN 0 AND 1 AND "tracks"."best_h" BETWEEN 0 AND 1)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `tracks_uuid_unique` ON `tracks` (`uuid`);--> statement-breakpoint
CREATE INDEX `tracks_camera_start` ON `tracks` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `tracks_camera_class_start` ON `tracks` (`camera_id`,`class`,`start_ms`);--> statement-breakpoint
CREATE INDEX `tracks_start` ON `tracks` (`start_ms`);--> statement-breakpoint
CREATE INDEX `tracks_end` ON `tracks` (`end_ms`);--> statement-breakpoint
CREATE INDEX `tracks_open` ON `tracks` (`camera_id`,`boot_id`) WHERE "tracks"."end_ms" IS NULL;--> statement-breakpoint
CREATE TABLE `zones` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`preset_id` integer,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`polygon` text NOT NULL,
	`inertia` integer DEFAULT 3 NOT NULL,
	`classes` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	`deleted_ms` integer,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`preset_id`) REFERENCES `camera_presets`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "zones_kind" CHECK("zones"."kind" IN ('include', 'exclude')),
	CONSTRAINT "zones_polygon_json" CHECK(json_valid("zones"."polygon") AND json_type("zones"."polygon") = 'array' AND json_array_length("zones"."polygon") BETWEEN 3 AND 32),
	CONSTRAINT "zones_classes_json" CHECK("zones"."classes" IS NULL OR (json_valid("zones"."classes") AND json_type("zones"."classes") = 'array')),
	CONSTRAINT "zones_inertia" CHECK("zones"."inertia" >= 1),
	CONSTRAINT "zones_enabled_bool" CHECK("zones"."enabled" IN (0, 1))
) STRICT;
--> statement-breakpoint
CREATE INDEX `zones_camera_preset` ON `zones` (`camera_id`,`preset_id`);