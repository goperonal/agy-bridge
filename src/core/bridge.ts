import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgyProcessManager } from "../agy/process-manager.js";
import {
  fetchAgyModels,
  findModelSuggestions,
  type AgyModelInfo,
} from "../agy/models.js";
import {
  formatAgyAccountDisplay,
  getActiveAgyAccount,
  getActiveAgyAccountProfile,
  listAgyAccounts,
  stopExternalAgyProcesses,
  switchAgyAccount,
  type AgyAccountProfile,
} from "../agy/accounts.js";
import {
  fetchAgyQuota,
  formatAgyQuotaMarkdown,
  type AgyQuotaResult,
} from "../agy/quota.js";
import type { AgyStepUpdatePayload } from "../agy/types.js";
import { VALID_EFFORTS, type BridgeConfig, type EffortLevel } from "../config.js";
import {
  buildMarkdownAttachment,
  collectCreatedMarkdownAttachments,
  type OutgoingAttachment,
} from "../render/attachments.js";
import {
  SessionStore,
  type Platform,
  type UsageTotals,
} from "../session/store.js";
import {
  extractScriptCommand,
  formatScheduleTime,
  parseScheduleExpression,
} from "./scheduler.js";

export interface CommandButton {
  text: string;
  callbackData: string;
}

export interface CommandResult {
  handled: boolean;
  replyMarkdown?: string;
  attachment?: OutgoingAttachment;
  buttons?: CommandButton[][];
}

export interface TurnOutcome {
  status: string;
  replyMarkdown: string;
  formatted: boolean;
  createdAttachments: OutgoingAttachment[];
}

export function describeToolStep(step: AgyStepUpdatePayload): string {
  const toolName = step.tool_name || step.tool_info?.name || "tool";
  const params = step.tool_info?.parameters || {};

  if (toolName === "run_command") {
    const raw = String(params.toolSummary || params.CommandLine || "").trim();
    const firstLine = (raw.split("\n")[0] || "").slice(0, 80);
    return `🔧 Running: \`${firstLine || "command"}\``;
  }
  if (toolName === "read_file" || toolName === "view_file") {
    const p = String(params.Path || params.AbsolutePath || "");
    return `📄 Reading: \`${p ? path.basename(p) : "file"}\``;
  }
  if (
    toolName === "edit_file" ||
    toolName === "write_file" ||
    toolName === "replace_file_content" ||
    toolName === "write_to_file"
  ) {
    const p = String(params.Path || params.TargetFile || "");
    return `✏️ Writing: \`${p ? path.basename(p) : "file"}\``;
  }
  if (toolName === "search_web") {
    const q = String(params.query || "").slice(0, 60);
    return `🌐 Searching web: ${q}`;
  }
  if (toolName === "swarm") {
    const action = String(params.action || "").trim();
    const name = String(params.name || "").trim();
    return `🐝 Swarm: \`${action || "manage"}${name ? ` ${name}` : ""}\``;
  }
  return `⚙️ Running \`${toolName}\`...`;
}

function fmtNum(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtTotalsBlock(title: string, t: UsageTotals): string {
  return [
    `**${title}** (${t.turns} turn, ${t.duration_seconds.toFixed(1)}s)`,
    `- Input: \`${fmtNum(t.input_tokens)}\` | Output: \`${fmtNum(t.output_tokens)}\``,
    `- Thinking: \`${fmtNum(t.thinking_tokens)}\` | Cache Read: \`${fmtNum(t.cache_read_tokens)}\``,
    `- Total: \`${fmtNum(t.total_tokens)}\``,
  ].join("\n");
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;

function buildModelButtons(
  models: AgyModelInfo[],
  activeModel: string | null,
  includeDefault = true,
): CommandButton[][] {
  const rows: CommandButton[][] = [];
  for (let i = 0; i < models.length; i += 2) {
    const row: CommandButton[] = [];
    for (const m of models.slice(i, i + 2)) {
      const isCurrent = activeModel === m.slug;
      row.push({
        text: `${isCurrent ? "✅ " : ""}${m.label}`,
        callbackData: `model:${m.slug}`,
      });
    }
    rows.push(row);
  }
  if (includeDefault) {
    rows.push([
      {
        text: `${activeModel === null ? "✅ " : "🔄 "}Default (otomatis)`,
        callbackData: "model:default",
      },
    ]);
  }
  return rows;
}

export class BridgeCore {
  private readonly quotaFetcher: () => Promise<AgyQuotaResult>;
  private readonly modelsFetcher: () => Promise<AgyModelInfo[]>;
  private cachedModels: { items: AgyModelInfo[]; fetchedAt: number } | null = null;

  constructor(
    public readonly config: BridgeConfig,
    public readonly store: SessionStore,
    public readonly processManager: AgyProcessManager,
    options?: {
      quotaFetcher?: () => Promise<AgyQuotaResult>;
      modelsFetcher?: () => Promise<AgyModelInfo[]>;
    },
  ) {
    this.quotaFetcher =
      options?.quotaFetcher ?? (() => fetchAgyQuota(this.config.agyBin));
    this.modelsFetcher =
      options?.modelsFetcher ?? (() => fetchAgyModels(this.config.agyBin));
  }

  private async getAvailableModels(forceRefresh = false): Promise<AgyModelInfo[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedModels &&
      now - this.cachedModels.fetchedAt < MODELS_CACHE_TTL_MS
    ) {
      return this.cachedModels.items;
    }
    const items = await this.modelsFetcher();
    this.cachedModels = { items, fetchedAt: now };
    return items;
  }

  private buildTokenUsageLines(
    platform: Platform,
    chatId: string,
    userId: string,
  ): string[] {
    const summary = this.store.getUsageSummary(platform, chatId, userId);
    const lines: string[] = [];
    if (summary.session.usage) {
      const u = summary.session.usage;
      lines.push(
        `**Sesi Aktif** (\`${summary.session.conversationId || "baru"}\`)`,
        `- Turns: \`${summary.session.numTurns}\` | Durasi: \`${summary.session.durationSeconds.toFixed(1)}s\``,
        `- Input: \`${fmtNum(u.input_tokens)}\` | Output: \`${fmtNum(u.output_tokens)}\``,
        `- Thinking: \`${fmtNum(u.thinking_tokens)}\` | Cache Read: \`${fmtNum(u.cache_read_tokens)}\``,
        `- Total: \`${fmtNum(u.total_tokens)}\``,
      );
    } else {
      lines.push("**Sesi Aktif:** Belum ada data pemakaian token.");
    }
    lines.push("", fmtTotalsBlock("Hari Ini (Chat ini)", summary.todayChat));
    lines.push("", fmtTotalsBlock("Total Akumulasi (Chat ini)", summary.allTimeChat));
    if (summary.allTimeUser.total_tokens !== summary.allTimeChat.total_tokens) {
      lines.push("", fmtTotalsBlock("Hari Ini (User)", summary.todayUser));
      lines.push("", fmtTotalsBlock("Total Akumulasi (User)", summary.allTimeUser));
    }
    return lines;
  }

  async handleCommand(params: {
    platform: Platform;
    chatId: string;
    userId: string;
    text: string;
  }): Promise<CommandResult> {
    const trimmed = params.text.trim();
    if (!trimmed.startsWith("/")) return { handled: false };

    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].split("@")[0].toLowerCase();
    const arg = trimmed.slice(parts[0].length).trim();

    const session = this.store.getOrCreateSession(params.platform, params.chatId);

    switch (cmd) {
      case "/start":
      case "/help": {
        const reply = [
          "**Antigravity CLI (`agy`) Chat Bridge**",
          "",
          "**Perintah:**",
          "- `/stop` (atau `/cancel`) — Hentikan proses berjalan & kosongkan antrean",
          "- `/usage` — Kuota akun `agy` CLI + rincian token lokal",
          "- `/tokens` — Rincian token lokal sesi aktif, harian, dan total",
          "- `/new` — Mulai percakapan `agy` baru",
          "- `/status` — Status proses, model, effort, workdir, antrean",
          "- `/model` — Pilih atau ganti model sesi aktif",
          "- `/account` (atau `/akun`) — Pilih atau ganti akun AGY aktif",
          "- `/effort <low|medium|high|xhigh|max>` — Ganti level reasoning",
          "- `/raw` — Kirim ulang respons terakhir sebagai file `response.md`",
          "- `/cwd <path>` (atau `/cd <path>`) — Lihat/ganti direktori kerja",
          "- `/cron` — Kelola jadwal/reminder otomatis proaktif",
          "",
          `Session: \`${session.conversationId || "(baru)"}\``,
          `Workdir: \`${session.workdir}\``,
          `Model: \`${session.model || "default"}\` | Effort: \`${session.effort}\``,
        ].join("\n");
        return { handled: true, replyMarkdown: reply };
      }

      case "/stop":
      case "/cancel": {
        const res = this.processManager.stopSession(session.sessionKey);
        if (!res.hadActiveTurn && res.clearedQueueCount === 0) {
          return {
            handled: true,
            replyMarkdown: "Tidak ada tugas yang sedang berjalan atau mengantre.",
          };
        }
        const notes: string[] = [];
        if (res.hadActiveTurn) {
          notes.push("Sinyal `SIGINT` dikirim untuk menghentikan turn aktif.");
        }
        if (res.clearedQueueCount > 0) {
          notes.push(`${res.clearedQueueCount} pesan dalam antrean dibatalkan.`);
        }
        return {
          handled: true,
          replyMarkdown: `🛑 ${notes.join(" ")}`,
        };
      }

      case "/usage": {
        const activeProfile = getActiveAgyAccountProfile();
        const usageHeader = activeProfile
          ? `**📊 Kuota Akun (\`${formatAgyAccountDisplay(activeProfile)}\`)**`
          : "**📊 Kuota Akun (`agy /usage`)**";
        const lines: string[] = [usageHeader, ""];
        try {
          const quota = await this.quotaFetcher();
          lines.push(formatAgyQuotaMarkdown(quota));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lines.push(`⚠️ Gagal mengambil kuota \`agy\` CLI: \`${msg}\``);
        }
        lines.push(
          "",
          "**🧮 Pemakaian Token Lokal (Bridge)**",
          "",
          ...this.buildTokenUsageLines(params.platform, params.chatId, params.userId),
        );
        return { handled: true, replyMarkdown: lines.join("\n") };
      }

      case "/tokens": {
        const lines: string[] = [
          "**🧮 Pemakaian Token Lokal (Bridge)**",
          "",
          ...this.buildTokenUsageLines(params.platform, params.chatId, params.userId),
        ];
        return { handled: true, replyMarkdown: lines.join("\n") };
      }

      case "/new": {
        this.processManager.stopSession(session.sessionKey);
        this.processManager.resetProcess(session.sessionKey);
        this.store.resetConversation(session.sessionKey, getActiveAgyAccount() ?? "default");
        return {
          handled: true,
          replyMarkdown:
            "✅ Percakapan di-reset. Pesan berikutnya akan memulai sesi `agy` baru.",
        };
      }

      case "/status": {
        const st = this.processManager.getStatus(session.sessionKey);
        const stateLabel =
          st.state === "running"
            ? "running (memproses)"
            : st.state === "idle"
              ? "idle (warm)"
              : "sleeping (auto-resume saat chat)";
        const activeProfile = getActiveAgyAccountProfile();
        const lines = [
          `**Status Proses:** \`${stateLabel}\``,
          `**Antrean:** \`${st.queueLength}\``,
          ...(activeProfile ? [`**Akun AGY:** \`${formatAgyAccountDisplay(activeProfile)}\``] : []),
          `**Conversation ID:** \`${session.conversationId || "(baru)"}\``,
          `**Model:** \`${session.model || "default"}\` | **Effort:** \`${session.effort}\``,
          `**Workdir:** \`${session.workdir}\``,
        ];
        if (session.lastUsage) {
          lines.push(
            `**Token Sesi:** in=\`${fmtNum(session.lastUsage.input_tokens)}\`, out=\`${fmtNum(session.lastUsage.output_tokens)}\`, think=\`${fmtNum(session.lastUsage.thinking_tokens)}\`, cache=\`${fmtNum(session.lastUsage.cache_read_tokens)}\``,
          );
        }
        return { handled: true, replyMarkdown: lines.join("\n") };
      }

      case "/model": {
        if (!arg) {
          let models: AgyModelInfo[] | null = null;
          let fetchErr: string | null = null;
          try {
            models = await this.getAvailableModels(false);
          } catch (err) {
            fetchErr = err instanceof Error ? err.message : String(err);
          }

          if (models && models.length > 0) {
            const currentInfo = session.model
              ? models.find((m) => m.slug === session.model)
              : null;
            const currentLabel = currentInfo
              ? `\`${currentInfo.slug}\` (${currentInfo.label})`
              : `\`${session.model || "default"}\``;

            if (params.platform === "telegram") {
              return {
                handled: true,
                replyMarkdown: [
                  `**🤖 Pilih Model Sesi Aktif**`,
                  `Model saat ini: ${currentLabel}`,
                  "",
                  "Tap tombol di bawah untuk langsung mengganti model, atau ketik `/model <slug>`:",
                ].join("\n"),
                buttons: buildModelButtons(models, session.model, true),
              };
            }

            const listLines = models.map((m) => {
              const mark = session.model === m.slug ? " ✅" : "";
              return `- \`${m.slug}\` — ${m.label}${mark}`;
            });
            return {
              handled: true,
              replyMarkdown: [
                `**🤖 Daftar Model Tersedia**`,
                `Model saat ini: ${currentLabel}`,
                "",
                ...listLines,
                "",
                "Gunakan `/model <slug>` atau `/model default`.",
              ].join("\n"),
            };
          }

          return {
            handled: true,
            replyMarkdown: [
              `Model saat ini: \`${session.model || "default"}\``,
              fetchErr ? `⚠️ Gagal mengambil daftar model dari \`agy models\`: \`${fetchErr}\`` : "",
              `Contoh: \`/model gemini-4-neon-medium\` atau \`/model default\``,
            ]
              .filter(Boolean)
              .join("\n"),
          };
        }

        if (arg.toLowerCase() === "default") {
          this.processManager.resetProcess(session.sessionKey);
          this.store.setModel(session.sessionKey, null);
          return {
            handled: true,
            replyMarkdown:
              "✅ Model diubah ke: `default` (aktif pada pesan berikutnya).",
          };
        }

        let models: AgyModelInfo[] | null = null;
        try {
          models = await this.getAvailableModels(false);
        } catch {
          models = null;
        }

        if (models && models.length > 0) {
          const matched = models.find(
            (m) => m.slug.toLowerCase() === arg.toLowerCase(),
          );
          if (!matched) {
            const suggestions = findModelSuggestions(arg, models, 6);
            const lines = [
              `❌ Model \`${arg}\` tidak ditemukan di daftar \`agy models\`.`,
            ];
            if (suggestions.length > 0) {
              lines.push(
                "",
                "**Mungkin maksud Anda:**",
                ...suggestions.map((m) => `- \`${m.slug}\` (${m.label})`),
              );
            } else {
              lines.push("Ketik `/model` untuk melihat daftar model yang tersedia.");
            }
            return {
              handled: true,
              replyMarkdown: lines.join("\n"),
              buttons:
                params.platform === "telegram" && suggestions.length > 0
                  ? buildModelButtons(suggestions, session.model, false)
                  : undefined,
            };
          }

          this.processManager.resetProcess(session.sessionKey);
          this.store.setModel(session.sessionKey, matched.slug);
          return {
            handled: true,
            replyMarkdown: `✅ Model diubah ke: \`${matched.slug}\` (${matched.label}) — aktif pada pesan berikutnya.`,
          };
        }

        // Fallback if `agy models` temporarily failed
        this.processManager.resetProcess(session.sessionKey);
        this.store.setModel(session.sessionKey, arg);
        return {
          handled: true,
          replyMarkdown: `✅ Model diubah ke: \`${arg}\` (aktif pada pesan berikutnya; validasi daftar model dilewati karena \`agy models\` tidak merespons).`,
        };
      }

      case "/account":
      case "/akun": {
        const profiles = listAgyAccounts();
        if (profiles.length === 0) {
          return {
            handled: true,
            replyMarkdown:
              "⚠️ Profil multi-akun AGY belum disiapkan (tidak ditemukan folder `~/.gemini/antigravity-cli-*`).",
          };
        }

        const activeProfile = profiles.find((p) => p.active) ?? null;
        const activeDisplay = activeProfile ? formatAgyAccountDisplay(activeProfile) : "default";
        if (!arg) {
          if (params.platform === "telegram") {
            const rows: CommandButton[][] = profiles.map((p: AgyAccountProfile) => {
              const statusIcon = p.active ? "✅ " : "";
              const authIcon = p.loggedIn ? "" : " (belum login)";
              return [
                {
                  text: `${statusIcon}${formatAgyAccountDisplay(p)}${authIcon}`,
                  callbackData: `account:${p.name}`,
                },
              ];
            });
            return {
              handled: true,
              replyMarkdown: [
                "**👤 Pilih Akun AGY Aktif**",
                `Akun saat ini: \`${activeDisplay}\``,
                "",
                "Tap tombol di bawah untuk berpindah akun (otomatis resume konteks masing-masing akun tanpa restart PM2):",
              ].join("\n"),
              buttons: rows,
            };
          }

          const listLines = profiles.map((p) => {
            const mark = p.active ? " ✅" : "";
            const auth = p.loggedIn ? "logged in" : "belum login";
            return `- \`${formatAgyAccountDisplay(p)}\` (${auth})${mark}`;
          });
          return {
            handled: true,
            replyMarkdown: [
              "**👤 Daftar Profil Akun AGY**",
              `Akun saat ini: \`${activeDisplay}\``,
              "",
              ...listLines,
              "",
              "Gunakan `/account <nama>` untuk berpindah akun.",
            ].join("\n"),
          };
        }

        const matched = profiles.find((p) => p.name.toLowerCase() === arg.toLowerCase());
        if (!matched) {
          return {
            handled: true,
            replyMarkdown: `❌ Profil akun \`${arg}\` tidak ditemukan. Tersedia: ${profiles.map((p) => `\`${p.name}\``).join(", ")}`,
          };
        }

        if (!matched.loggedIn) {
          return {
            handled: true,
            replyMarkdown: [
              `⚠️ Profil \`${matched.name}\` belum login OAuth.`,
              "Login sekali lewat SSH/Termius terlebih dahulu:",
              "```bash",
              `agy-switch ${matched.name} && agy`,
              "```",
              "Setelah login selesai, ketik `/exit`, lalu switch kapan saja via `/account`.",
            ].join("\n"),
          };
        }

        if (matched.active) {
          return {
            handled: true,
            replyMarkdown: `ℹ️ Akun AGY sudah aktif di \`${formatAgyAccountDisplay(matched)}\`.`,
          };
        }

        try {
          await this.processManager.resetAllProcessesAndWait(2500);
          await stopExternalAgyProcesses();
          const switched = switchAgyAccount(matched.name);
          this.cachedModels = null;
          this.store.syncAllSessionsAccount(switched.name);
          const updatedSession = this.store.getOrCreateSession(
            params.platform,
            params.chatId,
          );
          const switchedDisplay = formatAgyAccountDisplay(switched);
          const hasHandoff = this.store.hasPendingHandoff(updatedSession.sessionKey);
          const resumeNote = updatedSession.conversationId
            ? `melanjutkan sesi terakhir akun \`${switchedDisplay}\``
            : `memulai sesi baru untuk akun \`${switchedDisplay}\``;
          const handoffNote = hasHandoff
            ? "; konteks percakapan terakhir akan otomatis diteruskan"
            : "";
          const mismatchWarn = switched.emailMismatch
            ? `\n⚠️ **Peringatan Email Guard:** Token profil ini tercatat \`${switched.email}\` (seharusnya \`${switched.expectedEmail}\`). Silakan login ulang profil ini via SSH.`
            : "";
          return {
            handled: true,
            replyMarkdown: `✅ Akun AGY beralih ke \`${switchedDisplay}\` (${resumeNote}${handoffNote}; kirim \`/new\` jika ingin mulai percakapan bersih).${mismatchWarn}`,
          };
        } catch (err) {
          return {
            handled: true,
            replyMarkdown: `❌ Gagal switch akun: \`${err instanceof Error ? err.message : String(err)}\``,
          };
        }
      }

      case "/effort": {
        const lower = arg.toLowerCase();
        if (!lower || !VALID_EFFORTS.has(lower)) {
          return {
            handled: true,
            replyMarkdown: `Effort saat ini: \`${session.effort}\`\nPilihan: \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\``,
          };
        }
        this.processManager.resetProcess(session.sessionKey);
        this.store.setEffort(session.sessionKey, lower as EffortLevel);
        return {
          handled: true,
          replyMarkdown: `✅ Effort diubah ke: \`${lower}\``,
        };
      }

      case "/raw": {
        if (!session.lastResponse) {
          return {
            handled: true,
            replyMarkdown: "Belum ada respons terakhir untuk dikirim sebagai `.md`.",
          };
        }
        return {
          handled: true,
          attachment: buildMarkdownAttachment(
            session.lastResponse,
            "response.md",
            "📄 Respons Markdown mentah terakhir",
          ),
        };
      }

      case "/cwd":
      case "/cd": {
        if (!arg) {
          return {
            handled: true,
            replyMarkdown: `Workdir saat ini: \`${session.workdir}\`\nGunakan: \`/cwd /path/tujuan\``,
          };
        }
        const expanded = arg.startsWith("~/")
          ? path.join(os.homedir(), arg.slice(2))
          : arg;
        const resolved = path.resolve(expanded);

        if (this.config.agyAllowedCwds.length > 0) {
          const allowed = this.config.agyAllowedCwds.some(
            (base) => resolved === base || resolved.startsWith(`${base}${path.sep}`),
          );
          if (!allowed) {
            return {
              handled: true,
              replyMarkdown: `❌ Direktori \`${resolved}\` berada di luar allowlist \`AGY_ALLOWED_CWDS\`.`,
            };
          }
        }

        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return {
            handled: true,
            replyMarkdown: `❌ Direktori tidak ditemukan: \`${resolved}\``,
          };
        }

        this.processManager.resetProcess(session.sessionKey);
        this.store.setWorkdir(session.sessionKey, resolved);
        return {
          handled: true,
          replyMarkdown: `✅ Workdir diubah ke: \`${resolved}\``,
        };
      }

      case "/cron": {
        if (!arg || arg.toLowerCase() === "list") {
          const jobs = this.store.listScheduledJobs(params.platform, params.chatId);
          if (jobs.length === 0) {
            return {
              handled: true,
              replyMarkdown: [
                "**⏰ Belum ada jadwal otomatis di chat ini.**",
                "",
                "**Contoh penggunaan:**",
                "- `/cron add 0 8 * * * | Cek status docker & disk space server` *(mode agent)*",
                "- `/cron add 30 7 * * * | script: python3 /path/audit.py` *(mode script, 0 token)*",
                "- `/cron add every 6h | Cek log error terbaru`",
                "- `/cron add in 30m | Ingatkan saya cek deployment`",
                "- `/cron del <id>` — Hapus jadwal",
                "- `/cron toggle <id>` — Aktifkan/nonaktifkan jadwal",
              ].join("\n"),
            };
          }
          const lines = ["**⏰ Daftar Jadwal Otomatis**", ""];
          for (const j of jobs) {
            const badge = j.enabled ? "🟢" : "⏸️";
            const typeTag = j.oneShot ? "sekali" : "rutin";
            const modeTag = extractScriptCommand(j.prompt) ? "script · 0 token" : "agent";
            const nextStr = j.enabled
              ? formatScheduleTime(j.nextRunAt)
              : "nonaktif";
            lines.push(
              `${badge} **#${j.id}** (\`${j.scheduleExpr}\`, ${typeTag}, ${modeTag}) — next: \`${nextStr}\`\n   ${j.prompt}`,
            );
          }
          lines.push(
            "",
            "Gunakan `/cron add <jadwal> | <prompt>`, `/cron del <id>`, atau `/cron toggle <id>`.",
          );
          return { handled: true, replyMarkdown: lines.join("\n") };
        }

        const subParts = arg.split(/\s+/);
        const sub = subParts[0].toLowerCase();
        const rest = arg.slice(subParts[0].length).trim();

        if (sub === "add") {
          const sepIdx = rest.indexOf("|");
          if (sepIdx === -1) {
            return {
              handled: true,
              replyMarkdown:
                "❌ Format: `/cron add <jadwal> | <prompt>`\nContoh: `/cron add 0 8 * * * | Cek status server` atau `/cron add in 30m | Reminder meeting`",
            };
          }
          const expr = rest.slice(0, sepIdx).trim();
          const jobPrompt = rest.slice(sepIdx + 1).trim();
          if (!expr || !jobPrompt) {
            return {
              handled: true,
              replyMarkdown: "❌ Jadwal dan prompt tidak boleh kosong.",
            };
          }
          try {
            const parsed = parseScheduleExpression(expr);
            const created = this.store.createScheduledJob({
              platform: params.platform,
              chatId: params.chatId,
              userId: params.userId,
              scheduleExpr: parsed.normalizedExpr,
              prompt: jobPrompt,
              oneShot: parsed.oneShot,
              nextRunAt: parsed.nextRunAt,
            });
            return {
              handled: true,
              replyMarkdown: [
                `✅ Jadwal **#${created.id}** disimpan!`,
                `- Jadwal: \`${created.scheduleExpr}\` (${created.oneShot ? "sekali jalan" : "rutin"})`,
                `- Eksekusi berikutnya: \`${formatScheduleTime(created.nextRunAt)}\``,
                `- Prompt: ${created.prompt}`,
              ].join("\n"),
            };
          } catch (err) {
            return {
              handled: true,
              replyMarkdown: `❌ ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        if (sub === "del" || sub === "rm" || sub === "delete") {
          const id = Number.parseInt(rest, 10);
          if (!Number.isInteger(id) || id <= 0) {
            return { handled: true, replyMarkdown: "❌ Gunakan: `/cron del <id>`" };
          }
          const ok = this.store.deleteScheduledJob(params.platform, params.chatId, id);
          return {
            handled: true,
            replyMarkdown: ok
              ? `🗑️ Jadwal **#${id}** dihapus.`
              : `❌ Jadwal **#${id}** tidak ditemukan di chat ini.`,
          };
        }

        if (sub === "toggle") {
          const id = Number.parseInt(rest, 10);
          if (!Number.isInteger(id) || id <= 0) {
            return { handled: true, replyMarkdown: "❌ Gunakan: `/cron toggle <id>`" };
          }
          const jobs = this.store.listScheduledJobs(params.platform, params.chatId);
          const existing = jobs.find((j) => j.id === id);
          if (!existing) {
            return {
              handled: true,
              replyMarkdown: `❌ Jadwal **#${id}** tidak ditemukan di chat ini.`,
            };
          }
          let nextRunAtIfEnabled: number | undefined;
          if (!existing.enabled) {
            try {
              nextRunAtIfEnabled = parseScheduleExpression(existing.scheduleExpr).nextRunAt;
            } catch {
              // keep existing nextRunAt
            }
          }
          const updated = this.store.toggleScheduledJob(
            params.platform,
            params.chatId,
            id,
            nextRunAtIfEnabled,
          );
          if (!updated) {
            return {
              handled: true,
              replyMarkdown: `❌ Jadwal **#${id}** tidak ditemukan di chat ini.`,
            };
          }
          return {
            handled: true,
            replyMarkdown: updated.enabled
              ? `🟢 Jadwal **#${id}** diaktifkan (next: \`${formatScheduleTime(updated.nextRunAt)}\`).`
              : `⏸️ Jadwal **#${id}** dinonaktifkan.`,
          };
        }

        return {
          handled: true,
          replyMarkdown:
            "❌ Sub-perintah `/cron` tidak dikenali. Gunakan `/cron`, `/cron add <jadwal> | <prompt>`, `/cron del <id>`, atau `/cron toggle <id>`.",
        };
      }

      default:
        return { handled: false };
    }
  }

  enqueuePrompt(params: {
    platform: Platform;
    chatId: string;
    userId: string;
    prompt: string;
    onProgress: (text: string) => void;
  }): { position: number; promise: Promise<TurnOutcome> } {
    const initialSession = this.store.getOrCreateSession(params.platform, params.chatId);
    const activeAccount = getActiveAgyAccount();
    this.store.syncSessionAccount(initialSession.sessionKey, activeAccount);
    const session = this.store.getOrCreateSession(params.platform, params.chatId);
    const handoff = this.store.consumePendingHandoff(session.sessionKey);
    const effectivePrompt = handoff
      ? `${handoff}\n\n[Pesan user saat ini]:\n${params.prompt}`
      : params.prompt;
    let lastProgressAt = 0;
    let streamedPreview = "";

    const { position, promise } = this.processManager.enqueueTurn(
      session,
      effectivePrompt,
      {
        onInit: (cid) => {
          this.store.setConversationId(
            session.sessionKey,
            cid,
            getActiveAgyAccount() ?? "default",
          );
        },
        onModelFallback: (oldModel) => {
          this.store.setModel(session.sessionKey, null);
          params.onProgress(
            `⚠️ Model \`${oldModel}\` tidak tersedia lagi, otomatis beralih ke model default...`,
          );
        },
        onConversationFallback: () => {
          this.store.resetConversation(
            session.sessionKey,
            getActiveAgyAccount() ?? "default",
          );
          params.onProgress("⚠️ Sesi lama gagal dimuat, otomatis memulai sesi baru...");
        },
        onStepUpdate: (step) => {
          const now = Date.now();
          if (step.step_type === "tool" && step.state === "ACTIVE") {
            if (now - lastProgressAt >= 1500) {
              lastProgressAt = now;
              params.onProgress(describeToolStep(step));
            }
          } else if (
            step.step_type === "agent_response" &&
            step.text_delta &&
            step.state === "ACTIVE"
          ) {
            streamedPreview += step.text_delta;
            if (now - lastProgressAt >= 1500) {
              lastProgressAt = now;
              const clipped =
                streamedPreview.length > 1500
                  ? `${streamedPreview.slice(0, 1500)}…`
                  : streamedPreview;
              params.onProgress(`✍️ ${clipped}`);
            }
          }
        },
      },
    );

    const wrapped = promise.then(({ result, createdMarkdownFiles }): TurnOutcome => {
      const cid = result.conversation_id ?? session.conversationId;
      if (result.status === "SUCCESS" || result.usage) {
        const cleanReply = (result.response || "").trim();
        this.store.recordTurnResult({
          platform: params.platform,
          chatId: params.chatId,
          userId: params.userId,
          conversationId: cid,
          response: cleanReply,
          usage: result.usage,
          numTurns: result.num_turns,
          durationSeconds: result.duration_seconds,
        });
        if (result.status === "SUCCESS" && cleanReply) {
          this.store.appendTurn(
            session.sessionKey,
            activeAccount ?? "default",
            params.prompt,
            cleanReply,
          );
        }
      }

      if (result.status === "CANCELLED" || result.status === "INTERRUPTED") {
        return {
          status: result.status,
          replyMarkdown: "🛑 Tugas dihentikan.",
          formatted: false,
          createdAttachments: [],
        };
      }
      if (result.status === "TIMEOUT") {
        return {
          status: "TIMEOUT",
          replyMarkdown: `⏱️ Timeout: tugas melebihi batas ${this.config.agyTimeoutSec} detik dan dihentikan.`,
          formatted: false,
          createdAttachments: [],
        };
      }
      if (result.status === "ERROR") {
        const err = result.error || result.response || "Unknown error";
        return {
          status: "ERROR",
          replyMarkdown: `❌ Error:\n\`\`\`\n${err}\n\`\`\``,
          formatted: true,
          createdAttachments: [],
        };
      }

      const finalResponse = (result.response || "").trim();
      return {
        status: result.status,
        replyMarkdown: finalResponse || `(Selesai dengan status: ${result.status})`,
        formatted: true,
        createdAttachments: collectCreatedMarkdownAttachments(createdMarkdownFiles),
      };
    });

    return { position, promise: wrapped };
  }
}
