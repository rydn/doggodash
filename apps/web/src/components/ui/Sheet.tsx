import { type PointerEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { cx, IconButton } from "./Button.js";
import styles from "./ui.module.css";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  /** Heading; the dialog is aria-labelledby it. */
  title: ReactNode;
  children?: ReactNode;
  /** Sticky footer (actions). */
  footer?: ReactNode;
  /** "auto" (default): bottom sheet on phones, right drawer from 1024px. "bottom": always a sheet. */
  placement?: "auto" | "bottom";
  className?: string | undefined;
}

/** Drag distance (px) on the handle that dismisses the sheet. */
const DRAG_CLOSE_PX = 80;

/**
 * Bottom sheet / side drawer on a native <dialog>: showModal() when the browser has it (focus
 * trap, Esc via "cancel"), else the plain `open` property as a non-modal dialog with its own Esc
 * handling (jsdom). The scrim and the drag handle close it. Renders nothing while closed.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
  placement = "auto",
  className,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [dragY, setDragY] = useState(0);
  const dragStart = useRef<number | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.showModal === "function") {
      try {
        if (!dialog.open) dialog.showModal();
      } catch {
        dialog.open = true;
      }
    } else {
      dialog.open = true;
    }
    const onCancel = (event: Event) => {
      event.preventDefault();
      onCloseRef.current();
    };
    dialog.addEventListener("cancel", onCancel);
    return () => {
      dialog.removeEventListener("cancel", onCancel);
      if (dialog.open) {
        if (typeof dialog.close === "function") dialog.close();
        else dialog.open = false;
      }
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const onHandleDown = (event: PointerEvent<HTMLDivElement>) => {
    dragStart.current = event.clientY;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onHandleMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStart.current === null) return;
    setDragY(Math.max(0, event.clientY - dragStart.current));
  };
  const onHandleUp = () => {
    const dismiss = dragY > DRAG_CLOSE_PX;
    dragStart.current = null;
    setDragY(0);
    if (dismiss) onClose();
  };

  return (
    <dialog
      ref={ref}
      data-ui-sheet=""
      aria-labelledby={titleId}
      className={cx(styles["sheetDialog"], placement === "bottom" && styles["sheetBottomOnly"])}
      onKeyDown={(event) => {
        // Non-modal fallback: no "cancel" event, so handle Esc here.
        if (event.key === "Escape" && typeof ref.current?.showModal !== "function") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className={styles["sheetScrim"]} aria-hidden onClick={onClose} />
      <div
        className={cx(styles["sheetPanel"], className)}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
      >
        <div
          className={styles["sheetHandle"]}
          aria-hidden
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
        />
        <header className={styles["sheetHeader"]}>
          <h2 id={titleId} className={styles["sheetTitle"]}>
            {title}
          </h2>
          <IconButton icon="close" label="Close" onClick={onClose} />
        </header>
        <div className={styles["sheetBody"]}>{children}</div>
        {footer ? <footer className={styles["sheetFooter"]}>{footer}</footer> : null}
      </div>
    </dialog>
  );
}
