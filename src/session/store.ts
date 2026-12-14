import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgyUsage } from "../agy/types.js";
import type { EffortLevel } from "../config.js";

export type Platform = "telegram" | "discord";

export interface SessionRecord {
  sessionKey: string;
  platform: Platform;
  chatId: string;
  conversationId: string | null;
  accountName: string | null;
  workdir: string;
  model: string | null;
  effort: EffortLevel;
  lastResponse: string | null;
  lastUsage: AgyUsage | null;
  lastNumTurns: number;
  lastDurationSeconds: number;
  updatedAt: number;
}

export interface UsageTotals {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  turns: number;
  duration_seconds: number;
}

export interface UsageSummary {
  session: {
    conversationId: string | null;
    usage: AgyUsage | null;
    numTurns: number;
    durationSeconds: number;
  };
  todayChat: UsageTotals;
  allTimeChat: UsageTotals;
  todayUser: UsageTotals;
  allTimeUser: UsageTotals;
}

export interface ScheduledJobRecord {
  id: number;
  sessionKey: string;
  platform: Platform;
  chatId: string;
  userId: string;
  scheduleExpr: string;
  prompt: string;
  enabled: boolean;
  oneShot: boolean;
  nextRunAt: number;
  lastRunAt: number | null;
  createdAt: number;
}

export function makeSessionKey(platform: Platform, chatId: string): string {
  return `${platform}:${chatId}`;
}

export function localDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function emptyTotals(): UsageTotals {
  return {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
    turns: 0,
    duration_seconds: 0,
  };
}

export class SessionStore {
  private readonly db: DatabaseSync;
  private readonly defaultWorkdir: string;
  private readonly defaultEffort: EffortLevel;
  private readonly defaultModel: string | null;

  constructor(options: {
    dbPath: string;
    defaultWorkdir: string;
    defaultEffort: EffortLevel;
    defaultModel: string | null;
  }) {
    fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    this.db = new DatabaseSync(options.dbPath);
    this.defaultWorkdir = options.defaultWorkdir;
    this.defaultEffort = options.defaultEffort;
    this.defaultModel = options.defaultModel;
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS sessions (
        session_key TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        conversation_id TEXT,
        workdir TEXT NOT NULL,
        model TEXT,
        effort TEXT NOT NULL,
        last_response TEXT,
        last_usage_json TEXT,
        last_num_turns INTEGER NOT NULL DEFAULT 0,
        last_duration_seconds REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT,
        day_key TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_session_day ON usage_events (session_key, day_key);
      CREATE INDEX IF NOT EXISTS idx_usage_user_day ON usage_events (user_id, day_key);

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        platform TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        schedule_expr TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        one_shot INTEGER NOT NULL DEFAULT 0,
        next_run_at INTEGER NOT NULL,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_jobs (enabled, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_sched_session ON scheduled_jobs (session_key);

      CREATE TABLE IF NOT EXISTS session_account_conversations (
        session_key TEXT NOT NULL,
        account_name TEXT NOT NULL,
        conversation_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_key, account_name)
      );

      CREATE TABLE IF NOT EXISTS session_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        account_name TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        assistant_response TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_session_turns_lookup ON session_turns (session_key, id DESC);
    `);

    const cols = this.db
      .prepare("PRAGMA table_info(sessions)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "account_name")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN account_name TEXT");
    }
    if (!cols.some((c) => c.name === "pending_handoff")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN pending_handoff TEXT");
    }
  }

  getOrCreateSession(platform: Platform, chatId: string): SessionRecord {
    const sessionKey = makeSessionKey(platform, chatId);
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE session_key = ?")
      .get(sessionKey) as Record<string, unknown> | undefined;

    if (row) {
      return this.rowToSession(row);
    }

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_key, platform, chat_id, conversation_id, workdir, model, effort,
          last_response, last_usage_json, last_num_turns, last_duration_seconds, updated_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
      )
      .run(
        sessionKey,
        platform,
        chatId,
        this.defaultWorkdir,
        this.defaultModel,
        this.defaultEffort,
        now,
      );

    return {
      sessionKey,
      platform,
      chatId,
      conversationId: null,
      accountName: null,
      workdir: this.defaultWorkdir,
      model: this.defaultModel,
      effort: this.defaultEffort,
      lastResponse: null,
      lastUsage: null,
      lastNumTurns: 0,
      lastDurationSeconds: 0,
      updatedAt: now,
    };
  }

  setConversationId(
    sessionKey: string,
    conversationId: string | null,
    accountName?: string | null,
  ): void {
    const now = Date.now();
    if (accountName !== undefined) {
      const normalized = accountName || "default";
      this.db
        .prepare(
          "UPDATE sessions SET conversation_id = ?, account_name = ?, updated_at = ? WHERE session_key = ?",
        )
        .run(conversationId, normalized, now, sessionKey);
      this.db
        .prepare(
          `INSERT INTO session_account_conversations (session_key, account_name, conversation_id, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_key, account_name)
           DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at`,
        )
        .run(sessionKey, normalized, conversationId, now);
      return;
    }

    this.db
      .prepare("UPDATE sessions SET conversation_id = ?, updated_at = ? WHERE session_key = ?")
      .run(conversationId, now, sessionKey);
  }

  resetConversation(sessionKey: string, accountName?: string | null): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET conversation_id = NULL,
             last_usage_json = NULL,
             last_num_turns = 0,
             last_duration_seconds = 0,
             pending_handoff = NULL,
             updated_at = ?
         WHERE session_key = ?`,
      )
      .run(now, sessionKey);

    this.db.prepare("DELETE FROM session_turns WHERE session_key = ?").run(sessionKey);

    if (accountName !== undefined) {
      const normalized = accountName || "default";
      this.db
        .prepare(
          `INSERT INTO session_account_conversations (session_key, account_name, conversation_id, updated_at)
           VALUES (?, ?, NULL, ?)
           ON CONFLICT(session_key, account_name)
           DO UPDATE SET conversation_id = NULL, updated_at = excluded.updated_at`,
        )
        .run(sessionKey, normalized, now);
    }
  }

  /**
   * Synchronizes a session with the currently active AGY account profile.
   * Saves the outgoing account's conversation_id and restores the target account's
   * previous conversation_id (if any) so switching back resumes seamlessly.
   */
  syncSessionAccount(
    sessionKey: string,
    activeAccount: string | null,
  ): { changed: boolean; resumedConversationId: string | null } {
    const targetAccount = activeAccount || "default";
    const row = this.db
      .prepare("SELECT conversation_id, account_name FROM sessions WHERE session_key = ?")
      .get(sessionKey) as { conversation_id: string | null; account_name: string | null } | undefined;

    if (!row) {
      return { changed: false, resumedConversationId: null };
    }

    const currentAccount = row.account_name;
    const now = Date.now();

    // First time tagging an existing session: adopt current conversation under active account
    if (currentAccount === null) {
      this.db
        .prepare("UPDATE sessions SET account_name = ?, updated_at = ? WHERE session_key = ?")
        .run(targetAccount, now, sessionKey);
      if (row.conversation_id) {
        this.db
          .prepare(
            `INSERT INTO session_account_conversations (session_key, account_name, conversation_id, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(session_key, account_name)
             DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at`,
          )
          .run(sessionKey, targetAccount, row.conversation_id, now);
      }
      return { changed: false, resumedConversationId: row.conversation_id };
    }

    if (currentAccount === targetAccount) {
      return { changed: false, resumedConversationId: row.conversation_id };
    }

    // Persist outgoing account's conversation_id before switching
    if (row.conversation_id) {
      this.db
        .prepare(
          `INSERT INTO session_account_conversations (session_key, account_name, conversation_id, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_key, account_name)
           DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at`,
        )
        .run(sessionKey, currentAccount, row.conversation_id, now);
    }

    const saved = this.db
      .prepare(
        "SELECT conversation_id FROM session_account_conversations WHERE session_key = ? AND account_name = ?",
      )
      .get(sessionKey, targetAccount) as { conversation_id: string | null } | undefined;

    const resumedConversationId = saved?.conversation_id ?? null;
    const handoff = this.buildAccountHandoff(sessionKey, currentAccount, targetAccount);

    this.db
      .prepare(
        `UPDATE sessions
         SET account_name = ?,
             conversation_id = ?,
             last_usage_json = NULL,
             last_num_turns = 0,
             last_duration_seconds = 0,
             pending_handoff = ?,
             updated_at = ?
         WHERE session_key = ?`,
      )
      .run(targetAccount, resumedConversationId, handoff, now, sessionKey);

    return { changed: true, resumedConversationId };
  }

  /**
   * Records a completed user/assistant turn for cross-account context handoff.
   * Keeps only the latest 12 turns per session so SQLite stays compact.
   */
  appendTurn(
    sessionKey: string,
    accountName: string,
    userPrompt: string,
    assistantResponse: string,
  ): void {
    const cleanPrompt = userPrompt.trim();
    const cleanReply = assistantResponse.trim();
    if (!cleanPrompt || !cleanReply) return;

    const clip = (s: string, max: number) =>
      s.length > max ? `${s.slice(0, max - 1)}…` : s;

    this.db
      .prepare(
        `INSERT INTO session_turns (session_key, account_name, user_prompt, assistant_response, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        sessionKey,
        accountName || "default",
        clip(cleanPrompt, 600),
        clip(cleanReply, 1200),
        Date.now(),
      );

    this.db
      .prepare(
        `DELETE FROM session_turns
         WHERE session_key = ?
           AND id NOT IN (
             SELECT id FROM session_turns
             WHERE session_key = ?
             ORDER BY id DESC
             LIMIT 12
           )`,
      )
      .run(sessionKey, sessionKey);
  }

  /**
   * Returns and clears any pending cross-account handoff summary for this session.
   */
  consumePendingHandoff(sessionKey: string): string | null {
    const row = this.db
      .prepare("SELECT pending_handoff FROM sessions WHERE session_key = ?")
      .get(sessionKey) as { pending_handoff?: string | null } | undefined;
    const text = row?.pending_handoff ? String(row.pending_handoff) : null;
    if (text) {
      this.db
        .prepare("UPDATE sessions SET pending_handoff = NULL WHERE session_key = ?")
        .run(sessionKey);
    }
    return text;
  }

  hasPendingHandoff(sessionKey: string): boolean {
    const row = this.db
      .prepare("SELECT pending_handoff FROM sessions WHERE session_key = ?")
      .get(sessionKey) as { pending_handoff?: string | null } | undefined;
    return Boolean(row?.pending_handoff);
  }

  private buildAccountHandoff(
    sessionKey: string,
    fromAccount: string,
    targetAccount: string,
  ): string | null {
    const lastTargetRow = this.db
      .prepare(
        `SELECT MAX(id) AS max_id FROM session_turns
         WHERE session_key = ? AND account_name = ?`,
      )
      .get(sessionKey, targetAccount) as { max_id: number | null } | undefined;

    const afterId = lastTargetRow?.max_id ?? 0;
    const rows = this.db
      .prepare(
        `SELECT account_name, user_prompt, assistant_response
         FROM session_turns
         WHERE session_key = ? AND id > ?
         ORDER BY id DESC
         LIMIT 6`,
      )
      .all(sessionKey, afterId) as Array<{
      account_name: string;
      user_prompt: string;
      assistant_response: string;
    }>;

    if (rows.length === 0) return null;

    const chronological = rows.reverse();
    const lines = [
      `[Auto-Handoff Konteks dari sesi sebelumnya (akun: ${fromAccount}) — lanjutkan percakapan secara natural tanpa mengulang dari nol:]`,
    ];
    chronological.forEach((r, idx) => {
      lines.push(`${idx + 1}. User (${r.account_name}): ${r.user_prompt}`);
      lines.push(`   Assistant: ${r.assistant_response}`);
    });
    return lines.join("\n");
  }

  syncAllSessionsAccount(activeAccount: string | null): void {
    const rows = this.db
      .prepare("SELECT session_key FROM sessions")
      .all() as Array<{ session_key: string }>;
    for (const r of rows) {
      this.syncSessionAccount(r.session_key, activeAccount);
    }
  }

  setModel(sessionKey: string, model: string | null): void {
    this.db
      .prepare("UPDATE sessions SET model = ?, updated_at = ? WHERE session_key = ?")
      .run(model, Date.now(), sessionKey);
  }

  setEffort(sessionKey: string, effort: EffortLevel): void {
    this.db
      .prepare("UPDATE sessions SET effort = ?, updated_at = ? WHERE session_key = ?")
      .run(effort, Date.now(), sessionKey);
  }

  setWorkdir(sessionKey: string, workdir: string): void {
    this.db
      .prepare("UPDATE sessions SET workdir = ?, updated_at = ? WHERE session_key = ?")
      .run(workdir, Date.now(), sessionKey);
  }

  /**
   * Records a completed turn's response and cumulative usage from `agy`.
   * Because `agy` stream-json `result.usage` & `duration_seconds` are cumulative
   * across a conversation, we compute non-negative deltas for `usage_events`
   * so daily and all-time totals are never double-counted.
   */
  recordTurnResult(params: {
    platform: Platform;
    chatId: string;
    userId: string;
    conversationId: string | null;
    response: string;
    usage?: AgyUsage;
    numTurns?: number;
    durationSeconds?: number;
    dayKey?: string;
  }): void {
    const session = this.getOrCreateSession(params.platform, params.chatId);
    const now = Date.now();
    const convId = params.conversationId ?? session.conversationId;
    const sameConv = Boolean(convId && session.conversationId && convId === session.conversationId);

    const nextUsage = params.usage ?? session.lastUsage;
    const nextNumTurns = params.numTurns ?? session.lastNumTurns;
    const nextDuration = params.durationSeconds ?? session.lastDurationSeconds;

    if (params.usage) {
      const prev = sameConv ? session.lastUsage : null;
      const prevDur = sameConv ? session.lastDurationSeconds : 0;

      const deltaIn = prev
        ? Math.max(0, params.usage.input_tokens - prev.input_tokens)
        : params.usage.input_tokens;
      const deltaOut = prev
        ? Math.max(0, params.usage.output_tokens - prev.output_tokens)
        : params.usage.output_tokens;
      const deltaThink = prev
        ? Math.max(0, params.usage.thinking_tokens - prev.thinking_tokens)
        : params.usage.thinking_tokens;
      const deltaCache = prev
        ? Math.max(0, params.usage.cache_read_tokens - prev.cache_read_tokens)
        : params.usage.cache_read_tokens;
      const deltaTotal = prev
        ? Math.max(0, params.usage.total_tokens - prev.total_tokens)
        : params.usage.total_tokens;
      const deltaDuration =
        params.durationSeconds !== undefined
          ? Math.max(0, params.durationSeconds - prevDur)
          : 0;

      this.db
        .prepare(
          `INSERT INTO usage_events (
            session_key, user_id, conversation_id, day_key,
            input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens,
            duration_seconds, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.sessionKey,
          params.userId,
          convId,
          params.dayKey ?? localDateKey(),
          deltaIn,
          deltaOut,
          deltaThink,
          deltaCache,
          deltaTotal,
          deltaDuration,
          now,
        );
    }

    this.db
      .prepare(
        `UPDATE sessions
         SET conversation_id = ?,
             last_response = ?,
             last_usage_json = ?,
             last_num_turns = ?,
             last_duration_seconds = ?,
             updated_at = ?
         WHERE session_key = ?`,
      )
      .run(
        convId,
        params.response || session.lastResponse,
        nextUsage ? JSON.stringify(nextUsage) : null,
        nextNumTurns,
        nextDuration,
        now,
        session.sessionKey,
      );
  }

  getUsageSummary(
    platform: Platform,
    chatId: string,
    userId: string,
    dayKey = localDateKey(),
  ): UsageSummary {
    const session = this.getOrCreateSession(platform, chatId);
    const queryAgg = (whereSql: string, ...args: string[]): UsageTotals => {
      const row = this.db
        .prepare(
          `SELECT
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COUNT(*) AS turns,
            COALESCE(SUM(duration_seconds), 0) AS duration_seconds
           FROM usage_events WHERE ${whereSql}`,
        )
        .get(...args) as Record<string, number> | undefined;

      if (!row) return emptyTotals();
      return {
        input_tokens: Number(row.input_tokens || 0),
        output_tokens: Number(row.output_tokens || 0),
        thinking_tokens: Number(row.thinking_tokens || 0),
        cache_read_tokens: Number(row.cache_read_tokens || 0),
        total_tokens: Number(row.total_tokens || 0),
        turns: Number(row.turns || 0),
        duration_seconds: Number(row.duration_seconds || 0),
      };
    };

    return {
      session: {
        conversationId: session.conversationId,
        usage: session.lastUsage,
        numTurns: session.lastNumTurns,
        durationSeconds: session.lastDurationSeconds,
      },
      todayChat: queryAgg("session_key = ? AND day_key = ?", session.sessionKey, dayKey),
      allTimeChat: queryAgg("session_key = ?", session.sessionKey),
      todayUser: queryAgg("user_id = ? AND day_key = ?", userId, dayKey),
      allTimeUser: queryAgg("user_id = ?", userId),
    };
  }

  createScheduledJob(params: {
    platform: Platform;
    chatId: string;
    userId: string;
    scheduleExpr: string;
    prompt: string;
    oneShot: boolean;
    nextRunAt: number;
  }): ScheduledJobRecord {
    const sessionKey = makeSessionKey(params.platform, params.chatId);
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO scheduled_jobs (
          session_key, platform, chat_id, user_id, schedule_expr, prompt,
          enabled, one_shot, next_run_at, last_run_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?)`,
      )
      .run(
        sessionKey,
        params.platform,
        params.chatId,
        params.userId,
        params.scheduleExpr,
        params.prompt,
        params.oneShot ? 1 : 0,
        params.nextRunAt,
        now,
      );
    return {
      id: Number(info.lastInsertRowid),
      sessionKey,
      platform: params.platform,
      chatId: params.chatId,
      userId: params.userId,
      scheduleExpr: params.scheduleExpr,
      prompt: params.prompt,
      enabled: true,
      oneShot: params.oneShot,
      nextRunAt: params.nextRunAt,
      lastRunAt: null,
      createdAt: now,
    };
  }

  listScheduledJobs(platform: Platform, chatId: string): ScheduledJobRecord[] {
    const sessionKey = makeSessionKey(platform, chatId);
    const rows = this.db
      .prepare(
        "SELECT * FROM scheduled_jobs WHERE session_key = ? ORDER BY id ASC",
      )
      .all(sessionKey) as Record<string, unknown>[];
    return rows.map((r) => this.rowToScheduledJob(r));
  }

  deleteScheduledJob(platform: Platform, chatId: string, id: number): boolean {
    const sessionKey = makeSessionKey(platform, chatId);
    const res = this.db
      .prepare("DELETE FROM scheduled_jobs WHERE id = ? AND session_key = ?")
      .run(id, sessionKey);
    return Number(res.changes || 0) > 0;
  }

  toggleScheduledJob(
    platform: Platform,
    chatId: string,
    id: number,
    nextRunAtIfEnabled?: number,
  ): ScheduledJobRecord | null {
    const sessionKey = makeSessionKey(platform, chatId);
    const row = this.db
      .prepare("SELECT * FROM scheduled_jobs WHERE id = ? AND session_key = ?")
      .get(id, sessionKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    const current = this.rowToScheduledJob(row);
    const nextEnabled = !current.enabled;
    const nextRunAt =
      nextEnabled && nextRunAtIfEnabled !== undefined
        ? nextRunAtIfEnabled
        : current.nextRunAt;
    this.db
      .prepare(
        "UPDATE scheduled_jobs SET enabled = ?, next_run_at = ? WHERE id = ? AND session_key = ?",
      )
      .run(nextEnabled ? 1 : 0, nextRunAt, id, sessionKey);
    return { ...current, enabled: nextEnabled, nextRunAt };
  }

  getDueScheduledJobs(nowMs = Date.now()): ScheduledJobRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM scheduled_jobs WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC",
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map((r) => this.rowToScheduledJob(r));
  }

  markScheduledJobRun(
    id: number,
    lastRunAt: number,
    nextRunAt: number,
    enabled: boolean,
  ): void {
    this.db
      .prepare(
        "UPDATE scheduled_jobs SET last_run_at = ?, next_run_at = ?, enabled = ? WHERE id = ?",
      )
      .run(lastRunAt, nextRunAt, enabled ? 1 : 0, id);
  }

  close(): void {
    this.db.close();
  }

  private rowToScheduledJob(row: Record<string, unknown>): ScheduledJobRecord {
    return {
      id: Number(row.id),
      sessionKey: String(row.session_key),
      platform: row.platform as Platform,
      chatId: String(row.chat_id),
      userId: String(row.user_id),
      scheduleExpr: String(row.schedule_expr),
      prompt: String(row.prompt),
      enabled: Number(row.enabled) === 1,
      oneShot: Number(row.one_shot) === 1,
      nextRunAt: Number(row.next_run_at),
      lastRunAt: row.last_run_at != null ? Number(row.last_run_at) : null,
      createdAt: Number(row.created_at),
    };
  }

  private rowToSession(row: Record<string, unknown>): SessionRecord {
    let lastUsage: AgyUsage | null = null;
    if (typeof row.last_usage_json === "string" && row.last_usage_json) {
      try {
        lastUsage = JSON.parse(row.last_usage_json) as AgyUsage;
      } catch {
        lastUsage = null;
      }
    }
    return {
      sessionKey: String(row.session_key),
      platform: row.platform as Platform,
      chatId: String(row.chat_id),
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      accountName: row.account_name ? String(row.account_name) : null,
      workdir: String(row.workdir),
      model: row.model ? String(row.model) : null,
      effort: String(row.effort) as EffortLevel,
      lastResponse: row.last_response ? String(row.last_response) : null,
      lastUsage,
      lastNumTurns: Number(row.last_num_turns || 0),
      lastDurationSeconds: Number(row.last_duration_seconds || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }
}
