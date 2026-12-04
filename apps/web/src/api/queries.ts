// Query options and mutations used by the shell, auth and live pages.
import { apiRoutes, type PtzMoveRequest } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "./client.js";
import { queryKeys } from "./keys.js";

export const authStateQuery = () =>
  queryOptions({
    queryKey: queryKeys.auth.state(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.auth.state, { signal }),
    staleTime: 30_000,
  });

export const camerasQuery = () =>
  queryOptions({
    queryKey: queryKeys.cameras.list(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.cameras.list, { signal }),
    refetchInterval: 60_000,
  });

export const cameraQuery = (cameraId: string) =>
  queryOptions({
    queryKey: queryKeys.cameras.one(cameraId),
    queryFn: ({ signal }) => apiRequest(apiRoutes.cameras.get, { params: { cameraId }, signal }),
  });

export const ptzStateQuery = (cameraId: string) =>
  queryOptions({
    queryKey: queryKeys.ptz.state(cameraId),
    queryFn: ({ signal }) => apiRequest(apiRoutes.ptz.state, { params: { cameraId }, signal }),
  });

export const POSE_LOG_LIMIT = 20;

export const poseLogQuery = (cameraId: string) =>
  queryOptions({
    queryKey: queryKeys.ptz.poseLog(cameraId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.ptz.poseLog, {
        params: { cameraId },
        query: { limit: POSE_LOG_LIMIT },
        signal,
      }),
  });

export const ptzApi = {
  move: (cameraId: string, body: PtzMoveRequest) =>
    apiRequest(apiRoutes.ptz.move, { params: { cameraId }, body }),
  stop: (cameraId: string) => apiRequest(apiRoutes.ptz.stop, { params: { cameraId } }),
  gotoPreset: (cameraId: string, presetId: number) =>
    apiRequest(apiRoutes.ptz.gotoPreset, { params: { cameraId, presetId } }),
  createPreset: (cameraId: string, name: string) =>
    apiRequest(apiRoutes.ptz.createPreset, { params: { cameraId }, body: { name } }),
  deletePreset: (cameraId: string, presetId: number) =>
    apiRequest(apiRoutes.ptz.deletePreset, { params: { cameraId, presetId } }),
};
