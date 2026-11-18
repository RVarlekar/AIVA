import type { Server } from "node:http";
import { summarizeCall } from "./ai/summary.js";
import { createApp } from "./app.js";
import { CallManager, type Logger } from "./calls/callManager.js";
import { LoopGuard } from "./calls/loopGuard.js";
import { CallStore } from "./calls/store.js";
import type { Config } from "./config.js";
import { OpenAIRealtimeCallControl } from "./openai/callControl.js";
import { openAIRealtimeSideband } from "./openai/sideband.js";
import { SeenIds } from "./webhook/seenIds.js";

export interface Gateway {
  server: Server;
  manager: CallManager;
  store: CallStore;
  stop(): Promise<void>;
}

export function consoleLogger(prefix = ""): Logger {
  const stamp = () => new Date().toISOString();
  return {
    info: (m) => console.log(`${stamp()} ${prefix}INFO  ${m}`),
    warn: (m) => console.warn(`${stamp()} ${prefix}WARN  ${m}`),
    error: (m) => console.error(`${stamp()} ${prefix}ERROR ${m}`),
  };
}

/** Wires the real OpenAI adapters together and starts listening. */
export function startGateway(config: Config, log: Logger): Promise<Gateway> {
  const store = new CallStore(config.dataDir);
  const manager = new CallManager({
    config,
    store,
    control: new OpenAIRealtimeCallControl(config.openaiApiBase, config.openaiApiKey),
    connectSideband: openAIRealtimeSideband(config.openaiRealtimeWs, config.openaiApiKey),
    summarize: (record) =>
      summarizeCall(record, {
        apiBase: config.openaiApiBase,
        apiKey: config.openaiApiKey,
        model: config.summaryModel,
        ownerName: config.ownerName,
      }),
    loopGuard: new LoopGuard(config.bounceWindowSec * 1000, config.maxDiversions),
    log,
  });
  const app = createApp({ config, store, manager, seen: new SeenIds(), log });

  return new Promise((resolve, reject) => {
    const server = app.listen(config.port);
    server.once("error", reject);
    server.once("listening", () => {
      resolve({
        server,
        manager,
        store,
        async stop() {
          await manager.shutdown();
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}
