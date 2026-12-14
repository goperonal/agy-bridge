import path from "node:path";
import { createDiscordAdapter } from "./adapters/discord.js";
import { createTelegramAdapter } from "./adapters/telegram.js";
import { AgyProcessManager } from "./agy/process-manager.js";
import { loadConfig } from "./config.js";
import { BridgeCore } from "./core/bridge.js";
import { BridgeScheduler } from "./core/scheduler.js";
import { MediaInbox } from "./media/inbox.js";
import { SessionStore } from "./session/store.js";

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.telegramBotToken && !config.discordBotToken) {
    console.error(
      "Tidak ada adapter yang aktif. Set TELEGRAM_BOT_TOKEN dan/atau DISCORD_BOT_TOKEN di .env.",
    );
    process.exit(1);
  }

  const store = new SessionStore({
    dbPath: path.join(config.dataDir, "bridge.sqlite"),
    defaultWorkdir: config.agyWorkdir,
    defaultEffort: config.agyEffort,
    defaultModel: config.agyModel,
  });

  const inbox = new MediaInbox({
    inboxDir: config.inboxDir,
    maxBytes: config.mediaMaxBytes,
    retentionHours: config.mediaRetentionHours,
  });
  inbox.startCleanupSchedule();

  const processManager = new AgyProcessManager(config);
  const bridge = new BridgeCore(config, store, processManager);

  const telegram = createTelegramAdapter(bridge, inbox);
  const discord = createDiscordAdapter(bridge, inbox);

  const scheduler = new BridgeScheduler(bridge, store, {
    ...(telegram ? { telegram } : {}),
    ...(discord ? { discord } : {}),
  });

  const shutdown = async (sig: string): Promise<void> => {
    console.log(`[Bridge] Received ${sig}, shutting down gracefully...`);
    scheduler.stop();
    inbox.stopCleanupSchedule();
    processManager.shutdownAll();
    await Promise.allSettled([telegram?.stop(), discord?.stop()]);
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await Promise.all([telegram?.start(), discord?.start()]);
  scheduler.start();
  console.log("[Bridge] Ready.");
}

main().catch((err) => {
  console.error("[Bridge] Fatal startup error:", err);
  process.exit(1);
});
