import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { nousClient } from "@t3tools/provider-nous/client";
import { NousDriver } from "@t3tools/provider-nous/server";
import { NousSettings } from "@t3tools/provider-nous/settings";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { knownDriverLabels } from "../policy/managedProviders.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

describe("Nous server & client registration", () => {
  const driverKind = ProviderDriverKind.make("nous");

  it("wires nous into built-in drivers, client registry, managed policy, and defaults", () => {
    const serverDriver = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === driverKind);
    assert.isDefined(serverDriver);
    assert.equal(serverDriver.metadata.displayName, "Nous");

    assert.equal(nousClient.driverKind, driverKind);
    assert.equal(nousClient.label, "Nous");
    assert.isDefined(nousClient.icon);

    assert.equal(DEFAULT_MODEL_BY_PROVIDER[driverKind], "sb8r-0.5b-latest");
    assert.equal(PROVIDER_DISPLAY_NAMES[driverKind], "Nous");
    assert.isFalse(resolveProviderInstanceEnabled({ driver: driverKind }));
    assert.isTrue(resolveProviderInstanceEnabled({ driver: driverKind, enabled: true }));

    assert.isTrue(
      knownDriverLabels().some((entry) => entry.driver === driverKind && entry.label === "Nous"),
    );
  });
});

const defaultNousSettings = Schema.decodeSync(NousSettings)({});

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

it.layer(layerTest)("Nous model picker", (it) => {
  it.effect("offers only the live flagship model and all permission/interaction modes", () =>
    Effect.gen(function* () {
      assert.isTrue(BUILT_IN_DRIVERS.some((driver) => driver === NousDriver));
      const instance = yield* NousDriver.create({
        instanceId: ProviderInstanceId.make("nous"),
        displayName: undefined,
        enabled: false,
        environment: [],
        config: defaultNousSettings,
      });
      const snapshot = yield* instance.snapshot.refresh;
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.isDefault]),
        [["sb8r-0.5b-latest", true]],
      );
      assert.isFalse(
        snapshot.models.some(
          (model) => model.slug === "sb8r-0.5b-10gb" || model.slug === "sb8r-mock",
        ),
      );
      assert.isTrue(snapshot.showInteractionModeToggle);
      assert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ]);
    }),
  );
});
