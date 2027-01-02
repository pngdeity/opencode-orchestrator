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
  resolveEffectiveConfig,
  resolveReviewIntervalSteps,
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
    expect(defaultConfig().reviewIntervalSteps).toBe(45);
    expect(defaultConfig().presets.parity?.planner).toBe(DEFAULT_PRESETS.parity?.planner);
  });

  test("every entry in DEFAULT_PRESETS has valid planner, executor, and description", () => {
    for (const [name, preset] of Object.entries(DEFAULT_PRESETS)) {
      expect(parseModelRef(preset.planner), `${name}.planner`).not.toBeNull();
      expect(parseModelRef(preset.executor), `${name}.executor`).not.toBeNull();
      expect((preset.description ?? "").trim().length, `${name}.description`).toBeGreaterThan(0);
    }
  });

  test("parseConfig supports partial preset overlays on built-in presets", () => {
    const cfg = parseConfig(`{
      "activePreset": "budget",
      "presets": {
        "budget": {
          "reviewIntervalSteps": 25
        },
        "parity": {
          "executor": "prov-x/custom-exec#low"
        },
        "unknown-partial": {
          "reviewIntervalSteps": 10
        },
        "fast": {
          "planner": "not-a-ref"
        }
      }
    }`);
    expect(cfg.presets.budget?.planner).toBe(DEFAULT_PRESETS.budget?.planner);
    expect(cfg.presets.budget?.executor).toBe(DEFAULT_PRESETS.budget?.executor);
    expect(cfg.presets.budget?.description).toBe(DEFAULT_PRESETS.budget?.description);
    expect(cfg.presets.budget?.reviewIntervalSteps).toBe(25);
    expect(resolveReviewIntervalSteps(cfg)).toBe(25);

    expect(cfg.presets.parity?.planner).toBe(DEFAULT_PRESETS.parity?.planner);
    expect(cfg.presets.parity?.executor).toBe("prov-x/custom-exec#low");
    expect(cfg.presets.parity?.description).toBe(DEFAULT_PRESETS.parity?.description);

    expect(cfg.presets["unknown-partial"]).toBeUndefined();
    expect(cfg.presets.fast?.planner).toBe(DEFAULT_PRESETS.fast?.planner);
  });

  test("parseConfig and resolveReviewIntervalSteps handle per-preset intervals", () => {
    const cfg = parseConfig(`{
      "activePreset": "budget",
      "reviewIntervalSteps": 45,
      "presets": {
        "budget": {
          "planner": "deepseek/deepseek-v4-pro#high",
          "executor": "deepseek/deepseek-flash#high",
          "reviewIntervalSteps": 25
        },
        "silent": {
          "planner": "openai/gpt-6.2-sol#high",
          "executor": "deepseek/deepseek-flash#high",
          "reviewIntervalSteps": 0
        },
        "bad": {
          "planner": "openai/gpt-6.2-sol#high",
          "executor": "deepseek/deepseek-flash#high",
          "reviewIntervalSteps": -3
        }
      }
    }`);
    expect(resolveReviewIntervalSteps(cfg)).toBe(25);
    expect(resolveReviewIntervalSteps({ ...cfg, activePreset: "silent" })).toBe(0);
    expect(resolveReviewIntervalSteps({ ...cfg, activePreset: "bad" })).toBe(45);
    expect(resolveReviewIntervalSteps({ ...cfg, activePreset: "parity" })).toBe(45);
    expect(resolveReviewIntervalSteps({ ...cfg, activePreset: "missing" })).toBe(45);
  });

  test("parseConfig reads sessionCostWarnUsd and resolveEffectiveConfig applies session scope", () => {
    const cfg = parseConfig(`{
      "activePreset": "parity",
      "sessionCostWarnUsd": 2.5,
      "overrides": { "planner": "openai/gpt-6.3-astra#max" }
    }`);
    expect(cfg.sessionCostWarnUsd).toBe(2.5);
    expect(parseConfig(`{ "sessionCostWarnUsd": -1 }`).sessionCostWarnUsd).toBeUndefined();

    const scopedPreset = resolveEffectiveConfig(cfg, {
      phase: "planner",
      executorSteps: 0,
      consecutiveFailures: 0,
      handoffCount: 0,
      sessionPreset: "budget",
      lastUpdated: 1,
    });
    expect(scopedPreset.activePreset).toBe("budget");
    expect(scopedPreset.overrides).toBeUndefined();
    expect(cfg.activePreset).toBe("parity");

    const scopedOverride = resolveEffectiveConfig(cfg, {
      phase: "planner",
      executorSteps: 0,
      consecutiveFailures: 0,
      handoffCount: 0,
      sessionPreset: "budget",
      sessionOverrides: { executor: "google/gemini-helium#high" },
      lastUpdated: 2,
    });
    expect(scopedOverride.activePreset).toBe("budget");
    expect(scopedOverride.overrides?.executor).toBe("google/gemini-helium#high");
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

    const fastCfg = defaultConfig();
    fastCfg.activePreset = "fast";
    const fastRoles = resolveRoles(fastCfg);
    const fastPlanner = parseModelRef(DEFAULT_PRESETS.fast?.planner ?? "");
    const fastExecutor = parseModelRef(DEFAULT_PRESETS.fast?.executor ?? "");
    if (!fastPlanner || !fastExecutor) throw new Error("Expected valid fast preset");
    expect(fastRoles.preset).toBe("fast");
    expect(fastRoles.planner).toEqual(fastPlanner);
    expect(fastRoles.executor).toEqual(fastExecutor);
    expect(fastRoles.sameModel).toBe(false);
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
