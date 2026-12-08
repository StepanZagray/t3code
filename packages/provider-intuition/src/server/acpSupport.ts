import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import {
  ProviderDriverKind,
  type ProviderOptionDescriptor,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  findModelConfigOption,
  type AcpSessionModeState,
} from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { IntuitionSettings } from "../settings.ts";

export const INTUITION_DRIVER_KIND = ProviderDriverKind.make("intuition");
export const INTUITION_BIN_ENV = "INTUITION_BIN";
export const INTUITION_DEFAULT_RELEASE_BINARY =
  "/home/stepan/Projects/code/IntuitionModel/tools/intuition-cli/target/release/intuition";
export const INTUITION_PATH_BINARY = "intuition";
export const INTUITION_ACP_ARGS = ["acp"] as const;

export const INTUITION_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export type IntuitionAcpRuntimeSettings = Pick<IntuitionSettings, "binaryPath">;

export interface IntuitionDiscoveredModel {
  readonly slug: string;
  readonly name: string;
  readonly isDefault?: boolean;
}

export interface IntuitionDiscoveredConfiguration {
  readonly models: ReadonlyArray<IntuitionDiscoveredModel>;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}

const MAX_DISCOVERED_MODELS = 128;

export function resolveIntuitionBinaryPath(input: {
  readonly settings: IntuitionAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly defaultBinaryExists: boolean;
}): string {
  const expand = (value: string) =>
    input.homeDirectory ? expandHomePath(value, input.homeDirectory) : value;
  const configured = input.settings?.binaryPath?.trim();
  if (configured) {
    return expand(configured);
  }
  const fromEnv = input.environment?.[INTUITION_BIN_ENV]?.trim();
  if (fromEnv) {
    return expand(fromEnv);
  }
  if (input.defaultBinaryExists) {
    return INTUITION_DEFAULT_RELEASE_BINARY;
  }
  return INTUITION_PATH_BINARY;
}

export const resolveIntuitionBinaryPathEffect = Effect.fn(
  "IntuitionAcpSupport.resolveIntuitionBinaryPath",
)(function* (
  settings: IntuitionAcpRuntimeSettings | null | undefined,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, FileSystem.FileSystem> {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const fs = yield* FileSystem.FileSystem;
  const configured = settings?.binaryPath?.trim();
  const fromEnv = environment?.[INTUITION_BIN_ENV]?.trim();
  const defaultBinaryExists =
    configured || fromEnv
      ? false
      : yield* fs.exists(INTUITION_DEFAULT_RELEASE_BINARY).pipe(Effect.orElseSucceed(() => false));
  return resolveIntuitionBinaryPath({
    settings,
    ...(environment === undefined ? {} : { environment }),
    homeDirectory,
    defaultBinaryExists,
  });
});

export function buildIntuitionAcpSpawnInput(input: {
  readonly settings: IntuitionAcpRuntimeSettings | null | undefined;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly defaultBinaryExists: boolean;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: resolveIntuitionBinaryPath({
      settings: input.settings,
      ...(input.environment === undefined ? {} : { environment: input.environment }),
      ...(input.homeDirectory === undefined ? {} : { homeDirectory: input.homeDirectory }),
      defaultBinaryExists: input.defaultBinaryExists,
    }),
    args: [...INTUITION_ACP_ARGS],
    cwd: input.cwd,
    ...(input.environment === undefined ? {} : { env: input.environment }),
  };
}

export function extractIntuitionDiscoveredConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  modeState?: AcpSessionModeState | undefined,
  modelState?: EffectAcpSchema.SessionModelState | null | undefined,
): IntuitionDiscoveredConfiguration | null {
  const modelOption = findModelConfigOption(configOptions);
  const currentModelId =
    modelOption?.type === "select"
      ? modelOption.currentValue.trim()
      : (modelState?.currentModelId?.trim() ?? "");

  const rawModels: ReadonlyArray<{ readonly slug: string; readonly name: string }> =
    modelOption?.type === "select"
      ? flattenSelectChoices(modelOption.options).map((choice) => ({
          slug: choice.value.trim(),
          name: choice.name.trim() || choice.value.trim(),
        }))
      : (modelState?.availableModels ?? []).map((model) => ({
          slug: model.modelId.trim(),
          name: model.name.trim() || model.modelId.trim(),
        }));

  const seen = new Set<string>();
  const models: Array<IntuitionDiscoveredModel> = [];
  for (const candidate of rawModels) {
    if (models.length >= MAX_DISCOVERED_MODELS) break;
    if (candidate.slug.length === 0 || seen.has(candidate.slug)) continue;
    seen.add(candidate.slug);
    models.push({
      slug: candidate.slug,
      name: candidate.name,
      ...(candidate.slug === currentModelId ? { isDefault: true } : {}),
    });
  }

  const optionDescriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  if (models.length === 0 && optionDescriptors.length === 0) {
    return null;
  }
  return { models, optionDescriptors };
}

export interface IntuitionAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: IntuitionAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly command: string;
}

export const makeIntuitionAcpRuntime = Effect.fn("IntuitionAcpSupport.makeIntuitionAcpRuntime")(
  function* (
    input: IntuitionAcpRuntimeInput,
  ): Effect.fn.Return<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  > {
    const { settings: _settings, environment, command, ...runtimeOptions } = input;
    const context = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...runtimeOptions,
        spawn: {
          command,
          args: [...INTUITION_ACP_ARGS],
          cwd: input.cwd,
          ...(environment === undefined ? {} : { env: environment }),
        },
      }),
    );
    return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
  },
);
