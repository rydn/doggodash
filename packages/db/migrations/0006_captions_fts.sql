-- Migration 0006 (docs/summaries-design.md sections 2.1 and 8.8). Hand-edited from drizzle-kit
-- output: the provider columns, digest_prose and the table rebuilds come from schema.ts, the FTS5
-- part is hand-written (drizzle-kit does not model virtual tables).
--
-- 1) captions rebuild: `provider` ('local' | 'gemini', existing rows become 'local') and a
--    nullable `model_sha256` (a hash for local, NULL for gemini). SQLite cannot alter a CHECK, so
--    this is drizzle's __new_ copy / drop / rename; migrate.ts runs with foreign keys off. The
--    copy lists only the old columns, so DEFAULT 'local' fills `provider`.
-- 2) vlm_jobs rebuild: nullable `provider` (set when a job starts) with its CHECK and the
--    (provider, started_ms) index for the Gemini daily cap.
-- 3) digest_prose: optional digest prose per day and provider (section 8.6).
-- 4) FTS over captions.text, created after the rebuild so its triggers attach to the new table.
CREATE TABLE `__new_captions` (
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
	`model_sha256` text,
	`prompt_version` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`created_ms` integer NOT NULL,
	`provider` text DEFAULT 'local' NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "captions_subject_kind" CHECK("__new_captions"."subject_kind" IN ('track', 'bark')),
	CONSTRAINT "captions_subject_id" CHECK("__new_captions"."subject_id" >= 1),
	CONSTRAINT "captions_end_after_start" CHECK("__new_captions"."end_ms" >= "__new_captions"."start_ms"),
	CONSTRAINT "captions_text" CHECK(length("__new_captions"."text") BETWEEN 1 AND 400),
	CONSTRAINT "captions_behaviours_json" CHECK(json_valid("__new_captions"."behaviours") AND json_type("__new_captions"."behaviours") = 'object'),
	CONSTRAINT "captions_dogs_visible" CHECK("__new_captions"."dogs_visible" BETWEEN 0 AND 3),
	CONSTRAINT "captions_model" CHECK(length("__new_captions"."model") BETWEEN 1 AND 100),
	CONSTRAINT "captions_provider" CHECK("__new_captions"."provider" IN ('local', 'gemini')),
	CONSTRAINT "captions_model_sha256" CHECK(("__new_captions"."provider" = 'local' AND "__new_captions"."model_sha256" IS NOT NULL AND length("__new_captions"."model_sha256") = 64 AND "__new_captions"."model_sha256" NOT GLOB '*[^0-9a-f]*') OR ("__new_captions"."provider" = 'gemini' AND "__new_captions"."model_sha256" IS NULL)),
	CONSTRAINT "captions_prompt_version" CHECK("__new_captions"."prompt_version" >= 1),
	CONSTRAINT "captions_latency" CHECK("__new_captions"."latency_ms" >= 0)
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_captions`("id", "subject_kind", "subject_id", "camera_id", "start_ms", "end_ms", "text", "behaviours", "dogs_visible", "model", "model_sha256", "prompt_version", "latency_ms", "created_ms") SELECT "id", "subject_kind", "subject_id", "camera_id", "start_ms", "end_ms", "text", "behaviours", "dogs_visible", "model", "model_sha256", "prompt_version", "latency_ms", "created_ms" FROM `captions`;
--> statement-breakpoint
DROP TABLE `captions`;
--> statement-breakpoint
ALTER TABLE `__new_captions` RENAME TO `captions`;
--> statement-breakpoint
CREATE UNIQUE INDEX `captions_subject` ON `captions` (`subject_kind`,`subject_id`);
--> statement-breakpoint
CREATE INDEX `captions_camera_start` ON `captions` (`camera_id`,`start_ms`);
--> statement-breakpoint
CREATE INDEX `captions_start` ON `captions` (`start_ms`);
--> statement-breakpoint
CREATE TABLE `__new_vlm_jobs` (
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
	`provider` text,
	FOREIGN KEY (`camera_id`) REFERENCES `cameras`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "vlm_jobs_provider" CHECK("__new_vlm_jobs"."provider" IS NULL OR "__new_vlm_jobs"."provider" IN ('local', 'gemini')),
	CONSTRAINT "vlm_jobs_subject_kind" CHECK("__new_vlm_jobs"."subject_kind" IN ('track', 'bark')),
	CONSTRAINT "vlm_jobs_subject_id" CHECK("__new_vlm_jobs"."subject_id" >= 1),
	CONSTRAINT "vlm_jobs_state" CHECK("__new_vlm_jobs"."state" IN ('queued', 'running', 'done', 'failed', 'skipped')),
	CONSTRAINT "vlm_jobs_end_after_start" CHECK("__new_vlm_jobs"."end_ms" >= "__new_vlm_jobs"."start_ms"),
	CONSTRAINT "vlm_jobs_attempts" CHECK("__new_vlm_jobs"."attempts" >= 0),
	CONSTRAINT "vlm_jobs_reason" CHECK("__new_vlm_jobs"."reason" IS NULL OR length("__new_vlm_jobs"."reason") <= 200),
	CONSTRAINT "vlm_jobs_finished" CHECK(("__new_vlm_jobs"."state" IN ('done', 'failed', 'skipped')) = ("__new_vlm_jobs"."finished_ms" IS NOT NULL))
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_vlm_jobs`("id", "subject_kind", "subject_id", "camera_id", "start_ms", "end_ms", "state", "reason", "attempts", "enqueued_ms", "started_ms", "finished_ms") SELECT "id", "subject_kind", "subject_id", "camera_id", "start_ms", "end_ms", "state", "reason", "attempts", "enqueued_ms", "started_ms", "finished_ms" FROM `vlm_jobs`;
--> statement-breakpoint
DROP TABLE `vlm_jobs`;
--> statement-breakpoint
ALTER TABLE `__new_vlm_jobs` RENAME TO `vlm_jobs`;
--> statement-breakpoint
CREATE UNIQUE INDEX `vlm_jobs_subject` ON `vlm_jobs` (`subject_kind`,`subject_id`);
--> statement-breakpoint
CREATE INDEX `vlm_jobs_state_enqueued` ON `vlm_jobs` (`state`,`enqueued_ms`);
--> statement-breakpoint
CREATE INDEX `vlm_jobs_enqueued` ON `vlm_jobs` (`enqueued_ms`);
--> statement-breakpoint
CREATE INDEX `vlm_jobs_provider_started` ON `vlm_jobs` (`provider`,`started_ms`);
--> statement-breakpoint
CREATE TABLE `digest_prose` (
	`day` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`text` text NOT NULL,
	`created_ms` integer NOT NULL,
	PRIMARY KEY(`day`, `provider`),
	CONSTRAINT "digest_prose_day" CHECK("digest_prose"."day" GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
	CONSTRAINT "digest_prose_provider" CHECK("digest_prose"."provider" IN ('local', 'gemini')),
	CONSTRAINT "digest_prose_model" CHECK(length("digest_prose"."model") BETWEEN 1 AND 100),
	CONSTRAINT "digest_prose_text" CHECK(length("digest_prose"."text") BETWEEN 1 AND 600)
) STRICT;
--> statement-breakpoint
-- Full-text search over VLM captions (docs/summaries-design.md section 2.1). Hand-written:
-- drizzle-kit does not model virtual tables. An external-content FTS5 table indexes
-- captions.text by caption id; the triggers keep it in step with every insert, delete
-- (regenerate is delete + insert, pruning and the admin delete are deletes) and text update.
-- FTS5 tables are virtual (their storage is shadow tables), so STRICT does not apply to them.
CREATE VIRTUAL TABLE `captions_fts` USING fts5(text, content='captions', content_rowid='id', tokenize='porter unicode61 remove_diacritics 2', prefix='2 3');
--> statement-breakpoint
CREATE TRIGGER `captions_fts_ai` AFTER INSERT ON `captions` BEGIN
  INSERT INTO `captions_fts`(rowid, text) VALUES (new.id, new.text);
END;
--> statement-breakpoint
CREATE TRIGGER `captions_fts_ad` AFTER DELETE ON `captions` BEGIN
  INSERT INTO `captions_fts`(`captions_fts`, rowid, text) VALUES ('delete', old.id, old.text);
END;
--> statement-breakpoint
CREATE TRIGGER `captions_fts_au` AFTER UPDATE OF text ON `captions` BEGIN
  INSERT INTO `captions_fts`(`captions_fts`, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO `captions_fts`(rowid, text) VALUES (new.id, new.text);
END;
--> statement-breakpoint
INSERT INTO `captions_fts`(`captions_fts`) VALUES ('rebuild');
