/* No production exports. Tests protect reading selections stored before `agentSource` was retired. */
import assert from "node:assert/strict";
import test from "node:test";
import { readComposerProfileSelection, readComposerSettings } from "./composer-profile-selection.ts";

const settings = { agentPath: "library:agents/lily.md", harness: "codex", model: "gpt", reasoningEffort: null, serviceTier: null };

test("stored selections carrying retired keys keep everything else", () => {
  assert.deepEqual(readComposerSettings({ ...settings, agentSource: "library" }), settings);
  assert.deepEqual(
    readComposerProfileSelection({ kind: "profile", profileId: "saved", settings: { ...settings, agentSource: "library" } }),
    { kind: "profile", profileId: "saved", settings },
  );
  assert.equal(readComposerProfileSelection({ kind: "profile", settings }), null);
});
