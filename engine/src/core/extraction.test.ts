/**
 * Tests for extraction parser functions.
 * Includes property-based tests with fast-check.
 */

import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import {
  truncateTranscript,
  buildExtractionPrompt,
  parseExtractionResponse,
  buildEmbeddingText,
  buildQueryEmbeddingText,
  stripInjectedMemorySurface,
} from "./extraction";
import type { MemoryCandidate, GitContext, MemoryType } from "./types";
import { ENTITY_TYPES, isEntityType } from "./entities";

describe("truncateTranscript", () => {
  it("returns full content when under maxBytes", () => {
    const content = "line1\nline2\nline3\n";
    const result = truncateTranscript(content, 1000);

    expect(result.truncated).toBe(content);
    expect(result.newCursor).toBe(content.length);
  });

  it("truncates to last complete JSONL line", () => {
    const content = "line1\nline2\nline3\n";
    const result = truncateTranscript(content, 12); // Fits "line1\nline2\n"

    expect(result.truncated).toBe("line1\nline2\n");
    expect(result.newCursor).toBe(12);
  });

  it("resumes from cursor position", () => {
    const content = "line1\nline2\nline3\n";
    const result = truncateTranscript(content, 1000, 6);

    expect(result.truncated).toBe("line2\nline3\n");
    expect(result.newCursor).toBe(content.length);
  });

  it("handles cursor at end of content", () => {
    const content = "line1\nline2\n";
    const result = truncateTranscript(content, 1000, content.length);

    expect(result.truncated).toBe("");
    expect(result.newCursor).toBe(content.length);
  });

  it("falls back to raw byte slice when no newline within maxBytes", () => {
    // Regression: when a single JSONL line exceeds maxBytes (e.g. one large
    // tool message), the function previously returned empty + unchanged cursor,
    // causing every subsequent extraction to silently skip the same line.
    // Now it returns the raw slice and advances the cursor so progress is made.
    const content = "very_long_line_without_newline";
    const result = truncateTranscript(content, 10);

    expect(result.truncated).toBe("very_long_");
    expect(result.newCursor).toBe(10);
  });

  it("makes forward progress across multiple runs when a line exceeds maxBytes", () => {
    const content = "a".repeat(250) + "\nshort\n";
    const first = truncateTranscript(content, 100, 0);
    expect(first.truncated.length).toBe(100);
    expect(first.newCursor).toBe(100);

    const second = truncateTranscript(content, 100, first.newCursor);
    expect(second.truncated.length).toBe(100);
    expect(second.newCursor).toBe(200);

    const third = truncateTranscript(content, 100, second.newCursor);
    expect(third.truncated).toBe("a".repeat(50) + "\nshort\n");
    expect(third.newCursor).toBe(content.length);
  });

  it("handles multi-byte UTF-8 characters correctly", () => {
    const content = "emoji🎉\nline2\n";
    // "emoji🎉\n" is 10 bytes; the complete fixture is 16 bytes.
    const result = truncateTranscript(content, 20);

    expect(result.truncated).toBe("emoji🎉\nline2\n");
    expect(result.newCursor).toBe(content.length);
  });

  it("resumes without skipping content when truncated chunk contains multi-byte UTF-8", () => {
    // Each line is 5 chars but 7 bytes ("🎉" = 2 chars / 4 bytes).
    // A byte-based cursor would overshoot on resume, skipping content
    // and landing mid-line.
    const line = "a🎉b\n"; // 5 chars, 7 bytes
    const content = line.repeat(10); // 50 chars, 70 bytes

    // Budget of 20 bytes fits 2 complete lines (14 bytes)
    const first = truncateTranscript(content, 20, 0);
    expect(first.truncated).toBe(line.repeat(2));
    expect(first.newCursor).toBe(10); // 2 lines * 5 CHARS — not 14 bytes

    // Resume must continue exactly where the first chunk ended
    const second = truncateTranscript(content, 20, first.newCursor);
    expect(second.truncated).toBe(line.repeat(2));
    expect(second.newCursor).toBe(20);

    // Walking the whole transcript reassembles it exactly, no gaps
    let cursor = 0;
    let reassembled = "";
    while (cursor < content.length) {
      const step = truncateTranscript(content, 20, cursor);
      reassembled += step.truncated;
      cursor = step.newCursor;
    }
    expect(reassembled).toBe(content);
  });

  it("never splits a surrogate pair at the byte budget boundary", () => {
    // One giant line of emoji (no newlines) forces the raw-window branch.
    const content = "🎉".repeat(100); // 200 chars, 400 bytes
    // Budget 10 bytes = 2.5 emoji — must stop at 2 (8 bytes), not split the 3rd
    const result = truncateTranscript(content, 10, 0);
    expect(result.truncated).toBe("🎉🎉");
    expect(result.newCursor).toBe(4);
    expect(result.truncated.includes("�")).toBe(false);
  });

  it("preserves JSONL boundary with cursor and maxBytes", () => {
    const content = "line1\nline2\nline3\nline4\n";
    const result = truncateTranscript(content, 12, 6); // From "line2", max 12 bytes

    expect(result.truncated).toBe("line2\nline3\n");
    expect(result.newCursor).toBe(18); // 6 + 12
  });

  // Property-based tests
  describe("properties", () => {
    it("newCursor is always >= input cursor", () => {
      fc.assert(
        fc.property(
          fc.string({ minLength: 0, maxLength: 1000 }),
          fc.integer({ min: 1, max: 1000 }),
          fc.integer({ min: 0, max: 500 }),
          (content, maxBytes, cursor) => {
            const safeCursor = Math.min(cursor, content.length);
            const result = truncateTranscript(content, maxBytes, safeCursor);
            expect(result.newCursor).toBeGreaterThanOrEqual(safeCursor);
          }
        )
      );
    });

    it("truncated content + cursor fits within maxBytes when content has newlines", () => {
      fc.assert(
        fc.property(
          fc
            .array(fc.string({ minLength: 1, maxLength: 50 }), {
              minLength: 1,
              maxLength: 20,
            })
            .map((lines) => lines.join("\n") + "\n"),
          fc.integer({ min: 10, max: 500 }),
          (content, maxBytes) => {
            const result = truncateTranscript(content, maxBytes);
            const truncatedBytes = Buffer.byteLength(
              result.truncated,
              "utf8"
            );

            if (result.truncated.length > 0) {
              expect(truncatedBytes).toBeLessThanOrEqual(maxBytes);
            }
          }
        )
      );
    });

    // This used to assert "ends with newline or is empty", which the function
    // deliberately does not promise: a line larger than the budget is cut
    // mid-line so the cursor still advances (see the raw-window branch). The
    // old wording failed on the seeds that generated such a line, e.g.
    // ("   \n          \n", 10, 4).
    it("ends at a line boundary whenever one fits the budget; otherwise it is a cut of one oversized line", () => {
      fc.assert(
        fc.property(
          fc
            .array(fc.string(), { minLength: 1, maxLength: 20 })
            .map((lines) => lines.join("\n") + "\n"),
          fc.integer({ min: 10, max: 500 }),
          fc.integer({ min: 0, max: 100 }),
          (content, maxBytes, cursor) => {
            const safeCursor = Math.min(cursor, content.length);
            const result = truncateTranscript(content, maxBytes, safeCursor);

            if (result.truncated.includes("\n")) {
              expect(result.truncated.endsWith("\n")).toBe(true);
            } else if (result.truncated.length > 0) {
              const firstLine = content.slice(safeCursor).split("\n")[0] + "\n";
              expect(Buffer.byteLength(firstLine, "utf8")).toBeGreaterThan(maxBytes);
            }
          }
        ),
        { examples: [["   \n          \n", 10, 4]] }
      );
    });

    it("sequential truncations with cursor resume correctly", () => {
      fc.assert(
        fc.property(
          fc
            .array(fc.string({ minLength: 1, maxLength: 30 }), {
              minLength: 5,
              maxLength: 10,
            })
            .map((lines) => lines.join("\n") + "\n"),
          fc.integer({ min: 20, max: 100 }),
          (content, maxBytes) => {
            const chunks: string[] = [];
            let cursor = 0;

            // Extract up to 10 chunks
            for (let i = 0; i < 10 && cursor < content.length; i++) {
              const result = truncateTranscript(content, maxBytes, cursor);
              if (result.truncated.length === 0) break;
              chunks.push(result.truncated);
              cursor = result.newCursor;
            }

            // Reassembled chunks should match original (up to last processed cursor)
            const reassembled = chunks.join("");
            expect(content.startsWith(reassembled)).toBe(true);
          }
        )
      );
    });
  });
});

describe("stripInjectedMemorySurface", () => {
  it("removes a single CORTEX_MEMORY block", () => {
    const input =
      "before <!-- CORTEX_MEMORY_START -->\n# Cortex Memory Surface\n- foo\n<!-- CORTEX_MEMORY_END --> after";
    expect(stripInjectedMemorySurface(input)).toBe("before  after");
  });

  it("removes multiple repeated blocks (every UserPromptSubmit re-injects)", () => {
    const block =
      "<!-- CORTEX_MEMORY_START -->\n## Architecture\n- DAG framework\n<!-- CORTEX_MEMORY_END -->";
    const input = `turn1 ${block} turn2 ${block} turn3 ${block} end`;
    const result = stripInjectedMemorySurface(input);
    expect(result).toBe("turn1  turn2  turn3  end");
    expect(result).not.toContain("CORTEX_MEMORY");
    expect(result).not.toContain("DAG framework");
  });

  it("removes prompt-recall blocks as injected memory context", () => {
    const input =
      "before <!-- CORTEX_RECALL_START -->\n## Prompt-Relevant Memories\n- [gotcha] stale recall noise\n<!-- CORTEX_RECALL_END --> after";
    const result = stripInjectedMemorySurface(input);
    expect(result).toBe("before  after");
    expect(result).not.toContain("CORTEX_RECALL");
    expect(result).not.toContain("stale recall noise");
  });

  it("uses non-greedy matching across multiple blocks", () => {
    const input =
      "<!-- CORTEX_MEMORY_START -->A<!-- CORTEX_MEMORY_END -->mid<!-- CORTEX_MEMORY_START -->B<!-- CORTEX_MEMORY_END -->";
    expect(stripInjectedMemorySurface(input)).toBe("mid");
  });

  it("leaves content without markers unchanged", () => {
    const input =
      '{"role":"user","content":"normal turn"}\n{"role":"assistant","content":"reply"}';
    expect(stripInjectedMemorySurface(input)).toBe(input);
  });

  it("handles a stray START with no END (no match — leave intact)", () => {
    const input = "<!-- CORTEX_MEMORY_START --> dangling content";
    expect(stripInjectedMemorySurface(input)).toBe(input);
  });
});

describe("buildExtractionPrompt", () => {
  it("strips injected cortex memory blocks from the embedded transcript", () => {
    const transcript =
      'turn1\n<!-- CORTEX_MEMORY_START -->\n- DAG framework noise\n<!-- CORTEX_MEMORY_END -->\n<!-- CORTEX_RECALL_START -->\n- [gotcha] prompt recall noise\n<!-- CORTEX_RECALL_END -->\nturn2';
    const prompt = buildExtractionPrompt(
      transcript,
      { branch: "main", recent_commits: [], changed_files: [] },
      "test-proj"
    );
    expect(prompt).toContain("turn1");
    expect(prompt).toContain("turn2");
    expect(prompt).not.toContain("CORTEX_MEMORY");
    expect(prompt).not.toContain("CORTEX_RECALL");
    expect(prompt).not.toContain("DAG framework noise");
    expect(prompt).not.toContain("prompt recall noise");
  });

  it("includes project name and branch", () => {
    const gitContext: GitContext = {
      branch: "main",
      recent_commits: [],
      changed_files: [],
    };
    const transcript = '{"role":"user","content":"test"}\n';

    const prompt = buildExtractionPrompt(transcript, gitContext, "test-project");

    expect(prompt).toContain("Project: test-project");
    expect(prompt).toContain("Branch: main");
    expect(prompt).toContain(transcript);
  });

  it("includes recent commits when provided", () => {
    const gitContext: GitContext = {
      branch: "feature/test",
      recent_commits: ["abc123 Initial commit", "def456 Add feature"],
      changed_files: [],
    };
    const transcript = '{"role":"user","content":"test"}\n';

    const prompt = buildExtractionPrompt(transcript, gitContext, "test-project");

    expect(prompt).toContain("Recent commits:");
    expect(prompt).toContain("abc123 Initial commit");
    expect(prompt).toContain("def456 Add feature");
  });

  it("includes changed files when provided", () => {
    const gitContext: GitContext = {
      branch: "main",
      recent_commits: [],
      changed_files: ["src/index.ts", "README.md"],
    };
    const transcript = '{"role":"user","content":"test"}\n';

    const prompt = buildExtractionPrompt(transcript, gitContext, "test-project");

    expect(prompt).toContain("Changed files:");
    expect(prompt).toContain("src/index.ts");
    expect(prompt).toContain("README.md");
  });

  it("omits optional fields when empty arrays", () => {
    const gitContext: GitContext = {
      branch: "main",
      recent_commits: [],
      changed_files: [],
    };
    const transcript = '{"role":"user","content":"test"}\n';

    const prompt = buildExtractionPrompt(transcript, gitContext, "test-project");

    expect(prompt).not.toContain("Recent commits:");
    expect(prompt).not.toContain("Changed files:");
  });

  it("includes FR requirements in prompt", () => {
    const gitContext: GitContext = {
      branch: "main",
      recent_commits: [],
      changed_files: [],
    };
    const transcript = "";

    const prompt = buildExtractionPrompt(transcript, gitContext, "test-project");

    // Check for memory types (FR-005)
    expect(prompt).toContain("architecture");
    expect(prompt).toContain("decision");
    expect(prompt).toContain("pattern");
    expect(prompt).toContain("gotcha");

    // Check for confidence (FR-006)
    expect(prompt).toContain("Confidence");
    expect(prompt).toContain("0-1");

    // Check for priority (FR-007)
    expect(prompt).toContain("Priority");
    expect(prompt).toContain("1-10");

    // Check for scope classification (FR-008)
    expect(prompt).toContain("global");
    expect(prompt).toContain("project");
  });
});

/** Narrow a parse outcome to the ok variant — throws if it was a parse_error */
function okParse(outcome: ReturnType<typeof parseExtractionResponse>) {
  if (outcome.kind !== "ok") {
    throw new Error(`expected ok parse outcome, got ${outcome.kind}`);
  }
  return outcome;
}

describe("parseExtractionResponse", () => {
  it("parses valid JSON array of memories", () => {
    const response = JSON.stringify([
      {
        content: "Test content",
        summary: "Test summary",
        memory_type: "decision",
        scope: "project",
        confidence: 0.85,
        priority: 7,
        tags: ["api", "design"],
      },
    ]);

    const result = okParse(parseExtractionResponse(response));

    expect(result.memories).toHaveLength(1);
    expect(result.memories[0]).toEqual({
      content: "Test content",
      summary: "Test summary",
      memory_type: "decision",
      scope: "project",
      confidence: 0.85,
      priority: 7,
      tags: ["api", "design"],
    });
    expect(result.entities).toEqual([]);
  });

  it("parses JSON wrapped in markdown code block", () => {
    const response = `\`\`\`json
[
  {
    "content": "Test",
    "summary": "Summary",
    "memory_type": "pattern",
    "scope": "global",
    "confidence": 0.9,
    "priority": 8,
    "tags": []
  }
]
\`\`\``;

    const result = okParse(parseExtractionResponse(response));

    expect(result.memories).toHaveLength(1);
    expect(result.memories[0].memory_type).toBe("pattern");
  });

  it("returns parse_error for invalid JSON (not indistinguishable from empty)", () => {
    const response = "not valid json";
    const result = parseExtractionResponse(response);

    expect(result.kind).toBe("parse_error");
    if (result.kind !== "parse_error") throw new Error("expected parse_error");
    expect(result.raw).toBe(response);
  });

  it("returns parse_error for non-array JSON without memories key", () => {
    const response = JSON.stringify({ notAnArray: true });
    const result = parseExtractionResponse(response);

    expect(result.kind).toBe("parse_error");
    if (result.kind !== "parse_error") throw new Error("expected parse_error");
    expect(result.raw).toBe(response);
  });

  it("returns ok with empty arrays for a genuinely-empty extraction", () => {
    const result = parseExtractionResponse(JSON.stringify({ memories: [], entities: [] }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.memories).toEqual([]);
    expect(result.entities).toEqual([]);
  });

  it("accepts an omitted entities field for backward compatibility", () => {
    const result = parseExtractionResponse(JSON.stringify({ memories: [] }));

    expect(result).toEqual({ kind: "ok", memories: [], entities: [], refiledEntityTypes: [] });
  });

  it.each([null, {}, "not-an-array", 42, true])(
    "returns parse_error when a present entities field is not an array: %j",
    (entities) => {
      const response = JSON.stringify({ memories: [], entities });
      const result = parseExtractionResponse(response);

      expect(result).toMatchObject({
        kind: "parse_error",
        raw: response,
        reason: expect.stringContaining("expected entities to be an array"),
      });
    }
  );

  it("returns parse_error when any memory type is invalid (FR-005)", () => {
    const response = JSON.stringify([
      {
        content: "Valid",
        summary: "Valid",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 5,
        tags: [],
      },
      {
        content: "Invalid",
        summary: "Invalid",
        memory_type: "invalid_type",
        scope: "project",
        confidence: 0.8,
        priority: 5,
        tags: [],
      },
    ]);

    expect(parseExtractionResponse(response).kind).toBe("parse_error");
  });

  it("returns parse_error when any confidence value is invalid (FR-006)", () => {
    const response = JSON.stringify([
      {
        content: "Valid",
        summary: "Valid",
        memory_type: "decision",
        scope: "project",
        confidence: 0.5,
        priority: 5,
        tags: [],
      },
      {
        content: "Too low",
        summary: "Too low",
        memory_type: "decision",
        scope: "project",
        confidence: -0.1,
        priority: 5,
        tags: [],
      },
      {
        content: "Too high",
        summary: "Too high",
        memory_type: "decision",
        scope: "project",
        confidence: 1.5,
        priority: 5,
        tags: [],
      },
    ]);

    expect(parseExtractionResponse(response).kind).toBe("parse_error");
  });

  it("returns parse_error when any priority value is invalid (FR-007)", () => {
    const response = JSON.stringify([
      {
        content: "Valid",
        summary: "Valid",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 5,
        tags: [],
      },
      {
        content: "Too low",
        summary: "Too low",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 0,
        tags: [],
      },
      {
        content: "Too high",
        summary: "Too high",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 11,
        tags: [],
      },
      {
        content: "Not integer",
        summary: "Not integer",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 5.5,
        tags: [],
      },
    ]);

    expect(parseExtractionResponse(response).kind).toBe("parse_error");
  });

  it("validates all 8 memory types", () => {
    const memoryTypes: MemoryType[] = [
      "architecture",
      "decision",
      "pattern",
      "gotcha",
      "context",
      "progress",
      "code_description",
      "code",
    ];

    memoryTypes.forEach((type) => {
      const response = JSON.stringify([
        {
          content: `Test ${type}`,
          summary: `Summary ${type}`,
          memory_type: type,
          scope: "project",
          confidence: 0.8,
          priority: 5,
          tags: [],
        },
      ]);

      const result = okParse(parseExtractionResponse(response));
      expect(result.memories).toHaveLength(1);
      expect(result.memories[0].memory_type).toBe(type);
    });
  });

  it("preserves tags from LLM response", () => {
    const response = JSON.stringify([
      {
        content: "Test content",
        summary: "Test summary",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 5,
        tags: ["api", "performance", "security"],
      },
    ]);

    const result = okParse(parseExtractionResponse(response));
    expect(result.memories).toHaveLength(1);
    expect(result.memories[0].tags).toEqual(["api", "performance", "security"]);
  });

  it("handles missing tags field", () => {
    const response = JSON.stringify([
      {
        content: "Test content",
        summary: "Test summary",
        memory_type: "decision",
        scope: "project",
        confidence: 0.8,
        priority: 5,
      },
    ]);

    const result = okParse(parseExtractionResponse(response));
    expect(result.memories).toHaveLength(1);
    expect(result.memories[0].tags).toEqual([]);
  });

  it("returns parse_error when all candidates are invalid", () => {
    const response = JSON.stringify([
      {
        content: "Missing fields",
        memory_type: "decision",
      },
      {
        content: "Invalid type",
        summary: "Summary",
        memory_type: "not_valid",
        scope: "project",
        confidence: 0.8,
        priority: 5,
      },
    ]);

    expect(parseExtractionResponse(response).kind).toBe("parse_error");
  });

  it("rejects a mixed-validity memory response so the whole chunk can retry", () => {
    const response = JSON.stringify({
      memories: [
        {
          content: "Valid memory",
          summary: "Valid summary",
          memory_type: "decision",
          scope: "project",
          confidence: 0.8,
          priority: 5,
        },
        { content: "Missing required fields" },
      ],
      entities: [],
    });

    expect(parseExtractionResponse(response)).toEqual({
      kind: "parse_error",
      raw: response,
      reason: "1 of 2 memory candidate(s) had invalid shape",
    });
  });

  it("rejects a mixed-validity entity response so the whole chunk can retry", () => {
    const response = JSON.stringify({
      memories: [],
      entities: [
        { entity_name: "Cortex", entity_type: "project", predicate: "uses", object: "SQLite" },
        { entity_name: "Broken entity" },
      ],
    });

    expect(parseExtractionResponse(response)).toEqual({
      kind: "parse_error",
      raw: response,
      reason: "1 of 2 entity candidate(s) had invalid shape",
    });
  });

  describe("entity types outside the vocabulary", () => {
    it("files an invented type under 'other' and reports it, instead of failing the chunk", () => {
      // The commonest recorded failure: the model labels a product 'product'.
      const response = JSON.stringify({
        memories: [],
        entities: [
          { entity_name: "Cortex", entity_type: "project", predicate: "uses", object: "SQLite" },
          { entity_name: "DGX Spark", entity_type: "product", predicate: "has", object: "128 GB unified memory" },
        ],
      });

      expect(parseExtractionResponse(response)).toEqual({
        kind: "ok",
        memories: [],
        entities: [
          { entity_name: "Cortex", entity_type: "project", predicate: "uses", object: "SQLite" },
          { entity_name: "DGX Spark", entity_type: "other", predicate: "has", object: "128 GB unified memory" },
        ],
        refiledEntityTypes: ["product"],
      });
    });

    it.each([
      ["a missing type", { entity_name: "X", predicate: "is", object: "y" }],
      ["a non-string type", { entity_name: "X", entity_type: 7, predicate: "is", object: "y" }],
      ["an empty type", { entity_name: "X", entity_type: " ", predicate: "is", object: "y" }],
      ["a refiled type on an otherwise broken entity", { entity_name: "", entity_type: "product", predicate: "is", object: "y" }],
    ])("still fails the chunk for %s", (_label, entity) => {
      const response = JSON.stringify({ memories: [], entities: [entity] });
      expect(parseExtractionResponse(response)).toEqual({
        kind: "parse_error",
        raw: response,
        reason: "1 of 1 entity candidate(s) had invalid shape",
      });
    });

    it("refiles exactly the out-of-vocabulary labels and leaves every other field as written", () => {
      const nonBlank = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "");
      const entityArb = fc.record({
        entity_name: nonBlank,
        entity_type: fc.oneof(fc.constantFrom(...ENTITY_TYPES), nonBlank),
        predicate: nonBlank,
        object: nonBlank,
      });
      fc.assert(
        fc.property(fc.array(entityArb), (entities) => {
          const result = okParse(parseExtractionResponse(JSON.stringify({ memories: [], entities })));
          expect(result.refiledEntityTypes).toEqual(
            entities.filter((e) => !isEntityType(e.entity_type)).map((e) => e.entity_type)
          );
          expect(result.entities).toEqual(
            entities.map((e) => ({
              entity_name: e.entity_name.trim(),
              entity_type: isEntityType(e.entity_type) ? e.entity_type : "other",
              predicate: e.predicate.trim(),
              object: e.object.trim(),
            }))
          );
        })
      );
    });
  });

  // Property-based tests
  describe("properties", () => {
    const memoryTypeArb = fc.constantFrom<MemoryType>(
      "architecture",
      "decision",
      "pattern",
      "gotcha",
      "context",
      "progress",
      "code_description",
      "code"
    );

    const scopeArb = fc.constantFrom<"project" | "global">(
      "project",
      "global"
    );

    const validMemoryArb = fc.record({
      content: fc.string({ minLength: 1 }),
      summary: fc.string({ minLength: 1 }),
      memory_type: memoryTypeArb,
      scope: scopeArb,
      confidence: fc.double({ min: 0, max: 1, noNaN: true }),
      priority: fc.integer({ min: 1, max: 10 }),
      tags: fc.array(fc.string()),
    });

    it("always returns memories array", () => {
      fc.assert(
        fc.property(fc.array(validMemoryArb), (memories) => {
          const response = JSON.stringify(memories);
          const result = okParse(parseExtractionResponse(response));
          expect(Array.isArray(result.memories)).toBe(true);
        })
      );
    });

    it("all parsed memories have valid types", () => {
      fc.assert(
        fc.property(fc.array(validMemoryArb), (memories) => {
          const response = JSON.stringify(memories);
          const result = okParse(parseExtractionResponse(response));

          result.memories.forEach((memory) => {
            expect(memory.memory_type).toMatch(
              /^(architecture|decision|pattern|gotcha|context|progress|code_description|code)$/
            );
          });
        })
      );
    });

    it("all parsed memories have valid confidence range", () => {
      fc.assert(
        fc.property(fc.array(validMemoryArb), (memories) => {
          const response = JSON.stringify(memories);
          const result = okParse(parseExtractionResponse(response));

          result.memories.forEach((memory) => {
            expect(memory.confidence).toBeGreaterThanOrEqual(0);
            expect(memory.confidence).toBeLessThanOrEqual(1);
          });
        })
      );
    });

    it("all parsed memories have valid priority range", () => {
      fc.assert(
        fc.property(fc.array(validMemoryArb), (memories) => {
          const response = JSON.stringify(memories);
          const result = okParse(parseExtractionResponse(response));

          result.memories.forEach((memory) => {
            expect(memory.priority).toBeGreaterThanOrEqual(1);
            expect(memory.priority).toBeLessThanOrEqual(10);
            expect(Number.isInteger(memory.priority)).toBe(true);
          });
        })
      );
    });

    it("all parsed memories preserve tags", () => {
      fc.assert(
        fc.property(fc.array(validMemoryArb), (memories) => {
          const response = JSON.stringify(memories);
          const result = okParse(parseExtractionResponse(response));

          result.memories.forEach((memory) => {
            expect(Array.isArray(memory.tags)).toBe(true);
          });
        })
      );
    });
  });
});

describe("buildEmbeddingText", () => {
  it("includes memory type prefix (FR-108)", () => {
    const memory: MemoryCandidate = {
      content: "Full content",
      summary: "Test summary",
      memory_type: "decision",
      scope: "project",
      confidence: 0.8,
      priority: 5,
      tags: [],
    };

    const result = buildEmbeddingText(memory, "test-project");

    expect(result).toBe("[decision] [project:test-project] Test summary");
  });

  it("includes project name in prefix (FR-108)", () => {
    const memory: MemoryCandidate = {
      content: "Full content",
      summary: "Test summary",
      memory_type: "pattern",
      scope: "project",
      confidence: 0.9,
      priority: 8,
      tags: [],
    };

    const result = buildEmbeddingText(memory, "my-app");

    expect(result).toContain("[project:my-app]");
  });

  it("embeds a global memory as global, whichever project the call runs in", () => {
    const memory: MemoryCandidate = {
      content: "Full content",
      summary: "Test summary",
      memory_type: "pattern",
      scope: "global",
      confidence: 0.9,
      priority: 8,
      tags: [],
    };

    expect(buildEmbeddingText(memory, "my-app")).toBe("[pattern] [project:global] Test summary");
    expect(buildEmbeddingText(memory, "other-app")).toBe(buildEmbeddingText(memory, "my-app"));
  });

  it("formats all memory types correctly", () => {
    const memoryTypes: MemoryType[] = [
      "architecture",
      "decision",
      "pattern",
      "gotcha",
      "context",
      "progress",
      "code_description",
      "code",
    ];

    memoryTypes.forEach((type) => {
      const memory: MemoryCandidate = {
        content: "Content",
        summary: "Summary",
        memory_type: type,
        scope: "project",
        confidence: 0.8,
        priority: 5,
        tags: [],
      };

      const result = buildEmbeddingText(memory, "test");
      expect(result).toMatch(
        new RegExp(`^\\[${type}\\] \\[project:test\\] Summary$`)
      );
    });
  });

  // Property-based tests
  describe("properties", () => {
    const memoryTypeArb = fc.constantFrom<MemoryType>(
      "architecture",
      "decision",
      "pattern",
      "gotcha",
      "context",
      "progress",
      "code_description",
      "code"
    );

    const scopeArb = fc.constantFrom<"project" | "global">(
      "project",
      "global"
    );

    const memoryArb = fc.record({
      content: fc.string({ minLength: 1 }),
      summary: fc.string({ minLength: 1 }),
      memory_type: memoryTypeArb,
      scope: scopeArb,
      confidence: fc.double({ min: 0, max: 1 }),
      priority: fc.integer({ min: 1, max: 10 }),
      tags: fc.array(fc.string()),
    });

    it("always starts with memory type prefix", () => {
      fc.assert(
        fc.property(memoryArb, fc.string({ minLength: 1 }), (memory, project) => {
          const result = buildEmbeddingText(memory, project);
          expect(result).toMatch(/^\[.*?\] /);
          expect(result).toContain(`[${memory.memory_type}]`);
        })
      );
    });

    it("a project memory carries its project name", () => {
      fc.assert(
        fc.property(memoryArb, fc.string({ minLength: 1 }), (memory, project) => {
          const result = buildEmbeddingText({ ...memory, scope: "project" }, project);
          expect(result).toContain(`[project:${project}]`);
        })
      );
    });

    it("a global memory's text does not depend on the project the call runs in", () => {
      fc.assert(
        fc.property(
          memoryArb,
          fc.string({ minLength: 1 }),
          fc.string({ minLength: 1 }),
          (memory, projectA, projectB) => {
            const global = { ...memory, scope: "global" as const };
            expect(buildEmbeddingText(global, projectA)).toBe(buildEmbeddingText(global, projectB));
            expect(buildEmbeddingText(global, projectA)).toContain("[project:global]");
          }
        )
      );
    });

    it("always includes summary at the end", () => {
      fc.assert(
        fc.property(memoryArb, fc.string({ minLength: 1 }), (memory, project) => {
          const result = buildEmbeddingText(memory, project);
          expect(result.endsWith(memory.summary)).toBe(true);
        })
      );
    });

    it("format matches expected pattern", () => {
      fc.assert(
        fc.property(memoryArb, fc.string({ minLength: 1 }), (memory, project) => {
          const result = buildEmbeddingText(memory, project);
          const prefix = memory.scope === "global" ? "global" : project;
          const expected = `[${memory.memory_type}] [project:${prefix}] ${memory.summary}`;
          expect(result).toBe(expected);
        })
      );
    });
  });
});

describe("buildQueryEmbeddingText", () => {
  it("adds nothing to the query: every token it embeds came from the user", () => {
    fc.assert(
      fc.property(fc.string(), (query) => {
        const text = buildQueryEmbeddingText(query);
        expect(query.includes(text)).toBe(true);
        expect(text).toBe(text.trim());
      })
    );
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.string(), (query) => {
        const once = buildQueryEmbeddingText(query);
        expect(buildQueryEmbeddingText(once)).toBe(once);
      })
    );
  });
});

// ============================================================================
// Regression tests: finding 3b — summaries capped at parse time
// ============================================================================

import { truncateSummary } from './extraction.js';
import { SUMMARY_MAX_CHARS } from '../config.js';

describe('truncateSummary (finding 3b)', () => {
  it('returns short summaries unchanged', () => {
    expect(truncateSummary('short summary')).toBe('short summary');
  });

  it('returns a summary exactly at the limit unchanged', () => {
    const exact = 'a'.repeat(SUMMARY_MAX_CHARS);
    expect(truncateSummary(exact)).toBe(exact);
  });

  it('truncates at a word boundary with an ellipsis', () => {
    const words = ('lorem ipsum dolor sit amet '.repeat(40)).trim(); // > 500 chars
    const out = truncateSummary(words);
    expect(out.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(out.endsWith('…')).toBe(true);
    // Word boundary: char before ellipsis is not a space and the cut point
    // was a full word (no partial 'lore' fragment at the end)
    const body = out.slice(0, -1);
    expect(body.endsWith(' ')).toBe(false);
    expect(['lorem', 'ipsum', 'dolor', 'sit', 'amet'].some(w => body.endsWith(w))).toBe(true);
  });

  it('hard-cuts a single giant unbroken token', () => {
    const giant = 'x'.repeat(2000);
    const out = truncateSummary(giant);
    expect(out.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(out.endsWith('…')).toBe(true);
  });

  it('parseExtractionResponse caps oversized summaries', () => {
    const oversized = 'word '.repeat(300).trim(); // 1499 chars
    const response = JSON.stringify({
      memories: [
        {
          content: 'full content',
          summary: oversized,
          memory_type: 'decision',
          scope: 'project',
          confidence: 0.9,
          priority: 8,
          tags: [],
        },
      ],
      entities: [],
    });

    const outcome = parseExtractionResponse(response);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind === 'ok') {
      expect(outcome.memories).toHaveLength(1);
      expect(outcome.memories[0].summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
      expect(outcome.memories[0].summary.endsWith('…')).toBe(true);
    }
  });
});
