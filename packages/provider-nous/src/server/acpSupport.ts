import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import {
  ProviderDriverKind,
  type ProviderOptionDescriptor,
  type RuntimeMode,
} from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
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
import type { NousSettings } from "../settings.ts";

export const NOUS_DRIVER_KIND = ProviderDriverKind.make("nous");
export const NOUS_DEFAULT_BINARY = "nous";
export const NOUS_ACP_ARGS = ["acp"] as const;

export const NOUS_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export type NousAcpRuntimeSettings = Pick<NousSettings, "binaryPath">;

export interface NousDiscoveredModel {
  readonly slug: string;
  readonly name: string;
  readonly isDefault?: boolean;
}

export interface NousDiscoveredConfiguration {
  readonly models: ReadonlyArray<NousDiscoveredModel>;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}

const MAX_DISCOVERED_MODELS = 128;

export function buildNousAcpSpawnInput(
  settings: NousAcpRuntimeSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: settings?.binaryPath || NOUS_DEFAULT_BINARY,
    args: [...NOUS_ACP_ARGS],
    cwd,
    ...(environment === undefined ? {} : { env: environment }),
  };
}

export function extractNousDiscoveredConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  modeState?: AcpSessionModeState | undefined,
  modelState?: EffectAcpSchema.SessionModelState | null | undefined,
): NousDiscoveredConfiguration | null {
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
  const models: Array<NousDiscoveredModel> = [];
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

export interface NousAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: NousAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeNousAcpRuntime = Effect.fn("NousAcpSupport.makeNousAcpRuntime")(function* (
  input: NousAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildNousAcpSpawnInput(settings, input.cwd, environment),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
