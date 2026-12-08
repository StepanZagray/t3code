import { TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { IntuitionSettings } from "../settings.ts";
import { INTUITION_DRIVER_KIND, type IntuitionDiscoveredConfiguration } from "./acpSupport.ts";
import { type IntuitionAdapterV2DriverEnv, makeIntuitionAdapterV2Driver } from "./adapter.ts";
import {
  buildInitialIntuitionProviderSnapshot,
  checkIntuitionProviderStatus,
  mergeIntuitionModels,
} from "./status.ts";

const decodeIntuitionSettings = Schema.decodeSync(IntuitionSettings);

const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: INTUITION_DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "IntuitionModel does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type IntuitionDriverEnv =
  | IntuitionAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | ProviderHost.ProviderHost;

export const IntuitionDriver: ProviderDriver<IntuitionSettings, IntuitionDriverEnv> = {
  driverKind: INTUITION_DRIVER_KIND,
  metadata: {
    displayName: "IntuitionModel",
    supportsMultipleInstances: true,
  },
  configSchema: IntuitionSettings,
  defaultConfig: (): IntuitionSettings => decodeIntuitionSettings({}),
  create: Effect.fn("IntuitionDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: INTUITION_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: INTUITION_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: config.binaryPath ? expandHomePath(config.binaryPath, homeDirectory) : "",
    } satisfies IntuitionSettings;

    const discoveredRef = yield* Ref.make<IntuitionDiscoveredConfiguration | null>(null);
    const discoveredChanges = yield* Effect.acquireRelease(
      PubSub.unbounded<IntuitionDiscoveredConfiguration>(),
      PubSub.shutdown,
    );
    const publishDiscovered = (discovered: IntuitionDiscoveredConfiguration) =>
      Ref.modify(discoveredRef, (current) =>
        Equal.equals(current, discovered)
          ? ([false, current] as const)
          : ([true, discovered] as const),
      ).pipe(
        Effect.flatMap((changed) =>
          changed ? PubSub.publish(discoveredChanges, discovered).pipe(Effect.asVoid) : Effect.void,
        ),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<IntuitionSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Ref.get(discoveredRef).pipe(
          Effect.flatMap((discovered) =>
            buildInitialIntuitionProviderSnapshot(settings.provider, discovered),
          ),
          Effect.map(stampIdentity),
        ),
      checkProvider: Ref.get(discoveredRef).pipe(
        Effect.flatMap((discovered) =>
          checkIntuitionProviderStatus(effectiveConfig, processEnv, discovered),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      ),
      enrichSnapshot: Effect.fn("IntuitionDriver.enrichSnapshot")(function* ({
        settings,
        getSnapshot,
        publishSnapshot,
        signalEnriched,
      }) {
        yield* signalEnriched;
        yield* Stream.fromPubSub(discoveredChanges).pipe(
          Stream.runForEach((discovered) =>
            getSnapshot.pipe(
              Effect.flatMap((current) =>
                publishSnapshot({
                  ...current,
                  models: mergeIntuitionModels(settings.provider, discovered),
                }),
              ),
            ),
          ),
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: INTUITION_DRIVER_KIND,
            instanceId,
            detail: "Failed to build IntuitionModel snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeIntuitionAdapterV2Driver(publishDiscovered)
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: INTUITION_DRIVER_KIND,
              instanceId,
              detail: "Failed to build IntuitionModel orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: INTUITION_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
