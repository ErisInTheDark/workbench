/*
 * No production exports. Protects reload scope routing and the process replacement subsumption rules.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { partitionReloadScopes } from "./reload-scope-partition.ts";

test("routes each namespace to its owner", () => {
  assert.deepEqual(partitionReloadScopes(["client:http", "server:core"]), {
    client: ["client:http"],
    server: ["server:core"],
  });
});

test("full app restart subsumes client reloads without swallowing daemon scopes", () => {
  assert.deepEqual(partitionReloadScopes(["client:http", "client:process", "server:core"]), {
    client: ["client:process"],
    server: ["server:core"],
  });
});

test("host and app process replacement subsume only their own graph", () => {
  assert.deepEqual(partitionReloadScopes([
    "host:http", "client:http", "host:process", "client:process", "server:core",
  ]), {
    client: ["host:process", "client:process"],
    server: ["server:core"],
  });
  assert.deepEqual(partitionReloadScopes(["host:http", "client:process", "server:core"]), {
    client: ["host:http", "client:process"],
    server: ["server:core"],
  });
});

test("daemon process replacement subsumes only daemon reloads", () => {
  assert.deepEqual(partitionReloadScopes(["server:core", "server:process", "client:http", "host:http"]), {
    client: ["host:http", "client:http"],
    server: ["server:process"],
  });
});
