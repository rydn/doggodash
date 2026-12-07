// Change the dog of one track from anywhere (e.g. the bark queue's "Change dog"): a Sheet with the
// same one-tap actions as the tagging queue and the same PUT correction, with an Undo toast. The
// identity detail is the blind one, so a held-out track never shows the matcher's guess here.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { dogsById, dogsQuery, keyedDogs } from "../../api/dogs.js";
import { Sheet, useToast } from "../../components/ui/index.js";
import { DogButtons } from "./DogButtons.js";
import {
  correctionErrorMessage,
  invalidateIdentity,
  trackIdentityQuery,
  writeCorrection,
} from "./queries.js";
import {
  actionLabel,
  correctionFor,
  type TagAction,
  undoEntryFor,
  visibleGuess,
} from "./tag-queue.js";

export interface CorrectionSheetProps {
  /** The track to correct; null keeps the sheet closed. */
  trackId: number | null;
  onClose: () => void;
  title?: string;
  /** After a successful write. */
  onSaved?: (trackId: number) => void;
}

export function CorrectionSheet({
  trackId,
  onClose,
  title = "Which dog?",
  onSaved,
}: CorrectionSheetProps) {
  const client = useQueryClient();
  const toast = useToast();
  const dogs = useQuery(dogsQuery());
  const detail = useQuery({ ...trackIdentityQuery(trackId ?? 0), enabled: trackId !== null });
  const byId = dogsById(dogs.data?.dogs);
  const guess = visibleGuess(detail.data);

  const act = (action: TagAction) => {
    const body = correctionFor(action);
    if (trackId === null || body === null) return;
    const previous = undoEntryFor(detail.data);
    onClose();
    writeCorrection(trackId, body)
      .then(() => {
        onSaved?.(trackId);
        toast.show({
          message: actionLabel(action, byId),
          tone: "ok",
          action: {
            label: "Undo",
            onAction: () => {
              writeCorrection(trackId, previous)
                .catch((error: unknown) =>
                  toast.show({ message: correctionErrorMessage(error), tone: "danger" }),
                )
                .finally(() => void invalidateIdentity(client));
            },
          },
        });
      })
      .catch((error: unknown) =>
        toast.show({ message: correctionErrorMessage(error), tone: "danger" }),
      )
      .finally(() => void invalidateIdentity(client));
  };

  return (
    <Sheet open={trackId !== null} onClose={onClose} title={title} placement="bottom">
      <DogButtons
        dogs={keyedDogs(dogs.data?.dogs)}
        highlightDogId={guess?.dogId ?? null}
        disabled={!dogs.isSuccess}
        onAction={act}
      />
    </Sheet>
  );
}
