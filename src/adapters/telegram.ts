import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { BridgeCore, CommandButton } from "../core/bridge.js";
import {
  buildAttachmentPrompt,
  MediaInbox,
  MediaValidationError,
  type SavedAttachment,
} from "../media/inbox.js";
import {
  buildMarkdownAttachment,
  shouldAttachFullMarkdown,
  type OutgoingAttachment,
} from "../render/attachments.js";
import { chunkAndRenderTelegramHtml, chunkMarkdown } from "../render/chunker.js";

export interface TelegramAdapterHandle {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  sendProactive: (
    chatId: string,
    markdown: string,
    formatted?: boolean,
    attachments?: OutgoingAttachment[],
  ) => Promise<void>;
}

function buildInlineKeyboard(rows?: CommandButton[][]): InlineKeyboard | undefined {
  if (!rows || rows.length === 0) return undefined;
  const kb = new InlineKeyboard();
  for (let i = 0; i < rows.length; i += 1) {
    if (i > 0) kb.row();
    for (const btn of rows[i]) {
      kb.text(btn.text, btn.callbackData);
    }
  }
  return kb;
}

async function sendHtmlChunks(
  bot: Bot,
  chatId: number,
  markdown: string,
  formatted: boolean,
  buttons?: CommandButton[][],
): Promise<number> {
  const replyMarkup = buildInlineKeyboard(buttons);

  if (!formatted) {
    const plainChunks = chunkMarkdown(markdown, 4000);
    for (let i = 0; i < plainChunks.length; i += 1) {
      const chunk = plainChunks[i];
      const isLast = i === plainChunks.length - 1;
      await bot.api.sendMessage(chatId, chunk.slice(0, 4096), {
        link_preview_options: { is_disabled: true },
        ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    }
    return plainChunks.length;
  }

  const rendered = chunkAndRenderTelegramHtml(markdown, 4096);
  for (let i = 0; i < rendered.length; i += 1) {
    const piece = rendered[i];
    const isLast = i === rendered.length - 1;
    const extra = isLast && replyMarkup ? { reply_markup: replyMarkup } : {};
    try {
      await bot.api.sendMessage(chatId, piece.html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...extra,
      });
    } catch {
      await bot.api.sendMessage(chatId, piece.markdown.slice(0, 4096), {
        link_preview_options: { is_disabled: true },
        ...extra,
      });
    }
  }
  return rendered.length;
}

async function sendAttachment(
  bot: Bot,
  chatId: number,
  attachment: OutgoingAttachment,
): Promise<void> {
  await bot.api.sendDocument(
    chatId,
    new InputFile(attachment.buffer, attachment.filename),
    attachment.caption ? { caption: attachment.caption.slice(0, 1024) } : undefined,
  );
}

export function createTelegramAdapter(
  bridge: BridgeCore,
  inbox: MediaInbox,
): TelegramAdapterHandle | null {
  const token = bridge.config.telegramBotToken;
  if (!token) return null;

  const bot = new Bot(token);
  const allowedUsers = bridge.config.telegramAllowedUserIds;
  const allowGroups = bridge.config.telegramAllowGroups;

  const isAuthorized = (ctx: Context): boolean => {
    const userId = ctx.from?.id;
    const chatType = ctx.chat?.type;
    if (!userId || !ctx.chat) return false;
    if (!allowedUsers.has(String(userId))) {
      return false;
    }
    if (!allowGroups && chatType !== "private") {
      return false;
    }
    return true;
  };

  bot.on("message", async (ctx) => {
    if (!isAuthorized(ctx)) return;

    const chatIdNum = ctx.chat.id;
    const chatId = String(chatIdNum);
    const userId = String(ctx.from!.id);
    const msg = ctx.message;

    const text = (msg.text || msg.caption || "").trim();
    const attachments: SavedAttachment[] = [];

    try {
      if (msg.photo && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        const file = await ctx.api.getFile(largest.file_id);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
          const ext = file.file_path.includes(".")
            ? file.file_path.slice(file.file_path.lastIndexOf("."))
            : ".jpg";
          const saved = await inbox.downloadFromUrl({
            platform: "telegram",
            chatId,
            url,
            filename: `photo${ext}`,
            expectedSizeBytes: largest.file_size,
          });
          attachments.push(saved);
        }
      } else if (msg.document) {
        const doc = msg.document;
        const filename = doc.file_name || "document.bin";
        inbox.validateAttachment(filename, doc.file_size);
        const file = await ctx.api.getFile(doc.file_id);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
          const saved = await inbox.downloadFromUrl({
            platform: "telegram",
            chatId,
            url,
            filename,
            expectedSizeBytes: doc.file_size,
          });
          attachments.push(saved);
        }
      } else if (msg.voice) {
        const voice = msg.voice;
        const file = await ctx.api.getFile(voice.file_id);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
          const ext = file.file_path.includes(".")
            ? file.file_path.slice(file.file_path.lastIndexOf("."))
            : ".ogg";
          const saved = await inbox.downloadFromUrl({
            platform: "telegram",
            chatId,
            url,
            filename: `voice${ext}`,
            expectedSizeBytes: voice.file_size,
          });
          attachments.push(saved);
        }
      } else if (msg.audio) {
        const audio = msg.audio;
        const file = await ctx.api.getFile(audio.file_id);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
          const fallbackExt = file.file_path.includes(".")
            ? file.file_path.slice(file.file_path.lastIndexOf("."))
            : ".mp3";
          const filename = audio.file_name || `audio${fallbackExt}`;
          inbox.validateAttachment(filename, audio.file_size);
          const saved = await inbox.downloadFromUrl({
            platform: "telegram",
            chatId,
            url,
            filename,
            expectedSizeBytes: audio.file_size,
          });
          attachments.push(saved);
        }
      }
    } catch (err) {
      const message =
        err instanceof MediaValidationError
          ? `⚠️ ${err.message}`
          : `❌ Gagal mengunduh lampiran: ${err instanceof Error ? err.message : String(err)}`;
      await bot.api.sendMessage(chatIdNum, message);
      return;
    }

    if (!text && attachments.length === 0) {
      return;
    }

    // Commands (only when no attachment)
    if (attachments.length === 0 && text.startsWith("/")) {
      const lowerText = text.toLowerCase();
      if (lowerText.startsWith("/usage") || lowerText.startsWith("/model")) {
        void bot.api.sendChatAction(chatIdNum, "typing").catch(() => {});
      }
      const cmdRes = await bridge.handleCommand({
        platform: "telegram",
        chatId,
        userId,
        text,
      });
      if (cmdRes.handled) {
        if (cmdRes.replyMarkdown) {
          await sendHtmlChunks(bot, chatIdNum, cmdRes.replyMarkdown, true, cmdRes.buttons);
        }
        if (cmdRes.attachment) {
          await sendAttachment(bot, chatIdNum, cmdRes.attachment);
        }
        return;
      }
    }

    const prompt = buildAttachmentPrompt(attachments, text);

    let statusMsgId: number | null = null;
    let lastPreviewText = "";
    let typingStopped = false;

    const typingLoop = async (): Promise<void> => {
      while (!typingStopped) {
        try {
          await bot.api.sendChatAction(chatIdNum, "typing");
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 4000));
      }
    };

    const { position, promise } = bridge.enqueuePrompt({
      platform: "telegram",
      chatId,
      userId,
      prompt,
      onProgress: (progressText) => {
        if (!statusMsgId || progressText === lastPreviewText) return;
        lastPreviewText = progressText;
        void bot.api
          .editMessageText(chatIdNum, statusMsgId, progressText.slice(0, 4000), {
            link_preview_options: { is_disabled: true },
          })
          .catch(() => {});
      },
    });

    const initialNotice =
      position > 1 ? `📥 Pesan masuk antrean (#${position})...` : "⏳ Memproses...";
    try {
      const sent = await bot.api.sendMessage(chatIdNum, initialNotice);
      statusMsgId = sent.message_id;
    } catch {
      statusMsgId = null;
    }

    void typingLoop();

    try {
      const outcome = await promise;
      typingStopped = true;

      if (statusMsgId) {
        await bot.api.deleteMessage(chatIdNum, statusMsgId).catch(() => {});
      }

      const chunkCount = await sendHtmlChunks(
        bot,
        chatIdNum,
        outcome.replyMarkdown,
        outcome.formatted,
      );

      if (
        outcome.status === "SUCCESS" &&
        shouldAttachFullMarkdown(chunkCount, bridge.config.autoMdAttachmentChunks)
      ) {
        await sendAttachment(
          bot,
          chatIdNum,
          buildMarkdownAttachment(
            outcome.replyMarkdown,
            "response.md",
            "📄 Jawaban panjang — dilampirkan utuh sebagai Markdown",
          ),
        );
      }

      for (const att of outcome.createdAttachments) {
        await sendAttachment(bot, chatIdNum, att);
      }
    } catch (err) {
      typingStopped = true;
      const errMsg = `❌ Internal error: ${err instanceof Error ? err.message : String(err)}`;
      if (statusMsgId) {
        await bot.api.editMessageText(chatIdNum, statusMsgId, errMsg).catch(async () => {
          await bot.api.sendMessage(chatIdNum, errMsg);
        });
      } else {
        await bot.api.sendMessage(chatIdNum, errMsg);
      }
    }
  });

  bot.on("callback_query:data", async (ctx) => {
    if (!isAuthorized(ctx)) {
      await ctx.answerCallbackQuery({ text: "Tidak diizinkan." }).catch(() => {});
      return;
    }

    const data = ctx.callbackQuery.data;
    const chatIdNum = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
    const userId = String(ctx.from.id);
    if (!chatIdNum) {
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }

    if (data.startsWith("model:")) {
      const slug = data.slice("model:".length).trim();
      const cmdRes = await bridge.handleCommand({
        platform: "telegram",
        chatId: String(chatIdNum),
        userId,
        text: `/model ${slug}`,
      });

      const replyMd = cmdRes.replyMarkdown || `✅ Model diubah ke: \`${slug}\``;
      await ctx
        .answerCallbackQuery({
          text: slug === "default" ? "Model: default" : `Model: ${slug}`,
        })
        .catch(() => {});

      const rendered = chunkAndRenderTelegramHtml(replyMd, 4096);
      const first = rendered[0];
      if (first) {
        try {
          await ctx.editMessageText(first.html, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
        } catch {
          await sendHtmlChunks(bot, chatIdNum, replyMd, true).catch(() => {});
        }
      }
      return;
    }

    if (data.startsWith("account:")) {
      const accountName = data.slice("account:".length).trim();
      const cmdRes = await bridge.handleCommand({
        platform: "telegram",
        chatId: String(chatIdNum),
        userId,
        text: `/account ${accountName}`,
      });

      const replyMd = cmdRes.replyMarkdown || `✅ Akun diubah ke: \`${accountName}\``;
      await ctx
        .answerCallbackQuery({
          text: `Akun: ${accountName}`,
        })
        .catch(() => {});

      const rendered = chunkAndRenderTelegramHtml(replyMd, 4096);
      const first = rendered[0];
      if (first) {
        try {
          await ctx.editMessageText(first.html, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
        } catch {
          await sendHtmlChunks(bot, chatIdNum, replyMd, true).catch(() => {});
        }
      }
      return;
    }

    await ctx.answerCallbackQuery().catch(() => {});
  });

  bot.catch((err) => {
    console.error("[Telegram] Bot error:", err.error);
  });

  return {
    start: async () => {
      await bot.api.deleteWebhook({ drop_pending_updates: false });
      await bot.api
        .setMyCommands([
          { command: "usage", description: "Kuota akun agy CLI + token lokal" },
          { command: "tokens", description: "Rincian token lokal cepat" },
          { command: "status", description: "Status proses, model, effort, workdir" },
          { command: "model", description: "Lihat atau ganti model sesi aktif" },
          { command: "account", description: "Lihat atau ganti akun AGY aktif" },
          { command: "effort", description: "Lihat atau ganti level reasoning" },
          { command: "cwd", description: "Lihat atau ganti direktori kerja" },
          { command: "cron", description: "Kelola jadwal & reminder otomatis" },
          { command: "raw", description: "Kirim ulang jawaban terakhir (.md)" },
          { command: "stop", description: "Hentikan proses & kosongkan antrean" },
          { command: "new", description: "Mulai percakapan agy baru" },
          { command: "help", description: "Daftar perintah & bantuan" },
        ])
        .catch((err) => {
          console.warn("[Telegram] Failed to setMyCommands:", err);
        });
      const me = await bot.api.getMe();
      console.log(
        `[Telegram] Starting grammY polling as @${me.username} (id=${me.id}, allowed_users=${[...allowedUsers].join(",")})`,
      );
      void bot.start();
    },
    stop: async () => {
      await bot.stop();
    },
    sendProactive: async (
      chatId: string,
      markdown: string,
      formatted = true,
      attachments: OutgoingAttachment[] = [],
    ) => {
      const chatIdNum = Number(chatId);
      if (!Number.isFinite(chatIdNum)) return;
      await sendHtmlChunks(bot, chatIdNum, markdown, formatted);
      for (const att of attachments) {
        await sendAttachment(bot, chatIdNum, att);
      }
    },
  };
}
