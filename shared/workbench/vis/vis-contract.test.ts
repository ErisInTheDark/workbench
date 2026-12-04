/* No production exports. Protect that `wb vis read` tells the agent which questions the user locked, apart from open ones. */
import assert from "node:assert/strict";
import test from "node:test";
import { formatVisControls, visLockId } from "./vis-contract";

function read(controls: Record<string, string>) {
  const [open, locked = ""] = formatVisControls({ controls, live: true, path: "a.tsx" }).split("Locked by the user");
  return { open: open!, locked };
}

test("a locked question is listed with its pick, apart from the open ones", () => {
  const { open, locked } = read({ frame: "\"dashed\"", start: "\"open\"", [visLockId("frame")]: "true" });
  assert.match(locked, /"frame": "dashed"/u);
  assert.doesNotMatch(locked, /start/u);
  assert.match(open, /"start": "open"/u);
  assert.doesNotMatch(open, /frame/u, "neither the locked pick nor its lock control reads as an open question");
});

test("an unlocked question stays an open one", () => {
  const { open, locked } = read({ frame: "\"dashed\"", [visLockId("frame")]: "false" });
  assert.equal(locked, "");
  assert.match(open, /"frame": "dashed"/u);
  assert.doesNotMatch(open, new RegExp(visLockId("frame"), "u"));
});

test("a question locked on its untouched default is still listed", () => {
  assert.match(read({ [visLockId("frame")]: "true" }).locked, /"frame"/u);
});
