import { EventEmitter } from "node:events";
import type { ServerEvent, ServerEventType } from "@doggodash/shared";

/** In-process bus for the events pushed over GET /api/events (and read by other areas). */
export class EventBus {
  readonly #emitter = new EventEmitter<{ event: [ServerEvent] }>();

  constructor() {
    this.#emitter.setMaxListeners(0);
  }

  emit(event: ServerEvent): void {
    this.#emitter.emit("event", event);
  }

  /** Every event; returns an unsubscribe function. */
  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.#emitter.on("event", listener);
    return () => this.#emitter.off("event", listener);
  }

  /** Events of one type only. */
  on<T extends ServerEventType>(
    type: T,
    listener: (event: Extract<ServerEvent, { type: T }>) => void,
  ): () => void {
    return this.subscribe((event) => {
      if (event.type === type) listener(event as Extract<ServerEvent, { type: T }>);
    });
  }

  get listenerCount(): number {
    return this.#emitter.listenerCount("event");
  }
}
