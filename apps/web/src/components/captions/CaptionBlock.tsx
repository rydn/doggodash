// The "Auto caption" block of the event drawer and the bark drawer: the VLM's caption with its
// model, a note that it can be wrong, the state of a pending job, and Regenerate. Blind (held
// out) subjects show only a note and are never fetched. A caption never hides anything else.
import type { CaptionProvider, VlmJob, VlmSubjectKind } from "@doggodash/shared/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../api/client.js";
import { Button } from "../ui/index.js";
import { formatAbsolute } from "../ui/time.js";
import styles from "./Captions.module.css";
import { captionJobText, captionSourceLabel } from "./caption-math.js";
import { captionQuery, regenerateCaption } from "./queries.js";

export interface CaptionBlockProps {
  kind: VlmSubjectKind;
  id: number;
  /** Held out (blind review) or not known yet: no caption is fetched or shown. */
  blind: boolean;
}

export function CaptionBlock({ kind, id, blind }: CaptionBlockProps) {
  const client = useQueryClient();
  const options = captionQuery(kind, id);
  const result = useQuery({ ...options, enabled: !blind });
  const regenerate = useMutation({
    mutationFn: () => regenerateCaption(kind, id),
    onSuccess: (job: VlmJob) => {
      // Show the queued job at once; the query then polls until it is done.
      client.setQueryData(options.queryKey, (prev) =>
        prev ? { ...prev, job } : { caption: null, job },
      );
      void client.invalidateQueries({ queryKey: options.queryKey });
    },
  });

  if (blind) {
    return (
      <section className={styles["block"]} aria-label="Auto caption">
        <h3>Auto caption</h3>
        <p className={styles["muted"]}>Hidden: this is in a held-out span (blind review).</p>
      </section>
    );
  }

  const caption = result.data?.caption ?? null;
  const jobText = result.isSuccess ? captionJobText(result.data) : null;
  return (
    <section className={styles["block"]} aria-label="Auto caption">
      <h3>Auto caption</h3>
      {result.isPending && <p className={styles["muted"]}>Loading caption…</p>}
      {result.isError && (
        <p className={styles["error"]}>Could not load the caption: {errorMessage(result.error)}</p>
      )}
      {caption && (
        <>
          <p className={styles["text"]}>{caption.text}</p>
          <p className={styles["note"]}>
            Written by {captionSourceLabel(caption)},{" "}
            {formatAbsolute(caption.createdMs, Date.now())}. Automatic captions can be wrong.
          </p>
        </>
      )}
      {jobText && <p className={styles["muted"]}>{jobText}</p>}
      <div>
        <Button
          size="md"
          variant="ghost"
          disabled={regenerate.isPending || result.isPending}
          onClick={() => regenerate.mutate()}
        >
          {caption ? "Regenerate caption" : "Write a caption"}
        </Button>
      </div>
      {regenerate.isError && (
        <p role="alert" className={styles["error"]}>
          Could not queue a caption: {errorMessage(regenerate.error)}
        </p>
      )}
    </section>
  );
}

/**
 * One line of caption under a feed row's title, with who wrote it; nothing when missing or blind. It shows only the
 * caption embedded in the list item (the server fills it in one query, null while the VLM is off
 * or in held-out time) and never fetches per row: a feed of 60 rows must not cost 60 requests.
 */
export function FeedCaption({
  blind,
  known,
}: {
  blind: boolean;
  /**
   * The caption embedded in the list item; null or absent (an older server): no line. Provider
   * and model label it (an older server may leave them out).
   */
  known: { text: string; provider?: CaptionProvider; model?: string } | null | undefined;
}) {
  const text = blind ? null : (known?.text ?? null);
  if (!text) return null;
  const source =
    known?.provider && known.model
      ? captionSourceLabel({ provider: known.provider, model: known.model })
      : null;
  return (
    <span
      className={styles["feedLine"]}
      title={`Auto caption${source ? ` by ${source}` : ""} (can be wrong): ${text}`}
    >
      <span>{text}</span>
      {source && <span className={styles["feedSource"]}> · {source}</span>}
    </span>
  );
}
