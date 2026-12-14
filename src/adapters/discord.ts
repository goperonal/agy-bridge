import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  GatewayIntentBits,
  Partials,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Message,
  type TextBasedChannel,
} from "discord.js";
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
import { chunkMarkdown } from "../render/chunker.js";

export interface DiscordAdapterHandle {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  sendProactive: (
    chatId: string,
    markdown: string,
    formatted?: boolean,
    attachments?: OutgoingAttachment[],
  ) => Promise<void>;
}

export interface DiscordRoutingInput {
  content: string;
  isDm: boolean;
  isThread: boolean;
  allowGuilds: boolean;
  botUserId: string | null;
  channelId: string;
  parentChannelId: string | null;
  categoryId: string | null;
  autoChannelIds: ReadonlySet<string>;
  autoCategoryIds: ReadonlySet<string>;
}

export interface DiscordRoutingResult {
  shouldRespond: boolean;
  text: string;
  isAutoRouted: boolean;
}

const DISCORD_MAX_LEN = 1950;
const DISCORD_MAX_BUTTON_ROWS = 5;
const DISCORD_MAX_BUTTONS_PER_ROW = 5;
const DISCORD_MAX_BUTTON_LABEL = 80;
const DISCORD_REPLY_SNIPPET_MAX = 500;

export function stripDiscordSelfMentions(
  content: string,
  botUserId: string | null,
): string {
  const trimmed = content.trim();
  if (!botUserId || !trimmed) return trimmed;
  const selfMentionGlobalRe = new RegExp(`<@!?${botUserId}>`, "g");
  return trimmed
    .replace(selfMentionGlobalRe, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .trim();
}

export function resolveDiscordChannelRouting(
  input: DiscordRoutingInput,
): DiscordRoutingResult {
  const trimmed = input.content.trim();
  if (input.isDm) {
    return {
      shouldRespond: true,
      text: stripDiscordSelfMentions(trimmed, input.botUserId),
      isAutoRouted: true,
    };
  }
  if (!input.allowGuilds) {
    return { shouldRespond: false, text: trimmed, isAutoRouted: false };
  }

  // Direct mention of this bot anywhere in the message wins (and strips all self-mentions).
  if (input.botUserId) {
    const selfMentionRe = new RegExp(`<@!?${input.botUserId}>`);
    if (selfMentionRe.test(trimmed)) {
      return {
        shouldRespond: true,
        text: stripDiscordSelfMentions(trimmed, input.botUserId),
        isAutoRouted: false,
      };
    }
  }

  // If the message explicitly starts by mentioning someone else, ignore it
  // so sibling bots in the same server never collide.
  if (/^<@!?\d+>/.test(trimmed)) {
    return { shouldRespond: false, text: trimmed, isAutoRouted: false };
  }

  const hasAutoRules =
    input.autoChannelIds.size > 0 || input.autoCategoryIds.size > 0;

  const isInAutoChannel =
    input.autoChannelIds.has(input.channelId) ||
    (input.parentChannelId !== null &&
      input.autoChannelIds.has(input.parentChannelId));

  const isInAutoCategory =
    input.categoryId !== null && input.autoCategoryIds.has(input.categoryId);

  if (isInAutoChannel || isInAutoCategory) {
    return { shouldRespond: true, text: trimmed, isAutoRouted: true };
  }

  // When auto-routing rules are configured (multi-bot server), non-owned channels
  // like #war-room require an explicit @mention so bots do not talk over each other.
  if (hasAutoRules) {
    return { shouldRespond: false, text: trimmed, isAutoRouted: false };
  }

  // Legacy single-bot server behavior: respond in threads or on "/" commands.
  if (input.isThread || trimmed.startsWith("/")) {
    return { shouldRespond: true, text: trimmed, isAutoRouted: false };
  }

  return { shouldRespond: false, text: trimmed, isAutoRouted: false };
}

export function formatDiscordChannelContext(
  channelName?: string | null,
  threadName?: string | null,
): string {
  const cleanChannel = channelName?.trim();
  const cleanThread = threadName?.trim();
  if (cleanChannel && cleanThread) {
    return `[Konteks Discord: #${cleanChannel} > Thread "${cleanThread}"]\n\n`;
  }
  if (cleanChannel) {
    return `[Konteks Discord: #${cleanChannel}]\n\n`;
  }
  if (cleanThread) {
    return `[Konteks Discord: Thread "${cleanThread}"]\n\n`;
  }
  return "";
}

export function formatDiscordReplyContext(
  authorName?: string | null,
  content?: string | null,
  attachmentNames: string[] = [],
): string {
  const cleanContent = (content ?? "").replace(/\s+/g, " ").trim();
  const cleanAttachments = attachmentNames.map((n) => n.trim()).filter(Boolean);
  if (!cleanContent && cleanAttachments.length === 0) return "";

  const author = authorName?.trim() || "user";
  const parts: string[] = [];
  if (cleanContent) {
    const snippet =
      cleanContent.length > DISCORD_REPLY_SNIPPET_MAX
        ? `${cleanContent.slice(0, DISCORD_REPLY_SNIPPET_MAX)}…`
        : cleanContent;
    parts.push(`"${snippet}"`);
  }
  if (cleanAttachments.length > 0) {
    parts.push(`[lampiran: ${cleanAttachments.join(", ")}]`);
  }
  return `[Membalas pesan dari ${author}: ${parts.join(" ")}]\n\n`;
}

export function buildDiscordSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName("help")
      .setDescription("Tampilkan daftar perintah dan info sesi aktif"),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Status proses, model, effort, workdir, dan antrean"),
    new SlashCommandBuilder()
      .setName("new")
      .setDescription("Mulai percakapan agy baru"),
    new SlashCommandBuilder()
      .setName("stop")
      .setDescription("Hentikan proses berjalan dan kosongkan antrean"),
    new SlashCommandBuilder()
      .setName("usage")
      .setDescription("Cek kuota akun agy CLI dan rincian token lokal"),
    new SlashCommandBuilder()
      .setName("tokens")
      .setDescription("Rincian pemakaian token lokal sesi aktif, harian, dan total"),
    new SlashCommandBuilder()
      .setName("model")
      .setDescription("Pilih atau ganti model sesi aktif")
      .addStringOption((opt) =>
        opt
          .setName("name")
          .setDescription("Slug model atau 'default' (kosongkan untuk tombol pilihan)")
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("account")
      .setDescription("Pilih atau ganti akun AGY aktif")
      .addStringOption((opt) =>
        opt
          .setName("name")
          .setDescription("Nama akun (kosongkan untuk tombol pilihan)")
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("effort")
      .setDescription("Ganti level reasoning sesi aktif")
      .addStringOption((opt) =>
        opt
          .setName("level")
          .setDescription("Level effort")
          .setRequired(false)
          .addChoices(
            { name: "low", value: "low" },
            { name: "medium", value: "medium" },
            { name: "high", value: "high" },
            { name: "xhigh", value: "xhigh" },
            { name: "max", value: "max" },
          ),
      ),
    new SlashCommandBuilder()
      .setName("raw")
      .setDescription("Kirim ulang respons terakhir sebagai file response.md"),
    new SlashCommandBuilder()
      .setName("cwd")
      .setDescription("Lihat atau ganti direktori kerja (workdir)")
      .addStringOption((opt) =>
        opt
          .setName("path")
          .setDescription("Path direktori kerja (kosongkan untuk melihat saat ini)")
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("cron")
      .setDescription("Kelola jadwal atau reminder otomatis proaktif")
      .addStringOption((opt) =>
        opt
          .setName("args")
          .setDescription("Argumen perintah /cron (mis. list, add, remove)")
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("swarm")
      .setDescription("Jalankan multi-agent swarm untuk tugas kompleks/paralel")
      .addStringOption((opt) =>
        opt
          .setName("goal")
          .setDescription("Tujuan atau brief tugas untuk swarm (pastikan sudah /cwd ke repo git)")
          .setRequired(true),
      ),
  ].map((cmd) => cmd.toJSON());
}

export function buildSlashCommandText(
  commandName: string,
  arg?: string | null,
): string {
  const cleanArg = arg?.trim();
  return cleanArg ? `/${commandName} ${cleanArg}` : `/${commandName}`;
}

export function buildDiscordComponents(
  rows?: CommandButton[][],
): ActionRowBuilder<ButtonBuilder>[] {
  if (!rows || rows.length === 0) return [];
  const actionRows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (const row of rows.slice(0, DISCORD_MAX_BUTTON_ROWS)) {
    if (row.length === 0) continue;
    const builder = new ActionRowBuilder<ButtonBuilder>();
    for (const btn of row.slice(0, DISCORD_MAX_BUTTONS_PER_ROW)) {
      const label = btn.text.slice(0, DISCORD_MAX_BUTTON_LABEL) || "Pilih";
      const isSelected = label.startsWith("✅");
      builder.addComponents(
        new ButtonBuilder()
          .setCustomId(btn.callbackData.slice(0, 100))
          .setLabel(label)
          .setStyle(isSelected ? ButtonStyle.Primary : ButtonStyle.Secondary),
      );
    }
    actionRows.push(builder);
  }
  return actionRows;
}

function isSendableChannel(
  ch: TextBasedChannel,
): ch is TextBasedChannel & {
  send: (opts: unknown) => Promise<Message>;
  sendTyping: () => Promise<void>;
} {
  return "send" in ch && typeof ch.send === "function";
}

async function sendDiscordAttachment(
  channel: TextBasedChannel & { send: (opts: unknown) => Promise<Message> },
  att: OutgoingAttachment,
): Promise<void> {
  const file = new AttachmentBuilder(att.buffer, { name: att.filename });
  await channel.send({
    content: att.caption || undefined,
    files: [file],
  });
}

function extractChannelHierarchy(channel: TextBasedChannel): {
  isThread: boolean;
  parentChannelId: string | null;
  categoryId: string | null;
  channelName: string | null;
  threadName: string | null;
} {
  if (channel.isThread()) {
    const parent = channel.parent;
    return {
      isThread: true,
      parentChannelId: channel.parentId ?? null,
      categoryId: parent && "parentId" in parent ? (parent.parentId ?? null) : null,
      channelName: parent && "name" in parent ? parent.name : null,
      threadName: channel.name ?? null,
    };
  }
  const parentId = "parentId" in channel ? (channel.parentId ?? null) : null;
  const name = "name" in channel && typeof channel.name === "string" ? channel.name : null;
  return {
    isThread: false,
    parentChannelId: null,
    categoryId: parentId,
    channelName: name,
    threadName: null,
  };
}

export function createDiscordAdapter(
  bridge: BridgeCore,
  inbox: MediaInbox,
): DiscordAdapterHandle | null {
  const token = bridge.config.discordBotToken;
  if (!token) return null;

  const allowedUsers = bridge.config.discordAllowedUserIds;
  const allowGuilds = bridge.config.discordAllowGuilds;
  const autoCategoryIds = bridge.config.discordAutoCategoryIds;
  const autoChannelIds = bridge.config.discordAutoChannelIds;
  const injectChannelContext = bridge.config.discordInjectChannelContext;

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  client.on("clientReady", async () => {
    console.log(
      `[Discord] Logged in as ${client.user?.tag} (allowed_users=${[...allowedUsers].join(",")}, auto_categories=${[...autoCategoryIds].join(",") || "none"}, auto_channels=${[...autoChannelIds].join(",") || "none"})`,
    );
    try {
      const commands = buildDiscordSlashCommands();
      await client.application?.commands.set(commands);
      console.log(`[Discord] Registered ${commands.length} native slash commands.`);
    } catch (err) {
      console.error("[Discord] Failed to register slash commands:", err);
    }
  });

  async function runPromptInChannel(params: {
    channel: TextBasedChannel & {
      send: (opts: unknown) => Promise<Message>;
      sendTyping: () => Promise<void>;
    };
    chatId: string;
    userId: string;
    prompt: string;
  }): Promise<void> {
    const { channel, chatId, userId, prompt } = params;
    let statusMsg: Message | null = null;
    let lastPreview = "";
    let typingStopped = false;

    const typingLoop = async (): Promise<void> => {
      while (!typingStopped) {
        try {
          await channel.sendTyping();
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 7000));
      }
    };

    const { position, promise } = bridge.enqueuePrompt({
      platform: "discord",
      chatId,
      userId,
      prompt,
      onProgress: (progressText) => {
        if (!statusMsg || progressText === lastPreview) return;
        lastPreview = progressText;
        void statusMsg.edit(progressText.slice(0, DISCORD_MAX_LEN)).catch(() => {});
      },
    });

    const initialNotice =
      position > 1 ? `📥 Pesan masuk antrean (#${position})...` : "⏳ Memproses...";
    try {
      statusMsg = await channel.send(initialNotice);
    } catch {
      statusMsg = null;
    }

    void typingLoop();

    try {
      const outcome = await promise;
      typingStopped = true;

      if (statusMsg) {
        await statusMsg.delete().catch(() => {});
      }

      const chunks = chunkMarkdown(outcome.replyMarkdown, DISCORD_MAX_LEN);
      for (const chunk of chunks) {
        await channel.send(chunk);
      }

      if (
        outcome.status === "SUCCESS" &&
        shouldAttachFullMarkdown(chunks.length, bridge.config.autoMdAttachmentChunks)
      ) {
        await sendDiscordAttachment(
          channel,
          buildMarkdownAttachment(
            outcome.replyMarkdown,
            "response.md",
            "📄 Jawaban panjang — dilampirkan utuh sebagai Markdown",
          ),
        );
      }

      for (const att of outcome.createdAttachments) {
        await sendDiscordAttachment(channel, att);
      }
    } catch (err) {
      typingStopped = true;
      const errMsg = `❌ Internal error: ${err instanceof Error ? err.message : String(err)}`;
      if (statusMsg) {
        await statusMsg.edit(errMsg).catch(async () => {
          await channel.send(errMsg);
        });
      } else {
        await channel.send(errMsg);
      }
    }
  }

  async function handleSlashInteraction(
    interaction: ChatInputCommandInteraction,
  ): Promise<void> {
    if (!allowedUsers.has(interaction.user.id)) {
      await interaction
        .reply({ content: "⛔ Tidak diizinkan.", ephemeral: true })
        .catch(() => {});
      return;
    }

    if (interaction.commandName === "swarm") {
      const goal = interaction.options.getString("goal", true).trim();
      const ch = interaction.channel;
      if (!ch || !isSendableChannel(ch)) {
        await interaction
          .reply({ content: "❌ Channel ini tidak mendukung pesan teks.", ephemeral: true })
          .catch(() => {});
        return;
      }
      // Reply immediately so long-running swarms (>15 min) never hit Discord's webhook token expiry.
      await interaction
        .reply({ content: `🐝 **Swarm dimulai:** ${goal.slice(0, 1800)}` })
        .catch(() => {});

      const isDm = !interaction.guildId;
      const hierarchy = extractChannelHierarchy(ch);
      const contextPrefix =
        !isDm && injectChannelContext
          ? formatDiscordChannelContext(hierarchy.channelName, hierarchy.threadName)
          : "";
      await runPromptInChannel({
        channel: ch,
        chatId: interaction.channelId,
        userId: interaction.user.id,
        prompt: `${contextPrefix}/swarm ${goal}`,
      });
      return;
    }

    const argOption =
      interaction.options.getString("name") ??
      interaction.options.getString("level") ??
      interaction.options.getString("path") ??
      interaction.options.getString("args");
    const commandText = buildSlashCommandText(interaction.commandName, argOption);

    await interaction.deferReply().catch(() => {});

    try {
      const cmdRes = await bridge.handleCommand({
        platform: "discord",
        chatId: interaction.channelId,
        userId: interaction.user.id,
        text: commandText,
      });

      const components = buildDiscordComponents(cmdRes.buttons);
      const replyMd = cmdRes.replyMarkdown || (cmdRes.attachment ? "" : "✅ Selesai.");
      const chunks = replyMd ? chunkMarkdown(replyMd, DISCORD_MAX_LEN) : [];
      const attachmentFile = cmdRes.attachment
        ? new AttachmentBuilder(cmdRes.attachment.buffer, {
            name: cmdRes.attachment.filename,
          })
        : null;

      if (chunks.length === 0 && attachmentFile) {
        await interaction.editReply({
          content: cmdRes.attachment?.caption || undefined,
          files: [attachmentFile],
          ...(components.length > 0 ? { components } : {}),
        });
        return;
      }

      const firstChunk = chunks[0] || "✅ Selesai.";
      const isSingleChunk = chunks.length <= 1;
      await interaction.editReply({
        content: firstChunk,
        ...(isSingleChunk && components.length > 0 ? { components } : {}),
        ...(isSingleChunk && attachmentFile ? { files: [attachmentFile] } : {}),
      });

      for (let i = 1; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        await interaction.followUp({
          content: chunks[i],
          ...(isLast && components.length > 0 ? { components } : {}),
          ...(isLast && attachmentFile ? { files: [attachmentFile] } : {}),
        });
      }
    } catch (err) {
      const errMsg = `❌ Gagal memproses perintah: ${err instanceof Error ? err.message : String(err)}`;
      await interaction
        .editReply({ content: errMsg.slice(0, DISCORD_MAX_LEN), components: [] })
        .catch(() => {});
    }
  }

  client.on("interactionCreate", async (interaction) => {
    if (interaction.isChatInputCommand()) {
      await handleSlashInteraction(interaction);
      return;
    }
    if (!interaction.isButton()) return;
    if (!allowedUsers.has(interaction.user.id)) {
      await interaction
        .reply({ content: "⛔ Tidak diizinkan.", ephemeral: true })
        .catch(() => {});
      return;
    }

    const data = interaction.customId;
    const chatId = interaction.channelId;
    const userId = interaction.user.id;

    let commandText: string | null = null;
    if (data.startsWith("model:")) {
      const slug = data.slice("model:".length).trim();
      commandText = `/model ${slug}`;
    } else if (data.startsWith("account:")) {
      const accountName = data.slice("account:".length).trim();
      commandText = `/account ${accountName}`;
    } else if (data.startsWith("effort:")) {
      const level = data.slice("effort:".length).trim();
      commandText = `/effort ${level}`;
    }

    if (!commandText) {
      await interaction.deferUpdate().catch(() => {});
      return;
    }

    // Defer immediately so slow operations (e.g. /account stopping agy processes)
    // never hit Discord's 3-second interaction deadline.
    await interaction.deferUpdate().catch(() => {});

    try {
      const cmdRes = await bridge.handleCommand({
        platform: "discord",
        chatId,
        userId,
        text: commandText,
      });
      const replyMd = cmdRes.replyMarkdown || "✅ Selesai.";
      const chunks = chunkMarkdown(replyMd, DISCORD_MAX_LEN);
      await interaction
        .editReply({
          content: chunks[0] || "✅ Selesai.",
          components: [],
        })
        .catch(() => {});
      if (chunks.length > 1 && interaction.channel && isSendableChannel(interaction.channel)) {
        for (const extra of chunks.slice(1)) {
          await interaction.channel.send(extra).catch(() => {});
        }
      }
    } catch (err) {
      const errMsg = `❌ Gagal memproses tombol: ${err instanceof Error ? err.message : String(err)}`;
      await interaction
        .editReply({ content: errMsg.slice(0, DISCORD_MAX_LEN), components: [] })
        .catch(() => {});
    }
  });

  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;
    if (!allowedUsers.has(message.author.id)) return;
    if (!isSendableChannel(message.channel)) return;

    const isDm = !message.guildId;
    const hierarchy = extractChannelHierarchy(message.channel);

    const routing = resolveDiscordChannelRouting({
      content: message.content,
      isDm,
      isThread: hierarchy.isThread,
      allowGuilds,
      botUserId: client.user?.id ?? null,
      channelId: message.channelId,
      parentChannelId: hierarchy.parentChannelId,
      categoryId: hierarchy.categoryId,
      autoChannelIds,
      autoCategoryIds,
    });

    if (!routing.shouldRespond) return;

    const channel = message.channel;
    const chatId = message.channelId;
    const userId = message.author.id;
    const rawText = routing.text;

    const savedAttachments: SavedAttachment[] = [];
    if (message.attachments.size > 0) {
      try {
        for (const att of message.attachments.values()) {
          const filename = att.name || "attachment.bin";
          const saved = await inbox.downloadFromUrl({
            platform: "discord",
            chatId,
            url: att.url,
            filename,
            expectedSizeBytes: att.size,
          });
          savedAttachments.push(saved);
        }
      } catch (err) {
        const msg =
          err instanceof MediaValidationError
            ? `⚠️ ${err.message}`
            : `❌ Gagal mengunduh lampiran: ${err instanceof Error ? err.message : String(err)}`;
        await channel.send(msg);
        return;
      }
    }

    if (!rawText && savedAttachments.length === 0) return;

    if (savedAttachments.length === 0 && rawText.startsWith("/")) {
      if (rawText.toLowerCase().startsWith("/usage")) {
        void channel.sendTyping().catch(() => {});
      }
      const cmdRes = await bridge.handleCommand({
        platform: "discord",
        chatId,
        userId,
        text: rawText,
      });
      if (cmdRes.handled) {
        const components = buildDiscordComponents(cmdRes.buttons);
        if (cmdRes.replyMarkdown) {
          const chunks = chunkMarkdown(cmdRes.replyMarkdown, DISCORD_MAX_LEN);
          for (let i = 0; i < chunks.length; i += 1) {
            const isLast = i === chunks.length - 1;
            await channel.send({
              content: chunks[i],
              ...(isLast && components.length > 0 ? { components } : {}),
            });
          }
        }
        if (cmdRes.attachment) {
          await sendDiscordAttachment(channel, cmdRes.attachment);
        }
        return;
      }
    }

    const contextPrefix =
      !isDm && injectChannelContext
        ? formatDiscordChannelContext(hierarchy.channelName, hierarchy.threadName)
        : "";
    let replyPrefix = "";
    if (message.reference?.messageId) {
      const refMsg = await message.fetchReference().catch(() => null);
      if (refMsg) {
        const refAuthor =
          refMsg.member?.displayName ||
          refMsg.author?.displayName ||
          refMsg.author?.username ||
          "user";
        const refAttNames = [...refMsg.attachments.values()]
          .map((a) => a.name || "attachment")
          .filter(Boolean);
        replyPrefix = formatDiscordReplyContext(
          refAuthor,
          refMsg.content,
          refAttNames,
        );
      }
    }
    const prompt = `${contextPrefix}${replyPrefix}${buildAttachmentPrompt(savedAttachments, rawText)}`;
    await runPromptInChannel({ channel, chatId, userId, prompt });
  });

  client.on("error", (err) => {
    console.error("[Discord] Client error:", err);
  });

  return {
    start: async () => {
      await client.login(token);
    },
    stop: async () => {
      await client.destroy();
    },
    sendProactive: async (
      chatId: string,
      markdown: string,
      _formatted = true,
      attachments: OutgoingAttachment[] = [],
    ) => {
      const ch = await client.channels.fetch(chatId);
      if (!ch || !ch.isTextBased() || !isSendableChannel(ch)) return;
      for (const chunk of chunkMarkdown(markdown, DISCORD_MAX_LEN)) {
        await ch.send(chunk);
      }
      for (const att of attachments) {
        await sendDiscordAttachment(ch, att);
      }
    },
  };
}
