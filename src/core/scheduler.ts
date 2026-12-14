import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { OutgoingAttachment } from "../render/attachments.js";
import type { Platform, ScheduledJobRecord, SessionStore } from "../session/store.js";
import type { BridgeCore } from "./bridge.js";

const execFileAsync = promisify(execFile);
const SCRIPT_PREFIX_RE = /^script:\s*(.+)$/is;

export function extractScriptCommand(prompt: string): string | null {
  const m = SCRIPT_PREFIX_RE.exec(prompt.trim());
  return m ? m[1].trim() : null;
}

export function isSilentOutput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^\[SILENT\]$/i.test(trimmed) || trimmed.includes("[SILENT]");
}

export interface ProactiveSender {
  sendProactive: (
    chatId: string,
    markdown: string,
    formatted?: boolean,
    attachments?: OutgoingAttachment[],
  ) => Promise<void>;
}

const INTERVAL_RE = /^every\s+(\d+)\s*([mhd])$/i;
const ONESHOT_RE = /^in\s+(\d+)\s*([mhd])$/i;

function unitToMs(amount: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "m") return amount * 60_000;
  if (u === "h") return amount * 3_600_000;
  return amount * 86_400_000;
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const parts = field.split(",");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Field cron kosong: "${field}"`);

    const [rangePart, stepPart] = trimmed.split("/");
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Step cron tidak valid: "${trimmed}"`);
    }

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [s, e] = rangePart.split("-").map((x) => Number.parseInt(x, 10));
        if (!Number.isInteger(s) || !Number.isInteger(e) || s < min || e > max || s > e) {
          throw new Error(`Rentang cron tidak valid: "${trimmed}"`);
        }
        start = s;
        end = e;
      } else {
        const val = Number.parseInt(rangePart, 10);
        if (!Number.isInteger(val) || val < min || val > max) {
          throw new Error(`Nilai cron di luar batas (${min}-${max}): "${trimmed}"`);
        }
        start = val;
        end = stepPart !== undefined ? max : val;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }
  return values;
}

export interface ParsedSchedule {
  normalizedExpr: string;
  oneShot: boolean;
  nextRunAt: number;
}

/**
 * Parses and validates schedule expressions:
 * - Standard 5-field cron: "0 8 * * *" (min hour dom month dow)
 * - Recurring interval: "every 30m", "every 6h", "every 1d"
 * - One-shot timer: "in 15m", "in 2h", "in 1d"
 */
export function parseScheduleExpression(
  expr: string,
  fromMs = Date.now(),
): ParsedSchedule {
  const normalized = expr.trim().replace(/\s+/g, " ");

  const oneShotMatch = ONESHOT_RE.exec(normalized);
  if (oneShotMatch) {
    const amount = Number.parseInt(oneShotMatch[1], 10);
    if (amount <= 0) throw new Error("Durasi harus > 0.");
    return {
      normalizedExpr: `in ${amount}${oneShotMatch[2].toLowerCase()}`,
      oneShot: true,
      nextRunAt: fromMs + unitToMs(amount, oneShotMatch[2]),
    };
  }

  const intervalMatch = INTERVAL_RE.exec(normalized);
  if (intervalMatch) {
    const amount = Number.parseInt(intervalMatch[1], 10);
    if (amount <= 0) throw new Error("Interval harus > 0.");
    return {
      normalizedExpr: `every ${amount}${intervalMatch[2].toLowerCase()}`,
      oneShot: false,
      nextRunAt: fromMs + unitToMs(amount, intervalMatch[2]),
    };
  }

  const fields = normalized.split(" ");
  if (fields.length !== 5) {
    throw new Error(
      'Format jadwal tidak dikenali. Gunakan cron 5-field (mis. "0 8 * * *"), "every 6h", atau "in 30m".',
    );
  }

  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const days = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const rawDows = parseCronField(fields[4], 0, 7);
  const dows = new Set<number>([...rawDows].map((d) => (d === 7 ? 0 : d)));

  // Search minute-by-minute starting from the next whole minute (up to 366 days)
  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxIterations = 366 * 24 * 60;
  for (let i = 0; i < maxIterations; i++) {
    if (
      months.has(cursor.getMonth() + 1) &&
      days.has(cursor.getDate()) &&
      dows.has(cursor.getDay()) &&
      hours.has(cursor.getHours()) &&
      minutes.has(cursor.getMinutes())
    ) {
      return {
        normalizedExpr: normalized,
        oneShot: false,
        nextRunAt: cursor.getTime(),
      };
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }

  throw new Error("Tidak ditemukan waktu eksekusi berikutnya untuk ekspresi cron tersebut.");
}

export function formatScheduleTime(tsMs: number): string {
  const date = new Date(tsMs);
  const parts = new Intl.DateTimeFormat("en-GB", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).formatToParts(date);
  const get = (t: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === t)?.value || "";
  const tz = get("timeZoneName");
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}${tz ? ` ${tz}` : ""}`;
}

export class BridgeScheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly runningJobIds = new Set<number>();

  constructor(
    private readonly bridge: BridgeCore,
    private readonly store: SessionStore,
    private readonly senders: Partial<Record<Platform, ProactiveSender>>,
  ) {}

  start(pollIntervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(nowMs = Date.now()): Promise<void> {
    const dueJobs = this.store.getDueScheduledJobs(nowMs);
    for (const job of dueJobs) {
      if (this.runningJobIds.has(job.id)) continue;
      this.runningJobIds.add(job.id);
      void this.executeJob(job, nowMs).finally(() => {
        this.runningJobIds.delete(job.id);
      });
    }
  }

  private async executeJob(job: ScheduledJobRecord, nowMs: number): Promise<void> {
    // Advance or disable schedule first so it won't re-fire while executing
    if (job.oneShot) {
      this.store.markScheduledJobRun(job.id, nowMs, nowMs, false);
    } else {
      try {
        const next = parseScheduleExpression(job.scheduleExpr, nowMs);
        this.store.markScheduledJobRun(job.id, nowMs, next.nextRunAt, true);
      } catch {
        this.store.markScheduledJobRun(job.id, nowMs, nowMs, false);
      }
    }

    const sender = this.senders[job.platform];
    if (!sender) {
      console.warn(
        `[Scheduler] No proactive sender registered for platform "${job.platform}" (job #${job.id}).`,
      );
      return;
    }

    try {
      const scriptCmd = extractScriptCommand(job.prompt);
      if (scriptCmd) {
        const { stdout, stderr } = await execFileAsync("/bin/bash", ["-lc", scriptCmd], {
          timeout: 120_000,
          maxBuffer: 2 * 1024 * 1024,
          env: process.env,
        });
        const output = (stdout || "").trim() || (stderr || "").trim();
        if (!output || isSilentOutput(output)) {
          return;
        }
        await sender.sendProactive(job.chatId, output, true);
        return;
      }

      const { promise } = this.bridge.enqueuePrompt({
        platform: job.platform,
        chatId: job.chatId,
        userId: job.userId,
        prompt: `[Jadwal Otomatis #${job.id} (${job.scheduleExpr})]\n${job.prompt}`,
        onProgress: () => {},
      });
      const outcome = await promise;
      if (isSilentOutput(outcome.replyMarkdown)) {
        return;
      }
      const header = `⏰ **Jadwal #${job.id}** (\`${job.scheduleExpr}\`)\n\n`;
      await sender.sendProactive(
        job.chatId,
        `${header}${outcome.replyMarkdown}`,
        outcome.formatted,
        outcome.createdAttachments,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Scheduler] Job #${job.id} failed:`, err);
      await sender
        .sendProactive(
          job.chatId,
          `⏰ ❌ **Jadwal #${job.id} gagal:** \`${msg}\``,
          true,
        )
        .catch(() => {});
    }
  }
}
