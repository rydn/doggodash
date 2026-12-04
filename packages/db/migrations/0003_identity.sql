CREATE TABLE `activity_segments` (
	`id` integer PRIMARY KEY NOT NULL,
	`track_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`preset_id` integer,
	`dog_id` integer,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`state` text NOT NULL,
	`posture` text,
	`mean_speed` real NOT NULL,
	`samples` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`preset_id`) REFERENCES `camera_presets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "activity_segments_state" CHECK("activity_segments"."state" IN ('stationary', 'walking', 'running')),
	CONSTRAINT "activity_segments_posture" CHECK("activity_segments"."posture" IS NULL OR "activity_segments"."posture" IN ('lying', 'sitting', 'standing', 'other')),
	CONSTRAINT "activity_segments_end_after_start" CHECK("activity_segments"."end_ms" >= "activity_segments"."start_ms"),
	CONSTRAINT "activity_segments_counts" CHECK("activity_segments"."mean_speed" >= 0 AND "activity_segments"."samples" >= 0)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `activity_segments_track_start` ON `activity_segments` (`track_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `activity_segments_dog_start` ON `activity_segments` (`dog_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `activity_segments_camera_start` ON `activity_segments` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `crop_labels` (
	`embedding_id` integer PRIMARY KEY NOT NULL,
	`identity` text,
	`dog_id` integer,
	`posture` text,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`embedding_id`) REFERENCES `track_embeddings`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "crop_labels_identity" CHECK("crop_labels"."identity" IS NULL OR "crop_labels"."identity" IN ('dog', 'not_ours', 'unsure', 'bad_crop')),
	CONSTRAINT "crop_labels_posture" CHECK("crop_labels"."posture" IS NULL OR "crop_labels"."posture" IN ('lying', 'sitting', 'standing', 'other')),
	CONSTRAINT "crop_labels_dog_iff_dog" CHECK(("crop_labels"."identity" IS 'dog') = ("crop_labels"."dog_id" IS NOT NULL)),
	CONSTRAINT "crop_labels_not_empty" CHECK("crop_labels"."identity" IS NOT NULL OR "crop_labels"."posture" IS NOT NULL)
) STRICT;
--> statement-breakpoint
CREATE INDEX `crop_labels_dog` ON `crop_labels` (`dog_id`) WHERE "crop_labels"."dog_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `dogs` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text COLLATE NOCASE NOT NULL,
	`color` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	`archived_ms` integer,
	CONSTRAINT "dogs_name" CHECK(length("dogs"."name") BETWEEN 1 AND 40 AND trim("dogs"."name") = "dogs"."name"),
	CONSTRAINT "dogs_color" CHECK(length("dogs"."color") = 7 AND "dogs"."color" GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "dogs_sort_order" CHECK("dogs"."sort_order" >= 0)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `dogs_active_name` ON `dogs` (`name`) WHERE "dogs"."archived_ms" IS NULL;--> statement-breakpoint
CREATE TABLE `identity_spans` (
	`id` integer PRIMARY KEY NOT NULL,
	`camera_id` text,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`complete` integer DEFAULT false NOT NULL,
	`held_out` integer DEFAULT false NOT NULL,
	`note` text,
	`created_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "identity_spans_times" CHECK("identity_spans"."end_ms" > "identity_spans"."start_ms" AND "identity_spans"."end_ms" - "identity_spans"."start_ms" <= 691200000),
	CONSTRAINT "identity_spans_complete_bool" CHECK("identity_spans"."complete" IN (0, 1)),
	CONSTRAINT "identity_spans_held_out_bool" CHECK("identity_spans"."held_out" IN (0, 1)),
	CONSTRAINT "identity_spans_note" CHECK("identity_spans"."note" IS NULL OR length("identity_spans"."note") <= 500)
) STRICT;
--> statement-breakpoint
CREATE INDEX `identity_spans_start` ON `identity_spans` (`start_ms`);--> statement-breakpoint
CREATE INDEX `identity_spans_camera_start` ON `identity_spans` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `interactions` (
	`id` integer PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`camera_id` text NOT NULL,
	`track_a_id` integer NOT NULL,
	`track_b_id` integer NOT NULL,
	`dog_a_id` integer,
	`dog_b_id` integer,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`score` real NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`track_a_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`track_b_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dog_a_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`dog_b_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "interactions_kind" CHECK("interactions"."kind" IN ('playing')),
	CONSTRAINT "interactions_track_order" CHECK("interactions"."track_a_id" < "interactions"."track_b_id"),
	CONSTRAINT "interactions_end_after_start" CHECK("interactions"."end_ms" >= "interactions"."start_ms"),
	CONSTRAINT "interactions_score" CHECK("interactions"."score" BETWEEN 0 AND 1)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `interactions_pair_start` ON `interactions` (`track_a_id`,`track_b_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `interactions_track_b` ON `interactions` (`track_b_id`);--> statement-breakpoint
CREATE INDEX `interactions_camera_start` ON `interactions` (`camera_id`,`start_ms`);--> statement-breakpoint
CREATE INDEX `interactions_start` ON `interactions` (`start_ms`);--> statement-breakpoint
CREATE TABLE `track_embeddings` (
	`id` integer PRIMARY KEY NOT NULL,
	`uuid` text NOT NULL,
	`track_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`ts_ms` integer NOT NULL,
	`x` real NOT NULL,
	`y` real NOT NULL,
	`w` real NOT NULL,
	`h` real NOT NULL,
	`source` text NOT NULL,
	`lighting` text NOT NULL,
	`px_h` integer NOT NULL,
	`score` real NOT NULL,
	`stationary` integer NOT NULL,
	`model` text NOT NULL,
	`dim` integer NOT NULL,
	`vector` blob NOT NULL,
	`posture` text,
	`crop_path` text,
	`created_ms` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "track_embeddings_box" CHECK("track_embeddings"."x" BETWEEN 0 AND 1 AND "track_embeddings"."y" BETWEEN 0 AND 1 AND "track_embeddings"."w" BETWEEN 0 AND 1 AND "track_embeddings"."h" BETWEEN 0 AND 1),
	CONSTRAINT "track_embeddings_source" CHECK("track_embeddings"."source" IN ('sub', 'main')),
	CONSTRAINT "track_embeddings_lighting" CHECK("track_embeddings"."lighting" IN ('day', 'ir')),
	CONSTRAINT "track_embeddings_px_h" CHECK("track_embeddings"."px_h" >= 0),
	CONSTRAINT "track_embeddings_score" CHECK("track_embeddings"."score" BETWEEN 0 AND 1),
	CONSTRAINT "track_embeddings_stationary_bool" CHECK("track_embeddings"."stationary" IN (0, 1)),
	CONSTRAINT "track_embeddings_vector" CHECK("track_embeddings"."dim" BETWEEN 1 AND 4096 AND length("track_embeddings"."vector") = "track_embeddings"."dim" * 4),
	CONSTRAINT "track_embeddings_posture_json" CHECK("track_embeddings"."posture" IS NULL OR (json_valid("track_embeddings"."posture") AND json_type("track_embeddings"."posture") = 'object'))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `track_embeddings_uuid_unique` ON `track_embeddings` (`uuid`);--> statement-breakpoint
CREATE INDEX `track_embeddings_track_ts` ON `track_embeddings` (`track_id`,`ts_ms`);--> statement-breakpoint
CREATE INDEX `track_embeddings_camera_ts` ON `track_embeddings` (`camera_id`,`ts_ms`);--> statement-breakpoint
CREATE INDEX `track_embeddings_ts` ON `track_embeddings` (`ts_ms`);--> statement-breakpoint
CREATE TABLE `track_identities` (
	`track_id` integer PRIMARY KEY NOT NULL,
	`auto_status` text DEFAULT 'pending' NOT NULL,
	`auto_dog_id` integer,
	`auto_confidence` real,
	`auto_votes` text,
	`embeddings` integer DEFAULT 0 NOT NULL,
	`gallery_rev` integer,
	`computed_ms` integer,
	`correction` text,
	`correction_dog_id` integer,
	`corrected_ms` integer,
	`effective_status` text DEFAULT 'pending' NOT NULL,
	`effective_dog_id` integer,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`auto_dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`correction_dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`effective_dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "track_identities_auto_status" CHECK("track_identities"."auto_status" IN ('pending', 'dog', 'not_ours', 'unknown')),
	CONSTRAINT "track_identities_auto_dog" CHECK(("track_identities"."auto_status" IS 'dog') = ("track_identities"."auto_dog_id" IS NOT NULL)),
	CONSTRAINT "track_identities_auto_confidence" CHECK("track_identities"."auto_confidence" IS NULL OR "track_identities"."auto_confidence" BETWEEN 0 AND 1),
	CONSTRAINT "track_identities_auto_votes_json" CHECK("track_identities"."auto_votes" IS NULL OR (json_valid("track_identities"."auto_votes") AND json_type("track_identities"."auto_votes") = 'object')),
	CONSTRAINT "track_identities_embeddings" CHECK("track_identities"."embeddings" >= 0),
	CONSTRAINT "track_identities_correction" CHECK("track_identities"."correction" IS NULL OR "track_identities"."correction" IN ('dog', 'not_ours', 'mixed', 'not_a_dog')),
	CONSTRAINT "track_identities_correction_dog" CHECK(("track_identities"."correction" IS 'dog') = ("track_identities"."correction_dog_id" IS NOT NULL)),
	CONSTRAINT "track_identities_corrected_iff" CHECK(("track_identities"."correction" IS NULL) = ("track_identities"."corrected_ms" IS NULL)),
	CONSTRAINT "track_identities_effective_status" CHECK("track_identities"."effective_status" IN ('pending', 'dog', 'not_ours', 'unknown', 'mixed', 'not_a_dog')),
	CONSTRAINT "track_identities_effective_dog" CHECK(("track_identities"."effective_status" IS 'dog') = ("track_identities"."effective_dog_id" IS NOT NULL))
) STRICT;
--> statement-breakpoint
CREATE INDEX `track_identities_effective_dog` ON `track_identities` (`effective_dog_id`);--> statement-breakpoint
CREATE INDEX `track_identities_effective_status` ON `track_identities` (`effective_status`);--> statement-breakpoint
CREATE INDEX `track_identities_corrected` ON `track_identities` (`track_id`) WHERE "track_identities"."correction" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `zone_visits` (
	`id` integer PRIMARY KEY NOT NULL,
	`zone_id` integer NOT NULL,
	`camera_id` text NOT NULL,
	`dog_id` integer,
	`first_track_id` integer,
	`enter_ms` integer NOT NULL,
	`exit_ms` integer,
	`dwell_ms` integer NOT NULL,
	`from_zone_id` integer,
	`tracks` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`zone_id`) REFERENCES `zones`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`dog_id`) REFERENCES `dogs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`first_track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`from_zone_id`) REFERENCES `zones`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "zone_visits_exit_after_enter" CHECK("zone_visits"."exit_ms" IS NULL OR "zone_visits"."exit_ms" >= "zone_visits"."enter_ms"),
	CONSTRAINT "zone_visits_counts" CHECK("zone_visits"."dwell_ms" >= 0 AND "zone_visits"."tracks" >= 0)
) STRICT;
--> statement-breakpoint
CREATE INDEX `zone_visits_dog_enter` ON `zone_visits` (`dog_id`,`enter_ms`);--> statement-breakpoint
CREATE INDEX `zone_visits_zone_enter` ON `zone_visits` (`zone_id`,`enter_ms`);--> statement-breakpoint
CREATE INDEX `zone_visits_first_track` ON `zone_visits` (`first_track_id`) WHERE "zone_visits"."first_track_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `track_samples` ADD `speed` real;--> statement-breakpoint
ALTER TABLE `tracks` ADD `max_speed` real;