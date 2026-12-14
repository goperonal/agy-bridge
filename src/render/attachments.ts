import fs from "node:fs";
import path from "node:path";

export interface OutgoingAttachment {
  filename: string;
  buffer: Buffer;
  caption?: string;
}

const MAX_OUTGOING_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

export function shouldAttachFullMarkdown(
  chunkCount: number,
  threshold: number,
): boolean {
  return chunkCount > threshold;
}

export function buildMarkdownAttachment(
  markdown: string,
  filename = "response.md",
  caption?: string,
): OutgoingAttachment {
  return {
    filename,
    buffer: Buffer.from(markdown, "utf8"),
    caption,
  };
}

export function collectCreatedMarkdownAttachments(
  filePaths: string[],
): OutgoingAttachment[] {
  const attachments: OutgoingAttachment[] = [];
  const seen = new Set<string>();

  for (const rawPath of filePaths) {
    const abs = path.resolve(rawPath);
    if (seen.has(abs)) continue;
    seen.add(abs);

    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_OUTGOING_FILE_BYTES) {
        continue;
      }
      const buffer = fs.readFileSync(abs);
      attachments.push({
        filename: path.basename(abs),
        buffer,
        caption: `📄 File dibuat oleh agy: ${path.basename(abs)}`,
      });
    } catch {
      // File might not exist or be unreadable; skip silently
    }
  }

  return attachments;
}
