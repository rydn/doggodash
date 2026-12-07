CREATE TABLE `behaviour_labels` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`track_id` integer,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`label` text NOT NULL,
	`source` text DEFAULT 'user' NOT NULL,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "behaviour_labels_label" CHECK("behaviour_labels"."label" IN ('eating', 'digging', 'toileting', 'other', 'not_visible')),
	CONSTRAINT "behaviour_labels_source" CHECK("behaviour_labels"."source" IN ('user')),
	CONSTRAINT "behaviour_labels_times" CHECK("behaviour_labels"."end_ms" > "behaviour_labels"."start_ms" AND "behaviour_labels"."end_ms" - "behaviour_labels"."start_ms" <= 600000)
) STRICT;
--> statement-breakpoint
CREATE INDEX `behaviour_labels_camera_start` ON `behaviour_labels` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_labels_start` ON `behaviour_labels` (`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_labels_track` ON `behaviour_labels` (`track_id`) WHERE "behaviour_labels"."track_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `behaviour_samples` (
	`id` integer PRIMARY KEY NOT NULL,
	`uuid` text NOT NULL,
	`track_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`ts_ms` integer NOT NULL,
	`x` real NOT NULL,
	`y` real NOT NULL,
	`w` real NOT NULL,
	`h` real NOT NULL,
	`speed` real,
	`stationary` integer NOT NULL,
	`posture` text,
	`model` text NOT NULL,
	`dim` integer NOT NULL,
	`vector` blob NOT NULL,
	`pose` blob,
	`pose_model` text,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "behaviour_samples_box" CHECK("behaviour_samples"."x" BETWEEN 0 AND 1 AND "behaviour_samples"."y" BETWEEN 0 AND 1 AND "behaviour_samples"."w" BETWEEN 0 AND 1 AND "behaviour_samples"."h" BETWEEN 0 AND 1),
	CONSTRAINT "behaviour_samples_speed" CHECK("behaviour_samples"."speed" IS NULL OR "behaviour_samples"."speed" >= 0),
	CONSTRAINT "behaviour_samples_stationary_bool" CHECK("behaviour_samples"."stationary" IN (0, 1)),
	CONSTRAINT "behaviour_samples_posture_json" CHECK("behaviour_samples"."posture" IS NULL OR (json_valid("behaviour_samples"."posture") AND json_type("behaviour_samples"."posture") = 'object')),
	CONSTRAINT "behaviour_samples_vector" CHECK("behaviour_samples"."dim" BETWEEN 1 AND 4096 AND length("behaviour_samples"."vector") = "behaviour_samples"."dim" * 2),
	CONSTRAINT "behaviour_samples_pose" CHECK(("behaviour_samples"."pose" IS NULL AND "behaviour_samples"."pose_model" IS NULL) OR ("behaviour_samples"."pose" IS NOT NULL AND "behaviour_samples"."pose_model" IS NOT NULL AND length("behaviour_samples"."pose") = 204 AND length("behaviour_samples"."pose_model") BETWEEN 1 AND 100)),
	CONSTRAINT "behaviour_samples_model" CHECK(length("behaviour_samples"."model") BETWEEN 1 AND 100)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `behaviour_samples_uuid_unique` ON `behaviour_samples` (`uuid`);--> statement-breakpoint
CREATE INDEX `behaviour_samples_track_ts` ON `behaviour_samples` (`track_id`,`ts_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_samples_ts` ON `behaviour_samples` (`ts_ms`);--> statement-breakpoint
CREATE TABLE `behaviour_segments` (
	`id` integer PRIMARY KEY NOT NULL,
	`track_id` integer NOT NULL,
	`dog_id` integer,
	`camera_id` text NOT NULL,
	`kind` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`confidence` real NOT NULL,
	`head_sha` text NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "behaviour_segments_kind" CHECK("behaviour_segments"."kind" IN ('eating', 'digging', 'toileting')),
	CONSTRAINT "behaviour_segments_end_after_start" CHECK("behaviour_segments"."end_ms" >= "behaviour_segments"."start_ms"),
	CONSTRAINT "behaviour_segments_confidence" CHECK("behaviour_segments"."confidence" BETWEEN 0 AND 1),
	CONSTRAINT "behaviour_segments_head_sha" CHECK(length("behaviour_segments"."head_sha") = 64 AND "behaviour_segments"."head_sha" NOT GLOB '*[^0-9a-f]*')
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `behaviour_segments_track_kind_start` ON `behaviour_segments` (`track_id`,`kind`,`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_segments_dog_start` ON `behaviour_segments` (`dog_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_segments_camera_start` ON `behaviour_segments` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_segments_start` ON `behaviour_segments` (`start_ms`);--> statement-breakpoint
CREATE TABLE `behaviour_windows` (
	`track_id` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`head_sha` text NOT NULL,
	`scores` text NOT NULL,
	`scored_ms` integer NOT NULL,
	PRIMARY KEY(`track_id`, `start_ms`),
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "behaviour_windows_end_after_start" CHECK("behaviour_windows"."end_ms" > "behaviour_windows"."start_ms"),
	CONSTRAINT "behaviour_windows_head_sha" CHECK(length("behaviour_windows"."head_sha") = 64 AND "behaviour_windows"."head_sha" NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "behaviour_windows_scores_json" CHECK(json_valid("behaviour_windows"."scores") AND json_type("behaviour_windows"."scores") = 'object')
) STRICT;
--> statement-breakpoint
CREATE INDEX `behaviour_windows_start` ON `behaviour_windows` (`start_ms`);--> statement-breakpoint
CREATE INDEX `behaviour_windows_head` ON `behaviour_windows` (`head_sha`);--> statement-breakpoint
CREATE TABLE `captions` (
	`id` integer PRIMARY KEY NOT NULL,
	`subject_kind` text NOT NULL,
	`subject_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`text` text NOT NULL,
	`behaviours` text NOT NULL,
	`dogs_visible` integer NOT NULL,
	`model` text NOT NULL,
	`model_sha256` text NOT NULL,
	`prompt_version` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "captions_subject_kind" CHECK("captions"."subject_kind" IN ('track', 'bark')),
	CONSTRAINT "captions_subject_id" CHECK("captions"."subject_id" >= 1),
	CONSTRAINT "captions_end_after_start" CHECK("captions"."end_ms" >= "captions"."start_ms"),
	CONSTRAINT "captions_text" CHECK(length("captions"."text") BETWEEN 1 AND 400),
	CONSTRAINT "captions_behaviours_json" CHECK(json_valid("captions"."behaviours") AND json_type("captions"."behaviours") = 'object'),
	CONSTRAINT "captions_dogs_visible" CHECK("captions"."dogs_visible" BETWEEN 0 AND 3),
	CONSTRAINT "captions_model" CHECK(length("captions"."model") BETWEEN 1 AND 100),
	CONSTRAINT "captions_model_sha256" CHECK(length("captions"."model_sha256") = 64 AND "captions"."model_sha256" NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "captions_prompt_version" CHECK("captions"."prompt_version" >= 1),
	CONSTRAINT "captions_latency" CHECK("captions"."latency_ms" >= 0)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `captions_subject` ON `captions` (`subject_kind`,`subject_id`);--> statement-breakpoint
CREATE INDEX `captions_camera_start` ON `captions` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `captions_start` ON `captions` (`start_ms`);--> statement-breakpoint
CREATE TABLE `motion_spans` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`active_ms` integer NOT NULL,
	`peak` real NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "motion_spans_end_after_start" CHECK("motion_spans"."end_ms" > "motion_spans"."start_ms"),
	CONSTRAINT "motion_spans_active" CHECK("motion_spans"."active_ms" BETWEEN 0 AND "motion_spans"."end_ms" - "motion_spans"."start_ms"),
	CONSTRAINT "motion_spans_peak" CHECK("motion_spans"."peak" BETWEEN 0 AND 1)
) STRICT;
--> statement-breakpoint
CREATE INDEX `motion_spans_camera_start` ON `motion_spans` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `motion_spans_start` ON `motion_spans` (`start_ms`);--> statement-breakpoint
CREATE TABLE `segment_activity` (
	`segment_id` integer PRIMARY KEY NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`analysed_ms` integer NOT NULL,
	`motion_ms` integer NOT NULL,
	`motion_peak` real DEFAULT 0 NOT NULL,
	`classes` text DEFAULT '{}' NOT NULL,
	`bark_ms` integer DEFAULT 0 NOT NULL,
	`computed_ms` integer NOT NULL,
	`version` integer NOT NULL,
	FOREIGN KEY (`segment_id`) REFERENCES `recording_segments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "segment_activity_end_after_start" CHECK("segment_activity"."end_ms" >= "segment_activity"."start_ms"),
	CONSTRAINT "segment_activity_ms" CHECK("segment_activity"."analysed_ms" BETWEEN 0 AND "segment_activity"."end_ms" - "segment_activity"."start_ms" AND "segment_activity"."motion_ms" BETWEEN 0 AND "segment_activity"."end_ms" - "segment_activity"."start_ms" AND "segment_activity"."bark_ms" BETWEEN 0 AND "segment_activity"."end_ms" - "segment_activity"."start_ms"),
	CONSTRAINT "segment_activity_motion_peak" CHECK("segment_activity"."motion_peak" BETWEEN 0 AND 1),
	CONSTRAINT "segment_activity_classes_json" CHECK(json_valid("segment_activity"."classes") AND json_type("segment_activity"."classes") = 'object'),
	CONSTRAINT "segment_activity_version" CHECK("segment_activity"."version" >= 1)
) STRICT;
--> statement-breakpoint
CREATE INDEX `segment_activity_camera_start` ON `segment_activity` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `vlm_jobs` (
	`id` integer PRIMARY KEY NOT NULL,
	`subject_kind` text NOT NULL,
	`subject_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`reason` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`enqueued_ms` integer NOT NULL,
	`started_ms` integer,
	`finished_ms` integer,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "vlm_jobs_subject_kind" CHECK("vlm_jobs"."subject_kind" IN ('track', 'bark')),
	CONSTRAINT "vlm_jobs_subject_id" CHECK("vlm_jobs"."subject_id" >= 1),
	CONSTRAINT "vlm_jobs_state" CHECK("vlm_jobs"."state" IN ('queued', 'running', 'done', 'failed', 'skipped')),
	CONSTRAINT "vlm_jobs_end_after_start" CHECK("vlm_jobs"."end_ms" >= "vlm_jobs"."start_ms"),
	CONSTRAINT "vlm_jobs_attempts" CHECK("vlm_jobs"."attempts" >= 0),
	CONSTRAINT "vlm_jobs_reason" CHECK("vlm_jobs"."reason" IS NULL OR length("vlm_jobs"."reason") <= 200),
	CONSTRAINT "vlm_jobs_finished" CHECK(("vlm_jobs"."state" IN ('done', 'failed', 'skipped')) = ("vlm_jobs"."finished_ms" IS NOT NULL))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `vlm_jobs_subject` ON `vlm_jobs` (`subject_kind`,`subject_id`);--> statement-breakpoint
CREATE INDEX `vlm_jobs_state_enqueued` ON `vlm_jobs` (`state`,`enqueued_ms`);--> statement-breakpoint
CREATE INDEX `vlm_jobs_enqueued` ON `vlm_jobs` (`enqueued_ms`);--> statement-breakpoint
-- Hand-written instead of drizzle-kit's table rebuilds (which select the new columns from the old
-- tables): plain ADD COLUMN keeps the rows and is cheap. The CHECKs are the snapshot's table
-- constraints, attached to the second new column so both columns exist when they are tested.
ALTER TABLE `activity_segments` ADD `head_down_ratio` real;--> statement-breakpoint
ALTER TABLE `activity_segments` ADD `pose_coverage` real CONSTRAINT "activity_segments_pose_ratios" CHECK(("head_down_ratio" IS NULL OR "head_down_ratio" BETWEEN 0 AND 1) AND ("pose_coverage" IS NULL OR "pose_coverage" BETWEEN 0 AND 1));--> statement-breakpoint
ALTER TABLE `track_embeddings` ADD `pose` blob;--> statement-breakpoint
ALTER TABLE `track_embeddings` ADD `pose_model` text CONSTRAINT "track_embeddings_pose" CHECK(("pose" IS NULL AND "pose_model" IS NULL) OR ("pose" IS NOT NULL AND "pose_model" IS NOT NULL AND length("pose") = 204 AND length("pose_model") BETWEEN 1 AND 100));