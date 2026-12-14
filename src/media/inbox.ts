import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Platform } from "../session/store.js";

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ogg",
  ".oga",
  ".opus",
  ".mp3",
  ".m4a",
  ".wav",
]);

export const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".ppt",
  ".rtf",
  ".odt",
]);

export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".pdf",
  ".txt",
  ".md",
  ".json",
  ".csv",
  ".log",
  ".yaml",
  ".yml",
  ...OFFICE_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);

export interface SavedAttachment {
  absPath: string;
  originalName: string;
  sizeBytes: number;
}

export class MediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaValidationError";
  }
}

export function sanitizeFilename(name: string): string {
  const base = path.basename(name || "file.bin");
  return base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "file.bin";
}

export function buildAttachmentPrompt(
  attachments: SavedAttachment[],
  userText: string,
): string {
  if (attachments.length === 0) return userText.trim();

  const hasAudio = attachments.some((att) =>
    AUDIO_EXTENSIONS.has(path.extname(att.absPath).toLowerCase()),
  );
  const hasOffice = attachments.some((att) =>
    OFFICE_EXTENSIONS.has(path.extname(att.absPath).toLowerCase()),
  );
  const lines = attachments.map((att) => `[Lampiran tersimpan di: ${att.absPath}]`);
  if (hasAudio) {
    lines.push(
      "Gunakan tool read_file untuk mendengarkan/membaca lampiran audio tersebut sebelum menjawab.",
    );
  } else if (hasOffice) {
    lines.push(
      "Lampiran berupa dokumen Office (.docx/.doc/.xlsx/.pptx). Ekstrak dan baca isinya terlebih dahulu (mis. via python3 zipfile/xml untuk .docx/.xlsx/.pptx atau antiword/catdoc untuk .doc) sebelum menjawab.",
    );
  } else {
    lines.push("Gunakan tool read_file untuk melihat lampiran tersebut sebelum menjawab.");
  }
  const trimmed = userText.trim();
  if (trimmed) {
    lines.push("", `Pesan user: ${trimmed}`);
  } else if (hasAudio) {
    lines.push(
      "",
      "Pesan user: Dengarkan voice note/audio di atas lalu tanggapi atau kerjakan permintaannya secara langsung.",
    );
  } else {
    lines.push("", "Pesan user: Jelaskan atau analisis lampiran tersebut.");
  }
  return lines.join("\n");
}

export class MediaInbox {
  private readonly inboxDir: string;
  private readonly maxBytes: number;
  private readonly retentionMs: number;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(options: {
    inboxDir: string;
    maxBytes: number;
    retentionHours: number;
  }) {
    this.inboxDir = path.resolve(options.inboxDir);
    this.maxBytes = options.maxBytes;
    this.retentionMs = options.retentionHours * 60 * 60 * 1000;
    fs.mkdirSync(this.inboxDir, { recursive: true });
  }

  getInboxDir(): string {
    return this.inboxDir;
  }

  validateAttachment(filename: string, sizeBytes?: number): void {
    const ext = path.extname(filename).toLowerCase();
    if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
      throw new MediaValidationError(
        `Ekstensi file "${ext || "(tanpa ekstensi)"}" tidak didukung. Yang didukung: ${[...ALLOWED_EXTENSIONS].join(", ")}`,
      );
    }
    if (sizeBytes !== undefined && sizeBytes > this.maxBytes) {
      const maxMb = (this.maxBytes / (1024 * 1024)).toFixed(1);
      throw new MediaValidationError(
        `Ukuran file melebihi batas maksimal ${maxMb} MB.`,
      );
    }
  }

  async saveFromBuffer(params: {
    platform: Platform;
    chatId: string;
    filename: string;
    data: Buffer;
  }): Promise<SavedAttachment> {
    this.validateAttachment(params.filename, params.data.byteLength);
    const safeChat = params.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const prefix = params.platform === "telegram" ? "tg" : "dc";
    const subDir = path.join(this.inboxDir, `${prefix}_${safeChat}`);
    await fsp.mkdir(subDir, { recursive: true });

    const safeName = sanitizeFilename(params.filename);
    const dest = path.join(subDir, `${Date.now()}_${safeName}`);
    await fsp.writeFile(dest, params.data);

    return {
      absPath: path.resolve(dest),
      originalName: params.filename,
      sizeBytes: params.data.byteLength,
    };
  }

  async downloadFromUrl(params: {
    platform: Platform;
    chatId: string;
    url: string;
    filename: string;
    expectedSizeBytes?: number;
  }): Promise<SavedAttachment> {
    this.validateAttachment(params.filename, params.expectedSizeBytes);

    const res = await fetch(params.url);
    if (!res.ok) {
      throw new Error(`Gagal mengunduh lampiran (HTTP ${res.status})`);
    }
    const contentLength = res.headers.get("content-length");
    if (contentLength) {
      const parsed = Number.parseInt(contentLength, 10);
      if (Number.isFinite(parsed) && parsed > this.maxBytes) {
        this.validateAttachment(params.filename, parsed);
      }
    }

    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    return this.saveFromBuffer({
      platform: params.platform,
      chatId: params.chatId,
      filename: params.filename,
      data: buf,
    });
  }

  async cleanupExpired(nowMs = Date.now()): Promise<number> {
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          try {
            const left = await fsp.readdir(full);
            if (left.length === 0) {
              await fsp.rmdir(full);
            }
          } catch {
            // ignore
          }
        } else if (entry.isFile()) {
          try {
            const stat = await fsp.stat(full);
            if (nowMs - stat.mtimeMs > this.retentionMs) {
              await fsp.unlink(full);
              removed++;
            }
          } catch {
            // ignore
          }
        }
      }
    };

    await walk(this.inboxDir);
    return removed;
  }

  startCleanupSchedule(intervalMs = 60 * 60 * 1000): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired().catch((err) => {
        console.error("[MediaInbox] Cleanup error:", err);
      });
    }, intervalMs);
    this.cleanupTimer.unref();
  }

  stopCleanupSchedule(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}
