import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe } from "vite-plus/test";

import { HermesSettings } from "../settings.ts";
import { spawnHermesRuntime } from "./adapter.ts";

/** Answers as Hermes' gateway viewer does, advertising no MCP transports, and logs each session's servers. */
const fakeHermesAcp = (serverLog: string) => `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (method === "session/new") {
    appendFileSync(${JSON.stringify(serverLog)}, JSON.stringify(params.mcpServers.map((server) => server.name)) + "\\n");
    reply(id, { sessionId: "hermes-session" });
  } else if (id !== undefined) reply(id, {});
}
`;

const decodeHermesSettings = Schema.decodeEffect(HermesSettings);

// The fake CLI's `#!/bin/sh` launcher finds node on PATH; Hermes' spawn passes no other host variable.
const hostPath = { PATH: process.env.PATH };

describe("spawnHermesRuntime", () => {
  // The gateway takes the HTTP servers an editor sends (`session_local_mcp.validate_servers`),
  // but its `initialize` never advertises `mcpCapabilities.http`.
  it.effect("hands Hermes the user's HTTP MCP servers it does not advertise", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-mcp-" });
      const serverLog = path.join(directory, "servers.ndjson");
      const binaryPath = writeFakeCli({
        directory,
        name: "hermes",
        source: fakeHermesAcp(serverLog),
      });
      const settings = yield* decodeHermesSettings({
        binaryPath,
        homePath: path.join(directory, "home"),
      });

      const runtime = yield* spawnHermesRuntime(
        { settings, environment: hostPath, homeDirectory: directory },
        {
          cwd: directory,
          runtimePolicy: {
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: null,
          },
          mcpServers: [
            { name: "t3-code", command: process.execPath, args: [], env: [] },
            {
              type: "http",
              name: "better-auth",
              url: "https://mcp.better-auth.com/mcp",
              headers: [],
            },
          ],
          clientCapabilities: {},
          clientInfo: { name: "t3-test", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
        },
        { yolo: false },
      );
      yield* runtime.start();

      const sessions = (yield* fileSystem.readFileString(serverLog)).trim().split("\n");
      assert.deepStrictEqual(
        sessions.map((line) => JSON.parse(line)),
        [["t3-code", "better-auth"]],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
