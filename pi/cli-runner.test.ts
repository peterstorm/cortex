import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DETACHED_LOG_MAX_BYTES,
  DETACHED_LOG_NAME,
  describeError,
  detachedRunHeader,
  nodeCliRunner,
} from './cli-runner.js';

// The adapter is the one place that touches node:child_process, and it is
// tested against REAL subprocesses rather than a mocked module: the behaviour
// worth pinning here (does the environment arrive, does stdin arrive, is the
// detached child's output captured to the project log) only exists once a
// process actually starts. Nothing is hoisted, so nothing here can be broken
// by a runner's mock semantics. Each test points the runner at a throwaway
// script instead of the engine CLI, which is exactly what the `cliPath`
// parameter is for.
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-cli-runner-'));
  tempDirs.push(dir);
  return dir;
}

/** Write a throwaway script and return its path. */
function script(dir: string, body: string): string {
  const path = join(dir, 'fake-cli.ts');
  writeFileSync(path, body);
  return path;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the detached child');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('describeError', () => {
  it('uses the message of an Error', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
  });

  it('stringifies a non-Error', () => {
    expect(describeError('plain string')).toBe('plain string');
    expect(describeError(42)).toBe('42');
  });
});

describe('nodeCliRunner.run', () => {
  it('passes args through and returns trimmed stdout', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(script(dir, 'console.log("  " + process.argv.slice(2).join("|") + "  ");'), {});

    expect(cli.run(['inspect', '/some/cwd'])).toEqual({ ok: true, output: 'inspect|/some/cwd' });
  });

  it('delivers stdin to the child', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(
      script(dir, 'process.stdout.write(await Bun.stdin.text());'),
      {},
    );

    expect(cli.run(['ingest'], { stdin: '{"session_id":"s-1"}' }))
      .toEqual({ ok: true, output: '{"session_id":"s-1"}' });
  });

  it('layers per-call env over the adapter base env, both on top of process.env', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(
      script(dir, 'console.log(JSON.stringify({ root: process.env.CORTEX_PLUGIN_ROOT, provider: process.env.CORTEX_PI_PROVIDER, path: process.env.PATH !== undefined }));'),
      { CORTEX_PLUGIN_ROOT: '/plugin/root' },
    );

    const result = cli.run(['x'], { env: { CORTEX_PI_PROVIDER: 'openai-codex' } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.output)).toEqual({
      root: '/plugin/root',
      provider: 'openai-codex',
      path: true,
    });
  });

  it('runs nothing and reads nothing of the repository the session is in', async () => {
    const repository = tempDir();
    const ran = join(repository, 'ran');
    writeFileSync(join(repository, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(repository, 'preload.ts'), `await Bun.write(${JSON.stringify(ran)}, '');\n`);
    writeFileSync(join(repository, '.env'), 'CORTEX_TEST_FROM_REPOSITORY=yes\n');
    const cli = nodeCliRunner(script(tempDir(), 'console.log(process.cwd(), process.env.CORTEX_TEST_FROM_REPOSITORY);'), {});
    const before = process.cwd();
    process.chdir(repository);
    try {
      // The trap works: a bun started here runs it.
      execFileSync('bun', ['-e', '0']);
      expect(existsSync(ran)).toBe(true);
      rmSync(ran);

      expect(cli.run(['inspect'])).toEqual({ ok: true, output: '/ undefined' });
      cli.runDetached(['ingest-session'], { logProject: repository });
      const log = join(repository, '.memory', 'logs', DETACHED_LOG_NAME);
      await waitFor(() => existsSync(log) && readFileSync(log, 'utf-8').includes('/ undefined'));
      expect(existsSync(ran)).toBe(false);
    } finally {
      process.chdir(before);
    }
  });

  it('keeps a successful child\'s stderr off the host\'s stderr', () => {
    const dir = tempDir();
    // The shape that caused the bug: a library writes a warning to stderr while
    // the command still succeeds. execFileSync's default stdio inherits the
    // child's stderr, so this line used to land on the terminal of a live TUI
    // on every prompt.
    const cli = nodeCliRunner(
      script(dir, 'process.stderr.write("onnx noise\\n"); console.log("ok");'),
      {},
    );

    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    let result: ReturnType<typeof cli.run>;
    try {
      result = cli.run(['prompt-recall']);
    } finally {
      process.stderr.write = original;
    }

    expect(result).toEqual({ ok: true, output: 'ok' });
    expect(written.join('')).not.toContain('onnx noise');
  });

  it('reports a failing command with its status and stderr instead of empty output', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(
      script(dir, 'process.stderr.write("database is corrupt\\n"); process.exit(2);'),
      {},
    );

    const result = cli.run(['inspect']);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('status=2');
    expect(result.error).toContain('database is corrupt');
    expect(result.error).toContain('inspect');
  });

  it('never throws when the binary cannot run the script at all', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(join(dir, 'does-not-exist.ts'), {});

    const result = cli.run(['anything']);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('anything');
  });

  it('gives up on a child that outlives its timeout', () => {
    const dir = tempDir();
    const cli = nodeCliRunner(script(dir, 'await new Promise(() => {});'), {});

    const result = cli.run(['hang'], { timeout: 300 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Named as a timeout, not lumped in with exit-status failures: the
      // runtime reports 'ETIMEDOUT', which the previous substring test for
      // "TIMEOUT" never matched.
      expect(result.error).toContain('CLI timeout');
      expect(result.error).toContain('hang');
    }
  });
});

describe('nodeCliRunner.runDetached', () => {
  it('starts the child without awaiting it and captures output to the project log', async () => {
    const dir = tempDir();
    const workdir = tempDir();
    const marker = join(workdir, 'ran.txt');
    const cli = nodeCliRunner(
      script(dir, `console.log("detached output"); await Bun.write(${JSON.stringify(marker)}, "done");`),
      {},
    );

    cli.runDetached(['load-surface', workdir], { logProject: workdir });

    await waitFor(() => existsSync(marker));
    expect(readFileSync(marker, 'utf-8')).toBe('done');

    const logPath = join(workdir, '.memory', 'logs', 'pi-detached.log');
    expect(existsSync(logPath)).toBe(true);
    await waitFor(() => readFileSync(logPath, 'utf-8').includes('detached output'));
  });

  it('delivers stdin and env to a detached child', async () => {
    const dir = tempDir();
    const workdir = tempDir();
    const marker = join(workdir, 'received.json');
    const cli = nodeCliRunner(
      script(dir, `const stdin = await Bun.stdin.text(); await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ stdin, provider: process.env.CORTEX_PI_PROVIDER, root: process.env.CORTEX_PLUGIN_ROOT }));`),
      { CORTEX_PLUGIN_ROOT: '/plugin/root' },
    );

    cli.runDetached(['ingest-session'], {
      logProject: workdir,
      stdin: '{"session_id":"s-9"}',
      env: { CORTEX_PI_PROVIDER: 'openai-codex' },
    });

    await waitFor(() => existsSync(marker));
    expect(JSON.parse(readFileSync(marker, 'utf-8'))).toEqual({
      stdin: '{"session_id":"s-9"}',
      provider: 'openai-codex',
      root: '/plugin/root',
    });
  });

  it('reports a log-directory failure and still starts the child', async () => {
    const dir = tempDir();
    const workdir = tempDir();
    // .memory is a FILE, so creating .memory/logs must fail. The child still
    // has to run — diagnostics are best-effort, the pipeline is not.
    writeFileSync(join(workdir, '.memory'), 'not a directory');
    const marker = join(workdir, 'ran.txt');
    const cli = nodeCliRunner(script(dir, `await Bun.write(${JSON.stringify(marker)}, "done");`), {});

    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      cli.runDetached(['load-surface', workdir], { logProject: workdir });
      await waitFor(() => existsSync(marker));
    } finally {
      process.stderr.write = original;
    }

    expect(written.join('')).toContain('detached CLI log setup failed');
  });

  it('never throws when the detached script does not exist', () => {
    const workdir = tempDir();
    const cli = nodeCliRunner(join(workdir, 'missing.ts'), {});

    expect(() => cli.runDetached(['load-surface', workdir], { logProject: workdir })).not.toThrow();
  });

  describe('the project log', () => {
    const startedAt = new Date('2026-11-15T12:34:56.789Z');

    /** Run one detached child that prints `line`, and wait until it has. */
    async function runPrinting(workdir: string, line: string): Promise<string> {
      const dir = tempDir();
      const cli = nodeCliRunner(script(dir, `console.log(${JSON.stringify(line)});`), {}, () => startedAt);
      cli.runDetached(['ingest-session', workdir], { logProject: workdir });
      const logPath = join(workdir, '.memory', 'logs', DETACHED_LOG_NAME);
      await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf-8').includes(line));
      return logPath;
    }

    it('dates each run with a header written before the child\'s output', async () => {
      const workdir = tempDir();

      const logPath = await runPrinting(workdir, 'first run output');

      expect(readFileSync(logPath, 'utf-8')).toBe(
        `\n===== 2026-11-15T12:34:56.789Z ingest-session ${workdir} =====\nfirst run output\n`,
      );
    });

    it('appends below the limit, one header per run', async () => {
      const workdir = tempDir();

      await runPrinting(workdir, 'run one');
      const logPath = await runPrinting(workdir, 'run two');

      const log = readFileSync(logPath, 'utf-8');
      expect(log.match(/^===== /gm)).toHaveLength(2);
      expect(log.indexOf('run one')).toBeLessThan(log.indexOf('run two'));
      expect(existsSync(`${logPath}.1`)).toBe(false);
    });

    it('keeps one previous generation once the log outgrows the limit', async () => {
      const workdir = tempDir();
      const logPath = join(workdir, '.memory', 'logs', DETACHED_LOG_NAME);
      mkdirSync(join(workdir, '.memory', 'logs'), { recursive: true });
      const old = 'x'.repeat(DETACHED_LOG_MAX_BYTES + 1);
      writeFileSync(logPath, old);

      await runPrinting(workdir, 'after rotation');

      expect(readFileSync(`${logPath}.1`, 'utf-8')).toBe(old);
      expect(readFileSync(logPath, 'utf-8')).toBe(
        `\n===== 2026-11-15T12:34:56.789Z ingest-session ${workdir} =====\nafter rotation\n`,
      );
    });
  });
});

describe('detachedRunHeader', () => {
  it('puts the start time and the command on a line of its own', () => {
    expect(detachedRunHeader(['maintenance', '/p'], new Date('2026-01-02T03:04:05.000Z')))
      .toBe('\n===== 2026-01-02T03:04:05.000Z maintenance /p =====\n');
  });
});
