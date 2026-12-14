import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  formatAgyAccountDisplay,
  getActiveAgyAccount,
  getActiveAgyAccountProfile,
  listAgyAccounts,
  switchAgyAccount,
} from "../src/agy/accounts.js";
import { SessionStore } from "../src/session/store.js";

describe("AGY Multi-Account Symlink Switcher", () => {
  it("lists 3 profiles, reads id_token_email & .label, formats Akun1(email), and atomically switches symlink", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acc-test-"));
    try {
      const akun1 = path.join(tmp, "antigravity-cli-akun1");
      const akun2 = path.join(tmp, "antigravity-cli-akun2");
      const akun3 = path.join(tmp, "antigravity-cli-akun3");
      fs.mkdirSync(akun1);
      fs.mkdirSync(akun2);
      fs.mkdirSync(akun3);
      fs.writeFileSync(
        path.join(akun1, "antigravity-oauth-token"),
        JSON.stringify({ token: "tok1", id_token_email: "user1@example.com" }),
      );
      fs.writeFileSync(path.join(akun1, ".label"), "personal\n");
      fs.writeFileSync(path.join(akun2, ".label"), "backup\n");
      fs.symlinkSync(akun1, path.join(tmp, "antigravity-cli"));

      assert.equal(getActiveAgyAccount(tmp), "akun1");
      const activeProfile = getActiveAgyAccountProfile(tmp);
      assert.equal(activeProfile?.email, "user1@example.com");

      const list1 = listAgyAccounts(tmp);
      assert.equal(list1.length, 3);
      assert.deepEqual(
        list1.map((p) => ({
          name: p.name,
          email: p.email,
          label: p.label,
          active: p.active,
          loggedIn: p.loggedIn,
        })),
        [
          {
            name: "akun1",
            email: "user1@example.com",
            label: "personal",
            active: true,
            loggedIn: true,
          },
          {
            name: "akun2",
            email: undefined,
            label: "backup",
            active: false,
            loggedIn: false,
          },
          {
            name: "akun3",
            email: undefined,
            label: undefined,
            active: false,
            loggedIn: false,
          },
        ],
      );
      assert.equal(formatAgyAccountDisplay(list1[0]), "Akun1(user1@example.com)");
      assert.equal(formatAgyAccountDisplay(list1[1]), "Akun2(backup)");
      assert.equal(formatAgyAccountDisplay(list1[2]), "Akun3");

      const sw = switchAgyAccount("akun3", tmp);
      assert.equal(sw.name, "akun3");
      assert.equal(getActiveAgyAccount(tmp), "akun3");

      // Switch back to akun1
      const swBack = switchAgyAccount("akun1", tmp);
      assert.equal(swBack.email, "user1@example.com");
      assert.equal(swBack.label, "personal");
      assert.equal(getActiveAgyAccount(tmp), "akun1");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a real non-symlink antigravity-cli directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acc-guard-"));
    try {
      fs.mkdirSync(path.join(tmp, "antigravity-cli"));
      fs.mkdirSync(path.join(tmp, "antigravity-cli-akun2"));
      assert.throws(() => switchAgyAccount("akun2", tmp), /bukan symlink/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("persists and resumes separate conversation IDs per account in SessionStore", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acc-store-"));
    const dbPath = path.join(tmp, "bridge.sqlite");
    const store = new SessionStore({
      dbPath,
      defaultWorkdir: tmp,
      defaultEffort: "medium",
      defaultModel: null,
    });
    try {
      const s0 = store.getOrCreateSession("telegram", "1001");
      store.setConversationId(s0.sessionKey, "conv-a1", "akun1");

      // Switch to akun2 -> starts fresh (null)
      const r2 = store.syncSessionAccount(s0.sessionKey, "akun2");
      assert.equal(r2.changed, true);
      assert.equal(r2.resumedConversationId, null);
      assert.equal(store.getOrCreateSession("telegram", "1001").conversationId, null);

      store.setConversationId(s0.sessionKey, "conv-a2", "akun2");

      // Switch back to akun1 -> resumes conv-a1
      const r1 = store.syncSessionAccount(s0.sessionKey, "akun1");
      assert.equal(r1.changed, true);
      assert.equal(r1.resumedConversationId, "conv-a1");
      assert.equal(store.getOrCreateSession("telegram", "1001").conversationId, "conv-a1");

      // Reset akun1 conversation -> only clears akun1, preserves akun2
      store.resetConversation(s0.sessionKey, "akun1");
      assert.equal(store.getOrCreateSession("telegram", "1001").conversationId, null);

      const r2Again = store.syncSessionAccount(s0.sessionKey, "akun2");
      assert.equal(r2Again.resumedConversationId, "conv-a2");
      assert.equal(store.getOrCreateSession("telegram", "1001").conversationId, "conv-a2");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("auto-generates cross-account context handoff on switch and clears on consume or /new", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acc-handoff-"));
    const dbPath = path.join(tmp, "bridge.sqlite");
    const store = new SessionStore({
      dbPath,
      defaultWorkdir: tmp,
      defaultEffort: "medium",
      defaultModel: null,
    });
    try {
      const s0 = store.getOrCreateSession("telegram", "2002");
      store.syncSessionAccount(s0.sessionKey, "akun1");
      store.setConversationId(s0.sessionKey, "conv-1", "akun1");
      store.appendTurn(
        s0.sessionKey,
        "akun1",
        "Tolong cek server example.com",
        "Sudah dicek, example.com HTTP 200.",
      );

      // Switch to akun2 -> should queue handoff from akun1
      store.syncSessionAccount(s0.sessionKey, "akun2");
      assert.equal(store.hasPendingHandoff(s0.sessionKey), true);
      const h1 = store.consumePendingHandoff(s0.sessionKey);
      assert.ok(h1 && h1.includes("Tolong cek server example.com"));
      assert.ok(h1.includes("Sudah dicek, example.com HTTP 200."));
      // Consuming clears pending_handoff
      assert.equal(store.consumePendingHandoff(s0.sessionKey), null);

      // Chat on akun2, then switch back to akun1 -> akun1 gets only what happened on akun2
      store.appendTurn(
        s0.sessionKey,
        "akun2",
        "Sekalian restart pm2 web-app",
        "web-app sudah direstart dan normal.",
      );
      store.syncSessionAccount(s0.sessionKey, "akun1");
      const h2 = store.consumePendingHandoff(s0.sessionKey);
      assert.ok(h2 && h2.includes("Sekalian restart pm2 web-app"));
      assert.ok(!h2.includes("Tolong cek server example.com"));

      // /new clears turn history & pending handoff
      store.syncSessionAccount(s0.sessionKey, "akun2");
      assert.equal(store.hasPendingHandoff(s0.sessionKey), false);
      store.appendTurn(s0.sessionKey, "akun2", "Halo", "Hai");
      store.resetConversation(s0.sessionKey, "akun2");
      store.syncSessionAccount(s0.sessionKey, "akun3");
      assert.equal(store.consumePendingHandoff(s0.sessionKey), null);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
