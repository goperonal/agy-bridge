import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AgyProcessManager } from "../src/agy/process-manager.js";
import { loadConfig } from "../src/config.js";
import { SessionStore } from "../src/session/store.js";

describe("AgyProcessManager integration (stream-json 2-turn)", () => {
  it("runs 2 sequential turns on one persistent agy process and preserves conversation_id", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-int-test-"));
    const config = loadConfig({
      AGY_BIN: process.env.AGY_BIN || path.join(os.homedir(), ".local", "bin", "agy"),
      AGY_WORKDIR: tmpDir,
      AGY_EFFORT: "low",
      AGY_SANDBOX: "true",
      AGY_SKIP_PERMISSIONS: "false",
      AGY_TIMEOUT: "120",
      AGY_IDLE_TIMEOUT: "300",
      BRIDGE_DATA_DIR: tmpDir,
      BRIDGE_INBOX_DIR: path.join(tmpDir, "inbox"),
    });
    fs.mkdirSync(config.inboxDir, { recursive: true });

    const store = new SessionStore({
      dbPath: path.join(tmpDir, "int.sqlite"),
      defaultWorkdir: config.agyWorkdir,
      defaultEffort: config.agyEffort,
      defaultModel: config.agyModel,
    });
    const pm = new AgyProcessManager(config);

    try {
      const session1 = store.getOrCreateSession("telegram", "int-chat-1");
      const turn1 = await pm.enqueueTurn(
        session1,
        "Reply with exactly the single word: mango. Nothing else.",
        {
          onInit: (cid) => store.setConversationId(session1.sessionKey, cid),
        },
      ).promise;

      assert.equal(turn1.result.status, "SUCCESS", `Turn 1 failed: ${turn1.result.error}`);
      assert.ok(turn1.result.conversation_id, "Turn 1 missing conversation_id");
      assert.match(turn1.result.response.toLowerCase(), /mango/);
      assert.ok(turn1.result.usage && turn1.result.usage.total_tokens > 0);

      store.recordTurnResult({
        platform: "telegram",
        chatId: "int-chat-1",
        userId: "int-user",
        conversationId: turn1.result.conversation_id!,
        response: turn1.result.response,
        usage: turn1.result.usage,
        numTurns: turn1.result.num_turns,
        durationSeconds: turn1.result.duration_seconds,
      });

      const session2 = store.getOrCreateSession("telegram", "int-chat-1");
      const turn2 = await pm.enqueueTurn(
        session2,
        "What single word did I ask you to reply with in my previous message? Reply with just that word.",
      ).promise;

      assert.equal(turn2.result.status, "SUCCESS", `Turn 2 failed: ${turn2.result.error}`);
      assert.equal(turn2.result.conversation_id, turn1.result.conversation_id);
      assert.match(turn2.result.response.toLowerCase(), /mango/);
    } finally {
      pm.shutdownAll();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
