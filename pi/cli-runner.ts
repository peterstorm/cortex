/**
 * The engine-CLI subprocess boundary, as an owned port plus its real adapter.
 *
 * The extension used to call `execFileSync`/`spawn` from `node:child_process`
 * directly, which left its tests with nothing to intercept but the vendor
 * module itself — `vi.mock('node:child_process', ...)`. That seam is sensitive
 * to hoisting differences between vitest and bun's vitest shim, and it has
 * killed the whole extension suite at import twice (fixed in 153e032, reverted
 * in e1b26f3): every test in the file silently stopped running.
 *
 * With the boundary owned here, the extension depends on a two-method
 * interface that a plain object satisfies, so its tests need no mocking
 * framework at all. `node:child_process` is reached from exactly one place —
 * `nodeCliRunner` below — and the process-level details it owns (the log file,
 * stdio wiring, detachment) stay behind it.
 */

import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";

/**
 * The project log every detached child appends to. Past this size it is
 * renamed to `pi-detached.log.1` (one previous generation kept) before the next
 * run opens it: the log used to grow without bound, 36 MB in one busy project.
 * A child still writing to the old file keeps its descriptor, so a rename
 * never loses lines.
 */
export const DETACHED_LOG_NAME = "pi-detached.log";
export const DETACHED_LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Pure: the line that opens one detached run's output. Children write raw
 * engine output with no timestamps of their own, so this header is what dates
 * every line below it and separates one run from the next.
 */
export function detachedRunHeader(args: readonly string[], startedAt: Date): string {
  return `\n===== ${startedAt.toISOString()} ${args.join(" ")} =====\n`;
}

/** Open the project log for appending, rotating it first once it is too big. */
function openDetachedLog(logDir: string): number {
  const logPath = join(logDir, DETACHED_LOG_NAME);
  const size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
  if (size > DETACHED_LOG_MAX_BYTES) renameSync(logPath, `${logPath}.1`);
  return openSync(logPath, "a", 0o600);
}

export type CliRunResult =
  | Readonly<{ ok: true; output: string }>
  | Readonly<{ ok: false; error: string }>;

export type CliRunOptions = Readonly<{
  stdin?: string;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}>;

export type CliDetachedOptions = Readonly<{
  stdin?: string;
  /** The project whose log (`.memory/logs`) takes the child's output; inherited output without one. */
  logProject?: string;
  env?: NodeJS.ProcessEnv;
}>;

/**
 * How the extension reaches the engine. Both methods are total: neither
 * throws, because a Pi lifecycle hook must never be blocked by a broken
 * engine, and a failure that cannot be seen is worse than one that is
 * reported.
 *
 * A child runs in `/`, never in the project, so there is no option for it: a
 * command is told its project by its arguments or its stdin.
 */
export type CliRunner = Readonly<{
  /** Run to completion and retain failure identity. */
  run(args: readonly string[], options?: CliRunOptions): CliRunResult;
  /** Fire and forget: the caller never awaits the child. */
  runDetached(args: readonly string[], options?: CliDetachedOptions): void;
}>;

/** One message shape for a caught unknown, used at every catch site here. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * bun runs the preload of a bunfig.toml in its directory and loads the .env
 * there. The session's directory is a repository that may be a stranger's.
 */
const OUTSIDE_ANY_REPOSITORY = "--cwd=/";

/**
 * Build the real adapter for a resolved CLI entrypoint.
 *
 * @param cliPath - Absolute path to the engine's cli.ts
 * @param baseEnv - Environment every child inherits on top of process.env
 * @param now - Clock for the detached log's run headers
 */
export function nodeCliRunner(
  cliPath: string,
  baseEnv: NodeJS.ProcessEnv,
  now: () => Date = () => new Date(),
): CliRunner {
  // One env builder for both methods: they differ in how they start a child,
  // never in what environment it gets, and two copies of this spread is how a
  // variable ends up passed to one path and not the other.
  const childEnv = (overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...process.env,
    ...baseEnv,
    ...overrides,
  });

  return {
    run(args, options) {
      try {
        const output = execFileSync("bun", [OUTSIDE_ANY_REPOSITORY, cliPath, ...args], {
          input: options?.stdin ?? "",
          timeout: options?.timeout ?? 30_000,
          encoding: "utf-8",
          env: childEnv(options?.env),
          // Piped EXPLICITLY. With no `stdio` option, execFileSync inherits the
          // child's stderr, so every warning the engine's libraries emit lands
          // on the host's terminal — a live TUI, for this extension.
          // prompt-recall loads the embedding model in a fresh process on
          // EVERY prompt, so that is not an occasional stray line but a block
          // of onnx/model2vec chatter on every prompt submitted. Piping keeps
          // the child's diagnostics out of the UI and still populates
          // `failure.stderr` for the failure branch below.
          stdio: ["pipe", "pipe", "pipe"],
        }).trim();
        return { ok: true, output };
      } catch (error) {
        // Never block the Pi lifecycle, but preserve enough bounded diagnostics
        // to distinguish "no data" from a broken runtime or engine command.
        const failure = error as Error & {
          status?: number;
          signal?: string;
          code?: string;
          stderr?: Buffer | string;
        };
        const message = failure.message ?? String(error);
        const stderr = String(failure.stderr ?? "").trim().slice(0, 1_000);
        // Timeouts are identified by `code`, not by scanning the message: the
        // runtime spells this "ETIMEDOUT", which does NOT contain the substring
        // "TIMEOUT", so the message test this replaces never once matched and
        // every timeout was reported through the generic branch.
        const diagnostic = failure.code === "ETIMEDOUT"
          ? `CLI timeout: ${args.join(" ")}`
          : `CLI failed: bun ${args.join(" ")} ` +
            `(status=${failure.status ?? "n/a"}, ` +
            `signal=${failure.signal ?? "none"}): ${message}` +
            (stderr === "" ? "" : `\n${stderr}`);
        process.stderr.write(`[cortex] ${diagnostic}\n`);
        return { ok: false, error: diagnostic };
      }
    },

    runDetached(args, options) {
      let logFd: number | undefined;
      let outputTarget: number | "inherit" = "inherit";
      try {
        if (options?.logProject) {
          const logDir = join(options.logProject, ".memory", "logs");
          mkdirSync(logDir, { recursive: true });
          logFd = openDetachedLog(logDir);
          writeSync(logFd, detachedRunHeader(args, now()));
          outputTarget = logFd;
        }
      } catch (error) {
        process.stderr.write(
          `[cortex] detached CLI log setup failed for ${args.join(" ")}: ` +
            `${describeError(error)}; inheriting output\n`
        );
      }

      try {
        const proc = spawn("bun", [OUTSIDE_ANY_REPOSITORY, cliPath, ...args], {
          stdio: options?.stdin
            ? ["pipe", outputTarget, outputTarget]
            : ["ignore", outputTarget, outputTarget],
          detached: true,
          env: childEnv(options?.env),
        });
        proc.once?.("error", (error) => {
          process.stderr.write(`[cortex] detached CLI spawn failed for ${args.join(" ")}: ${error.message}\n`);
        });
        if (options?.stdin && proc.stdin) {
          proc.stdin.once?.("error", (error) => {
            process.stderr.write(`[cortex] detached CLI stdin failed for ${args.join(" ")}: ${error.message}\n`);
          });
          proc.stdin.write(options.stdin);
          proc.stdin.end();
        }
        proc.unref();
      } catch (error) {
        process.stderr.write(
          `[cortex] detached CLI setup failed for ${args.join(" ")}: ${describeError(error)}\n`
        );
      } finally {
        if (logFd !== undefined) closeSync(logFd);
      }
    },
  };
}
