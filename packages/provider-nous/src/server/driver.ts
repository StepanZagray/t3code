import { type ServerProviderSlashCommand, TextGenerationError } from "@t3tools/contracts";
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

/** A change the driver folds into the managed snapshot. */
export type NousLiveSnapshotChange =
  | { readonly _tag: "discovered"; readonly discovered: NousDiscoveredConfiguration }
  | {
      readonly _tag: "commands";
      readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
    };

/**
 * Live state observed from `nous acp` sessions — discovered models/options and the
 * slash commands advertised via `available_commands_update` — plus a change stream the
 * managed snapshot follows. `applyTo` re-applies the latest commands so a status
 * refresh does not wipe them from the composer slash menu.
 */
export const makeNousLiveSnapshotState = Effect.fn("NousDriver.makeLiveSnapshotState")(
  function* () {
    const discoveredRef = yield* Ref.make<NousDiscoveredConfiguration | null>(null);
    const slashCommandsRef = yield* Ref.make<ReadonlyArray<ServerProviderSlashCommand> | null>(
      null,
    );
    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<NousLiveSnapshotChange>(),
      PubSub.shutdown,
    );
    const publishIfChanged = <A>(
      ref: Ref.Ref<A | null>,
      next: A,
      change: NousLiveSnapshotChange,
    ): Effect.Effect<void> =>
      Ref.modify(ref, (current) =>
        Equal.equals(current, next) ? ([false, current] as const) : ([true, next] as const),
      ).pipe(
        Effect.flatMap((changed) =>
          changed ? PubSub.publish(changes, change).pipe(Effect.asVoid) : Effect.void,
        ),
      );
    return {
      getDiscovered: Ref.get(discoveredRef),
      publishDiscovered: (discovered: NousDiscoveredConfiguration) =>
        publishIfChanged(discoveredRef, discovered, { _tag: "discovered", discovered }),
      publishAvailableCommands: (slashCommands: ReadonlyArray<ServerProviderSlashCommand>) =>
        publishIfChanged(slashCommandsRef, slashCommands, {
          _tag: "commands",
          slashCommands,
        }),
      applyTo: <S extends { readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand> }>(
        snapshot: S,
      ): Effect.Effect<S> =>
        Ref.get(slashCommandsRef).pipe(
          Effect.map((slashCommands) =>
            slashCommands === null ? snapshot : { ...snapshot, slashCommands },
          ),
        ),
      changes,
    };
  },
);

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

    const live = yield* makeNousLiveSnapshotState();

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<NousSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        live.getDiscovered.pipe(
          Effect.flatMap((discovered) =>
            buildInitialNousProviderSnapshot(settings.provider, discovered),
          ),
          Effect.map(stampIdentity),
          Effect.flatMap(live.applyTo),
        ),
      checkProvider: live.getDiscovered.pipe(
        Effect.flatMap((discovered) =>
          checkNousProviderStatus(effectiveConfig, processEnv, discovered),
        ),
        Effect.map(stampIdentity),
        Effect.flatMap(live.applyTo),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      enrichSnapshot: Effect.fn("NousDriver.enrichSnapshot")(function* ({
        settings,
        getSnapshot,
        publishSnapshot,
        signalEnriched,
      }) {
        yield* signalEnriched;
        yield* Stream.fromPubSub(live.changes).pipe(
          Stream.runForEach((change) =>
            getSnapshot.pipe(
              Effect.flatMap((current) =>
                publishSnapshot(
                  change._tag === "discovered"
                    ? { ...current, models: mergeNousModels(settings.provider, change.discovered) }
                    : { ...current, slashCommands: change.slashCommands },
                ),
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

    const orchestrationAdapter = yield* makeNousAdapterV2Driver(
      live.publishDiscovered,
      live.publishAvailableCommands,
    )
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
