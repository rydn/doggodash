// Identity review (/identity/review): create the held-out week, label every dog track in it
// blind (the model's guess is never shown there), then read the evaluation against the target.
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { EvaluationPanel } from "./EvaluationPanel.js";
import styles from "./IdentityReview.module.css";
import { dogsQuery, spansQuery } from "./queries.js";
import { ReviewList } from "./ReviewList.js";
import { SpansPanel } from "./SpansPanel.js";

export function IdentityReviewPage() {
  const cameras = useQuery(camerasQuery());
  const dogs = useQuery(dogsQuery());
  const spans = useQuery(spansQuery());
  const [picked, setPicked] = useState<number | null>(null);
  const spanList = useMemo(() => spans.data ?? [], [spans.data]);
  const dogList = useMemo(() => dogs.data?.dogs ?? [], [dogs.data]);
  const cameraList = useMemo(() => cameras.data ?? [], [cameras.data]);
  const selectedId = picked !== null && spanList.some((s) => s.id === picked) ? picked : null;

  return (
    <div className={styles["page"]}>
      <header className={styles["header"]}>
        <h1>Review &amp; evaluate</h1>
      </header>
      {spans.isError && (
        <p role="alert" className={styles["error"]}>
          Could not load the spans: {errorMessage(spans.error)}
        </p>
      )}
      {dogs.isSuccess && dogList.length === 0 && (
        <p className={styles["muted"]}>
          Add your dogs first (Dogs page), label some crops, then review a held-out week here.
        </p>
      )}
      <SpansPanel
        spans={spanList}
        cameras={cameraList}
        selectedId={selectedId}
        onSelect={setPicked}
      />
      {selectedId !== null && (
        <ReviewList key={selectedId} spanId={selectedId} dogs={dogList} cameras={cameraList} />
      )}
      <EvaluationPanel spans={spanList} dogs={dogList} />
    </div>
  );
}
