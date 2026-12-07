import { useEffect, useSyncExternalStore } from "react";
import { cx } from "./Button.js";
import { Icon } from "./icons.js";
import styles from "./ui.module.css";

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface ToastOptions {
  message: string;
  /** e.g. { label: "Undo", onAction } for the queues. */
  action?: ToastAction;
  tone?: "neutral" | "ok" | "danger";
  /** Auto-dismiss delay in ms (default 5000; 0 keeps it until dismissed). */
  durationMs?: number;
}

export interface Toast extends ToastOptions {
  id: number;
}

/** At most this many toasts are visible; older ones drop off. */
const MAX_TOASTS = 3;
const DEFAULT_DURATION = 5000;

// One module-level store so useToast() works anywhere without a provider; ToastHost renders it.
let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit() {
  for (const l of listeners) l();
}

function dismissToast(id: number): void {
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

function showToast(options: ToastOptions): number {
  const id = nextId++;
  const next = [...toasts, { ...options, id }];
  for (const dropped of next.slice(0, Math.max(0, next.length - MAX_TOASTS))) {
    const timer = timers.get(dropped.id);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(dropped.id);
  }
  toasts = next.slice(-MAX_TOASTS);
  const duration = options.durationMs ?? DEFAULT_DURATION;
  if (duration > 0)
    timers.set(
      id,
      setTimeout(() => dismissToast(id), duration),
    );
  emit();
  return id;
}

/** Removes every toast and timer (tests, sign-out). */
export function clearToasts(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  toasts = [];
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getSnapshot = () => toasts;

const api = { show: showToast, dismiss: dismissToast } as const;

/** `show(options)` returns the toast id; `dismiss(id)` removes it early. Stable identity. */
export function useToast(): {
  show: (options: ToastOptions) => number;
  dismiss: (id: number) => void;
} {
  return api;
}

/** Renders the toast stack; mount once (Shell). */
export function ToastHost() {
  const list = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => () => clearToasts(), []);
  return (
    <div className={styles["toastHost"]} role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={cx(styles["toast"], t.tone && styles[`toast-${t.tone}`])}>
          <span className={styles["toastMessage"]}>{t.message}</span>
          {t.action ? (
            <button
              type="button"
              className={styles["toastAction"]}
              onClick={() => {
                t.action?.onAction();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          ) : null}
          <button
            type="button"
            className={styles["toastClose"]}
            aria-label="Dismiss"
            onClick={() => dismissToast(t.id)}
          >
            <Icon name="close" size={18} />
          </button>
        </div>
      ))}
    </div>
  );
}
