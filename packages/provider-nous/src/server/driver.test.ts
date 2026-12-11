import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { nousClient } from "../client.ts";
import { NousSettings } from "../settings.ts";
import {
  buildNousAcpSpawnInput,
  extractNousDiscoveredConfiguration,
  NOUS_ACP_ARGS,
  NOUS_DEFAULT_BINARY,
  NOUS_DRIVER_KIND,
  NOUS_SUPPORTED_RUNTIME_MODES,
} from "./acpSupport.ts";
import { NousProviderCapabilitiesV2 } from "./adapter.ts";
import { makeNousLiveSnapshotState, NousDriver } from "./driver.ts";
import { buildInitialNousProviderSnapshot } from "./status.ts";
import { NOUS_DEFAULT_MODELS, NOUS_DEFAULT_MODEL_SLUG, mergeNousModels } from "./status.ts";

const decodeSettings = Schema.decodeUnknownSync(NousSettings);

describe("Nous provider registration & command resolution", () => {
  it("registers client and driver metadata for nous", () => {
    assert.equal(nousClient.driverKind, NOUS_DRIVER_KIND);
    assert.equal(nousClient.label, "Nous");
    assert.equal(NousDriver.driverKind, NOUS_DRIVER_KIND);
    assert.equal(NousDriver.metadata.displayName, "Nous");
    assert.isTrue(NousDriver.metadata.supportsMultipleInstances);
    assert.isDefined(nousClient.icon);
    assert.isNotEmpty(nousClient.icon.paths);
  });

  it("resolves binary path from settings or defaults to `nous` on PATH and always passes ['acp']", () => {
    assert.equal(decodeSettings({}).binaryPath, NOUS_DEFAULT_BINARY);
    assert.equal(decodeSettings({ binaryPath: "" }).binaryPath, NOUS_DEFAULT_BINARY);

    assert.deepEqual(
      buildNousAcpSpawnInput(decodeSettings({ binaryPath: "/opt/nous/bin/nous" }), "/work", {
        FOO: "bar",
      }),
      {
        command: "/opt/nous/bin/nous",
        args: [...NOUS_ACP_ARGS],
        cwd: "/work",
        env: { FOO: "bar" },
      },
    );

    assert.deepEqual(buildNousAcpSpawnInput(decodeSettings({}), "/work", {}), {
      command: NOUS_DEFAULT_BINARY,
      args: ["acp"],
      cwd: "/work",
      env: {},
    });

    assert.deepEqual(buildNousAcpSpawnInput(undefined, "/work"), {
      command: NOUS_DEFAULT_BINARY,
      args: ["acp"],
      cwd: "/work",
    });
  });

  it("exposes only the live SB8R flagship model and lets discovered ACP models replace it", () => {
    assert.deepEqual(
      NOUS_DEFAULT_MODELS.map((model) => [model.slug, model.name, model.isDefault, model.isCustom]),
      [["sb8r-0.5b-latest", "SB8R-0.5B-1M Latest", true, false]],
    );
    assert.equal(NOUS_DEFAULT_MODEL_SLUG, "sb8r-0.5b-latest");
    assert.deepEqual(
      mergeNousModels(decodeSettings({}), null).map((model) => model.slug),
      ["sb8r-0.5b-latest"],
    );
    assert.deepEqual(
      mergeNousModels(decodeSettings({}), { models: [], optionDescriptors: [] }).map(
        (model) => model.slug,
      ),
      ["sb8r-0.5b-latest"],
    );

    // A server advertising only the live alias yields exactly that one picker entry.
    const liveOnly = mergeNousModels(decodeSettings({}), {
      models: [
        { slug: "sb8r-0.5b-latest", name: "SB8R-0.5B-1M Latest (midtrain)", isDefault: true },
      ],
      optionDescriptors: [],
    });
    assert.deepEqual(
      liveOnly.map((model) => [model.slug, model.name, model.isDefault]),
      [["sb8r-0.5b-latest", "SB8R-0.5B-1M Latest (midtrain)", true]],
    );

    // No discovered default: the first discovered model becomes the default.
    const noDefault = mergeNousModels(decodeSettings({}), {
      models: [
        { slug: "sb8r-0.5b-exp", name: "SB8R Experimental" },
        { slug: "sb8r-0.5b-exp", name: "Duplicate" },
      ],
      optionDescriptors: [],
    });
    assert.deepEqual(
      noDefault.map((model) => [model.slug, model.isDefault]),
      [["sb8r-0.5b-exp", true]],
    );

    const fromModelState = extractNousDiscoveredConfiguration(
      [
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "off", name: "Off" },
            { value: "medium", name: "Medium" },
          ],
        },
      ],
      undefined,
      {
        currentModelId: "sb8r-0.5b-40gb",
        availableModels: [
          { modelId: "sb8r-0.5b-40gb", name: "SB8R-0.5B-1M 40GB" },
          { modelId: "sb8r-mock", name: "SB8R Mock (Live)" },
        ],
      },
    );
    assert.isNotNull(fromModelState);
    assert.deepEqual(
      fromModelState.models.map((model) => [model.slug, model.name, model.isDefault]),
      [
        ["sb8r-0.5b-40gb", "SB8R-0.5B-1M 40GB", true],
        ["sb8r-mock", "SB8R Mock (Live)", undefined],
      ],
    );
    assert.equal(fromModelState.optionDescriptors.length, 1);
    assert.equal(fromModelState.optionDescriptors[0]?.id, "thought_level");

    const merged = mergeNousModels(
      decodeSettings({ customModels: ["sb8r-custom-ckpt"] }),
      fromModelState,
    );
    // Discovered models replace the fallbacks: no sb8r-0.5b-latest / 10gb fallback creeps back in.
    assert.deepEqual(
      merged.map((model) => model.slug),
      ["sb8r-0.5b-40gb", "sb8r-mock", "sb8r-custom-ckpt"],
    );
    assert.equal(merged[0]?.isDefault, true);
    assert.isTrue(merged.slice(1).every((model) => model.isDefault !== true));
    assert.equal(merged[0]?.capabilities?.optionDescriptors?.[0]?.id, "thought_level");

    const fromConfigOption = extractNousDiscoveredConfiguration([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "sb8r-0.5b-latest",
        options: [
          { value: "sb8r-0.5b-latest", name: "SB8R Latest (Config)" },
          { value: "sb8r-0.5b-exp", name: "SB8R Experimental" },
        ],
      },
    ]);
    assert.isNotNull(fromConfigOption);
    assert.deepEqual(
      fromConfigOption.models.map((model) => [model.slug, model.name, model.isDefault]),
      [
        ["sb8r-0.5b-latest", "SB8R Latest (Config)", true],
        ["sb8r-0.5b-exp", "SB8R Experimental", undefined],
      ],
    );
  });

  it("exposes all three permission modes", () => {
    assert.deepEqual(
      [...NOUS_SUPPORTED_RUNTIME_MODES],
      ["approval-required", "auto-accept-edits", "full-access"],
    );
  });

  it("declares honest baseline ACP capabilities", () => {
    assert.isTrue(NousProviderCapabilitiesV2.streaming.streamsAssistantText);
    assert.isTrue(NousProviderCapabilitiesV2.streaming.streamsReasoning);
    assert.isTrue(NousProviderCapabilitiesV2.tools.emitsToolStarted);
    assert.isTrue(NousProviderCapabilitiesV2.tools.emitsToolCompleted);
    assert.isTrue(NousProviderCapabilitiesV2.turns.supportsInterrupt);
    assert.isFalse(NousProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
  });
});

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);

function versionSpawner(
  launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>,
  behavior: "ready" | "missing",
) {
  return ChildProcessSpawner.make((command) => {
    const standard = ChildProcess.isStandardCommand(command);
    if (standard) {
      launches.push({
        command: command.command,
        args: command.args.map((arg) => (typeof arg === "string" ? arg : String(arg))),
      });
    }
    if (behavior === "missing") {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: standard ? command.command : "nous",
        }),
      );
    }
    const isVersion = standard && command.args.join(" ") === "--version";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(isVersion ? 0 : 2)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: isVersion ? Stream.encodeText(Stream.make("nous 0.1.0\n")) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(layerTest)("NousDriver runtime probes", (it) => {
  it.effect("reports disabled status without spawning when disabled", () =>
    Effect.gen(function* () {
      const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const instance = yield* NousDriver.create({
        instanceId: ProviderInstanceId.make("nous"),
        displayName: undefined,
        enabled: false,
        environment: [],
        config: decodeSettings({}),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          versionSpawner(launches, "missing"),
        ),
      );
      const snapshot = yield* instance.snapshot.refresh;
      assert.isEmpty(launches);
      assert.isFalse(snapshot.enabled);
      assert.equal(snapshot.status, "disabled");
      assert.equal(snapshot.driver, NOUS_DRIVER_KIND);
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["sb8r-0.5b-latest"],
      );
    }),
  );

  it.effect("reports clean unavailable status when binary is absent", () =>
    Effect.gen(function* () {
      const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const instance = yield* NousDriver.create({
        instanceId: ProviderInstanceId.make("nous"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: decodeSettings({}),
      }).pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          versionSpawner(launches, "missing"),
        ),
      );
      const snapshot = yield* instance.snapshot.refresh;
      assert.isFalse(snapshot.installed);
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.message, "Nous CLI (`nous`) is not installed or not on PATH.");
      assert.deepEqual(launches, [{ command: "nous", args: ["--version"] }]);
    }),
  );

  it.effect(
    "expands configured binaryPath and reports ready with default models when binary responds",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        const instance = yield* NousDriver.create({
          instanceId: ProviderInstanceId.make("nous"),
          displayName: undefined,
          enabled: true,
          environment: [],
          config: decodeSettings({ binaryPath: "~/bin/nous" }),
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            versionSpawner(launches, "ready"),
          ),
        );
        const snapshot = yield* instance.snapshot.refresh;
        assert.isTrue(snapshot.installed);
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.version, "0.1.0");
        assert.equal(snapshot.auth.status, "authenticated");
        assert.deepEqual(launches, [
          { command: path.join("/test-home", "bin", "nous"), args: ["--version"] },
        ]);
        assert.deepEqual(
          snapshot.models.map((model) => [model.slug, model.isDefault]),
          [["sb8r-0.5b-latest", true]],
        );
        assert.isTrue(snapshot.showInteractionModeToggle);
        assert.deepEqual(snapshot.supportedRuntimeModes, [
          "approval-required",
          "auto-accept-edits",
          "full-access",
        ]);
      }),
  );

  it.effect(
    "folds advertised slash commands into the snapshot and keeps them across refreshes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* makeNousLiveSnapshotState();
          const subscription = yield* PubSub.subscribe(live.changes);

          const base = yield* buildInitialNousProviderSnapshot(decodeSettings({}));
          assert.deepEqual((yield* live.applyTo(base)).slashCommands, base.slashCommands);

          const commands = [
            { name: "compact", description: "Compact the conversation" },
            { name: "review", input: { hint: "path" } },
          ];
          yield* live.publishAvailableCommands(commands);
          // Identical updates are deduplicated; a new discovery still flows through.
          yield* live.publishAvailableCommands(commands.map((command) => ({ ...command })));
          yield* live.publishDiscovered({
            models: [{ slug: "sb8r-0.5b-exp", name: "SB8R Experimental" }],
            optionDescriptors: [],
          });

          const changes = [yield* PubSub.take(subscription), yield* PubSub.take(subscription)];
          assert.deepEqual(
            changes.map((change) => change._tag),
            ["commands", "discovered"],
          );
          // A status refresh rebuilds the snapshot; applyTo restores the live commands.
          const refreshed = yield* live.applyTo(base);
          assert.deepEqual(refreshed.slashCommands, commands);
        }),
      ),
  );
});
