CREATE TABLE `audit_log` (
	`id` integer PRIMARY KEY NOT NULL,
	`ts_ms` integer NOT NULL,
	`actor` text NOT NULL,
	`user_id` integer,
	`action` text NOT NULL,
	`camera_id` text,
	`detail` text,
	`ip` text,
	CONSTRAINT "audit_log_actor" CHECK("audit_log"."actor" IN ('user', 'system'))
) STRICT;
--> statement-breakpoint
CREATE INDEX `audit_log_ts` ON `audit_log` (`ts_ms`);--> statement-breakpoint
CREATE INDEX `audit_log_action_ts` ON `audit_log` (`action`,`ts_ms`);--> statement-breakpoint
CREATE TABLE `camera_pose_log` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`ts_ms` integer NOT NULL,
	`event` text NOT NULL,
	`pan` real,
	`tilt` real,
	`zoom` real,
	`preset_id` integer,
	`source` text NOT NULL,
	`user_id` integer,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`preset_id`) REFERENCES `camera_presets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "camera_pose_log_event" CHECK("camera_pose_log"."event" IN ('startup', 'move_start', 'move_end', 'goto_preset', 'external_move')),
	CONSTRAINT "camera_pose_log_source" CHECK("camera_pose_log"."source" IN ('user', 'system', 'detected'))
) STRICT;
--> statement-breakpoint
CREATE INDEX `camera_pose_log_camera_ts` ON `camera_pose_log` (`camera_id`,`ts_ms`);--> statement-breakpoint
CREATE TABLE `camera_presets` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`onvif_token` text NOT NULL,
	`name` text NOT NULL,
	`pan` real,
	`tilt` real,
	`zoom` real,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	`deleted_ms` integer,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `camera_presets_live_token` ON `camera_presets` (`camera_id`,`onvif_token`) WHERE "camera_presets"."deleted_ms" IS NULL;--> statement-breakpoint
CREATE TABLE `camera_streams` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`kind` text NOT NULL,
	`go2rtc_name` text NOT NULL,
	`video_codec` text,
	`width` integer,
	`height` integer,
	`fps` real,
	`audio_codec` text,
	`audio_rate` integer,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "camera_streams_kind" CHECK("camera_streams"."kind" IN ('main', 'sub'))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `camera_streams_go2rtc_name_unique` ON `camera_streams` (`go2rtc_name`);--> statement-breakpoint
CREATE UNIQUE INDEX `camera_streams_camera_kind` ON `camera_streams` (`camera_id`,`kind`);--> statement-breakpoint
CREATE TABLE `cameras` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	`archived_ms` integer,
	CONSTRAINT "cameras_enabled_bool" CHECK("cameras"."enabled" IN (0, 1))
) STRICT;
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY NOT NULL,
	`ts_ms` integer NOT NULL,
	`kind` text NOT NULL,
	`camera_id` text,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`priority` integer DEFAULT 3 NOT NULL,
	`dedupe_key` text,
	`sent_ms` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text
) STRICT;
--> statement-breakpoint
CREATE INDEX `notifications_dedupe_ts` ON `notifications` (`dedupe_key`,`ts_ms`);--> statement-breakpoint
CREATE INDEX `notifications_unsent` ON `notifications` (`sent_ms`) WHERE "notifications"."sent_ms" IS NULL;--> statement-breakpoint
CREATE TABLE `recording_segments` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`stream_kind` text NOT NULL,
	`path` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`bytes` integer NOT NULL,
	`video_codec` text,
	`audio_codec` text,
	`width` integer,
	`height` integer,
	`fps` real,
	`has_gap` integer DEFAULT false NOT NULL,
	`gap_before_ms` integer,
	`run_id` text NOT NULL,
	`retain_until_ms` integer,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "recording_segments_stream_kind" CHECK("recording_segments"."stream_kind" IN ('main', 'sub')),
	CONSTRAINT "recording_segments_has_gap_bool" CHECK("recording_segments"."has_gap" IN (0, 1)),
	CONSTRAINT "recording_segments_end_after_start" CHECK("recording_segments"."end_ms" >= "recording_segments"."start_ms")
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `recording_segments_path_unique` ON `recording_segments` (`path`);--> statement-breakpoint
CREATE INDEX `recording_segments_camera_start` ON `recording_segments` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `recording_segments_end` ON `recording_segments` (`end_ms`);--> statement-breakpoint
CREATE INDEX `recording_segments_camera_end` ON `recording_segments` (`camera_id`,`end_ms`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`created_ms` integer NOT NULL,
	`last_seen_ms` integer NOT NULL,
	`expires_ms` integer NOT NULL,
	`idle_expires_ms` integer NOT NULL,
	`user_agent` text,
	`ip` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
) STRICT;
--> statement-breakpoint
CREATE INDEX `sessions_expires` ON `sessions` (`expires_ms`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_ms` integer NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE `stream_health` (
	`camera_id` text NOT NULL,
	`stream_kind` text NOT NULL,
	`minute_ms` integer NOT NULL,
	`state` text NOT NULL,
	`kbps` real,
	`fps` real,
	`last_segment_age_ms` integer,
	`recorder_restarts` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`camera_id`, `stream_kind`, `minute_ms`),
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "stream_health_stream_kind" CHECK("stream_health"."stream_kind" IN ('main', 'sub')),
	CONSTRAINT "stream_health_state" CHECK("stream_health"."state" IN ('online', 'offline', 'idle', 'degraded'))
) STRICT;
--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text COLLATE NOCASE NOT NULL,
	`password_hash` text NOT NULL,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	`password_changed_ms` integer NOT NULL
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);