import { expect, test } from "bun:test";
import { skillNote } from "../src/skill-note";

test("skill deltas contain only changed and removed entries", () => {
  const unchanged = { name: "constant", description: "Same", revision: "0" };
  const removed = { name: "retired", description: "Gone", revision: "1" };
  const former = { name: "current", description: "Before", revision: "1" };
  const latest = { name: "current", description: "After", revision: "2" };
  expect(skillNote([unchanged, former], [former, unchanged])).toBeUndefined();
  const note = skillNote([unchanged, removed, former], [unchanged, latest]);
  expect(note?.type).toBe("text");
  expect(note?.text).toContain("Unavailable: retired");
  expect(note?.text).toContain("current: After");
  expect(note?.text).not.toContain("constant");
});
