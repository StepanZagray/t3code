import { TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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
import { NousSettings } from "../settings.ts";
import { NOUS_DRIVER_KIND, type NousDiscoveredConfiguration } from "./acpSupport.ts";
import { type NousAdapterV2DriverEnv, makeNousAdapterV2Driver } from "./adapter.ts";
import {
  buildInitialNousProviderSnapshot,
  checkNousProviderStatus,
  mergeNousModels,
} from "./status.ts";

const decodeNousSettings = Schema.decodeSync(NousSettings);

const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: NOUS_DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Nous does not provide application text generation.",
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

export type NousDriverEnv =
  | NousAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | ProviderHost.ProviderHost;

export const NousDriver: ProviderDriver<NousSettings, NousDriverEnv> = {
  driverKind: NOUS_DRIVER_KIND,
  metadata: {
    displayName: "Nous",
    supportsMultipleInstances: true,
  },
  configSchema: NousSettings,
  defaultConfig: (): NousSettings => decodeNousSettings({}),
  create: Effect.fn("NousDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: NOUS_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: NOUS_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies NousSettings;

    const discoveredRef = yield* Ref.make<NousDiscoveredConfiguration | null>(null);
    const discoveredChanges = yield* Effect.acquireRelease(
      PubSub.unbounded<NousDiscoveredConfiguration>(),
      PubSub.shutdown,
    );
    const publishDiscovered = (discovered: NousDiscoveredConfiguration) =>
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
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<NousSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Ref.get(discoveredRef).pipe(
          Effect.flatMap((discovered) =>
            buildInitialNousProviderSnapshot(settings.provider, discovered),
          ),
          Effect.map(stampIdentity),
        ),
      checkProvider: Ref.get(discoveredRef).pipe(
        Effect.flatMap((discovered) =>
          checkNousProviderStatus(effectiveConfig, processEnv, discovered),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      enrichSnapshot: Effect.fn("NousDriver.enrichSnapshot")(function* ({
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
                  models: mergeNousModels(settings.provider, discovered),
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
            driver: NOUS_DRIVER_KIND,
            instanceId,
            detail: "Failed to build Nous snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeNousAdapterV2Driver(publishDiscovered)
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
              driver: NOUS_DRIVER_KIND,
              instanceId,
              detail: "Failed to build Nous orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: NOUS_DRIVER_KIND,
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
