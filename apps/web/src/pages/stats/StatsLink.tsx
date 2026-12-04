// Router glue of links.ts: a <Link> for a StatsLink, and a navigate function for chart clicks.
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback } from "react";
import { type StatsLink, statsLinkHref } from "./links.js";

export function StatsLinkTo({
  link,
  className,
  children,
}: {
  link: StatsLink;
  className?: string | undefined;
  children: ReactNode;
}) {
  const title = `Open ${statsLinkHref(link)}`;
  if (link.kind === "timeline") {
    return (
      <Link
        to="/timeline/$cameraId"
        params={{ cameraId: link.cameraId }}
        search={{ t: link.t }}
        className={className}
        title={title}
      >
        {children}
      </Link>
    );
  }
  return (
    <Link to="/events" search={link.search} className={className} title={title}>
      {children}
    </Link>
  );
}

/** Follows a StatsLink (a chart point was clicked). */
export function useOpenStatsLink(): (link: StatsLink) => void {
  const navigate = useNavigate();
  return useCallback(
    (link: StatsLink) => {
      if (link.kind === "timeline") {
        void navigate({
          to: "/timeline/$cameraId",
          params: { cameraId: link.cameraId },
          search: { t: link.t },
        });
      } else {
        void navigate({ to: "/events", search: link.search });
      }
    },
    [navigate],
  );
}
