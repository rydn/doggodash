// Errors a provider throws from caption() / prose() (docs/summaries-design.md 8.2). Messages are
// fixed text: never a response body, a key, a path or a port.

/** Not the job's fault (server busy, transient cloud errors): back in the queue, attempts restored. */
export class ProviderBusyError extends Error {
  constructor(message = "the caption provider is busy") {
    super(message);
    this.name = "ProviderBusyError";
  }
}

/** The provider refused the request (HTTP 400 and the like): the job fails, no retry. */
export class ProviderRejectedError extends Error {
  readonly httpStatus: number | null;
  constructor(httpStatus: number | null = null) {
    super("the caption provider rejected the request");
    this.name = "ProviderRejectedError";
    this.httpStatus = httpStatus;
  }
}

/** The key or billing was refused (401, 402, 403): provider auth_failed, queue paused. */
export class ProviderAuthError extends Error {
  readonly httpStatus: number;
  constructor(httpStatus: number) {
    super("the caption provider refused the API key");
    this.name = "ProviderAuthError";
    this.httpStatus = httpStatus;
  }
}

/** The provider blocked the content (safety): the job is skipped "blocked". */
export class ProviderBlockedError extends Error {
  constructor() {
    super("the caption provider blocked the request");
    this.name = "ProviderBlockedError";
  }
}

/** Bad JSON, a truncated or unusable answer: counts as an attempt. */
export class ProviderAnswerError extends Error {
  constructor(message = "the caption provider's answer could not be used") {
    super(message);
    this.name = "ProviderAnswerError";
  }
}

/** Nothing was sent (no key, disabled, daily cap, no model): the job stays queued. */
export class ProviderUnavailableError extends Error {
  constructor(message = "the caption provider is unavailable") {
    super(message);
    this.name = "ProviderUnavailableError";
  }
}
