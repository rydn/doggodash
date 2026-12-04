// Audio area (phase 3, design-5): bark episodes from dd-daemon. There is no audio service of its
// own: the analytics area runs the daemon and calls into these modules (ingest inside its frame
// transaction, coverage, the stale-episode close-out); the retention area adds the policies and
// the prune. The HTTP routes are in routes.ts (they read the tables through the database only).
export {
  type Attribution,
  attribute,
  attributeEpisode,
  markDuplicates,
  reattributeForTrack,
  type TrackCandidate,
  trackOverlap,
} from "./attribution.js";
export { AudioCoverageTracker, audioCoverageStateOf, lastListeningEnd } from "./coverage.js";
export {
  type AudioAccumulator,
  type AudioIngestContext,
  closeStaleEpisodes,
  ingestAudio,
  onDogTrack,
  UNKNOWN_TAGGER,
} from "./ingest.js";
export { type AudioPruneResult, pruneAudio } from "./prune.js";
export { barkPolicy, labelSpanPolicy } from "./retention-policy.js";
