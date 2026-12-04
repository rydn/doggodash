// Queries and mutations of the crop labelling page.
import {
  apiPath,
  apiRoutes,
  CROPS_MAX_LIMIT,
  type CropLabelBatch,
  type CropLabelRequest,
  type Lighting,
} from "@doggodash/shared/api";
import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

export type CropStatus = "unlabelled" | "labelled" | "all";
export type CropOrder = "spread" | "uncertain" | "time";

/** The page's filters (dates are inclusive local days, "YYYY-MM-DD"). */
export interface CropFilters {
  cameraId?: string | undefined;
  lighting?: Lighting | undefined;
  fromDay?: string | undefined;
  toDay?: string | undefined;
  status: CropStatus;
  order: CropOrder;
  limit: number;
}

export const DEFAULT_FILTERS: CropFilters = { status: "unlabelled", order: "spread", limit: 60 };

function dayStartMs(day: string): number | undefined {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return undefined;
  return new Date(y, m - 1, d).getTime();
}

/** The API query of the filters (and a page cursor). */
export function cropsApiQuery(
  filters: CropFilters,
  cursor?: string,
): Record<string, string | number | undefined> {
  const from = filters.fromDay ? dayStartMs(filters.fromDay) : undefined;
  const toStart = filters.toDay ? dayStartMs(filters.toDay) : undefined;
  const to = toStart === undefined ? undefined : toStart + 24 * 3_600_000;
  return {
    cameraId: filters.cameraId,
    lighting: filters.lighting,
    from,
    to,
    status: filters.status,
    order: filters.order,
    limit: filters.limit,
    cursor,
  };
}

/** One crop page; `seq` reloads the first page after labelling (unlabelled pages shrink). */
export const cropPageQuery = (filters: CropFilters, cursor: string | undefined, seq: number) => {
  const query = cropsApiQuery(filters, cursor);
  return queryOptions({
    queryKey: queryKeys.identity.cropList({ ...query, seq }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.crops, { query, signal }),
    placeholderData: keepPreviousData,
  });
};

export function cropImageUrl(embeddingId: number): string {
  return apiPath(apiRoutes.identity.cropImage.path, { embeddingId });
}

export const cropApi = {
  putLabel: (embeddingId: number, body: CropLabelRequest) =>
    apiRequest(apiRoutes.identity.putCropLabel, { params: { embeddingId }, body }),
  deleteLabel: (embeddingId: number) =>
    apiRequest(apiRoutes.identity.deleteCropLabel, { params: { embeddingId } }),
  labelBatch: (body: CropLabelBatch) => apiRequest(apiRoutes.identity.labelCrops, { body }),
  /** Every crop of one track (held-out ones included, so the caller can skip them). */
  trackCrops: (trackId: number) =>
    apiRequest(apiRoutes.identity.crops, {
      query: { trackId, status: "all", order: "time", limit: CROPS_MAX_LIMIT },
    }),
};
