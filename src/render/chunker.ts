import { markdownToTelegramHtml } from "./telegram-html.js";

interface FenceState {
  markerChar: "`" | "~";
  markerLen: number;
  headerLine: string;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function matchFenceClose(line: string, state: FenceState): boolean {
  const trimmed = line.trimEnd();
  const m = trimmed.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
  if (!m) return false;
  const run = m[1];
  return run[0] === state.markerChar && run.length >= state.markerLen;
}

function updateFenceState(line: string, current: FenceState | null): FenceState | null {
  if (current) {
    return matchFenceClose(line, current) ? null : current;
  }
  const m = line.match(FENCE_OPEN_RE);
  if (!m) return null;
  const run = m[1];
  const info = m[2];
  // Backtick info strings cannot contain backticks per CommonMark
  if (run[0] === "`" && info.includes("`")) return null;
  return {
    markerChar: run[0] as "`" | "~",
    markerLen: run.length,
    headerLine: `${run}${info}`,
  };
}

function closingFenceFor(state: FenceState): string {
  return state.markerChar.repeat(state.markerLen);
}

/**
 * Splits Markdown into chunks of at most `maxLength` characters.
 * Respects line boundaries and automatically closes/reopens fenced code blocks
 * whenever a split occurs inside a code fence.
 */
export function chunkMarkdown(text: string, maxLength: number): string[] {
  const normalized = (text || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return ["(kosong)"];
  if (normalized.length <= maxLength) return [normalized];

  const lines = normalized.split("\n");
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLen = 0;
  let openFence: FenceState | null = null;

  const flushChunk = (): void => {
    if (currentLines.length === 0) return;
    if (openFence) {
      currentLines.push(closingFenceFor(openFence));
    }
    const chunkText = currentLines.join("\n").trimEnd();
    if (chunkText) {
      chunks.push(chunkText);
    }
    if (openFence) {
      currentLines = [openFence.headerLine];
      currentLen = openFence.headerLine.length;
    } else {
      currentLines = [];
      currentLen = 0;
    }
  };

  for (const rawLine of lines) {
    const nextFence = updateFenceState(rawLine, openFence);
    const closingReserve = nextFence ? closingFenceFor(nextFence).length + 1 : 0;

    // Handle a single line that by itself exceeds the available budget
    const maxLineBudget = Math.max(
      20,
      maxLength - (openFence ? openFence.headerLine.length + 1 : 0) - closingReserve,
    );

    if (rawLine.length > maxLineBudget) {
      if (currentLines.length > (openFence ? 1 : 0)) {
        flushChunk();
      }
      let remaining = rawLine;
      while (remaining.length > maxLineBudget) {
        let cut = remaining.lastIndexOf(" ", maxLineBudget);
        if (cut < Math.floor(maxLineBudget * 0.4)) {
          cut = maxLineBudget;
        }
        const part = remaining.slice(0, cut);
        currentLines.push(part);
        currentLen += (currentLines.length > 1 ? 1 : 0) + part.length;
        flushChunk();
        remaining = remaining.slice(cut).trimStart();
      }
      if (remaining.length > 0) {
        currentLines.push(remaining);
        currentLen += (currentLines.length > 1 ? 1 : 0) + remaining.length;
      }
      openFence = nextFence;
      continue;
    }

    const addLen = (currentLines.length > 0 ? 1 : 0) + rawLine.length;
    if (
      currentLines.length > (openFence ? 1 : 0) &&
      currentLen + addLen + closingReserve > maxLength
    ) {
      flushChunk();
    }

    currentLines.push(rawLine);
    currentLen += (currentLines.length > 1 ? 1 : 0) + rawLine.length;
    openFence = nextFence;
  }

  if (currentLines.length > 0) {
    // Only flush if it's not just a bare reopened fence header
    const isJustReopenedHeader =
      openFence !== null &&
      currentLines.length === 1 &&
      currentLines[0] === openFence.headerLine;
    if (!isJustReopenedHeader) {
      if (openFence) {
        currentLines.push(closingFenceFor(openFence));
      }
      const tail = currentLines.join("\n").trimEnd();
      if (tail) chunks.push(tail);
    }
  }

  return chunks.length > 0 ? chunks : ["(kosong)"];
}

export interface RenderedTelegramChunk {
  markdown: string;
  html: string;
}

/**
 * Splits Markdown and converts each chunk to Telegram HTML, guaranteeing every
 * resulting HTML string is <= `maxHtmlLength` (default 4096).
 */
export function chunkAndRenderTelegramHtml(
  markdown: string,
  maxHtmlLength = 4096,
): RenderedTelegramChunk[] {
  const initialBudget = Math.min(3600, maxHtmlLength);
  const mdChunks = chunkMarkdown(markdown, initialBudget);
  const out: RenderedTelegramChunk[] = [];

  const emit = (mdPiece: string, budget: number): void => {
    const html = markdownToTelegramHtml(mdPiece);
    if (html.length <= maxHtmlLength || budget <= 400) {
      out.push({ markdown: mdPiece, html });
      return;
    }
    const nextBudget = Math.max(400, Math.floor(budget * 0.65));
    const subChunks = chunkMarkdown(mdPiece, nextBudget);
    if (subChunks.length <= 1) {
      out.push({ markdown: mdPiece, html });
      return;
    }
    for (const sub of subChunks) {
      emit(sub, nextBudget);
    }
  };

  for (const piece of mdChunks) {
    emit(piece, initialBudget);
  }

  return out;
}
