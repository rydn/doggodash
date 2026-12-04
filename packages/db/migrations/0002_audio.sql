CREATE TABLE `audio_coverage` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`state` text NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "audio_coverage_state" CHECK("audio_coverage"."state" IN ('listening', 'paused_talk', 'no_stream', 'stream_error', 'daemon_down', 'disabled', 'no_model', 'error')),
	CONSTRAINT "audio_coverage_end_after_start" CHECK("audio_coverage"."end_ms" >= "audio_coverage"."start_ms")
) STRICT;
--> statement-breakpoint
CREATE INDEX `audio_coverage_camera_start` ON `audio_coverage` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `audio_coverage_camera_end` ON `audio_coverage` (`camera_id`,`end_ms`);--> statement-breakpoint
CREATE INDEX `audio_coverage_end` ON `audio_coverage` (`end_ms`);--> statement-breakpoint
CREATE TABLE `audio_label_spans` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`complete` integer DEFAULT false NOT NULL,
	`held_out` integer DEFAULT false NOT NULL,
	`note` text,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "audio_label_spans_times" CHECK("audio_label_spans"."end_ms" > "audio_label_spans"."start_ms" AND "audio_label_spans"."end_ms" - "audio_label_spans"."start_ms" <= 86400000),
	CONSTRAINT "audio_label_spans_complete_bool" CHECK("audio_label_spans"."complete" IN (0, 1)),
	CONSTRAINT "audio_label_spans_held_out_bool" CHECK("audio_label_spans"."held_out" IN (0, 1)),
	CONSTRAINT "audio_label_spans_note" CHECK("audio_label_spans"."note" IS NULL OR length("audio_label_spans"."note") <= 500)
) STRICT;
--> statement-breakpoint
CREATE INDEX `audio_label_spans_camera_start` ON `audio_label_spans` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `audio_labels` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`episode_id` integer,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`label` text NOT NULL,
	`bark_count` integer,
	`source` text NOT NULL,
	`note` text,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`episode_id`) REFERENCES `bark_episodes`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "audio_labels_label" CHECK("audio_labels"."label" IN ('bark', 'howl', 'whine', 'growl', 'not_dog', 'other_dog', 'unsure')),
	CONSTRAINT "audio_labels_source" CHECK("audio_labels"."source" IN ('episode', 'manual')),
	CONSTRAINT "audio_labels_times" CHECK("audio_labels"."end_ms" >= "audio_labels"."start_ms" AND "audio_labels"."end_ms" - "audio_labels"."start_ms" <= 600000),
	CONSTRAINT "audio_labels_bark_count" CHECK("audio_labels"."bark_count" IS NULL OR "audio_labels"."bark_count" >= 0),
	CONSTRAINT "audio_labels_note" CHECK("audio_labels"."note" IS NULL OR length("audio_labels"."note") <= 500)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `audio_labels_episode` ON `audio_labels` (`episode_id`) WHERE "audio_labels"."episode_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `audio_labels_camera_start` ON `audio_labels` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `bark_episodes` (
	`id` integer PRIMARY KEY NOT NULL,
	`uuid` text NOT NULL,
	`camera_id` text NOT NULL,
	`boot_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer,
	`kind` text NOT NULL,
	`end_reason` text,
	`bark_count` integer,
	`windows` integer,
	`positive_windows` integer,
	`peak_score` real,
	`peak_ms` integer,
	`mean_score` real,
	`confidence` real,
	`peaks` text,
	`peak_dbfs` real,
	`clip_start_ms` integer,
	`clip_end_ms` integer,
	`scores` text,
	`tagger` text NOT NULL,
	`head_version` integer,
	`continuation_of_id` integer,
	`duplicate_of_id` integer,
	`attribution` text DEFAULT 'pending' NOT NULL,
	`track_id` integer,
	`attribution_confidence` real,
	`attribution_candidates` integer DEFAULT 0 NOT NULL,
	`review` text DEFAULT 'unreviewed' NOT NULL,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`continuation_of_id`) REFERENCES `bark_episodes`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`duplicate_of_id`) REFERENCES `bark_episodes`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "bark_episodes_kind" CHECK("bark_episodes"."kind" IN ('bark', 'howl', 'whine', 'growl')),
	CONSTRAINT "bark_episodes_end_reason" CHECK("bark_episodes"."end_reason" IS NULL OR "bark_episodes"."end_reason" IN ('quiet', 'max_duration', 'paused', 'stream_lost', 'disabled', 'shutdown', 'daemon_restart')),
	CONSTRAINT "bark_episodes_end_reason_iff_closed" CHECK(("bark_episodes"."end_ms" IS NULL) = ("bark_episodes"."end_reason" IS NULL)),
	CONSTRAINT "bark_episodes_end_after_start" CHECK("bark_episodes"."end_ms" IS NULL OR "bark_episodes"."end_ms" >= "bark_episodes"."start_ms"),
	CONSTRAINT "bark_episodes_clip" CHECK("bark_episodes"."clip_start_ms" IS NULL OR "bark_episodes"."clip_end_ms" IS NULL OR "bark_episodes"."clip_end_ms" >= "bark_episodes"."clip_start_ms"),
	CONSTRAINT "bark_episodes_attribution" CHECK("bark_episodes"."attribution" IN ('pending', 'visible', 'other_camera', 'unattributed')),
	CONSTRAINT "bark_episodes_review" CHECK("bark_episodes"."review" IN ('unreviewed', 'confirmed', 'corrected', 'rejected')),
	CONSTRAINT "bark_episodes_scores_unit" CHECK(("bark_episodes"."peak_score" IS NULL OR "bark_episodes"."peak_score" BETWEEN 0 AND 1) AND ("bark_episodes"."mean_score" IS NULL OR "bark_episodes"."mean_score" BETWEEN 0 AND 1) AND ("bark_episodes"."confidence" IS NULL OR "bark_episodes"."confidence" BETWEEN 0 AND 1) AND ("bark_episodes"."attribution_confidence" IS NULL OR "bark_episodes"."attribution_confidence" BETWEEN 0 AND 1)),
	CONSTRAINT "bark_episodes_counts" CHECK(("bark_episodes"."bark_count" IS NULL OR "bark_episodes"."bark_count" >= 0) AND ("bark_episodes"."windows" IS NULL OR "bark_episodes"."windows" >= 0) AND ("bark_episodes"."positive_windows" IS NULL OR "bark_episodes"."positive_windows" >= 0) AND "bark_episodes"."attribution_candidates" >= 0),
	CONSTRAINT "bark_episodes_peaks_json" CHECK("bark_episodes"."peaks" IS NULL OR (json_valid("bark_episodes"."peaks") AND json_type("bark_episodes"."peaks") = 'object')),
	CONSTRAINT "bark_episodes_scores_json" CHECK("bark_episodes"."scores" IS NULL OR (json_valid("bark_episodes"."scores") AND json_type("bark_episodes"."scores") = 'object'))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `bark_episodes_uuid_unique` ON `bark_episodes` (`uuid`);--> statement-breakpoint
CREATE INDEX `bark_episodes_camera_start` ON `bark_episodes` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `bark_episodes_start` ON `bark_episodes` (`start_ms`);--> statement-breakpoint
CREATE INDEX `bark_episodes_end` ON `bark_episodes` (`end_ms`);--> statement-breakpoint
CREATE INDEX `bark_episodes_track` ON `bark_episodes` (`track_id`);--> statement-breakpoint
CREATE INDEX `bark_episodes_open` ON `bark_episodes` (`camera_id`,`boot_id`) WHERE "bark_episodes"."end_ms" IS NULL;--> statement-breakpoint
CREATE INDEX `bark_episodes_continuation` ON `bark_episodes` (`continuation_of_id`) WHERE "bark_episodes"."continuation_of_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `bark_episodes_duplicate` ON `bark_episodes` (`duplicate_of_id`) WHERE "bark_episodes"."duplicate_of_id" IS NOT NULL;