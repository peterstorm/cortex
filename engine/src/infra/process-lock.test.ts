import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { whileHolding } from './process-lock.js';

const MODULE = fileURLToPath(new URL('./process-lock.ts', import.meta.url));

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cortex-process-lock-'));
  file = path.join(dir, 'worker.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const nothing = async (): Promise<void> => {};

describe('whileHolding', () => {
  test('keeps a second one out while the first works, and lets it in after', async () => {
    let second: boolean | undefined;
    expect(await whileHolding(file, async () => {
      second = await whileHolding(file, nothing);
    })).toBe(true);
    expect(second).toBe(false);
    expect(await whileHolding(file, nothing)).toBe(true);
  });

  test('work that throws gives the lock back', async () => {
    await expect(whileHolding(file, () => Promise.reject(new Error('broke')))).rejects.toThrow('broke');
    expect(await whileHolding(file, nothing)).toBe(true);
  });

  test('a file that is no lock is an error, not a lock somebody holds', async () => {
    writeFileSync(file, 'something else entirely, and long enough not to pass for an empty database');
    await expect(whileHolding(file, nothing)).rejects.toThrow();
  });

  test('a holder killed outright leaves no lock behind, whoever has its PID next', async () => {
    const holder = Bun.spawn(
      [process.execPath, '-e', `import { whileHolding } from ${JSON.stringify(MODULE)};
await whileHolding(${JSON.stringify(file)}, async () => { console.log('held'); await Bun.sleep(60_000); });`],
      { stdout: 'pipe', stderr: 'inherit' },
    );
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain('held');
    expect(await whileHolding(file, nothing)).toBe(false);
    holder.kill('SIGKILL');
    await holder.exited;
    expect(readdirSync(dir)).toEqual(['worker.lock']);
    expect(await whileHolding(file, nothing)).toBe(true);
  }, 20_000);
});
