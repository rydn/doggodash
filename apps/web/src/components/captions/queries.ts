// Caption queries (GET /api/captions?subject=track:<id>|bark:<id>) and the regenerate write.
// One query per subject, cached for minutes: the home feed asks once per visible row. There is
// no SSE event for captions, so a subject with a queued or running job polls itself.
import { apiRoutes, type VlmSubjectKind } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { CAPTION_POLL_MS, captionSubject, jobPending } from "./caption-math.js";

export const captionQuery = (kind: VlmSubjectKind, id: number) => {
  const subject = captionSubject(kind, id);
  return queryOptions({
    queryKey: queryKeys.captions.subject(subject),
    queryFn: ({ signal }) => apiRequest(apiRoutes.captions.get, { query: { subject }, signal }),
    staleTime: 5 * 60_000,
    refetchInterval: (query) => (jobPending(query.state.data?.job) ? CAPTION_POLL_MS : false),
  });
};

export function regenerateCaption(kind: VlmSubjectKind, id: number) {
  return apiRequest(apiRoutes.captions.regenerate, { body: { subjectKind: kind, subjectId: id } });
}

export const vlmStatusQuery = () =>
  queryOptions({
    queryKey: queryKeys.vlm.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.vlm.status, { signal }),
    refetchInterval: 30_000,
  });
