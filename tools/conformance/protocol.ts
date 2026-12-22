// Long-lived JSON-lines worker protocol client (tools/conformance/README.md).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

import type {
  StoreCaseSpec,
  StoreOpCase,
  StoreTrace
} from '../../impl/ts/ecs/src/__test__/support/conformance-runner';

export const PROTOCOL_VERSION = 1;

export type ConformanceCase = StoreCaseSpec & StoreOpCase;

export type WorkerStart = {
  backends: string[];
  protocol: number;
};

export type WorkerRequest = {
  backend: string;
  case: ConformanceCase;
  id: number;
};

export type WorkerReply =
  { crash: string; id: number } | { id: number; trace: StoreTrace };

export type WorkerOutcome =
  { crash: string; ok: false } | { ok: true; trace: StoreTrace };

export type WorkerSpawnSpec = {
  args: string[];
  command: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  name: string;
  timeoutMs?: number;
};

type PendingRequest = {
  reject: (error: Error) => void;
  resolve: (reply: WorkerReply) => void;
  timer: ReturnType<typeof setTimeout>;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 60_000;
const GRACEFUL_EXIT_MS = 1_000;
const FORCE_KILL_MS = 1_000;

/**
 * Manages one long-lived worker process speaking JSON lines on stdin/stdout.
 * Serialises requests per worker so one backend crash cannot poison sibling
 * requests on the same worker, and restarts automatically after a crash or
 * timeout so shrinking can continue cleanly on fresh processes.
 */
export class JsonLinesWorker {
  private backends: string[] = [];
  private closed = false;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private proc: ChildProcessWithoutNullStreams | undefined;
  private queue: Promise<void> = Promise.resolve();
  private rl: Interface | undefined;
  private starting: Promise<void> | undefined;
  private stderrBuf: string[] = [];
  private readonly spec: WorkerSpawnSpec;

  constructor(spec: WorkerSpawnSpec) {
    this.spec = spec;
  }

  async start(): Promise<string[]> {
    await this.ensureRunning();
    return [...this.backends];
  }

  run(backend: string, testCase: ConformanceCase): Promise<WorkerOutcome> {
    const next = this.queue.then(() => this.runSerialized(backend, testCase));
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async runSerialized(
    backend: string,
    testCase: ConformanceCase
  ): Promise<WorkerOutcome> {
    if (this.closed) {
      throw new Error(`Worker ${this.spec.name} is closed`);
    }
    await this.ensureRunning();
    const id = this.nextId++;
    const req: WorkerRequest = { backend, case: testCase, id };
    const timeoutMs = this.spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;

    try {
      const reply = await new Promise<WorkerReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          timedOut = true;
          this.pending.delete(id);
          reject(
            new Error(
              `Worker ${this.spec.name} timed out after ${timeoutMs}ms on ${backend}`
            )
          );
        }, timeoutMs);
        this.pending.set(id, { reject, resolve, timer });
        this.proc!.stdin.write(`${JSON.stringify(req)}\n`, err => {
          if (err) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(err);
          }
        });
      });

      if ('crash' in reply) {
        await this.restart(true);
        return { crash: reply.crash, ok: false };
      }
      return { ok: true, trace: reply.trace };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stderr = this.stderrBuf.join('').trim();
      await this.restart(!timedOut);
      return {
        crash: stderr ? `${message}\nstderr:\n${stderr}` : message,
        ok: false
      };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopProcess(true);
  }

  private async ensureRunning(): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    if (!this.starting) {
      this.starting = this.spawnProcess().finally(() => {
        this.starting = undefined;
      });
    }
    await this.starting;
  }

  private async restart(graceful: boolean): Promise<void> {
    await this.stopProcess(graceful);
    if (!this.closed) {
      await this.ensureRunning();
    }
  }

  private async stopProcess(graceful = true): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.rl?.close();
    this.rl = undefined;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Worker ${this.spec.name} stopped`));
      this.pending.delete(id);
    }
    if (!proc) {
      return;
    }
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>(resolve => {
      if (proc.exitCode !== null || proc.killed) {
        resolve();
        return;
      }
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (termTimer) {
          clearTimeout(termTimer);
        }
        if (killTimer) {
          clearTimeout(killTimer);
        }
        resolve();
      };

      const sendTerm = () => {
        if (proc.exitCode !== null || proc.killed) {
          finish();
          return;
        }
        killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, FORCE_KILL_MS);
        try {
          proc.kill('SIGTERM');
        } catch {
          finish();
        }
      };

      proc.once('exit', finish);
      if (graceful) {
        // Give the worker (e.g. Elixir's Mnesia cleanup on EOF) a moment to
        // exit cleanly after stdin closes before escalating to SIGTERM.
        termTimer = setTimeout(sendTerm, GRACEFUL_EXIT_MS);
      } else {
        sendTerm();
      }
    });
  }

  private spawnProcess(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.stderrBuf = [];
      const proc = spawn(this.spec.command, this.spec.args, {
        cwd: this.spec.cwd,
        env: { ...process.env, ...this.spec.env },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      this.proc = proc;

      let started = false;
      const startTimer = setTimeout(() => {
        if (!started) {
          reject(
            new Error(
              `Worker ${this.spec.name} did not emit startup banner within ${STARTUP_TIMEOUT_MS}ms.\nstderr:\n${this.stderrBuf.join('')}`
            )
          );
          void this.stopProcess();
        }
      }, STARTUP_TIMEOUT_MS);

      proc.stderr.on('data', (chunk: Buffer) => {
        this.stderrBuf.push(chunk.toString('utf8'));
        if (this.stderrBuf.length > 50) {
          this.stderrBuf.shift();
        }
      });

      const rl = createInterface({ input: proc.stdout });
      this.rl = rl;

      rl.on('line', line => {
        if (!line.trim()) {
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          const err = new Error(
            `Worker ${this.spec.name} emitted non-JSON line on stdout: ${line}`
          );
          if (!started) {
            clearTimeout(startTimer);
            reject(err);
          } else {
            this.failAllPending(err);
          }
          return;
        }

        if (!started) {
          const banner = parsed as Partial<WorkerStart>;
          if (
            banner.protocol !== PROTOCOL_VERSION ||
            !Array.isArray(banner.backends)
          ) {
            clearTimeout(startTimer);
            reject(
              new Error(
                `Worker ${this.spec.name} sent invalid startup message: ${line}`
              )
            );
            return;
          }
          started = true;
          clearTimeout(startTimer);
          this.backends = banner.backends.map(String);
          resolve();
          return;
        }

        const reply = parsed as WorkerReply;
        const entry = this.pending.get(reply.id);
        if (!entry) {
          return;
        }
        clearTimeout(entry.timer);
        this.pending.delete(reply.id);
        entry.resolve(reply);
      });

      proc.on('error', err => {
        if (!started) {
          clearTimeout(startTimer);
          reject(err);
        } else {
          this.failAllPending(err);
        }
      });

      proc.on('exit', (code, signal) => {
        const stderr = this.stderrBuf.join('').trim();
        const err = new Error(
          `Worker ${this.spec.name} exited (code=${String(code)}, signal=${String(signal)})${stderr ? `\nstderr:\n${stderr}` : ''}`
        );
        if (!started) {
          clearTimeout(startTimer);
          reject(err);
        } else {
          this.failAllPending(err);
        }
      });
    });
  }

  private failAllPending(error: Error) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
