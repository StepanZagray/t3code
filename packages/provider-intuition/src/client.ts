import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { IntuitionSettings } from "./settings.ts";

const TILE =
  "M5.2 0H18.8A5.2 5.2 0 0 1 24 5.2V18.8A5.2 5.2 0 0 1 18.8 24H5.2A5.2 5.2 0 0 1 0 18.8V5.2A5.2 5.2 0 0 1 5.2 0Z";
const SPARK =
  "M12 3.8C12.7 8.4 15.6 11.3 20.2 12C15.6 12.7 12.7 15.6 12 20.2C11.3 15.6 8.4 12.7 3.8 12C8.4 11.3 11.3 8.4 12 3.8Z";
const CORE = "M12 9.4A2.6 2.6 0 1 1 12 14.6A2.6 2.6 0 1 1 12 9.4Z";
const WHITE = { light: "#FFFFFF", dark: "#FFFFFF" };
const INDIGO = { light: "#4F46E5", dark: "#4F46E5" };

export const intuitionClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("intuition"),
  label: "IntuitionModel",
  settingsSchema: IntuitionSettings,
  environmentFields: [
    {
      name: "INTUITION_BIN",
      label: "Intuition binary path",
      description:
        "Optional override for the `intuition` Rust ACP binary (overrides default build path and PATH).",
      placeholder: "/path/to/intuition",
      sensitive: false,
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: INDIGO,
    paths: [
      { d: `${TILE}${SPARK}${CORE}`, fillRule: "evenodd" },
      { d: `${SPARK}${CORE}`, fill: WHITE, fillRule: "evenodd" },
    ],
  },
});
