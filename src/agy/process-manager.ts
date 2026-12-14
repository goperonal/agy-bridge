import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import type {
  AgyResultPayload,
  AgyStepUpdatePayload,
  AgyStreamEvent,
  AgyUserInputEvent,
} from "./types.js";
import { getActiveAgyAccount } from "./accounts.js";
import type { BridgeConfig } from "../config.js";
import type { SessionRecord } from "../session/store.js";

export interface TurnCallbacks {
  onInit?: (conversationId: string) => void;
  onStepUpdate?: (step: AgyStepUpdatePayload) => void;
  onConversationFallback?: (oldConversationId: string, reason: string) => void;
  onModelFallback?: (oldModel: string, reason: string) => void;
}

export interface TurnExecutionResult {
  result: AgyResultPayload;
  createdMarkdownFiles: string[];
}

interface QueuedTurn {
  prompt: string;
  session: SessionRecord;
  callbacks: TurnCallbacks;
  resolve: (value: TurnExecutionResult) => void;
  reject: (reason?: unknown) => void;
}

interface ActiveTurnState {
  resolve: (value: TurnExecutionResult) => void;
  callbacks: TurnCallbacks;
  createdMarkdownFiles: Set<string>;
  watchdog: NodeJS.Timeout | null;
  stopEscalation: NodeJS.Timeout | null;
  timedOut: boolean;
  stopRequested: boolean;
}

export type WorkerProcessState = "running" | "idle" | "sleeping";

interface ManagedWorker {
  sessionKey: string;
  proc: ChildProcessWithoutNullStreams | null;
  rl: readline.Interface | null;
  stderrBuf: string;
  initReady: Promise<void> | null;
  initResolve: (() => void) | null;
  initReject: ((err: Error) => void) | null;
  activeTurn: ActiveTurnState | null;
  queue: QueuedTurn[];
  draining: boolean;
  lastActiveAt: number;
  configFingerprint: string;
}

function buildConfigFingerprint(
  session: SessionRecord,
  activeAccount: string | null,
): string {
  return JSON.stringify({
    workdir: session.workdir,
    model: session.model,
    effort: session.effort,
    account: activeAccount ?? "default",
  });
}

function extractCreatedMdPath(step: AgyStepUpdatePayload): string | null {
  if (step.step_type !== "tool" || step.state !== "DONE") return null;
  const toolName = (step.tool_name || step.tool_info?.name || "").toLowerCase();
  if (!["write_file", "write_to_file"].includes(toolName)) return null;
  if (step.tool_info?.error) return null;

  const params = step.tool_info?.parameters;
  if (!params) return null;
  const candidate =
    (typeof params.Path === "string" && params.Path) ||
    (typeof params.TargetFile === "string" && params.TargetFile) ||
    (typeof params.path === "string" && params.path) ||
    null;

  if (candidate && candidate.toLowerCase().endsWith(".md")) {
    return candidate;
  }
  return null;
}

export class AgyProcessManager {
  private readonly config: BridgeConfig;
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly idleInterval: NodeJS.Timeout;

  constructor(config: BridgeConfig) {
    this.config = config;
    this.idleInterval = setInterval(() => this.reapIdleWorkers(), 30_000);
    this.idleInterval.unref();
  }

  getStatus(sessionKey: string): { state: WorkerProcessState; queueLength: number } {
    const worker = this.workers.get(sessionKey);
    if (!worker) return { state: "sleeping", queueLength: 0 };
    if (worker.activeTurn) {
      return { state: "running", queueLength: worker.queue.length };
    }
    if (worker.proc && worker.proc.exitCode === null && !worker.proc.killed) {
      return { state: "idle", queueLength: worker.queue.length };
    }
    return { state: "sleeping", queueLength: worker.queue.length };
  }

  enqueueTurn(
    session: SessionRecord,
    prompt: string,
    callbacks: TurnCallbacks = {},
  ): { position: number; promise: Promise<TurnExecutionResult> } {
    const worker = this.getOrCreateWorker(session.sessionKey);
    let resolveFn!: (value: TurnExecutionResult) => void;
    let rejectFn!: (reason?: unknown) => void;
    const promise = new Promise<TurnExecutionResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const position = (worker.activeTurn ? 1 : 0) + worker.queue.length + 1;
    worker.queue.push({
      prompt,
      session,
      callbacks,
      resolve: resolveFn,
      reject: rejectFn,
    });

    if (!worker.draining) {
      void this.drainQueue(worker);
    }

    return { position, promise };
  }

  /**
   * Stops the active turn via SIGINT (triggering official INTERRUPTED status)
   * and clears all queued turns for this session. If the process does not
   * emit a terminal result within 3 seconds, gracefully kills it with SIGTERM
   * so the next message cleanly auto-resumes via `--conversation <id>`.
   */
  stopSession(sessionKey: string): { hadActiveTurn: boolean; clearedQueueCount: number } {
    const worker = this.workers.get(sessionKey);
    if (!worker) {
      return { hadActiveTurn: false, clearedQueueCount: 0 };
    }

    const clearedQueueCount = worker.queue.length;
    while (worker.queue.length > 0) {
      const item = worker.queue.shift()!;
      item.resolve({
        result: { status: "CANCELLED", response: "" },
        createdMarkdownFiles: [],
      });
    }

    const active = worker.activeTurn;
    if (!active) {
      return { hadActiveTurn: false, clearedQueueCount };
    }

    active.stopRequested = true;
    const proc = worker.proc;
    if (proc && proc.exitCode === null) {
      try {
        proc.kill("SIGINT");
      } catch {
        // ignore
      }

      if (!active.stopEscalation) {
        active.stopEscalation = setTimeout(() => {
          if (worker.activeTurn === active) {
            this.terminateProcess(worker, true);
            this.finishActiveTurn(worker, {
              status: "INTERRUPTED",
              response: "",
            });
          }
        }, 3000);
        active.stopEscalation.unref();
      }
    } else {
      this.finishActiveTurn(worker, {
        status: "INTERRUPTED",
        response: "",
      });
    }

    return { hadActiveTurn: true, clearedQueueCount };
  }

  /**
   * Stops and detaches a session's child process (e.g., on /new, /model, /effort, /cwd).
   */
  resetProcess(sessionKey: string): void {
    const worker = this.workers.get(sessionKey);
    if (!worker) return;
    this.terminateProcess(worker, false);
  }

  /**
   * Stops all active turns and waits for every child `agy` process to exit cleanly
   * (up to `timeoutMs`) before switching global account symlinks.
   */
  async resetAllProcessesAndWait(timeoutMs = 2500): Promise<void> {
    const exitPromises: Promise<void>[] = [];

    for (const worker of this.workers.values()) {
      this.stopSession(worker.sessionKey);
      const proc = worker.proc;
      if (proc && proc.exitCode === null) {
        exitPromises.push(
          new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, timeoutMs);
            timer.unref();
            proc.once("close", done);
            proc.once("exit", done);
          }),
        );
      }
      this.terminateProcess(worker, false);
    }

    if (exitPromises.length > 0) {
      await Promise.all(exitPromises);
    }
  }

  shutdownAll(): void {
    clearInterval(this.idleInterval);
    for (const worker of this.workers.values()) {
      this.stopSession(worker.sessionKey);
      this.terminateProcess(worker, true);
    }
    this.workers.clear();
  }

  private getOrCreateWorker(sessionKey: string): ManagedWorker {
    let worker = this.workers.get(sessionKey);
    if (!worker) {
      worker = {
        sessionKey,
        proc: null,
        rl: null,
        stderrBuf: "",
        initReady: null,
        initResolve: null,
        initReject: null,
        activeTurn: null,
        queue: [],
        draining: false,
        lastActiveAt: Date.now(),
        configFingerprint: "",
      };
      this.workers.set(sessionKey, worker);
    }
    return worker;
  }

  private async drainQueue(worker: ManagedWorker): Promise<void> {
    if (worker.draining) return;
    worker.draining = true;

    try {
      while (worker.queue.length > 0) {
        const item = worker.queue.shift()!;
        try {
          const outcome = await this.runSingleTurn(worker, item);
          item.resolve(outcome);
        } catch (err) {
          item.resolve({
            result: {
              status: "ERROR",
              response: "",
              error: err instanceof Error ? err.message : String(err),
            },
            createdMarkdownFiles: [],
          });
        }
      }
    } finally {
      worker.draining = false;
      worker.lastActiveAt = Date.now();
    }
  }

  private async runSingleTurn(
    worker: ManagedWorker,
    item: QueuedTurn,
  ): Promise<TurnExecutionResult> {
    const fingerprint = buildConfigFingerprint(item.session, getActiveAgyAccount());
    if (
      worker.proc &&
      worker.proc.exitCode === null &&
      worker.configFingerprint !== fingerprint
    ) {
      await this.terminateProcessAndWait(worker, true);
    }

    let activeSession = item.session;
    try {
      await this.ensureProcessStarted(worker, activeSession, item.callbacks);
    } catch (initErr) {
      let currentErr = initErr;
      let reason = currentErr instanceof Error ? currentErr.message : String(currentErr);

      if (
        activeSession.model &&
        /invalid model selection|not recognized as a known model/i.test(reason)
      ) {
        const staleModel = activeSession.model;
        console.warn(
          `[AgyProcessManager] Init failed for model "${staleModel}" (${reason}); falling back to default model.`,
        );
        await this.terminateProcessAndWait(worker, true);
        item.callbacks.onModelFallback?.(staleModel, reason);
        activeSession = { ...activeSession, model: null };
        try {
          await this.ensureProcessStarted(worker, activeSession, item.callbacks);
          currentErr = null;
        } catch (retryErr) {
          currentErr = retryErr;
          reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
        }
      }

      if (currentErr) {
        const staleConversationId = activeSession.conversationId;
        if (!staleConversationId) {
          throw currentErr;
        }
        console.warn(
          `[AgyProcessManager] Init failed for conversation ${staleConversationId} (${reason}); falling back to fresh session.`,
        );
        await this.terminateProcessAndWait(worker, true);
        item.callbacks.onConversationFallback?.(staleConversationId, reason);
        activeSession = {
          ...activeSession,
          conversationId: null,
        };
        await this.ensureProcessStarted(worker, activeSession, item.callbacks);
      }
    }

    const proc = worker.proc;
    if (!proc || proc.exitCode !== null || proc.stdin.destroyed) {
      throw new Error("Proses agy tidak aktif setelah inisialisasi.");
    }

    worker.lastActiveAt = Date.now();

    return new Promise<TurnExecutionResult>((resolve) => {
      const turnState: ActiveTurnState = {
        resolve,
        callbacks: item.callbacks,
        createdMarkdownFiles: new Set<string>(),
        watchdog: null,
        stopEscalation: null,
        timedOut: false,
        stopRequested: false,
      };

      if (this.config.agyTimeoutSec > 0) {
        turnState.watchdog = setTimeout(() => {
          if (worker.activeTurn === turnState) {
            turnState.timedOut = true;
            this.terminateProcess(worker, true);
            this.finishActiveTurn(worker, {
              status: "TIMEOUT",
              response: "",
            });
          }
        }, this.config.agyTimeoutSec * 1000);
        turnState.watchdog.unref();
      }

      worker.activeTurn = turnState;

      const payload: AgyUserInputEvent = {
        event: "user",
        message: {
          role: "user",
          content: item.prompt,
        },
      };

      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.terminateProcess(worker, true);
        this.finishActiveTurn(worker, {
          status: "ERROR",
          response: "",
          error: `Gagal menulis ke stdin agy: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }

  private async ensureProcessStarted(
    worker: ManagedWorker,
    session: SessionRecord,
    callbacks: TurnCallbacks,
  ): Promise<void> {
    if (worker.proc && worker.proc.exitCode === null && !worker.proc.killed) {
      if (worker.initReady) {
        await worker.initReady;
      }
      return;
    }

    const cwd = fs.existsSync(session.workdir)
      ? session.workdir
      : this.config.agyWorkdir;

    const args: string[] = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--add-dir",
      this.config.inboxDir,
      "--effort",
      session.effort,
    ];

    if (this.config.agySandbox) {
      args.push("--sandbox");
    }
    if (this.config.agySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    if (session.model) {
      args.push("--model", session.model);
    }
    if (session.conversationId) {
      args.push("--conversation", session.conversationId);
    }

    const proc = spawn(this.config.agyBin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      env: process.env,
    });

    worker.proc = proc;
    worker.stderrBuf = "";
    worker.configFingerprint = buildConfigFingerprint(session, getActiveAgyAccount());
    worker.lastActiveAt = Date.now();

    worker.initReady = new Promise<void>((resolve, reject) => {
      worker.initResolve = resolve;
      worker.initReject = reject;
    });

    const initTimeout = setTimeout(() => {
      if (worker.initReject) {
        const reject = worker.initReject;
        worker.initResolve = null;
        worker.initReject = null;
        this.terminateProcess(worker, true);
        reject(new Error("Timeout menunggu event init dari agy (60 detik)."));
      }
    }, 60_000);
    initTimeout.unref();

    proc.stderr.on("data", (chunk: Buffer) => {
      worker.stderrBuf = (worker.stderrBuf + chunk.toString("utf8")).slice(-4000);
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    worker.rl = rl;

    rl.on("line", (rawLine) => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return;
      let ev: AgyStreamEvent;
      try {
        ev = JSON.parse(line) as AgyStreamEvent;
      } catch {
        return;
      }

      if (ev.event === "init") {
        clearTimeout(initTimeout);
        if (ev.conversation_id) {
          callbacks.onInit?.(ev.conversation_id);
        }
        if (worker.initResolve) {
          const resolve = worker.initResolve;
          worker.initResolve = null;
          worker.initReject = null;
          resolve();
        }
        return;
      }

      if (ev.event === "step_update" && ev.step_update) {
        const active = worker.activeTurn;
        if (active) {
          const createdMd = extractCreatedMdPath(ev.step_update);
          if (createdMd) {
            active.createdMarkdownFiles.add(createdMd);
          }
          active.callbacks.onStepUpdate?.(ev.step_update);
        }
        return;
      }

      if (ev.event === "result" && ev.result) {
        this.finishActiveTurn(worker, ev.result);
      }
    });

    proc.on("error", (err) => {
      clearTimeout(initTimeout);
      if (worker.initReject) {
        const reject = worker.initReject;
        worker.initResolve = null;
        worker.initReject = null;
        reject(err);
      }
      if (worker.activeTurn) {
        this.finishActiveTurn(worker, {
          status: "ERROR",
          response: "",
          error: err.message,
        });
      }
    });

    proc.on("close", (code, sig) => {
      clearTimeout(initTimeout);
      if (worker.proc === proc) {
        worker.proc = null;
        worker.rl?.close();
        worker.rl = null;
      }
      if (worker.initReject) {
        const reject = worker.initReject;
        worker.initResolve = null;
        worker.initReject = null;
        reject(
          new Error(
            `Proses agy berhenti saat init (code=${code}, sig=${sig}): ${worker.stderrBuf.trim()}`,
          ),
        );
      }
      if (worker.activeTurn) {
        const active = worker.activeTurn;
        if (active.stopRequested) {
          this.finishActiveTurn(worker, { status: "INTERRUPTED", response: "" });
        } else if (active.timedOut) {
          this.finishActiveTurn(worker, { status: "TIMEOUT", response: "" });
        } else {
          this.finishActiveTurn(worker, {
            status: "ERROR",
            response: "",
            error:
              worker.stderrBuf.trim() ||
              `Proses agy keluar tak terduga (code=${code}, signal=${sig}).`,
          });
        }
      }
    });

    await worker.initReady;
  }

  private finishActiveTurn(worker: ManagedWorker, result: AgyResultPayload): void {
    const active = worker.activeTurn;
    if (!active) return;
    worker.activeTurn = null;
    worker.lastActiveAt = Date.now();

    if (active.watchdog) clearTimeout(active.watchdog);
    if (active.stopEscalation) clearTimeout(active.stopEscalation);

    active.resolve({
      result,
      createdMarkdownFiles: [...active.createdMarkdownFiles],
    });
  }

  private terminateProcessAndWait(worker: ManagedWorker, force: boolean): Promise<void> {
    const proc = worker.proc;
    if (!proc || proc.exitCode !== null) {
      this.terminateProcess(worker, force);
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(maxWait);
        resolve();
      };
      proc.once("close", done);
      proc.once("exit", done);
      const maxWait = setTimeout(done, force ? 2500 : 4500);
      maxWait.unref();
      this.terminateProcess(worker, force);
    });
  }

  private terminateProcess(worker: ManagedWorker, force: boolean): void {
    const proc = worker.proc;
    worker.proc = null;
    worker.rl?.close();
    worker.rl = null;
    if (!proc) return;

    try {
      if (!proc.stdin.destroyed) {
        proc.stdin.end();
      }
    } catch {
      // ignore
    }

    if (proc.exitCode === null) {
      const killGroup = (signal: NodeJS.Signals): void => {
        try {
          if (proc.pid) {
            process.kill(-proc.pid, signal);
          } else {
            proc.kill(signal);
          }
        } catch {
          try {
            proc.kill(signal);
          } catch {
            // ignore
          }
        }
      };

      killGroup("SIGTERM");
      const escalate = setTimeout(() => {
        if (proc.exitCode === null) {
          killGroup("SIGKILL");
        }
      }, force ? 1500 : 3500);
      escalate.unref();
    }
  }

  private reapIdleWorkers(): void {
    if (this.config.agyIdleTimeoutSec <= 0) return;
    const now = Date.now();
    const limitMs = this.config.agyIdleTimeoutSec * 1000;

    for (const worker of this.workers.values()) {
      if (
        worker.proc &&
        worker.proc.exitCode === null &&
        !worker.activeTurn &&
        worker.queue.length === 0 &&
        now - worker.lastActiveAt > limitMs
      ) {
        console.log(
          `[AgyProcessManager] Session ${worker.sessionKey} idle > ${this.config.agyIdleTimeoutSec}s; sleeping worker.`,
        );
        this.terminateProcess(worker, false);
      }
    }
  }
}
