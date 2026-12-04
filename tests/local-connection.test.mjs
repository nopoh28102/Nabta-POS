import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLocalConnection, LOCAL_SERVER_URL, LEGACY_LOCAL_TERMINAL_ID } from "../apps/desktop/src/electron/local-connection.ts";

const id = "71e5a1f3-682f-49ff-ab50-7633fe4291b4";
const freshId = "f56a2b14-3b81-468b-8872-c555045f1e75";
test("existing primary keeps identity and database, ignores former cloud credentials", () => {
  const result = resolveLocalConnection({ deviceMode: "PRIMARY", terminalId: id, serverUrl: "https://stale-primary.example", terminalRelayKey: "secret" }, true, true, freshId);
  assert.equal(result.config.terminalId, id);
  assert.equal(result.config.serverUrl, LOCAL_SERVER_URL);
  assert.equal(result.config.terminalRelayKey, undefined);
  assert.equal(result.recoveryRequired, false);
  assert.equal(result.requireExistingData, true);
});
test("old remote or secondary config must not start potentially stale data", () => {
  for (const saved of [{ deviceMode: "SECONDARY", serverUrl: LOCAL_SERVER_URL }, { serverUrl: "https://remote.example" }]) {
    for (const hasLocalData of [true, false]) {
      const result = resolveLocalConnection({ ...saved, terminalId: id }, true, hasLocalData, freshId);
      assert.equal(result.recoveryRequired, true);
      assert.equal(result.config.terminalId, id);
      assert.equal(result.config.serverUrl, LOCAL_SERVER_URL);
    }
  }
});
test("missing existing data blocks initialization; only known new installation can initialize", () => {
  assert.equal(resolveLocalConnection({ terminalId: id }, true, false, freshId).recoveryRequired, true);
  assert.equal(resolveLocalConnection(undefined, true, false, freshId).recoveryRequired, true);
  const fresh = resolveLocalConnection(undefined, false, false, freshId);
  assert.equal(fresh.recoveryRequired, false);
  assert.equal(fresh.config.localInitializationPending, true);
  assert.equal(fresh.requireExistingData, false);
  assert.equal(resolveLocalConnection(fresh.config, true, false, freshId).recoveryRequired, false);
});
test("legacy local store without a config retains published legacy UUID", () => {
  const result = resolveLocalConnection(undefined, false, true, freshId);
  assert.equal(result.config.terminalId, LEGACY_LOCAL_TERMINAL_ID);
  assert.equal(result.requireExistingData, true);
});
