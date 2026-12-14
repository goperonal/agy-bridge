import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDiscordComponents,
  buildDiscordSlashCommands,
  buildSlashCommandText,
  formatDiscordChannelContext,
  formatDiscordReplyContext,
  resolveDiscordChannelRouting,
  stripDiscordSelfMentions,
} from "../src/adapters/discord.js";

const BOT_ID = "111111111111111111";
const OTHER_BOT_ID = "222222222222222222";
const BOT_CAT_ID = "900000000000000001";
const WAR_ROOM_CAT_ID = "900000000000000099";

test("auto-routes channels and threads inside configured category without @mention", () => {
  const autoCats = new Set([BOT_CAT_ID]);
  const empty = new Set<string>();

  const chRes = resolveDiscordChannelRouting({
    content: "Bantu review Bab 1 tesis saya",
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-metodologi",
    parentChannelId: null,
    categoryId: BOT_CAT_ID,
    autoChannelIds: empty,
    autoCategoryIds: autoCats,
  });
  assert.equal(chRes.shouldRespond, true);
  assert.equal(chRes.isAutoRouted, true);
  assert.equal(chRes.text, "Bantu review Bab 1 tesis saya");

  const threadRes = resolveDiscordChannelRouting({
    content: "Revisi hipotesis di paragraf 2",
    isDm: false,
    isThread: true,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "thread-tugas-1",
    parentChannelId: "ch-metodologi",
    categoryId: BOT_CAT_ID,
    autoChannelIds: empty,
    autoCategoryIds: autoCats,
  });
  assert.equal(threadRes.shouldRespond, true);
  assert.equal(threadRes.isAutoRouted, true);
});

test("ignores messages in shared #war-room unless explicitly @mentioned when auto-rules exist", () => {
  const autoCats = new Set([BOT_CAT_ID]);
  const empty = new Set<string>();

  const plainRes = resolveDiscordChannelRouting({
    content: "Halo semua",
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-war-room",
    parentChannelId: null,
    categoryId: WAR_ROOM_CAT_ID,
    autoChannelIds: empty,
    autoCategoryIds: autoCats,
  });
  assert.equal(plainRes.shouldRespond, false);

  const slashRes = resolveDiscordChannelRouting({
    content: "/status",
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-war-room",
    parentChannelId: null,
    categoryId: WAR_ROOM_CAT_ID,
    autoChannelIds: empty,
    autoCategoryIds: autoCats,
  });
  assert.equal(slashRes.shouldRespond, false);

  const mentionRes = resolveDiscordChannelRouting({
    content: `<@${BOT_ID}> /status`,
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-war-room",
    parentChannelId: null,
    categoryId: WAR_ROOM_CAT_ID,
    autoChannelIds: empty,
    autoCategoryIds: autoCats,
  });
  assert.equal(mentionRes.shouldRespond, true);
  assert.equal(mentionRes.text, "/status");
});

test("does not hijack messages mentioning another bot even inside auto-category", () => {
  const res = resolveDiscordChannelRouting({
    content: `<@${OTHER_BOT_ID}> cek cashflow hari ini`,
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-metodologi",
    parentChannelId: null,
    categoryId: BOT_CAT_ID,
    autoChannelIds: new Set(),
    autoCategoryIds: new Set([BOT_CAT_ID]),
  });
  assert.equal(res.shouldRespond, false);
});

test("formats Discord channel and thread context prefixes cleanly", () => {
  assert.equal(
    formatDiscordChannelContext("mk-metodologi-riset", null),
    "[Konteks Discord: #mk-metodologi-riset]\n\n",
  );
  assert.equal(
    formatDiscordChannelContext("mk-metodologi-riset", "Tugas 2 - Review Paper"),
    '[Konteks Discord: #mk-metodologi-riset > Thread "Tugas 2 - Review Paper"]\n\n',
  );
  assert.equal(formatDiscordChannelContext(null, null), "");
});

test("builds Discord button ActionRows from CommandButton matrix", () => {
  const rows = buildDiscordComponents([
    [
      { text: "✅ akun2 (work)", callbackData: "account:akun2" },
      { text: "akun3 (backup)", callbackData: "account:akun3" },
    ],
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].components.length, 2);
});

test("strips bot self-mentions at start, middle, end, and multiline", () => {
  assert.equal(stripDiscordSelfMentions(`hai <@${BOT_ID}>`, BOT_ID), "hai");
  assert.equal(
    stripDiscordSelfMentions(`tolong <@!${BOT_ID}> cek server ini`, BOT_ID),
    "tolong cek server ini",
  );
  assert.equal(
    stripDiscordSelfMentions(`baris 1\n<@${BOT_ID}> baris 2`, BOT_ID),
    "baris 1\nbaris 2",
  );

  const midMentionWarRoom = resolveDiscordChannelRouting({
    content: `halo <@${BOT_ID}> tolong cek PM2`,
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-war-room",
    parentChannelId: null,
    categoryId: WAR_ROOM_CAT_ID,
    autoChannelIds: new Set(),
    autoCategoryIds: new Set([BOT_CAT_ID]),
  });
  assert.equal(midMentionWarRoom.shouldRespond, true);
  assert.equal(midMentionWarRoom.text, "halo tolong cek PM2");

  const endMentionAuto = resolveDiscordChannelRouting({
    content: `hai <@${BOT_ID}>`,
    isDm: false,
    isThread: false,
    allowGuilds: true,
    botUserId: BOT_ID,
    channelId: "ch-infra",
    parentChannelId: null,
    categoryId: BOT_CAT_ID,
    autoChannelIds: new Set(),
    autoCategoryIds: new Set([BOT_CAT_ID]),
  });
  assert.equal(endMentionAuto.shouldRespond, true);
  assert.equal(endMentionAuto.text, "hai");
});

test("formats Discord reply context cleanly with truncation and attachments", () => {
  assert.equal(
    formatDiscordReplyContext("Alice", "Cek nginx config hari ini"),
    '[Membalas pesan dari Alice: "Cek nginx config hari ini"]\n\n',
  );
  assert.equal(
    formatDiscordReplyContext("Alice", "", ["error.log"]),
    "[Membalas pesan dari Alice: [lampiran: error.log]]\n\n",
  );
  assert.equal(formatDiscordReplyContext("Alice", "   ", []), "");

  const longText = "a".repeat(600);
  const formatted = formatDiscordReplyContext("Alice", longText);
  assert.ok(formatted.includes("…"));
  assert.ok(formatted.length < 560);
});

test("builds native Discord slash commands and command text", () => {
  const commands = buildDiscordSlashCommands();
  const names = commands.map((c) => c.name);
  assert.ok(names.includes("help"));
  assert.ok(names.includes("status"));
  assert.ok(names.includes("model"));
  assert.ok(names.includes("account"));
  assert.ok(names.includes("effort"));
  assert.ok(names.includes("usage"));
  assert.ok(names.includes("new"));
  assert.ok(names.includes("stop"));
  assert.ok(names.includes("swarm"));

  const swarmCmd = commands.find((c) => c.name === "swarm");
  assert.equal(swarmCmd?.options?.[0]?.name, "goal");
  assert.equal(swarmCmd?.options?.[0]?.required, true);

  assert.equal(buildSlashCommandText("status", null), "/status");
  assert.equal(buildSlashCommandText("effort", "high"), "/effort high");
  assert.equal(buildSlashCommandText("model", "  "), "/model");
});
