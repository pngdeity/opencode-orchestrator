import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const CORE_DIR = join(import.meta.dir, "..", "src", "core");

const FORBIDDEN_IMPORT_PATTERNS: readonly RegExp[] = [
  /from\s+["']node:/,
  /from\s+["']@opencode\//,
  /from\s+["']@opentui\//,
  /from\s+["']solid-js/,
  /from\s+["']\.\.\/shell\//,
];

const FORBIDDEN_RUNTIME_PATTERNS: readonly RegExp[] = [
  /\bBun\./,
  /\bprocess\.env\b/,
  /\bDate\.now\s*\(/,
  /\bMath\.random\s*\(/,
];

describe("functional core purity boundary", () => {
  test("src/core contains no I/O, framework, shell, clock, env, or RNG dependencies", async () => {
    const entries = await readdir(CORE_DIR);
    const sourceFiles = entries.filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));
    expect(sourceFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const text = await readFile(join(CORE_DIR, file), "utf8");
      for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
        if (pattern.test(text)) {
          violations.push(`${file}: forbidden import matching ${pattern}`);
        }
      }
      for (const pattern of FORBIDDEN_RUNTIME_PATTERNS) {
        if (pattern.test(text)) {
          violations.push(`${file}: forbidden runtime call matching ${pattern}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
