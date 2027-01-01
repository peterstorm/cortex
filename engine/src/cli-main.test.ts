/**
 * main() resolves the local embedding runtime before dispatch, so on NixOS the
 * native-library re-exec happens before a stdin-driven handler drains stdin or
 * an extraction handler takes its lock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrepareLocalEmbeddingRuntime = vi.fn();
vi.mock('./infra/local-embed.js', () => ({
  disposeLocalModel: vi.fn(async () => {}),
  embedLocal: vi.fn(async () => new Float32Array(512)),
  ensureModelLoaded: vi.fn(async () => true),
  prepareLocalEmbeddingRuntime: () => mockPrepareLocalEmbeddingRuntime(),
}));

describe('cli - main pre-dispatch embedding runtime', () => {
  const originalArgv = process.argv;
  const originalConsoleError = console.error;

  beforeEach(() => {
    mockPrepareLocalEmbeddingRuntime.mockReset();
    console.error = () => {};
  });

  afterEach(() => {
    process.argv = originalArgv;
    console.error = originalConsoleError;
  });

  it('prepares the embedding runtime before dispatch for embedding subcommands', async () => {
    const { main } = await import('./cli.js');
    expect(typeof main).toBe('function');
    const order: string[] = [];
    mockPrepareLocalEmbeddingRuntime.mockImplementation(() => {
      order.push('prepare');
    });
    console.error = () => {
      order.push('handler-result');
    };

    process.argv = ['bun', 'cli.ts', 'backfill'];
    expect(await main()).toBe(1);

    expect(mockPrepareLocalEmbeddingRuntime).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('prepare');
  });

  it('does not prepare the runtime for a non-embedding subcommand', async () => {
    const { main } = await import('./cli.js');
    expect(typeof main).toBe('function');

    process.argv = ['bun', 'cli.ts', 'generate'];
    expect(await main()).toBe(1);

    expect(mockPrepareLocalEmbeddingRuntime).not.toHaveBeenCalled();
  });
});
