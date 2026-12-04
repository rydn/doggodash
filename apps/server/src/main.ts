// Entry point: `node apps/server/dist/main.js` (launchd) or `tsx watch src/main.ts` (dev).
import { registerHooks } from "node:module";

// The workspace packages (@doggodash/shared, @doggodash/db) ship their TypeScript source with
// NodeNext ".js" specifiers. Node strips the types itself but does not map "./x.js" to "./x.ts":
// do that here, before anything imports them (hence the dynamic imports below).
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const fromTs = context.parentURL?.endsWith(".ts") === true;
      if (
        fromTs &&
        (err as { code?: string }).code === "ERR_MODULE_NOT_FOUND" &&
        specifier.startsWith(".") &&
        specifier.endsWith(".js")
      ) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw err;
    }
  },
});

const { createLogger, LOG_FILE_ENV } = await import("./log.js");
const { Secrets } = await import("./secrets.js");
const { bootServer, SHUTDOWN_TIMEOUT_MS } = await import("./app.js");

const secrets = new Secrets();
const logger = createLogger({ secrets, file: process.env[LOG_FILE_ENV] || null });
const log = logger.logger;

function exit(code: number): never {
  logger.close();
  process.exit(code);
}

process.on("uncaughtException", (err) => {
  log.fatal({ err }, "uncaught exception");
  exit(1);
});
process.on("unhandledRejection", (reason) => {
  log.fatal({ err: reason }, "unhandled rejection");
  exit(1);
});

let server: Awaited<ReturnType<typeof bootServer>>;
try {
  server = await bootServer({ logger, secrets });
} catch (err) {
  // Config errors never contain values; everything else passes the redacting logger.
  log.fatal({ err }, `startup failed: ${err instanceof Error ? err.message : String(err)}`);
  exit(1);
}

let stopping = false;
function onSignal(signal: NodeJS.Signals): void {
  if (stopping) {
    log.warn({ signal }, "second signal during shutdown; exiting now");
    exit(1);
  }
  stopping = true;
  const timer = setTimeout(() => {
    log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "shutdown timed out");
    exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  server.shutdown(signal).then(
    () => exit(0),
    (err: unknown) => {
      log.error({ err }, "shutdown failed");
      exit(1);
    },
  );
}

process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
