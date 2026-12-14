import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { HermesOrchestratorReplayHarness } from "../Adapters/HermesAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Hermes replay fixtures", () => {
  itRunsReplayFixtures("hermes", (input) =>
    runReplayFixture({ ...input, harness: HermesOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
