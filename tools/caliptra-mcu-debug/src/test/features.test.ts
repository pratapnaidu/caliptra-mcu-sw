import * as assert from "node:assert/strict";
import { test } from "node:test";
import { parseRuntimeFeatures } from "../features";

test("discovers and sorts test runtime features", () => {
  const manifest = `
[package]
name = "runtime"

[features]
default = []
test-log-flash-linear = []
userspace-log = []
test-log-flash-circular = ["flash"]

[dependencies]
foo = "1"
`;

  assert.deepEqual(parseRuntimeFeatures(manifest), [
    "test-log-flash-circular",
    "test-log-flash-linear",
  ]);
});

test("ignores comments and similarly named dependencies", () => {
  const manifest = `
[features]
# test-disabled = []
test-active = []

[dependencies]
test-not-a-feature = "1"
`;

  assert.deepEqual(parseRuntimeFeatures(manifest), ["test-active"]);
});
