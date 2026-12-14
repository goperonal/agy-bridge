import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AgyProcessManager } from "../src/agy/process-manager.js";
import { findModelSuggestions, parseAgyModelsOutput } from "../src/agy/models.js";
import { formatAgyQuotaMarkdown } from "../src/agy/quota.js";
import { loadConfig } from "../src/config.js";
import { BridgeCore } from "../src/core/bridge.js";
import {
  BridgeScheduler,
  extractScriptCommand,
  isSilentOutput,
  parseScheduleExpression,
} from "../src/core/scheduler.js";
import {
  buildAttachmentPrompt,
  MediaInbox,
  MediaValidationError,
} from "../src/media/inbox.js";
import { SessionStore } from "../src/session/store.js";

describe("SessionStore (SQLite) & usage delta accounting", () => {
  it("persists conversation_id and computes accurate deltas without double-counting", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-test-"));
    try {
      const store = new SessionStore({
        dbPath: path.join(tmpDir, "test.sqlite"),
        defaultWorkdir: "/",
        defaultEffort: "medium",
        defaultModel: null,
      });

      // Turn 1 in conv-1 (cumulative from agy)
      store.recordTurnResult({
        platform: "telegram",
        chatId: "1001",
        userId: "u1",
        conversationId: "conv-1",
        response: "Jawaban pertama",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          thinking_tokens: 50,
          cache_read_tokens: 400,
          total_tokens: 1200,
        },
        numTurns: 1,
        durationSeconds: 3.5,
        dayKey: "2026-11-22",
      });

      // Turn 2 in conv-1 (cumulative from agy: +500 in, +100 out, +25 think, +300 cache, +600 total)
      store.recordTurnResult({
        platform: "telegram",
        chatId: "1001",
        userId: "u1",
        conversationId: "conv-1",
        response: "Jawaban kedua",
        usage: {
          input_tokens: 1500,
          output_tokens: 300,
          thinking_tokens: 75,
          cache_read_tokens: 700,
          total_tokens: 1800,
        },
        numTurns: 2,
        durationSeconds: 6.0,
        dayKey: "2026-11-22",
      });

      // Turn 3 in new conversation conv-2
      store.recordTurnResult({
        platform: "telegram",
        chatId: "1001",
        userId: "u1",
        conversationId: "conv-2",
        response: "Jawaban baru",
        usage: {
          input_tokens: 400,
          output_tokens: 100,
          thinking_tokens: 10,
          cache_read_tokens: 0,
          total_tokens: 500,
        },
        numTurns: 1,
        durationSeconds: 2.0,
        dayKey: "2026-11-22",
      });

      const summary = store.getUsageSummary("telegram", "1001", "u1", "2026-11-22");
      assert.equal(summary.session.conversationId, "conv-2");
      assert.equal(summary.session.usage?.total_tokens, 500);
      assert.equal(summary.todayChat.input_tokens, 1900);
      assert.equal(summary.todayChat.output_tokens, 400);
      assert.equal(summary.todayChat.thinking_tokens, 85);
      assert.equal(summary.todayChat.cache_read_tokens, 700);
      assert.equal(summary.todayChat.total_tokens, 2300);
      assert.equal(summary.todayChat.turns, 3);
      assert.equal(summary.todayChat.duration_seconds, 8.0);

      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("MediaInbox", () => {
  it("validates extensions and size limits, saves files, builds prompt, and cleans up expired files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-inbox-test-"));
    try {
      const inbox = new MediaInbox({
        inboxDir: tmpDir,
        maxBytes: 1024,
        retentionHours: 24,
      });

      assert.throws(() => inbox.validateAttachment("malware.exe", 10), MediaValidationError);
      assert.throws(() => inbox.validateAttachment("big.png", 2048), MediaValidationError);

      const saved = await inbox.saveFromBuffer({
        platform: "telegram",
        chatId: "42",
        filename: "screenshot.png",
        data: Buffer.from("fake-png-bytes"),
      });

      assert.ok(fs.existsSync(saved.absPath));
      assert.match(saved.absPath, /tg_42/);

      const prompt = buildAttachmentPrompt([saved], "Tolong baca error di gambar ini");
      assert.match(prompt, /\[Lampiran tersimpan di: /);
      assert.match(prompt, /read_file/);
      assert.match(prompt, /Tolong baca error di gambar ini/);

      // Backdate file mtime by 25 hours and run cleanup
      const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(saved.absPath, past, past);
      const removed = await inbox.cleanupExpired();
      assert.equal(removed, 1);
      assert.equal(fs.existsSync(saved.absPath), false);

      // Voice note / audio attachment support
      const voice = await inbox.saveFromBuffer({
        platform: "telegram",
        chatId: "42",
        filename: "voice.ogg",
        data: Buffer.from("fake-ogg-bytes"),
      });

      // Office document (.docx / .doc) attachment support
      const docx = await inbox.saveFromBuffer({
        platform: "telegram",
        chatId: "42",
        filename: "pra-UAS_Metolit.docx",
        data: Buffer.from("fake-docx-bytes"),
      });
      const legacyDoc = await inbox.saveFromBuffer({
        platform: "telegram",
        chatId: "42",
        filename: "IEEE_conference-template-a4.doc",
        data: Buffer.from("fake-doc-bytes"),
      });
      const officePrompt = buildAttachmentPrompt([docx, legacyDoc], "Pelajari file ini");
      assert.match(officePrompt, /pra-UAS_Metolit\.docx/);
      assert.match(officePrompt, /IEEE_conference-template-a4\.doc/);
      assert.match(officePrompt, /dokumen Office/i);
      void voice;
      const voicePrompt = buildAttachmentPrompt([voice], "");
      assert.match(voicePrompt, /voice\.ogg/);
      assert.match(voicePrompt, /mendengarkan\/membaca lampiran audio/);
      assert.match(voicePrompt, /voice note\/audio/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("BridgeCore commands", () => {
  it("handles /status, /model, /effort, /raw, /usage, /tokens, /stop, /new", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-core-test-"));
    try {
      const cfg = loadConfig({
        AGY_WORKDIR: tmpDir,
        BRIDGE_DATA_DIR: tmpDir,
        BRIDGE_INBOX_DIR: path.join(tmpDir, "inbox"),
      });
      const store = new SessionStore({
        dbPath: path.join(tmpDir, "bridge.sqlite"),
        defaultWorkdir: cfg.agyWorkdir,
        defaultEffort: cfg.agyEffort,
        defaultModel: cfg.agyModel,
      });
      const pm = new AgyProcessManager(cfg);
      const mockModels = [
        { slug: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
        { slug: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        { slug: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
      ];
      let quotaCalls = 0;
      const core = new BridgeCore(cfg, store, pm, {
        modelsFetcher: async () => mockModels,
        quotaFetcher: async () => {
          quotaCalls += 1;
          return {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    remaining_fraction: 0.907,
                    reset_time: "2026-11-28T11:30:05Z",
                  },
                ],
              },
            ],
          };
        },
      });

      // Test model parser & suggestions
      const parsedModels = parseAgyModelsOutput(
        "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-5-5-medium  Claude Sonnet 5.5 (Medium)\n",
      );
      assert.equal(parsedModels.length, 2);
      assert.equal(parsedModels[0].slug, "gemini-4-neon-high");
      assert.equal(parsedModels[1].label, "Claude Sonnet 5.5 (Medium)");
      assert.equal(findModelSuggestions("gemini-4-neon", mockModels).length, 2);

      // Telegram /model without args returns inline buttons
      const tgModelMenu = await core.handleCommand({
        platform: "telegram",
        chatId: "tg1",
        userId: "u1",
        text: "/model",
      });
      assert.equal(tgModelMenu.handled, true);
      assert.ok(tgModelMenu.buttons && tgModelMenu.buttons.length >= 2);
      assert.equal(tgModelMenu.buttons[0][0].callbackData, "model:gemini-4-neon-medium");

      // Invalid model slug is rejected with suggestions (no silent fallback)
      const badModel = await core.handleCommand({
        platform: "telegram",
        chatId: "tg1",
        userId: "u1",
        text: "/model gemini-4-neon",
      });
      assert.equal(badModel.handled, true);
      assert.match(badModel.replyMarkdown || "", /tidak ditemukan/);
      assert.match(badModel.replyMarkdown || "", /gemini-4-neon-medium/);
      assert.ok(badModel.buttons && badModel.buttons.length > 0);
      assert.equal(store.getOrCreateSession("telegram", "tg1").model, null);

      const m = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/model gemini-4-neon-high",
      });
      assert.equal(m.handled, true);
      assert.match(m.replyMarkdown || "", /gemini-4-neon-high/);
      assert.equal(store.getOrCreateSession("discord", "ch1").model, "gemini-4-neon-high");

      const resetDefault = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/model default",
      });
      assert.equal(resetDefault.handled, true);
      assert.equal(store.getOrCreateSession("discord", "ch1").model, null);

      store.recordTurnResult({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        conversationId: "cid-1",
        response: "# Hello\n\nWorld",
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          thinking_tokens: 10,
          cache_read_tokens: 0,
          total_tokens: 150,
        },
        numTurns: 1,
        durationSeconds: 1.5,
      });

      const raw = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/raw",
      });
      assert.equal(raw.handled, true);
      assert.equal(raw.attachment?.filename, "response.md");
      assert.equal(raw.attachment?.buffer.toString("utf8"), "# Hello\n\nWorld");

      const usage = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/usage",
      });
      assert.equal(usage.handled, true);
      assert.equal(quotaCalls, 1);
      assert.match(usage.replyMarkdown || "", /Kuota Akun/);
      assert.match(usage.replyMarkdown || "", /Gemini Models/);
      assert.match(usage.replyMarkdown || "", /91%/);
      assert.match(usage.replyMarkdown || "", /Pemakaian Token Lokal/);
      assert.match(usage.replyMarkdown || "", /150/);

      const tokens = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/tokens",
      });
      assert.equal(tokens.handled, true);
      assert.equal(quotaCalls, 1); // /tokens should not call quotaFetcher
      assert.match(tokens.replyMarkdown || "", /Pemakaian Token Lokal/);

      const formattedQuota = formatAgyQuotaMarkdown(
        {
          groups: [
            {
              name: "Gemini 4 Argon",
              buckets: [
                {
                  id: "argon",
                  name: "Gemini 4 Argon Weekly Limit",
                  remaining_fraction: 1,
                  reset_time: "2026-11-29T10:23:59Z",
                },
              ],
            },
          ],
        },
        "Asia/Jakarta",
      );
      assert.match(formattedQuota, /Gemini 4 Argon/);
      assert.match(formattedQuota, /100%/);
      assert.match(formattedQuota, /2026-11-29 17:23/);

      const stop = await core.handleCommand({
        platform: "discord",
        chatId: "ch1",
        userId: "u1",
        text: "/stop",
      });
      assert.equal(stop.handled, true);

      pm.shutdownAll();
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back gracefully on /usage when quotaFetcher fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-core-err-test-"));
    try {
      const cfg = loadConfig({
        AGY_WORKDIR: tmpDir,
        BRIDGE_DATA_DIR: tmpDir,
        BRIDGE_INBOX_DIR: path.join(tmpDir, "inbox"),
      });
      const store = new SessionStore({
        dbPath: path.join(tmpDir, "bridge.sqlite"),
        defaultWorkdir: cfg.agyWorkdir,
        defaultEffort: cfg.agyEffort,
        defaultModel: cfg.agyModel,
      });
      const pm = new AgyProcessManager(cfg);
      const core = new BridgeCore(cfg, store, pm, {
        quotaFetcher: async () => {
          throw new Error("CLI timeout");
        },
      });

      const usage = await core.handleCommand({
        platform: "telegram",
        chatId: "123",
        userId: "u1",
        text: "/usage",
      });
      assert.equal(usage.handled, true);
      assert.match(usage.replyMarkdown || "", /Gagal mengambil kuota/);
      assert.match(usage.replyMarkdown || "", /CLI timeout/);
      assert.match(usage.replyMarkdown || "", /Pemakaian Token Lokal/);

      pm.shutdownAll();
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses schedules and handles /cron add, list, toggle, del", async () => {
    const baseMs = new Date("2026-11-22T10:00:00Z").getTime();
    const oneShot = parseScheduleExpression("in 30m", baseMs);
    assert.equal(oneShot.oneShot, true);
    assert.equal(oneShot.nextRunAt, baseMs + 30 * 60_000);

    const interval = parseScheduleExpression("every 6h", baseMs);
    assert.equal(interval.oneShot, false);
    assert.equal(interval.nextRunAt, baseMs + 6 * 3_600_000);

    const cron = parseScheduleExpression("30 11 * * *", baseMs);
    assert.equal(cron.oneShot, false);
    assert.ok(cron.nextRunAt > baseMs);

    assert.throws(() => parseScheduleExpression("invalid cron", baseMs));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cron-test-"));
    try {
      const cfg = loadConfig({
        AGY_WORKDIR: tmpDir,
        BRIDGE_DATA_DIR: tmpDir,
        BRIDGE_INBOX_DIR: path.join(tmpDir, "inbox"),
      });
      const store = new SessionStore({
        dbPath: path.join(tmpDir, "bridge.sqlite"),
        defaultWorkdir: cfg.agyWorkdir,
        defaultEffort: cfg.agyEffort,
        defaultModel: cfg.agyModel,
      });
      const pm = new AgyProcessManager(cfg);
      const core = new BridgeCore(cfg, store, pm);

      const emptyList = await core.handleCommand({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        text: "/cron",
      });
      assert.equal(emptyList.handled, true);
      assert.match(emptyList.replyMarkdown || "", /Belum ada jadwal/);

      const added = await core.handleCommand({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        text: "/cron add every 2h | Cek disk server",
      });
      assert.equal(added.handled, true);
      assert.match(added.replyMarkdown || "", /Jadwal \*\*#1\*\* disimpan/);

      const listed = await core.handleCommand({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        text: "/cron list",
      });
      assert.match(listed.replyMarkdown || "", /#1/);
      assert.match(listed.replyMarkdown || "", /Cek disk server/);

      const toggledOff = await core.handleCommand({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        text: "/cron toggle 1",
      });
      assert.match(toggledOff.replyMarkdown || "", /dinonaktifkan/);

      const deleted = await core.handleCommand({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        text: "/cron del 1",
      });
      assert.match(deleted.replyMarkdown || "", /dihapus/);
      assert.equal(store.listScheduledJobs("telegram", "555").length, 0);

      // Test direct script (0-token / no-agent) execution via BridgeScheduler
      assert.equal(extractScriptCommand("script: echo hello"), "echo hello");
      assert.equal(extractScriptCommand("Cek server biasa"), null);

      const dueJob = store.createScheduledJob({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        scheduleExpr: "in 1m",
        prompt: "script: echo ZERO_TOKEN_OK",
        oneShot: true,
        nextRunAt: Date.now() - 1000,
      });
      const sent: Array<{ chatId: string; markdown: string }> = [];
      const scheduler = new BridgeScheduler(core, store, {
        telegram: {
          sendProactive: async (chatId, markdown) => {
            sent.push({ chatId, markdown });
          },
        },
      });
      await scheduler.tick(Date.now());
      // Give the async execFile a brief moment to complete
      for (let i = 0; i < 40 && sent.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(sent.length, 1);
      assert.equal(sent[0].chatId, "555");
      assert.equal(sent[0].markdown, "ZERO_TOKEN_OK");
      const after = store.listScheduledJobs("telegram", "555").find((j) => j.id === dueJob.id);
      assert.equal(after?.enabled, false);

      // Test [SILENT] suppression
      assert.equal(isSilentOutput("[SILENT]"), true);
      assert.equal(isSilentOutput("  [SILENT]\n"), true);
      assert.equal(isSilentOutput("Halo User"), false);

      store.createScheduledJob({
        platform: "telegram",
        chatId: "555",
        userId: "u1",
        scheduleExpr: "in 1m",
        prompt: "script: echo [SILENT]",
        oneShot: true,
        nextRunAt: Date.now() - 1000,
      });
      await scheduler.tick(Date.now());
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(sent.length, 1); // still 1, silent job did not send

      pm.shutdownAll();
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-falls back to a fresh session when stale --conversation fails during init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fallback-test-"));
    try {
      const mockBin = path.join(tmpDir, "mock-agy.mjs");
      fs.writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--conversation")) {
  process.stderr.write("error: stream input cancelled: context canceled\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "fresh-conv-123" }) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (chunk.trim()) {
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "COMPLETED", response: "AUTO_RECOVERED_OK" } }) + "\\n");
  }
});
`,
        { mode: 0o755 },
      );

      const config = loadConfig({
        TELEGRAM_BOT_TOKEN: "dummy",
        TELEGRAM_ALLOWED_USER_IDS: "555",
        AGY_BIN: mockBin,
        AGY_WORKDIR: tmpDir,
        BRIDGE_DATA_DIR: tmpDir,
        BRIDGE_INBOX_DIR: tmpDir,
      });

      const pm = new AgyProcessManager(config);
      let fallbackFrom: string | null = null;
      let newCid: string | null = null;

      const { promise } = pm.enqueueTurn(
        {
          sessionKey: "telegram:555",
          platform: "telegram",
          chatId: "555",
          conversationId: "stale-conv-999",
          workdir: tmpDir,
          model: null,
          effort: "medium",
          lastResponse: null,
          lastUsage: null,
          lastNumTurns: 0,
          lastDurationSeconds: 0,
          updatedAt: Date.now(),
          accountName: "akun1",
        },
        "lanjutkan",
        {
          onInit: (cid) => {
            newCid = cid;
          },
          onConversationFallback: (oldId) => {
            fallbackFrom = oldId;
          },
        },
      );

      const outcome = await promise;
      assert.equal(fallbackFrom, "stale-conv-999");
      assert.equal(newCid, "fresh-conv-123");
      assert.equal(outcome.result.status, "COMPLETED");
      assert.equal(outcome.result.response, "AUTO_RECOVERED_OK");

      pm.shutdownAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
