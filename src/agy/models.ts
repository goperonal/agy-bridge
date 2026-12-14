import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AgyModelInfo {
  slug: string;
  label: string;
}

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function parseAgyModelsOutput(stdout: string): AgyModelInfo[] {
  const cleaned = stdout.replace(ANSI_RE, "");
  const models: AgyModelInfo[] = [];
  const seen = new Set<string>();

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let slug = "";
    let label = "";

    const tabIdx = line.indexOf("\t");
    if (tabIdx !== -1) {
      slug = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = line.match(/^(\S+)\s{2,}(.+)$/);
      if (m) {
        slug = m[1].trim();
        label = m[2].trim();
      } else {
        continue;
      }
    }

    if (!SLUG_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ slug, label: label || slug });
  }

  return models;
}

export function findModelSuggestions(
  query: string,
  models: AgyModelInfo[],
  limit = 6,
): AgyModelInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return models.slice(0, limit);

  const exactPrefix: AgyModelInfo[] = [];
  const contains: AgyModelInfo[] = [];

  for (const m of models) {
    const slugLower = m.slug.toLowerCase();
    const labelLower = m.label.toLowerCase();
    if (slugLower.startsWith(q)) {
      exactPrefix.push(m);
    } else if (slugLower.includes(q) || labelLower.includes(q)) {
      contains.push(m);
    }
  }

  return [...exactPrefix, ...contains].slice(0, limit);
}

/**
 * Fetches available models directly from `agy models`.
 */
export async function fetchAgyModels(
  agyBin: string,
  timeoutMs = 15_000,
): Promise<AgyModelInfo[]> {
  const { stdout } = await execFileAsync(agyBin, ["models"], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: process.env,
  });

  const models = parseAgyModelsOutput(stdout);
  if (models.length === 0) {
    throw new Error("Daftar model kosong dari output `agy models`.");
  }
  return models;
}
