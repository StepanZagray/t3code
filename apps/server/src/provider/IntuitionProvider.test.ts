import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { intuitionClient } from "@t3tools/provider-intuition/client";

import { knownDriverLabels } from "../policy/managedProviders.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

describe("IntuitionModel server & client registration", () => {
  const driverKind = ProviderDriverKind.make("intuition");

  it("wires intuition into built-in drivers, client registry, managed policy, and defaults", () => {
    const serverDriver = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === driverKind);
    assert.isDefined(serverDriver);
    assert.equal(serverDriver.metadata.displayName, "IntuitionModel");

    assert.equal(intuitionClient.driverKind, driverKind);
    assert.equal(intuitionClient.label, "IntuitionModel");
    assert.isDefined(intuitionClient.icon);

    assert.equal(DEFAULT_MODEL_BY_PROVIDER[driverKind], "sb8r-0.5b-latest");
    assert.equal(PROVIDER_DISPLAY_NAMES[driverKind], "IntuitionModel");
    assert.isFalse(resolveProviderInstanceEnabled({ driver: driverKind }));
    assert.isTrue(resolveProviderInstanceEnabled({ driver: driverKind, enabled: true }));

    assert.isTrue(
      knownDriverLabels().some(
        (entry) => entry.driver === driverKind && entry.label === "IntuitionModel",
      ),
    );
  });
});
