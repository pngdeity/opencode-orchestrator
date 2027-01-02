import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defaultConfig, mergeConfigPatch, parseConfig, resolveConfigPath } from "../core/config.ts";
import type { ConfigPatch, OrchestratorConfig } from "../core/types.ts";

export async function readConfigFingerprint(configPath: string): Promise<string | null> {
  try {
    const st = await stat(configPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export async function loadConfigFromDisk(
  options: unknown,
  env: Record<string, string | undefined> = process.env,
  home: string = env.HOME ?? "",
): Promise<{ config: OrchestratorConfig; configPath: string; fingerprint: string | null }> {
  const configPath = resolveConfigPath(options, env, home);
  let config = defaultConfig();
  let fingerprint: string | null = null;
  try {
    const file = Bun.file(configPath);
    if (await file.exists()) {
      fingerprint = await readConfigFingerprint(configPath);
      config = parseConfig(await file.text());
    }
  } catch {
    config = defaultConfig();
    fingerprint = null;
  }
  return { config, configPath, fingerprint };
}

export async function reloadConfigIfChanged(
  configPath: string,
  lastFingerprint: string | null,
): Promise<{ config: OrchestratorConfig; fingerprint: string | null } | null> {
  const nextFingerprint = await readConfigFingerprint(configPath);
  if (nextFingerprint === null) {
    if (lastFingerprint === null) return null;
    return { config: defaultConfig(), fingerprint: null };
  }
  if (nextFingerprint === lastFingerprint) return null;
  try {
    const config = parseConfig(await Bun.file(configPath).text());
    return { config, fingerprint: nextFingerprint };
  } catch {
    return null;
  }
}

export async function saveConfigPatchToDisk(
  configPath: string,
  patch: ConfigPatch,
): Promise<OrchestratorConfig> {
  let existingText: string | null = null;
  try {
    const file = Bun.file(configPath);
    if (await file.exists()) {
      existingText = await file.text();
    }
  } catch {
    existingText = null;
  }

  const { config, serialized } = mergeConfigPatch(existingText, patch);
  await mkdir(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(tmpPath, serialized, "utf8");
  await rename(tmpPath, configPath);
  return config;
}
