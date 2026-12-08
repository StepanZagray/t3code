import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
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
import { NousSettings } from "../settings.ts";
import {
  extractNousDiscoveredConfiguration,
  NOUS_DRIVER_KIND,
  type NousDiscoveredConfiguration,
  makeNousAcpRuntime,
} from "./acpSupport.ts";

const NOUS_PROVIDER = NOUS_DRIVER_KIND;
const DEFAULT_NOUS_SETTINGS = Schema.decodeSync(NousSettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const NousProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
} satisfies OrchestrationV2ProviderCapabilities;

export interface NousAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: NousSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly onDiscoveredConfiguration?: (
    discovered: NousDiscoveredConfiguration,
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

function nousPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

function makeNousAcpAdapterFlavor(options: NousAdapterV2Options): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeNousAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      });
    });

  return {
    driver: NOUS_PROVIDER,
    runtimeHarness: "Nous",
    capabilities: NousProviderCapabilitiesV2,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    makeRuntime,
    promptFailure: nousPromptFailure,
    ...(options.onDiscoveredConfiguration === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions, modeState, modelState) => {
            const discovered = extractNousDiscoveredConfiguration(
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

const makeNousAdapterV2 = Effect.fn("makeNousAdapterV2")(function* (options: NousAdapterV2Options) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeNousAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type NousAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeNousAdapterV2Driver = (
  onDiscoveredConfiguration?: (discovered: NousDiscoveredConfiguration) => Effect.Effect<void>,
): ProviderAdapterDriver<NousSettings, NousAdapterV2DriverEnv> => ({
  driverKind: NOUS_PROVIDER,
  configSchema: NousSettings,
  defaultConfig: (): NousSettings => DEFAULT_NOUS_SETTINGS,
  create: Effect.fn("NousAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<NousSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeNousAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        ...(onDiscoveredConfiguration === undefined ? {} : { onDiscoveredConfiguration }),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: NOUS_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: NOUS_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Nous ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
