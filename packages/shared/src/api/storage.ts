import { z } from "zod";
import {
  cameraIdSchema,
  countSchema,
  daySchema,
  defineRoutes,
  fromText,
  msSchema,
} from "./common.js";

export const storageSchema = z.object({
  volume: z.object({
    path: z.string(),
    mounted: z.boolean(),
    /** null when the volume is missing. */
    totalBytes: countSchema.nullable(),
    freeBytes: countSchema.nullable(),
  }),
  /** The free-space guard deletes the oldest footage below this. */
  thresholdBytes: countSchema,
  retentionDays: z.number().int().min(1),
  cameras: z.array(
    z.object({
      cameraId: cameraIdSchema,
      bytes: countSchema,
      oldestMs: msSchema.nullable(),
      /** Mean of the last 7 complete UTC days. */
      gbPerDay7d: z.number().min(0),
    }),
  ),
  /** Days of footage the volume holds at the current rate; null until there is a rate. */
  projectedDaysLeft: z.number().min(0).nullable(),
  lastRetentionRun: z
    .object({ atMs: msSchema, deletedSegments: countSchema, freedBytes: countSchema })
    .nullable(),
});

export const storageDailyQuerySchema = z.object({
  days: fromText(z.number().int().min(1).max(366)).default(30),
});

export const storageDailyEntrySchema = z.object({
  day: daySchema,
  cameraId: cameraIdSchema,
  bytes: countSchema,
});

export const storageDailySchema = z.array(storageDailyEntrySchema);

export type Storage = z.infer<typeof storageSchema>;
export type StorageDailyEntry = z.infer<typeof storageDailyEntrySchema>;

export const storageRoutes = defineRoutes({
  summary: { method: "GET", path: "/api/storage", response: storageSchema },
  daily: {
    method: "GET",
    path: "/api/storage/daily",
    query: storageDailyQuerySchema,
    response: storageDailySchema,
  },
});
