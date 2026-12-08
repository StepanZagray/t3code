import { type ModelCapabilities, type ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { IntuitionSettings } from "../settings.ts";
import {
  INTUITION_DEFAULT_RELEASE_BINARY,
  INTUITION_DRIVER_KIND,
  INTUITION_SUPPORTED_RUNTIME_MODES,
  type IntuitionDiscoveredConfiguration,
  resolveIntuitionBinaryPathEffect,
} from "./acpSupport.ts";

const INTUITION_PRESENTATION = {
  displayName: "IntuitionModel",
  showInteractionModeToggle: false,
  supportedRuntimeModes: INTUITION_SUPPORTED_RUNTIME_MODES,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const VERSION_PROBE_TIMEOUT_MS = 10_000;

export const INTUITION_DEFAULT_MODEL_SLUG = "sb8r-0.5b-latest";

export const INTUITION_DEFAULT_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "sb8r-0.5b-latest",
    name: "SB8R-0.5B-1M Latest",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
  {
    slug: "sb8r-0.5b-10gb",
    name: "SB8R-0.5B-1M 10GB",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
  {
    slug: "sb8r-mock",
    name: "SB8R Mock (Offline Test)",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];

export function mergeIntuitionModels(
  settings: Pick<IntuitionSettings, "customModels">,
  discovered?: IntuitionDiscoveredConfiguration | null,
): ReadonlyArray<ServerProviderModel> {
  const capabilities =
    discovered && discovered.optionDescriptors.length > 0
      ? createModelCapabilities({ optionDescriptors: discovered.optionDescriptors })
      : EMPTY_CAPABILITIES;

  const discoveredModels = discovered?.models ?? [];
  const baseModels: ReadonlyArray<ServerProviderModel> =
    discoveredModels.length === 0
      ? INTUITION_DEFAULT_MODELS.map((model) => ({ ...model, capabilities }))
      : (() => {
          const seen = new Set<string>();
          const hasDiscoveredDefault = discoveredModels.some((model) => model.isDefault === true);
          const merged: Array<ServerProviderModel> = [];
          for (const model of discoveredModels) {
            if (seen.has(model.slug)) continue;
            seen.add(model.slug);
            merged.push({
              slug: model.slug,
              name: model.name,
              isCustom: false,
              ...(model.isDefault ? { isDefault: true } : {}),
              capabilities,
            });
          }
          for (const fallback of INTUITION_DEFAULT_MODELS) {
            if (seen.has(fallback.slug)) continue;
            seen.add(fallback.slug);
            merged.push({
              ...fallback,
              ...(hasDiscoveredDefault ? { isDefault: undefined } : {}),
              capabilities,
            });
          }
          return merged;
        })();

  return providerModelsFromSettings(baseModels, settings.customModels, capabilities);
}

const snapshot = (
  settings: IntuitionSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  discovered?: IntuitionDiscoveredConfiguration | null,
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: INTUITION_DRIVER_KIND,
    presentation: INTUITION_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: mergeIntuitionModels(settings, discovered),
    probe,
  }),
  supportsTextGeneration: false,
});

export const buildInitialIntuitionProviderSnapshot = Effect.fn(
  "IntuitionProvider.buildInitialIntuitionProviderSnapshot",
)(function* (
  settings: IntuitionSettings,
  discovered?: IntuitionDiscoveredConfiguration | null,
): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(
    settings,
    DateTime.formatIso(now),
    {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking IntuitionModel CLI availability..."
        : "IntuitionModel is disabled in T3 Code settings.",
    },
    discovered,
  );
});

const runIntuitionCli = Effect.fn("IntuitionProvider.runIntuitionCli")(function* (
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const missingBinaryMessage = (command: string): string =>
  `IntuitionModel CLI (\`${command}\`) was not found. Build \`intuition\` at \`${INTUITION_DEFAULT_RELEASE_BINARY}\`, set \`INTUITION_BIN\`, or configure Binary path in Settings.`;

export const checkIntuitionProviderStatus = Effect.fn("checkIntuitionProviderStatus")(function* (
  settings: IntuitionSettings,
  environment: NodeJS.ProcessEnv,
  discovered?: IntuitionDiscoveredConfiguration | null,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(
      settings,
      checkedAt,
      {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "IntuitionModel is disabled in T3 Code settings.",
      },
      discovered,
    );
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const command = yield* resolveIntuitionBinaryPathEffect(settings, environment);
  const versionResult = yield* runIntuitionCli(command, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("intuition", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(
      settings,
      checkedAt,
      {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? missingBinaryMessage(command)
          : `Failed to run \`${command} --version\`.`,
      },
      discovered,
    );
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "IntuitionModel CLI is installed but failed to run.",
      },
      discovered,
    );
  }

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: "ready",
      auth: { status: "authenticated", label: "Local ACP" },
    },
    discovered,
  );
});
