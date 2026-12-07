// The events drawers render inside a Sheet; on open, focus its close button (as the old drawers
// did) so Escape and a second tap close it and screen readers start at the sheet.
import { type RefObject, useEffect } from "react";

/**
 * Focuses the close button of the Sheet that contains `inside`, once on mount. Call it from the
 * component that renders the Sheet: its effect runs after the Sheet's own (which opens the
 * dialog and remembers the element to refocus on close).
 */
export function useFocusSheetClose(inside: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const dialog = inside.current?.closest("dialog");
    dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.focus();
  }, [inside]);
}
