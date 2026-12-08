import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { IntuitionSettings } from "../settings.ts";
import {
  extractIntuitionDiscoveredConfiguration,
  INTUITION_DRIVER_KIND,
  type IntuitionDiscoveredConfiguration,
  makeIntuitionAcpRuntime,
  resolveIntuitionBinaryPathEffect,
} from "./acpSupport.ts";

const INTUITION_PROVIDER = INTUITION_DRIVER_KIND;
const DEFAULT_INTUITION_SETTINGS = Schema.decodeSync(IntuitionSettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const IntuitionProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
} satisfies OrchestrationV2ProviderCapabilities;

export interface IntuitionAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: IntuitionSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly onDiscoveredConfiguration?: (
    discovered: IntuitionDiscoveredConfiguration,
  ) => Effect.Effect<void>;
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function intuitionPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

function makeIntuitionAcpAdapterFlavor(
  options: IntuitionAdapterV2Options,
  resolveCommand: (environment: NodeJS.ProcessEnv) => Effect.Effect<string>,
): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      const mergedEnv = { ...options.environment, ...processEnvironment };
      return resolveCommand(mergedEnv).pipe(
        Effect.flatMap((command) =>
          makeIntuitionAcpRuntime({
            ...runtimeInput,
            settings: options.settings,
            environment: mergedEnv,
            command,
          }),
        ),
      );
    });

  return {
    driver: INTUITION_PROVIDER,
    runtimeHarness: "IntuitionModel",
    capabilities: IntuitionProviderCapabilitiesV2,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    makeRuntime,
    promptFailure: intuitionPromptFailure,
    ...(options.onDiscoveredConfiguration === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions, modeState, modelState) => {
            const discovered = extractIntuitionDiscoveredConfiguration(
              configOptions,
              modeState,
              modelState,
            );
            return discovered === null
              ? Effect.void
              : options.onDiscoveredConfiguration!(discovered);
          },
        }),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

const makeIntuitionAdapterV2 = Effect.fn("makeIntuitionAdapterV2")(function* (
  options: IntuitionAdapterV2Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const resolveCommand = (environment: NodeJS.ProcessEnv) =>
    resolveIntuitionBinaryPathEffect(options.settings, environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeIntuitionAcpAdapterFlavor(options, resolveCommand),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type IntuitionAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeIntuitionAdapterV2Driver = (
  onDiscoveredConfiguration?: (discovered: IntuitionDiscoveredConfiguration) => Effect.Effect<void>,
): ProviderAdapterDriver<IntuitionSettings, IntuitionAdapterV2DriverEnv> => ({
  driverKind: INTUITION_PROVIDER,
  configSchema: IntuitionSettings,
  defaultConfig: (): IntuitionSettings => DEFAULT_INTUITION_SETTINGS,
  create: Effect.fn("IntuitionAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<IntuitionSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeIntuitionAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        ...(onDiscoveredConfiguration === undefined ? {} : { onDiscoveredConfiguration }),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: INTUITION_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: INTUITION_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create IntuitionModel ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
