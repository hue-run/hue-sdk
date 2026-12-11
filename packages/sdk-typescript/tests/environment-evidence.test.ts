import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createEvaluationClient } from "../src/evals/client.js";
import { loadEnvironmentEvidence } from "../src/evals/environment-evidence.js";

/** Hue refuses a World too large for one response with 413 `evidence_too_large` and serves it in
 * parts; local evaluators must still receive the whole evidence. */
test("a World past the inline bound is read in parts and reassembled whole", async () => {
  const executionId = randomUUID();
  const stateDigest = "d".repeat(64);
  const event = (id: string, subject: string) => ({ id, subject, body: "x".repeat(2_000) });
  // More records than the old 2,000-entity local cap, across two collections, so a page
  // boundary falls inside a collection and one collection is empty on a side.
  const initialState = {
    collections: {
      events: Object.fromEntries(
        Array.from({ length: 2_500 }, (_, i) => [`e${i}`, event(`e${i}`, `Meeting ${i}`)]),
      ),
      calendars: { c1: { id: "c1", name: "Ops Team" } },
    },
  };
  const finalState = {
    collections: {
      events: { ...initialState.collections.events, e0: event("e0", "Moved") },
      calendars: {},
    },
  };
  const header = {
    runId: randomUUID(),
    executionId,
    environmentVersionId: randomUUID(),
    definitionDigest: "a".repeat(64),
    seed: "e".repeat(32),
    status: "completed",
    stepCount: 0,
    stateDigest,
  };
  const items = (state: { collections: Record<string, Record<string, unknown>> }) =>
    Object.entries(state.collections)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([collection, records]) =>
        Object.keys(records)
          .sort()
          .map((id) => ({ collection, id, value: (records as Record<string, unknown>)[id] })),
      );
  const pageSize = 700;
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${url.pathname.replace(executionId, ":id")}${url.search}`);
      if (url.pathname.endsWith("/environment/steps"))
        return Response.json({ items: [], nextCursor: null });
      const part = url.searchParams.get("part");
      if (!part)
        return new Response(null, {
          status: 413,
          headers: { "x-hue-diagnostic": "evidence_too_large" },
        });
      if (part === "header")
        return Response.json({ ...header, records: { initialState: 2_501, finalState: 2_500 } });
      const all = items(part === "initialState" ? initialState : finalState);
      const from = Number(url.searchParams.get("after") ?? 0);
      const next = Math.min(from + pageSize, all.length);
      return Response.json({
        executionId,
        stateDigest,
        part,
        collections: Object.keys((part === "initialState" ? initialState : finalState).collections),
        items: all.slice(from, next),
        nextCursor: next < all.length ? next : null,
      });
    },
  });
  try {
    const client = createEvaluationClient({
      apiKey: "hue_test",
      baseUrl: `http://127.0.0.1:${server.port}`,
      maxAttempts: 1,
    });
    const evidence = await loadEnvironmentEvidence(client, executionId);
    expect(evidence.initialState).toEqual(initialState);
    expect(evidence.finalState).toEqual(finalState);
    expect(evidence.stateDigest).toBe(stateDigest);
    expect(evidence).not.toHaveProperty("records");
    expect(requests.filter((path) => path.includes("part=initialState"))).toHaveLength(4);
  } finally {
    await server.stop(true);
  }
});
