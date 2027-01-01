/**
 * Tests for single-JOIN entity profile loading (`getEntityProfilesWithCurrentFacts`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import { createMemory } from '../core/types.js';
import {
  getEntityProfilesWithCurrentFacts,
  insertFact,
  insertMemory,
  openDatabase,
  supersedeFact,
  updateMemory,
  upsertEntity,
} from './db.js';

function makeMemory(id: string) {
  return createMemory({
    id,
    content: `content for ${id}`,
    summary: `summary for ${id}`,
    memory_type: 'context',
    scope: 'project',
    confidence: 0.9,
    priority: 5,
    source_type: 'extraction',
    source_session: 'sess-1',
    source_context: '{}',
  });
}

describe('getEntityProfilesWithCurrentFacts', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('groups current facts per entity ordered by entity name and newest fact first', () => {
    insertMemory(db, makeMemory('m1'));
    const zId = upsertEntity(db, 'Zed', 'tool');
    const aId = upsertEntity(db, 'Alpha', 'project', ['A']);
    upsertEntity(db, 'NoFacts', 'tool');

    insertFact(db, {
      id: 'f-old',
      entity_id: aId,
      predicate: 'uses',
      object: 'v1',
      source_memory_id: 'm1',
      confidence: 0.8,
      valid_from: '2026-01-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-01-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-new',
      entity_id: aId,
      predicate: 'runs_on',
      object: 'Bun',
      source_memory_id: 'm1',
      confidence: 0.9,
      valid_from: '2026-06-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-06-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-z',
      entity_id: zId,
      predicate: 'is',
      object: 'editor',
      source_memory_id: 'm1',
      confidence: 0.9,
      valid_from: '2026-03-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-03-01T00:00:00Z',
    });

    const profiles = getEntityProfilesWithCurrentFacts(db);
    expect(profiles.map((p) => p.entity.name)).toEqual(['Alpha', 'Zed']);
    expect(profiles[0].entity.aliases).toEqual(['A']);
    expect(profiles[0].currentFacts.map((f) => f.id)).toEqual(['f-new', 'f-old']);
    expect(profiles[1].currentFacts.map((f) => f.id)).toEqual(['f-z']);
  });

  it('excludes superseded facts and facts whose source memory is archived', () => {
    insertMemory(db, makeMemory('m-active'));
    insertMemory(db, makeMemory('m-archived'));
    const entId = upsertEntity(db, 'Cortex', 'project');

    insertFact(db, {
      id: 'f-keep',
      entity_id: entId,
      predicate: 'embeds_with',
      object: 'potion',
      source_memory_id: 'm-active',
      confidence: 0.9,
      valid_from: '2026-01-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-01-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-superseded',
      entity_id: entId,
      predicate: 'embeds_with',
      object: 'bge',
      source_memory_id: 'm-active',
      confidence: 0.9,
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: null,
      created_at: '2025-01-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-retracted',
      entity_id: entId,
      predicate: 'uses',
      object: 'old-api',
      source_memory_id: 'm-archived',
      confidence: 0.9,
      valid_from: '2026-02-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-02-01T00:00:00Z',
    });

    supersedeFact(db, 'f-superseded');
    updateMemory(db, 'm-archived', { status: 'archived', archived_at: '2026-03-01T00:00:00Z' });

    const profiles = getEntityProfilesWithCurrentFacts(db);
    expect(profiles).toHaveLength(1);
    expect(profiles[0].currentFacts.map((f) => f.id)).toEqual(['f-keep']);
  });

  it('drops corrupt entity and fact rows while preserving healthy siblings', () => {
    insertMemory(db, makeMemory('m1'));
    const badEnt = upsertEntity(db, 'Corrupt', 'tool');
    const goodEnt = upsertEntity(db, 'Healthy', 'tool');
    insertFact(db, {
      id: 'f-under-bad',
      entity_id: badEnt,
      predicate: 'is',
      object: 'broken',
      source_memory_id: 'm1',
      confidence: 0.9,
      valid_from: '2026-01-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-01-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-corrupt',
      entity_id: goodEnt,
      predicate: 'is',
      object: 'bad-conf',
      source_memory_id: 'm1',
      confidence: 0.9,
      valid_from: '2026-01-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-01-01T00:00:00Z',
    });
    insertFact(db, {
      id: 'f-good',
      entity_id: goodEnt,
      predicate: 'is',
      object: 'fine',
      source_memory_id: 'm1',
      confidence: 0.9,
      valid_from: '2026-02-01T00:00:00Z',
      valid_to: null,
      created_at: '2026-02-01T00:00:00Z',
    });

    db.prepare('UPDATE entities SET entity_type = ? WHERE id = ?').run('invalid', badEnt);
    db.prepare('UPDATE facts SET confidence = ? WHERE id = ?').run(9, 'f-corrupt');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const profiles = getEntityProfilesWithCurrentFacts(db);
      expect(profiles.map((p) => p.entity.name)).toEqual(['Healthy']);
      expect(profiles[0].currentFacts.map((f) => f.id)).toEqual(['f-good']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Skipping entity ${badEnt}`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping fact f-corrupt'));
    } finally {
      warn.mockRestore();
    }
  });
});
