// The one-tap actions of a track: one large button per active dog (keyedDogs order, colour edge,
// digit hint on keyboards), then Not ours / Not a dog / Mixed (/ Skip in the queue). A highlighted
// dog (the visible guess) moves first; its digit stays the keyed one.
import type { Dog } from "@doggodash/shared/api";
import { Button, cx } from "../../components/ui/index.js";
import styles from "./Tag.module.css";
import type { TagAction } from "./tag-queue.js";

export interface DogButtonsProps {
  /** Active dogs in key order (keyedDogs). */
  dogs: readonly Dog[];
  onAction: (action: TagAction) => void;
  /** The guessed dog: shown first and highlighted. */
  highlightDogId?: number | null;
  /** Show the Skip button (the queue; not the one-track sheet). */
  skip?: boolean;
  disabled?: boolean;
}

export function DogButtons({
  dogs,
  onAction,
  highlightDogId = null,
  skip = false,
  disabled = false,
}: DogButtonsProps) {
  const keyed = dogs.map((dog, i) => ({ dog, key: i + 1 }));
  const ordered =
    highlightDogId === null
      ? keyed
      : [
          ...keyed.filter((k) => k.dog.id === highlightDogId),
          ...keyed.filter((k) => k.dog.id !== highlightDogId),
        ];
  return (
    <div className={styles["actions"]}>
      <ul className={styles["dogButtons"]} aria-label="Dogs">
        {ordered.map(({ dog, key }) => (
          <li key={dog.id}>
            <Button
              size="lg"
              block
              variant={dog.id === highlightDogId ? "primary" : "secondary"}
              className={cx(styles["dogButton"], dog.id === highlightDogId && styles["guessed"])}
              style={{ borderLeftColor: dog.color }}
              disabled={disabled}
              onClick={() => onAction({ kind: "dog", dogId: dog.id })}
            >
              <span className={styles["dogName"]}>{dog.name}</span>
              <kbd className={styles["kbd"]} aria-hidden>
                {key}
              </kbd>
            </Button>
          </li>
        ))}
      </ul>
      <div className={styles["otherButtons"]}>
        <OtherButton
          label="Not ours"
          hint="N"
          disabled={disabled}
          onClick={() => onAction({ kind: "not_ours" })}
        />
        <OtherButton
          label="Not a dog"
          hint="X"
          disabled={disabled}
          onClick={() => onAction({ kind: "not_a_dog" })}
        />
        <OtherButton
          label="Mixed"
          hint="M"
          disabled={disabled}
          onClick={() => onAction({ kind: "mixed" })}
        />
        {skip && (
          <OtherButton
            label="Skip"
            hint="S"
            icon="skip"
            disabled={disabled}
            onClick={() => onAction({ kind: "skip" })}
          />
        )}
      </div>
    </div>
  );
}

function OtherButton({
  label,
  hint,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  hint: string;
  icon?: "skip";
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant={icon ? "ghost" : "secondary"}
      {...(icon ? { icon } : {})}
      disabled={disabled}
      onClick={onClick}
      className={styles["otherButton"]}
    >
      {label}
      <kbd className={styles["kbd"]} aria-hidden>
        {hint}
      </kbd>
    </Button>
  );
}
