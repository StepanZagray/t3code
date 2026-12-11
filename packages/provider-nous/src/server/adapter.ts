import type {
  OrchestrationV2ProviderCapabilities,
  RuntimeMode,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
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
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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

/**
 * `nous acp` session modes. The shared adapter enters `plan` for plan-mode turns and restores
 * `code` after; they are not permission levels (see nousPermissionDisposition).
 */
export const NOUS_CODE_MODE_ID = "code";
export const NOUS_PLAN_MODE_ID = "plan";

/** The name T3 gives its own MCP server in `session/new`'s `mcpServers`. */
const T3_MCP_SERVER_NAME = /^t3[-_ ]?code$/i;

export const NousProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    // Permission prompts are answered from the live runtime policy and a runtime-mode change
    // reruns session configuration before the next turn, so no restart is needed.
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    // T3's MCP server rides in `session/new` (stdio bridge, or HTTP when Nous advertises it).
    supportsMcpTools: true,
  },
  planning: {
    ...AcpProviderCapabilitiesV2.planning,
    // A plan-mode turn ends with a `switch_mode` tool call carrying `rawInput.plan`.
    emitsProposedPlan: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

function isMutationKind(kind: string | null | undefined): boolean {
  return kind === "edit" || kind === "delete" || kind === "move";
}

/**
 * Nous marks an MCP tool call as `_meta.is_mcp_tool_call: true` with `rawInput.server`
 * naming the server, the shape the shared ACP projection already reads.
 */
function isNousT3McpRequest(request: EffectAcpSchema.RequestPermissionRequest): boolean {
  const meta = unknownRecord(request.toolCall._meta);
  const rawInput = unknownRecord(request.toolCall.rawInput);
  return (
    meta?.is_mcp_tool_call === true &&
    typeof rawInput?.server === "string" &&
    T3_MCP_SERVER_NAME.test(rawInput.server.trim())
  );
}

/**
 * Nous asks before every non-read tool and T3 answers by the thread's runtime mode. Auto, which
 * Nous lacks, gets auto-accept-edits, which also runs T3's own MCP tools. Plan-mode turns refuse
 * file changes and `switch_mode`: T3 leaves plan mode itself when the user implements the plan.
 */
export function nousPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const kind = request.toolCall.kind;
  if (policy.interactionMode === "plan" && (kind === "switch_mode" || isMutationKind(kind))) {
    return "deny";
  }
  const runtimeMode: RuntimeMode =
    policy.runtimeMode === "auto" ? "auto-accept-edits" : policy.runtimeMode;
  const effective = runtimeMode === policy.runtimeMode ? policy : { ...policy, runtimeMode };
  const disposition = acpPermissionDisposition(effective, request);
  if (
    disposition === "ask" &&
    runtimeMode === "auto-accept-edits" &&
    (effective.approvalPolicy === undefined || effective.approvalPolicy === "never") &&
    isNousT3McpRequest(request)
  ) {
    return "allow";
  }
  return disposition;
}

/** The plan a plan-mode turn proposes: a `switch_mode` tool call whose `rawInput.plan` is Markdown. */
export function extractNousProposedPlanMarkdown(toolCall: AcpToolCallState): string | undefined {
  if (toolCall.kind !== "switch_mode") return undefined;
  const plan = unknownRecord(toolCall.data.rawInput)?.plan;
  return typeof plan === "string" && plan.trim().length > 0 ? plan : undefined;
}

const MAX_NOUS_COMMANDS = 128;
const MAX_NOUS_COMMAND_TEXT = 1_024;

/** `available_commands_update` entries as composer slash commands, deduplicated by name. */
export function normalizeNousAvailableCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  const normalized: Array<ServerProviderSlashCommand> = [];
  for (const command of commands) {
    if (normalized.length >= MAX_NOUS_COMMANDS) break;
    const name = command.name.trim().replace(/^\//, "");
    if (name.length === 0 || name.length > 256 || /\s/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = command.description.trim().slice(0, MAX_NOUS_COMMAND_TEXT);
    const hint =
      command.input != null && "hint" in command.input
        ? command.input.hint.trim().slice(0, MAX_NOUS_COMMAND_TEXT)
        : "";
    normalized.push({
      name,
      ...(description ? { description } : {}),
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return normalized;
}

export interface NousAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: NousSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly onDiscoveredConfiguration?: (
    discovered: NousDiscoveredConfiguration,
  ) => Effect.Effect<void>;
  /** Receives the slash commands a session advertises in `available_commands_update`. */
  readonly onAvailableCommands?: (
    commands: ReadonlyArray<ServerProviderSlashCommand>,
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

export function makeNousAcpAdapterFlavor(options: NousAdapterV2Options): AcpAdapterV2Flavor {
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
    // T3's own MCP server goes as an HTTP entry when `initialize` advertises
    // `mcpCapabilities.http`; otherwise as the stdio bridge every agent accepts.
    mcpOverHttp: true,
    permissionDisposition: nousPermissionDisposition,
    extractProposedPlanMarkdown: extractNousProposedPlanMarkdown,
    // `/compact` goes to Nous as a prompt only when its session advertises `compact`.
    compactViaAdvertisedCommand: true,
    ...(options.onAvailableCommands === undefined
      ? {}
      : {
          onAvailableCommandsUpdate: (commands) =>
            options.onAvailableCommands!(normalizeNousAvailableCommands(commands)),
        }),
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
  onAvailableCommands?: (
    commands: ReadonlyArray<ServerProviderSlashCommand>,
  ) => Effect.Effect<void>,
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
        ...(onAvailableCommands === undefined ? {} : { onAvailableCommands }),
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
