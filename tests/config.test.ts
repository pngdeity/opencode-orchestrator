import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PRESETS,
  defaultConfig,
  defaultConfigPath,
  formatModelRef,
  mergeConfigPatch,
  parseConfig,
  parseModelRef,
  resolveConfigPath,
  resolveRoles,
  sameModelRef,
  stripComments,
  validatePresetPatch,
  validateRoleOverridesPatch,
} from "../src/core/config.ts";
import {
  loadConfigFromDisk,
  reloadConfigIfChanged,
  saveConfigPatchToDisk,
} from "../src/shell/config-store.ts";

describe("core config", () => {
  test("defaultConfigPath and resolveConfigPath take explicit env and home", () => {
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe(
      "/xdg/opencode/orchestrator.jsonc",
    );
    expect(defaultConfigPath({}, "/home/u")).toBe("/home/u/.config/opencode/orchestrator.jsonc");
    expect(resolveConfigPath({ configPath: "/custom/orch.jsonc" }, {}, "/home/u")).toBe(
      "/custom/orch.jsonc",
    );
  });

  test("stripComments removes line/block comments and trailing commas without touching URLs in strings", () => {
    const raw = `{
      // line comment
      "url": "https://example.com//keep", /* block
      comment */
      "a": 1,
    }`;
    const parsed = JSON.parse(stripComments(raw)) as { url: string; a: number };
    expect(parsed.url).toBe("https://example.com//keep");
    expect(parsed.a).toBe(1);
  });

  test("parseModelRef, formatModelRef, and sameModelRef", () => {
    const withVar = parseModelRef("openai/gpt-6.2-sol#max");
    expect(withVar).toEqual({ providerID: "openai", id: "gpt-6.2-sol", variant: "max" });
    expect(withVar ? formatModelRef(withVar) : "").toBe("openai/gpt-6.2-sol#max");

    const noVar = parseModelRef("deepseek/deepseek-flash");
    expect(noVar).toEqual({ providerID: "deepseek", id: "deepseek-flash" });
    expect(noVar ? formatModelRef(noVar) : "").toBe("deepseek/deepseek-flash");

    expect(parseModelRef("invalid")).toBeNull();
    expect(parseModelRef("/model")).toBeNull();
    expect(parseModelRef("provider/")).toBeNull();

    expect(withVar && noVar ? sameModelRef(withVar, noVar) : true).toBe(false);
    expect(
      sameModelRef(
        { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
        { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
      ),
    ).toBe(true);
  });

  test("parseConfig merges JSONC onto defaults and validates bounds", () => {
    const cfg = parseConfig(`{
      // override preset
      "activePreset": "frontier",
      "maxConsecutiveFailures": 0,
      "reviewIntervalSteps": 0,
      "sameModelBypass": false,
      "presets": {
        "custom": {
          "planner": "openai/gpt-6.2-sol#high",
          "executor": "deepseek/deepseek-flash#high",
        },
      },
    }`);
    expect(cfg.activePreset).toBe("frontier");
    expect(cfg.maxConsecutiveFailures).toBe(2);
    expect(cfg.reviewIntervalSteps).toBe(0);
    expect(cfg.sameModelBypass).toBe(false);
    expect(cfg.presets.custom?.planner).toBe("openai/gpt-6.2-sol#high");
    expect(cfg.presets.budget?.planner).toBe(DEFAULT_PRESETS.budget?.planner);
  });

  test("resolveRoles applies overrides, handles unknown preset, and detects sameModel bypass", () => {
    const base = defaultConfig();
    base.activePreset = "nonexistent";
    const fallbackRoles = resolveRoles(base);
    expect(fallbackRoles.preset).toBe("parity");
    expect(fallbackRoles.sameModel).toBe(false);

    base.overrides = {
      planner: "deepseek/deepseek-flash#high",
      executor: "deepseek/deepseek-flash#high",
    };
    const sameRoles = resolveRoles(base);
    expect(sameRoles.sameModel).toBe(true);

    base.sameModelBypass = false;
    expect(resolveRoles(base).sameModel).toBe(false);
  });

  test("mergeConfigPatch, validatePresetPatch, and validateRoleOverridesPatch are pure", () => {
    const cfg = defaultConfig();
    expect(validatePresetPatch(cfg, "budget")).toEqual({
      ok: true,
      value: { activePreset: "budget", overrides: null },
    });
    expect(validatePresetPatch(cfg, "missing").ok).toBe(false);

    expect(
      validateRoleOverridesPatch({
        planner: "openai/gpt-6.2-sol#max",
        executor: "deepseek/deepseek-flash#high",
      }),
    ).toEqual({
      ok: true,
      value: {
        overrides: {
          planner: "openai/gpt-6.2-sol#max",
          executor: "deepseek/deepseek-flash#high",
        },
      },
    });
    expect(validateRoleOverridesPatch({ planner: "badref" }).ok).toBe(false);
    expect(validateRoleOverridesPatch({ clear: true })).toEqual({
      ok: true,
      value: { overrides: null },
    });

    const merged = mergeConfigPatch(`{"activePreset":"budget","maxConsecutiveFailures":3}`, {
      activePreset: "frontier",
      overrides: { executor: "google/gemini-helium#high" },
    });
    expect(merged.config.activePreset).toBe("frontier");
    expect(merged.config.maxConsecutiveFailures).toBe(3);
    expect(merged.config.overrides?.executor).toBe("google/gemini-helium#high");

    const commented = `{\n  // keep this comment\n  "activePreset": "budget",\n  "maxConsecutiveFailures": 2\n}\n`;
    const preserved = mergeConfigPatch(commented, {
      activePreset: "frontier",
      overrides: null,
    });
    expect(preserved.serialized).toContain("// keep this comment");
    expect(preserved.config.activePreset).toBe("frontier");
  });

  test("shell config-store roundtrips through disk and detects external changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-cfg-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, `{\n  // initial\n  "activePreset": "budget",\n}\n`, "utf8");

      const first = await loadConfigFromDisk({ configPath });
      expect(first.config.activePreset).toBe("budget");
      expect(await reloadConfigIfChanged(configPath, first.fingerprint)).toBeNull();

      await writeFile(configPath, `{\n  // changed\n  "activePreset": "frontier"\n}\n`, "utf8");
      const reloaded = await reloadConfigIfChanged(configPath, first.fingerprint);
      expect(reloaded?.config.activePreset).toBe("frontier");

      const updated = await saveConfigPatchToDisk(configPath, {
        activePreset: "parity",
        overrides: { executor: "google/gemini-helium#high" },
      });
      expect(updated.activePreset).toBe("parity");
      expect(updated.overrides?.executor).toBe("google/gemini-helium#high");

      const cleared = await saveConfigPatchToDisk(configPath, { overrides: null });
      expect(cleared.overrides).toBeUndefined();
      expect(cleared.activePreset).toBe("parity");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
