import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AgyQuotaBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  remaining_fraction: number;
  reset_time?: string;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuotaResult {
  groups: AgyQuotaGroup[];
  description?: string;
  rawResponse?: string;
}

interface AgyUsageCommandJson {
  status?: string;
  response?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: AgyQuotaGroup[];
    };
  };
}

/**
 * Fetches live account quota directly from `agy -p "/usage" --output-format json`.
 * This built-in CLI command consumes 0 tokens and does not create a conversation.
 */
export async function fetchAgyQuota(
  agyBin: string,
  timeoutMs = 15_000,
): Promise<AgyQuotaResult> {
  const { stdout } = await execFileAsync(
    agyBin,
    ["-p", "/usage", "--output-format", "json"],
    {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: process.env,
    },
  );

  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart === -1) {
    throw new Error("Output JSON dari `agy /usage` tidak valid.");
  }

  const parsed = JSON.parse(trimmed.slice(jsonStart)) as AgyUsageCommandJson;
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(parsed.error || `agy /usage gagal (status=${parsed.status})`);
  }

  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error("Data kuota tidak ditemukan pada output `agy /usage`.");
  }

  return {
    groups,
    description: parsed.command?.data?.description,
    rawResponse: parsed.response,
  };
}

export function formatResetTime(iso: string | undefined, timeZone?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const opts: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
    ...(timeZone ? { timeZone } : {}),
  };

  const parts = new Intl.DateTimeFormat("en-GB", opts).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value || "";

  const tz = get("timeZoneName");
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}${tz ? ` ${tz}` : ""}`;
}

export function formatAgyQuotaMarkdown(
  quota: AgyQuotaResult,
  timeZone?: string,
): string {
  if (!quota.groups.length) {
    return "_Tidak ada data kuota yang tersedia._";
  }

  const lines: string[] = [];
  for (const group of quota.groups) {
    lines.push(`**${group.name}**`);
    for (const bucket of group.buckets) {
      const pct = Math.round(bucket.remaining_fraction * 100);
      const reset = formatResetTime(bucket.reset_time, timeZone);
      const resetPart = reset ? ` (reset \`${reset}\`)` : "";
      lines.push(`- ${bucket.name}: \`${pct}%\`${resetPart}`);
    }
  }
  return lines.join("\n");
}
