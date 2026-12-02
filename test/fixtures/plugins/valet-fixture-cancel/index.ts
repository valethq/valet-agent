import { definePlugin } from "@valethq/sdk";

/** Delivers agent@1 cancellation and can hold one run.cancel after-hook open. */
export default definePlugin({
  activate(ctx) {
    const principal = ctx.store.principals.resolveIdentity("fixture", "owner", { displayName: "Owner" });
    const gates = new Map<string, { promise: Promise<void>; open(): void; entered: boolean }>();
    const gate = (runId: string) => {
      let found = gates.get(runId);
      if (!found) {
        let open = () => {};
        const promise = new Promise<void>((resolve) => {
          open = resolve;
        });
        found = { promise, open, entered: false };
        gates.set(runId, found);
      }
      return found;
    };

    ctx.http.route(
      "POST",
      "/arm",
      async (req) => {
        const body = (await req.json().catch(() => ({}))) as { runId?: unknown };
        if (typeof body.runId === "string") gate(body.runId);
        return Response.json({ ok: typeof body.runId === "string" });
      },
      { public: true },
    );
    ctx.http.route(
      "POST",
      "/open",
      async (req) => {
        const body = (await req.json().catch(() => ({}))) as { runId?: unknown };
        if (typeof body.runId === "string") gate(body.runId).open();
        return Response.json({ ok: true });
      },
      { public: true },
    );
    ctx.http.route(
      "GET",
      "/state",
      () =>
        Response.json({
          entered: [...gates.entries()].filter(([, g]) => g.entered).map(([runId]) => runId),
        }),
      { public: true },
    );
    ctx.http.route(
      "POST",
      "/cancel",
      async (req) => {
        const body = (await req.json().catch(() => ({}))) as { sessionId?: unknown };
        if (typeof body.sessionId !== "string") return Response.json({ ok: false }, { status: 400 });
        const result = await ctx.scopes.get("agent").cancel(body.sessionId, {
          subject: { actor: { principalId: principal.id, role: "owner" } },
        });
        return Response.json(result);
      },
      { public: true },
    );

    ctx.events.after(
      "run.cancel",
      async (e) => {
        const held = gates.get(e.payload.runId);
        if (!held) return;
        held.entered = true;
        await held.promise;
      },
      { priority: -1 },
    );
  },
});
