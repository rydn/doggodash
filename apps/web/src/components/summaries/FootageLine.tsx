// "Footage kept until 12 Jan (dog footage)" under an event or a bark: the recording activity of
// the event's time on its camera per segment, the earliest end of life of those segments, and a
// warning when the free-space guard has been deleting footage. "Footage deleted" when no segment
// is left. Says nothing while loading or when the server cannot tell (the drawer has the rest).
import { RECORDING_ACTIVITY_MAX_SPAN_MS } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { recordingActivityQuery } from "../../pages/timeline/queries.js";
import { footageLineText } from "../../pages/timeline/timeline-recording-math.js";

/** The query span of an event: at least one second, at most the endpoint's limit. */
export function footageSpan(
  startMs: number,
  endMs: number | null,
): {
  startMs: number;
  endMs: number;
} {
  const end = Math.max(startMs + 1000, endMs ?? startMs + 1000);
  return { startMs, endMs: Math.min(end, startMs + RECORDING_ACTIVITY_MAX_SPAN_MS) };
}

export interface FootageLineProps {
  cameraId: string;
  startMs: number;
  /** null: still open (only its start is asked about). */
  endMs: number | null;
  className?: string | undefined;
}

export function FootageLine({ cameraId, startMs, endMs, className }: FootageLineProps) {
  const activity = useQuery(
    recordingActivityQuery(cameraId, footageSpan(startMs, endMs), "segment"),
  );
  if (!activity.data) return null;
  const line = footageLineText(activity.data, Date.now());
  return (
    <p className={className} data-footage-line="">
      {line.text}
      {line.guardWarning && <>; {line.guardWarning}</>}.
    </p>
  );
}
