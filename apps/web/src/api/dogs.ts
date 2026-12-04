// Shared dog queries (phase 4): every page that shows a dog (chip, lane, marker) takes its name
// and colour from GET /api/dogs, never from code or config.
import { apiRoutes, type Dog } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "./client.js";
import { queryKeys } from "./keys.js";

/** All dogs (archived included): active first, then by sortOrder and id. */
export const dogsQuery = () =>
  queryOptions({
    queryKey: queryKeys.identity.dogs(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.dogs, { signal }),
    staleTime: 60_000,
  });

/** The identity gallery (per-dog counts, decisive flags, warnings). */
export const galleryQuery = () =>
  queryOptions({
    queryKey: queryKeys.identity.gallery(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.gallery, { signal }),
  });

/** Dogs by id, for chips and lanes. */
export function dogsById(dogs: readonly Dog[] | undefined): ReadonlyMap<number, Dog> {
  return new Map((dogs ?? []).map((dog) => [dog.id, dog]));
}

/** Active dogs in keyboard order: index 0 is key 1 (up to 9 dogs have a key). */
export function keyedDogs(dogs: readonly Dog[] | undefined): Dog[] {
  return (dogs ?? [])
    .filter((dog) => !dog.archived)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
    .slice(0, 9);
}
