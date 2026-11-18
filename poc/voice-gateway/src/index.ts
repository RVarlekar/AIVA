import { ConfigError, loadConfig, type Config } from "./config.js";
import { consoleLogger, startGateway } from "./server.js";

const log = consoleLogger();

try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: rely on the real environment.
}

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    log.error(error.message);
    process.exit(1);
  }
  throw error;
}

const gateway = await startGateway(config, log);
log.info(`AIVA voice gateway on http://localhost:${config.port}`);
log.info("Webhook endpoint: <your public https URL>/webhooks/openai (event: realtime.call.incoming)");
if (!config.takeoverTargetUri) log.info("Takeover is off (TAKEOVER_TARGET_URI not set).");

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info(`${signal}: hanging up active calls and stopping`);
  setTimeout(() => process.exit(0), 5000).unref();
  await gateway.stop();
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
