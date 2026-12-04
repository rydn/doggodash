// Pieces both tabs of the events page share: the camera and day filters, and the infinite-scroll
// sentinel with its "Load more" button.
import type { CameraSummary } from "@doggodash/shared/api";
import { useEffect, useRef } from "react";
import { errorMessage } from "../../api/client.js";
import { localDayKey } from "../timeline/timeline-math.js";
import styles from "./Events.module.css";
import type { EventsSearch, EventsSearchPatch } from "./filters.js";

/** Camera, From and To: the filters of both tabs. */
export function CameraDayFilters({
  search,
  set,
  cameras,
}: {
  search: EventsSearch;
  set(patch: EventsSearchPatch): void;
  cameras: readonly CameraSummary[];
}) {
  const today = localDayKey(Date.now());
  return (
    <>
      <label>
        Camera
        <select
          value={search.camera ?? ""}
          onChange={(e) => set({ camera: e.target.value || undefined })}
        >
          <option value="">All cameras</option>
          {cameras.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
          {search.camera !== undefined && !cameras.some((c) => c.id === search.camera) && (
            <option value={search.camera}>{search.camera}</option>
          )}
        </select>
      </label>
      <label>
        From
        <input
          type="date"
          value={search.from ?? ""}
          max={today}
          onChange={(e) => set({ from: e.target.value || undefined })}
        />
      </label>
      <label>
        To
        <input
          type="date"
          value={search.to ?? ""}
          max={today}
          onChange={(e) => set({ to: e.target.value || undefined })}
        />
      </label>
    </>
  );
}

/** The paging state of an infinite query that the sentinel needs. */
export interface Pager {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
  fetchNextPage(): Promise<unknown>;
}

/** Loads the next page when the end of the list comes near; a button does the same. */
export function LoadMore({ pager }: { pager: Pager }) {
  const sentinel = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = pager;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: "400px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  return (
    <div ref={sentinel} className={styles["more"]}>
      {hasNextPage && (
        <button type="button" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
          {isFetchingNextPage ? "Loading…" : "Load more"}
        </button>
      )}
      {pager.isFetchNextPageError && (
        <p role="alert" className={styles["error"]}>
          {errorMessage(pager.error)}
        </p>
      )}
    </div>
  );
}
