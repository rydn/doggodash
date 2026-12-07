// Pieces both tabs of the events page share: the camera and day filters, the filter panel (inline
// from 640px, a bottom sheet behind a "Filters" button on phones) and the infinite-scroll
// sentinel with its "Load more" button.
import type { CameraSummary } from "@doggodash/shared/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { Button, Sheet } from "../../components/ui/index.js";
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

/**
 * The filters of one tab: quick chips always shown, the full fields inline from 640px and in a
 * bottom sheet behind the "Filters" button (with the active count) on phones. The sheet renders
 * the same fields only while open, so the inline ones stay the only copy otherwise.
 */
export function FilterPanel({
  label,
  count,
  onClear,
  quick,
  children,
}: {
  /** Accessible name of the inline section ("Event filters"). */
  label: string;
  /** Active filters, for the badge and the clear button. */
  count: number;
  onClear(): void;
  /** Quick filter chips shown on every screen size. */
  quick?: ReactNode;
  /** The filter fields (labelled selects and inputs). */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const clear = (
    <button type="button" onClick={onClear} disabled={count === 0}>
      Clear filters
    </button>
  );
  return (
    <>
      <div className={styles["filterBar"]}>
        {quick}
        <Button
          icon="filter"
          className={styles["filterToggle"]}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          Filters
          {count > 0 && <span className={styles["countBadge"]}>{count}</span>}
        </Button>
      </div>
      <section className={styles["filters"]} aria-label={label}>
        {children}
        {clear}
      </section>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Filters"
        placement="bottom"
        footer={
          <>
            {clear}
            <Button variant="primary" className={styles["grow"]} onClick={() => setOpen(false)}>
              Done
            </Button>
          </>
        }
      >
        <div className={styles["sheetFilters"]}>{children}</div>
      </Sheet>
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
