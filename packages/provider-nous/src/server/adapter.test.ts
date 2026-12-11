import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProviderSlashCommand } from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { NousSettings } from "../settings.ts";
import type { NousDiscoveredConfiguration } from "./acpSupport.ts";
import {
  extractNousProposedPlanMarkdown,
  makeNousAcpAdapterFlavor,
  NOUS_CODE_MODE_ID,
  NOUS_PLAN_MODE_ID,
  normalizeNousAvailableCommands,
  NousProviderCapabilitiesV2,
  nousPermissionDisposition,
  type NousAdapterV2Options,
} from "./adapter.ts";

const decodeSettings = Schema.decodeUnknownSync(NousSettings);

// Permission checks resolve paths against an existing folder; edits may name new files in it.
const workspace = process.cwd();
const workspaceFile = `${workspace}/src/nous-adapter-test/main.rs`;

function flavorOptions(overrides: Partial<NousAdapterV2Options> = {}): NousAdapterV2Options {
  return {
    instanceId: ProviderInstanceId.make("nous"),
    settings: decodeSettings({}),
    environment: {},
    selfInvocation: { command: "/usr/bin/node", entrypoint: undefined },
    ...overrides,
  };
}

function policy(
  overrides: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  return {
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: workspace,
    ...overrides,
  };
}

function permissionRequest(
  toolCall: Partial<EffectAcpSchema.RequestPermissionRequest["toolCall"]>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "sess-1",
    toolCall: { toolCallId: "tool-1", ...toolCall },
    options: [
      { optionId: "allow-once", name: "Allow", kind: "allow_once" },
      { optionId: "allow-always", name: "Allow for session", kind: "allow_always" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ],
  };
}

const editInside = permissionRequest({
  kind: "edit",
  title: "Edit src/main.rs",
  locations: [{ path: workspaceFile }],
  content: [
    {
      type: "diff",
      path: workspaceFile,
      oldText: "a",
      newText: "b",
    },
  ],
});
const editOutside = permissionRequest({
  kind: "edit",
  title: "Edit /etc/hosts",
  locations: [{ path: "/etc/hosts" }],
});
const execute = permissionRequest({ kind: "execute", title: "cargo test" });
const read = permissionRequest({ kind: "read", title: "Read Cargo.toml" });
const switchMode = permissionRequest({ kind: "switch_mode", title: "Ready to code?" });
const t3McpCall = permissionRequest({
  kind: "other",
  title: "t3-code/send_to_user",
  rawInput: { server: "t3-code", tool: "send_to_user", arguments: { message: "hi" } },
  _meta: { is_mcp_tool_call: true },
});
const foreignMcpCall = permissionRequest({
  kind: "other",
  title: "github/create_issue",
  rawInput: { server: "github", tool: "create_issue", arguments: {} },
  _meta: { is_mcp_tool_call: true },
});

describe("Nous ACP capabilities", () => {
  it("extends the shared ACP baseline with runtime-mode switching, MCP tools and proposed plans", () => {
    expect(NousProviderCapabilitiesV2.sessions.supportsRuntimeModeSwitchInSession).toBe(true);
    expect(NousProviderCapabilitiesV2.tools.supportsMcpTools).toBe(true);
    expect(NousProviderCapabilitiesV2.planning.emitsProposedPlan).toBe(true);
    expect(NousProviderCapabilitiesV2.planning.emitsPlanUpdated).toBe(true);
    expect(NousProviderCapabilitiesV2.approvals.supportsCommandApproval).toBe(true);
    expect(NousProviderCapabilitiesV2.approvals.supportsFileChangeApproval).toBe(true);
    // Session negotiation decides in-session model switching from Nous's model option.
    expect(NousProviderCapabilitiesV2.sessions.supportsModelSwitchInSession).toBe(
      AcpProviderCapabilitiesV2.sessions.supportsModelSwitchInSession,
    );
    expect(NousProviderCapabilitiesV2.runtimePolicy.enforcement).toBe("client-boundary");
  });
});

describe("Nous ACP flavor", () => {
  it("wires permissions, MCP, plans and commands without native permission modes", () => {
    const flavor = makeNousAcpAdapterFlavor(flavorOptions());
    expect(flavor.driver).toBe("nous");
    expect(flavor.runtimeHarness).toBe("Nous");
    expect(flavor.capabilities).toBe(NousProviderCapabilitiesV2);
    expect(flavor.mcpOverHttp).toBe(true);
    expect(flavor.compactViaAdvertisedCommand).toBe(true);
    expect(flavor.permissionDisposition).toBe(nousPermissionDisposition);
    expect(flavor.extractProposedPlanMarkdown).toBe(extractNousProposedPlanMarkdown);
    // Modes are code/plan, toggled by the shared plan-mode handling; runtime modes are
    // enforced by answering session/request_permission, so no mode is pinned to policy.
    expect(flavor.sessionModeForPolicy).toBeUndefined();
    expect(flavor.lockSessionModeToPolicy).toBeUndefined();
    expect(flavor.runtimeModeForSessionMode).toBeUndefined();
    expect(flavor.sessionConfigForPolicy).toBeUndefined();
    expect(flavor.onAvailableCommandsUpdate).toBeUndefined();
    expect(flavor.onSessionConfigurationUpdate).toBeUndefined();
  });

  it("passes configured custom models through", () => {
    const flavor = makeNousAcpAdapterFlavor(
      flavorOptions({ settings: decodeSettings({ customModels: ["sb8r-dev"] }) }),
    );
    expect(flavor.customModels).toEqual(["sb8r-dev"]);
  });

  it.effect("publishes advertised slash commands, normalized", () =>
    Effect.gen(function* () {
      const published: Array<ReadonlyArray<ServerProviderSlashCommand>> = [];
      const flavor = makeNousAcpAdapterFlavor(
        flavorOptions({
          onAvailableCommands: (commands) => Effect.sync(() => void published.push(commands)),
        }),
      );
      yield* flavor.onAvailableCommandsUpdate!([
        { name: "compact", description: "Compact the conversation" },
        {
          name: "/review",
          description: "Review changes",
          input: { type: "text", hint: "branch or path" },
        },
      ]);
      expect(published).toEqual([
        [
          { name: "compact", description: "Compact the conversation" },
          { name: "review", description: "Review changes", input: { hint: "branch or path" } },
        ],
      ]);
    }),
  );

  it.effect("discovers the live model list and session modes from session configuration", () =>
    Effect.gen(function* () {
      const discovered: Array<NousDiscoveredConfiguration> = [];
      const flavor = makeNousAcpAdapterFlavor(
        flavorOptions({
          onDiscoveredConfiguration: (value) => Effect.sync(() => void discovered.push(value)),
        }),
      );
      const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "sb8r-0.5b-latest",
          options: [{ value: "sb8r-0.5b-latest", name: "SB8R-0.5B-1M Latest" }],
        },
      ];
      yield* flavor.onSessionConfigurationUpdate!(
        configOptions,
        {
          currentModeId: NOUS_CODE_MODE_ID,
          availableModes: [
            { id: NOUS_CODE_MODE_ID, name: "Code" },
            { id: NOUS_PLAN_MODE_ID, name: "Plan" },
          ],
        },
        null,
      );
      expect(discovered).toHaveLength(1);
      expect(discovered[0]!.models).toEqual([
        { slug: "sb8r-0.5b-latest", name: "SB8R-0.5B-1M Latest", isDefault: true },
      ]);
      const modeDescriptor = discovered[0]!.optionDescriptors.find(
        (descriptor) => descriptor.id === ACP_SESSION_MODE_OPTION_ID,
      );
      expect(modeDescriptor).toMatchObject({
        type: "select",
        role: "mode",
        currentValue: NOUS_CODE_MODE_ID,
      });
    }),
  );

  it.effect("stays quiet when a session reports neither models nor options", () =>
    Effect.gen(function* () {
      let calls = 0;
      const flavor = makeNousAcpAdapterFlavor(
        flavorOptions({ onDiscoveredConfiguration: () => Effect.sync(() => void calls++) }),
      );
      yield* flavor.onSessionConfigurationUpdate!([], undefined, null);
      expect(calls).toBe(0);
    }),
  );
});

describe("nousPermissionDisposition", () => {
  it("asks for every non-read tool in approval-required mode", () => {
    const approval = policy({ runtimeMode: "approval-required" });
    expect(nousPermissionDisposition(approval, read)).toBe("allow");
    expect(nousPermissionDisposition(approval, editInside)).toBe("ask");
    expect(nousPermissionDisposition(approval, execute)).toBe("ask");
    expect(nousPermissionDisposition(approval, t3McpCall)).toBe("ask");
  });

  it("allows workspace edits and T3's own MCP calls in auto-accept-edits mode", () => {
    const autoEdits = policy({ runtimeMode: "auto-accept-edits" });
    expect(nousPermissionDisposition(autoEdits, editInside)).toBe("allow");
    expect(nousPermissionDisposition(autoEdits, editOutside)).toBe("ask");
    expect(nousPermissionDisposition(autoEdits, execute)).toBe("ask");
    expect(nousPermissionDisposition(autoEdits, t3McpCall)).toBe("allow");
    expect(nousPermissionDisposition(autoEdits, foreignMcpCall)).toBe("ask");
  });

  it("allows everything in full-access mode", () => {
    const full = policy({ runtimeMode: "full-access" });
    expect(nousPermissionDisposition(full, editOutside)).toBe("allow");
    expect(nousPermissionDisposition(full, execute)).toBe("allow");
    expect(nousPermissionDisposition(full, foreignMcpCall)).toBe("allow");
  });

  it("treats auto as auto-accept-edits, since Nous has no reviewer of its own", () => {
    const auto = policy({ runtimeMode: "auto" });
    expect(nousPermissionDisposition(auto, editInside)).toBe("allow");
    expect(nousPermissionDisposition(auto, execute)).toBe("ask");
  });

  it("refuses file changes and leaving plan mode during a plan-mode turn", () => {
    const planFull = policy({ runtimeMode: "full-access", interactionMode: "plan" });
    expect(nousPermissionDisposition(planFull, editInside)).toBe("deny");
    expect(nousPermissionDisposition(planFull, switchMode)).toBe("deny");
    expect(nousPermissionDisposition(planFull, read)).toBe("allow");
    expect(nousPermissionDisposition(planFull, execute)).toBe("allow");
    // Outside plan mode, switch_mode follows the runtime mode like any other tool.
    expect(nousPermissionDisposition(policy({ runtimeMode: "full-access" }), switchMode)).toBe(
      "allow",
    );
  });
});

describe("extractNousProposedPlanMarkdown", () => {
  it("reads the plan from a switch_mode tool call", () => {
    expect(
      extractNousProposedPlanMarkdown({
        toolCallId: "plan-1",
        kind: "switch_mode",
        data: { rawInput: { plan: "# Plan\n\n1. Do it" } },
      }),
    ).toBe("# Plan\n\n1. Do it");
  });

  it("ignores other tools and empty plans", () => {
    expect(
      extractNousProposedPlanMarkdown({
        toolCallId: "t",
        kind: "edit",
        data: { rawInput: { plan: "# Plan" } },
      }),
    ).toBeUndefined();
    expect(
      extractNousProposedPlanMarkdown({
        toolCallId: "t",
        kind: "switch_mode",
        data: { rawInput: { plan: "  " } },
      }),
    ).toBeUndefined();
    expect(
      extractNousProposedPlanMarkdown({ toolCallId: "t", kind: "switch_mode", data: {} }),
    ).toBeUndefined();
  });
});

describe("normalizeNousAvailableCommands", () => {
  it("drops blank, spaced and duplicate names", () => {
    expect(
      normalizeNousAvailableCommands([
        { name: " ", description: "blank" },
        { name: "two words", description: "spaced" },
        { name: "Init", description: "" },
        { name: "init", description: "duplicate" },
      ]),
    ).toEqual([{ name: "Init" }]);
  });
});
