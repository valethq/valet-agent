import { describe, expect, test } from "bun:test";
import type { Env } from "../src/env";
import { RunQueue } from "../src/queue";
import type { Job } from "../src/runner";

const queue = () => new RunQueue({} as Env);

describe("beginCompact", () => {
  test("a second compaction waits for the first release", async () => {
    const q = queue();
    const release = await q.beginCompact("ses");
    let second = false;
    const waiting = q.beginCompact("ses").then(() => {
      second = true;
    });
    await Bun.sleep(5);
    expect(second).toBe(false);
    release();
    await waiting;
    expect(second).toBe(true);
  });

  test("compactions acquire the lock in order with multiple waiters", async () => {
    const q = queue();
    const first = await q.beginCompact("ses");
    const second = q.beginCompact("ses");
    let enteredThird = false;
    const third = q.beginCompact("ses").then((release) => {
      enteredThird = true;
      return release;
    });
    first();
    const releaseSecond = await second;
    expect(enteredThird).toBe(false);
    releaseSecond();
    const releaseThird = await third;
    expect(enteredThird).toBe(true);
    releaseThird();
  });

  test("cancel can drop a job waiting on a compaction lock", async () => {
    const state: [string, string][] = [];
    const q = new RunQueue({
      ctx: {
        config: {},
        store: {
          sessions: { get: () => undefined },
          messages: {
            complete: async (id: string, status: string) => {
              state.push([id, status]);
            },
          },
        },
      },
    } as unknown as Env);
    const release = await q.beginCompact("ses");
    q.enqueue({ sessionId: "ses", message: { id: "input" } } as Job);
    await Bun.sleep(0);
    expect(q.snapshot("ses").pendingInputs).toEqual([{ inputId: "input" }]);
    expect(await q.cancelSession("ses", "owner")).toEqual({ droppedInputIds: ["input"] });
    expect(state).toEqual([["input", "interrupted"]]);
    release();
    await Bun.sleep(0);
    expect(q.snapshot("ses").pendingInputs).toEqual([]);
    expect(q.activeMessageId("ses")).toBeUndefined();
  });

  test("a stale release leaves the newer lock held", async () => {
    const q = queue();
    const first = await q.beginCompact("ses");
    first();
    const second = await q.beginCompact("ses");
    first();
    let third = false;
    const waiting = q.beginCompact("ses").then(() => {
      third = true;
    });
    await Bun.sleep(5);
    expect(third).toBe(false);
    second();
    await waiting;
  });
});
