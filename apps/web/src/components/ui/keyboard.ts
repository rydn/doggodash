// When a page-wide keyboard shortcut (a window keydown listener, like the tag and bark review
// queues) must leave a key alone: someone else already handled it, the user is typing or using a
// composite widget, or a dialog (the Shell's More sheet, a correction sheet, ...) owns the
// keyboard. One rule for every page so a key never acts behind an open sheet.

/** Form controls and composite widgets whose keys (digits, letters, arrows, Space) are theirs. */
const KEY_OWNING_SELECTOR = [
  "input",
  "select",
  "textarea",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='radiogroup']",
  "[role='radio']",
  "[role='tablist']",
  "[role='listbox']",
  "[role='menu']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='combobox']",
].join(",");

const OPEN_DIALOG_SELECTOR = "dialog[open], [role='dialog'][aria-modal='true']";

/** The event target sits in a form control or a composite widget (a SegmentedControl, ...). */
export function isInKeyOwningControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest(KEY_OWNING_SELECTOR) !== null;
}

/**
 * A page-wide shortcut must ignore this key: a modifier is held, the key was already handled
 * (defaultPrevented, e.g. ArrowRight on a SegmentedControl), the target is a form control or
 * composite widget, or a dialog is open that does not contain `root` (the element the shortcuts
 * belong to; without one, any open dialog owns the keyboard).
 */
export function isShortcutBlocked(e: KeyboardEvent, root?: Element | null): boolean {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return true;
  if (isInKeyOwningControl(e.target)) return true;
  const doc = e.target instanceof Node ? (e.target.ownerDocument ?? document) : document;
  for (const dialog of doc.querySelectorAll(OPEN_DIALOG_SELECTOR)) {
    if (!root || !dialog.contains(root)) return true;
  }
  return false;
}
