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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { intuitionClient } from "../client.ts";
import { IntuitionSettings } from "../settings.ts";
import {
  buildIntuitionAcpSpawnInput,
  extractIntuitionDiscoveredConfiguration,
  INTUITION_ACP_ARGS,
  INTUITION_BIN_ENV,
  INTUITION_DEFAULT_RELEASE_BINARY,
  INTUITION_DRIVER_KIND,
  INTUITION_PATH_BINARY,
  resolveIntuitionBinaryPath,
} from "./acpSupport.ts";
import { IntuitionProviderCapabilitiesV2 } from "./adapter.ts";
import { IntuitionDriver } from "./driver.ts";
import {
  INTUITION_DEFAULT_MODELS,
  INTUITION_DEFAULT_MODEL_SLUG,
  mergeIntuitionModels,
} from "./status.ts";

const decodeSettings = Schema.decodeUnknownSync(IntuitionSettings);

describe("IntuitionModel provider registration & command resolution", () => {
  it("registers client and driver metadata for intuition", () => {
    assert.equal(intuitionClient.driverKind, INTUITION_DRIVER_KIND);
    assert.equal(intuitionClient.label, "IntuitionModel");
    assert.equal(IntuitionDriver.driverKind, INTUITION_DRIVER_KIND);
    assert.equal(IntuitionDriver.metadata.displayName, "IntuitionModel");
    assert.isTrue(IntuitionDriver.metadata.supportsMultipleInstances);
    assert.isDefined(intuitionClient.icon);
    assert.isNotEmpty(intuitionClient.icon.paths);
  });

  it("resolves binary path in priority order and always passes ['acp']", () => {
    // 1. Explicit settings.binaryPath wins over INTUITION_BIN and default release path.
    assert.deepEqual(
      buildIntuitionAcpSpawnInput({
        settings: decodeSettings({ binaryPath: "~/bin/custom-intuition" }),
        cwd: "/work",
        environment: { [INTUITION_BIN_ENV]: "/env/intuition" },
        homeDirectory: "/home/dev",
        defaultBinaryExists: true,
      }),
      {
        command: "/home/dev/bin/custom-intuition",
        args: ["acp"],
        cwd: "/work",
        env: { [INTUITION_BIN_ENV]: "/env/intuition" },
      },
    );

    // 2. INTUITION_BIN wins over default release path and PATH.
    assert.deepEqual(
      buildIntuitionAcpSpawnInput({
        settings: decodeSettings({}),
        cwd: "/work",
        environment: { [INTUITION_BIN_ENV]: "/opt/intuition/bin/intuition" },
        homeDirectory: "/home/dev",
        defaultBinaryExists: true,
      }),
      {
        command: "/opt/intuition/bin/intuition",
        args: [...INTUITION_ACP_ARGS],
        cwd: "/work",
        env: { [INTUITION_BIN_ENV]: "/opt/intuition/bin/intuition" },
      },
    );

    // 3. Local IntuitionModel release build wins over PATH when present on disk.
    assert.equal(
      resolveIntuitionBinaryPath({
        settings: decodeSettings({}),
        environment: {},
        homeDirectory: "/home/dev",
        defaultBinaryExists: true,
      }),
      INTUITION_DEFAULT_RELEASE_BINARY,
    );

    // 4. Falls back to `intuition` on PATH when unset and default build is absent.
    assert.deepEqual(
      buildIntuitionAcpSpawnInput({
        settings: decodeSettings({}),
        cwd: "/work",
        environment: {},
        homeDirectory: "/home/dev",
        defaultBinaryExists: false,
      }),
      {
        command: INTUITION_PATH_BINARY,
        args: ["acp"],
        cwd: "/work",
        env: {},
      },
    );
  });

  it("exposes default SB8R models and merges dynamically discovered ACP session models & configOptions", () => {
    assert.deepEqual(
      INTUITION_DEFAULT_MODELS.map((model) => [model.slug, model.name]),
      [
        ["sb8r-0.5b-latest", "SB8R-0.5B-1M Latest"],
        ["sb8r-0.5b-10gb", "SB8R-0.5B-1M 10GB"],
        ["sb8r-mock", "SB8R Mock (Offline Test)"],
      ],
    );
    assert.equal(INTUITION_DEFAULT_MODEL_SLUG, "sb8r-0.5b-latest");

    const fromModelState = extractIntuitionDiscoveredConfiguration(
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

    const merged = mergeIntuitionModels(
      decodeSettings({ customModels: ["sb8r-custom-ckpt"] }),
      fromModelState,
    );
    assert.deepEqual(
      merged.map((model) => model.slug),
      ["sb8r-0.5b-40gb", "sb8r-mock", "sb8r-0.5b-latest", "sb8r-0.5b-10gb", "sb8r-custom-ckpt"],
    );
    assert.equal(merged[0]?.isDefault, true);
    assert.equal(merged[0]?.capabilities?.optionDescriptors?.[0]?.id, "thought_level");

    const fromConfigOption = extractIntuitionDiscoveredConfiguration([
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

  it("declares honest baseline ACP capabilities", () => {
    assert.isTrue(IntuitionProviderCapabilitiesV2.streaming.streamsAssistantText);
    assert.isTrue(IntuitionProviderCapabilitiesV2.streaming.streamsReasoning);
    assert.isTrue(IntuitionProviderCapabilitiesV2.tools.emitsToolStarted);
    assert.isTrue(IntuitionProviderCapabilitiesV2.tools.emitsToolCompleted);
    assert.isTrue(IntuitionProviderCapabilitiesV2.turns.supportsInterrupt);
    assert.isFalse(IntuitionProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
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
          pathOrDescriptor: standard ? command.command : "intuition",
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
        stdout: isVersion ? Stream.encodeText(Stream.make("intuition 0.1.0\n")) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(layerTest)("IntuitionDriver runtime probes", (it) => {
  it.effect("reports disabled status without spawning when disabled", () =>
    Effect.gen(function* () {
      const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const instance = yield* IntuitionDriver.create({
        instanceId: ProviderInstanceId.make("intuition"),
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
      assert.equal(snapshot.driver, INTUITION_DRIVER_KIND);
      assert.equal(snapshot.models.length, 3);
    }),
  );

  it.effect("reports clean unavailable status with setup hint when binary is absent", () =>
    Effect.gen(function* () {
      const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const instance = yield* IntuitionDriver.create({
        instanceId: ProviderInstanceId.make("intuition"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: decodeSettings({}),
      }).pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(FileSystem.layerNoop({ exists: () => Effect.succeed(false) })),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          versionSpawner(launches, "missing"),
        ),
      );
      const snapshot = yield* instance.snapshot.refresh;
      assert.isFalse(snapshot.installed);
      assert.equal(snapshot.status, "error");
      assert.include(snapshot.message ?? "", "INTUITION_BIN");
      assert.include(snapshot.message ?? "", INTUITION_DEFAULT_RELEASE_BINARY);
      assert.deepEqual(launches, [{ command: "intuition", args: ["--version"] }]);
    }),
  );

  it.effect("probes INTUITION_BIN and reports ready with default models when binary responds", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const instance = yield* IntuitionDriver.create({
        instanceId: ProviderInstanceId.make("intuition"),
        displayName: undefined,
        enabled: true,
        environment: [{ name: INTUITION_BIN_ENV, value: "~/bin/intuition", sensitive: false }],
        config: decodeSettings({}),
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
        { command: path.join("/test-home", "bin", "intuition"), args: ["--version"] },
      ]);
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["sb8r-0.5b-latest", "sb8r-0.5b-10gb", "sb8r-mock"],
      );
    }),
  );
});
