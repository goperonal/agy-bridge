import dotenv from "dotenv";
import os from "node:os";
import path from "node:path";

dotenv.config({
  path: process.env.BRIDGE_ENV_FILE || ".env",
  override: Boolean(process.env.BRIDGE_ENV_FILE),
});

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface BridgeConfig {
  telegramBotToken: string | null;
  telegramAllowedUserIds: Set<string>;
  telegramAllowGroups: boolean;

  discordBotToken: string | null;
  discordAllowedUserIds: Set<string>;
  discordAllowGuilds: boolean;
  discordAutoCategoryIds: Set<string>;
  discordAutoChannelIds: Set<string>;
  discordInjectChannelContext: boolean;

  agyBin: string;
  agyWorkdir: string;
  agyEffort: EffortLevel;
  agyModel: string | null;
  agyAllowedCwds: string[];
  agySandbox: boolean;
  agySkipPermissions: boolean;
  agyTimeoutSec: number;
  agyIdleTimeoutSec: number;

  dataDir: string;
  inboxDir: string;
  mediaMaxBytes: number;
  mediaRetentionHours: number;
  autoMdAttachmentChunks: number;
}

function parseCsvSet(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function parseIntSafe(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const telegramBotToken = env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const telegramAllowedUserIds = parseCsvSet(
    env.TELEGRAM_ALLOWED_USER_IDS ?? env.ALLOWED_USER_IDS,
  );
  const telegramAllowGroups = parseBool(env.TELEGRAM_ALLOW_GROUPS, false);

  const discordBotToken = env.DISCORD_BOT_TOKEN?.trim() || null;
  const discordAllowedUserIds = parseCsvSet(env.DISCORD_ALLOWED_USER_IDS);
  const discordAllowGuilds = parseBool(env.DISCORD_ALLOW_GUILDS, true);
  const discordAutoCategoryIds = parseCsvSet(env.DISCORD_AUTO_CATEGORY_IDS);
  const discordAutoChannelIds = parseCsvSet(env.DISCORD_AUTO_CHANNEL_IDS);
  const discordInjectChannelContext = parseBool(env.DISCORD_INJECT_CHANNEL_CONTEXT, true);

  if (telegramBotToken && telegramAllowedUserIds.size === 0) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN is set, but TELEGRAM_ALLOWED_USER_IDS (or ALLOWED_USER_IDS) is empty. Refusing to start without a strict allowlist.",
    );
  }

  if (discordBotToken && discordAllowedUserIds.size === 0) {
    throw new Error(
      "DISCORD_BOT_TOKEN is set, but DISCORD_ALLOWED_USER_IDS is empty. Refusing to start without a strict allowlist.",
    );
  }

  const rawEffort = (env.AGY_EFFORT?.trim().toLowerCase() || "medium") as EffortLevel;
  const agyEffort: EffortLevel = VALID_EFFORTS.has(rawEffort) ? rawEffort : "medium";

  const baseDir = process.cwd();
  const dataDir = path.resolve(env.BRIDGE_DATA_DIR?.trim() || path.join(baseDir, "data"));
  const inboxDir = path.resolve(env.BRIDGE_INBOX_DIR?.trim() || path.join(baseDir, "inbox"));

  const agyAllowedCwds = (env.AGY_ALLOWED_CWDS || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));

  return {
    telegramBotToken,
    telegramAllowedUserIds,
    telegramAllowGroups,

    discordBotToken,
    discordAllowedUserIds,
    discordAllowGuilds,
    discordAutoCategoryIds,
    discordAutoChannelIds,
    discordInjectChannelContext,

    agyBin: env.AGY_BIN?.trim() || path.join(os.homedir(), ".local", "bin", "agy"),
    agyWorkdir: path.resolve(env.AGY_WORKDIR?.trim() || "/"),
    agyEffort,
    agyModel: env.AGY_MODEL?.trim() || null,
    agyAllowedCwds,
    agySandbox: parseBool(env.AGY_SANDBOX, true),
    agySkipPermissions: parseBool(env.AGY_SKIP_PERMISSIONS, false),
    agyTimeoutSec: parseIntSafe(env.AGY_TIMEOUT, 600, 0),
    agyIdleTimeoutSec: parseIntSafe(env.AGY_IDLE_TIMEOUT, 900, 0),

    dataDir,
    inboxDir,
    mediaMaxBytes: parseIntSafe(env.MEDIA_MAX_MB, 15, 1) * 1024 * 1024,
    mediaRetentionHours: parseIntSafe(env.MEDIA_RETENTION_HOURS, 24, 1),
    autoMdAttachmentChunks: parseIntSafe(env.AUTO_MD_ATTACHMENT_CHUNKS, 3, 1),
  };
}
