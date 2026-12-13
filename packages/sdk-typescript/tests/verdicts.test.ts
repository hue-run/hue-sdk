import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  collectExperimentVerdicts,
  compareVerdicts,
  createEvaluationClient,
  HueApiError,
  metricPassed,
  summarizeVerdicts,
  waitForResults,
  type EvaluationClient,
  type ExperimentItem,
  type ScorerVersion,
  type StoredResult,
  type VerdictResults,
  type VerdictSummary,
} from "../src/evals.js";

/** In-memory evaluation run whose results become visible after a number of reads. */
function run(options: { resultsAfterPolls?: number; itemCount?: number; pins?: number } = {}) {
  const runId = randomUUID();
  const pins = Array.from({ length: options.pins ?? 1 }, () => randomUUID());
  const items = Array.from({ length: options.itemCount ?? 2 }, () => ({
    id: randomUUID(),
    subjectId: randomUUID(),
    hasOutput: true,
    traceSnapshotId: null,
  }));
  const stored = new Map<string, StoredResult>();
  const calls = { items: 0, results: 0, reads: 0 };
  function record(itemId: string, scorerVersionId: string, value: Partial<StoredResult>) {
    const result: StoredResult = {
      id: randomUUID(),
      runId,
      itemId,
      scorerVersionId,
      state: "scored",
      metrics: [{ name: "resolved", value: true, passed: true }],
      explanation: "The refund was recorded.",
      evidence: null,
      error: null,
      sourceDigest: null,
      ...value,
    };
    stored.set(result.id, result);
    return result;
  }
  const client = {
    listEvaluationItems: async () => {
      calls.items++;
      return { items, nextCursor: null };
    },
    listResults: async () => {
      calls.results++;
      if (calls.results <= (options.resultsAfterPolls ?? 0)) return { items: [], nextCursor: null };
      return {
        items: [...stored.values()].map(({ id, itemId, scorerVersionId, state }) => ({
          id,
          itemId,
          scorerVersionId,
          state,
        })),
        nextCursor: null,
      };
    },
    getResult: async (id: string) => {
      calls.reads++;
      const found = stored.get(id);
      if (!found) throw new HueApiError(404);
      return found;
    },
  };
  return { runId, pins, items, client, calls, record };
}

describe("waitForResults", () => {
  for (const filtered of [false, true]) {
    test(`reads 5,010 paginated evaluator results for ${filtered ? "one subject" : "all subjects"}`, async () => {
      const fixture = run({ itemCount: 2_505, pins: 2 });
      const stored = fixture.items.flatMap((item) =>
        fixture.pins.map((pin) => fixture.record(item.id, pin, {})),
      );
      const summaries = stored.map(({ id, itemId, scorerVersionId, state }) => ({
        id,
        itemId,
        scorerVersionId,
        state,
      }));
      const resultReads: string[] = [];
      let resultPages = 0;
      const path = `/api/v1/evaluation-runs/${fixture.runId}`;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const url = new URL(request.url);
          const rows =
            url.pathname === `${path}/items`
              ? fixture.items
              : url.pathname === `${path}/results`
                ? summaries
                : undefined;
          if (rows) {
            if (rows === summaries) resultPages++;
            const after = url.searchParams.get("after");
            const start = after === null ? 0 : rows.findIndex((row) => row.id === after) + 1;
            if (after !== null && start === 0) return new Response(null, { status: 400 });
            const limit = Number(url.searchParams.get("limit") ?? 50);
            const items = rows.slice(start, start + limit);
            return Response.json({
              items,
              nextCursor: start + limit < rows.length ? items.at(-1)!.id : null,
            });
          }
          if (!url.pathname.startsWith("/api/v1/evaluation-results/"))
            return new Response(null, { status: 404 });
          const id = url.pathname.split("/").at(-1)!;
          resultReads.push(id);
          return Response.json(await fixture.client.getResult(id));
        },
      });
      try {
        const client = createEvaluationClient({
          apiKey: "synthetic-evaluation-key",
          baseUrl: server.url.origin,
          maxAttempts: 1,
        });
        const last = fixture.items.at(-1)!;
        const verdict = await waitForResults(client, {
          runId: fixture.runId,
          scorerVersionIds: fixture.pins,
          subjectIds: filtered ? [last.subjectId] : undefined,
          timeoutMillis: 0,
        });
        const expectedItems = filtered ? [last] : fixture.items;
        const expectedIds = (filtered ? summaries.slice(-2) : summaries).map(({ id }) => id);
        expect(verdict.complete).toBe(true);
        expect(verdict.items).toEqual(
          expectedItems.map(({ id, subjectId }) => ({ id, subjectId })),
        );
        expect(verdict.results.map(({ id }) => id)).toEqual(expectedIds);
        expect(resultReads).toEqual(expectedIds);
        expect(resultPages).toBe(101);
      } finally {
        server.stop(true);
      }
    }, 30_000);
  }

  test("still rejects more than 5,000 execution items", async () => {
    const fixture = run({ itemCount: 5_001 });
    await expect(
      waitForResults(fixture.client, {
        runId: fixture.runId,
        scorerVersionIds: fixture.pins,
        timeoutMillis: 0,
      }),
    ).rejects.toThrow("Runs of more than 5000 items are unsupported");
    expect(fixture.calls.results).toBe(0);
  });

  test("bounds result rows independently of execution items", async () => {
    const fixture = run();
    const result = fixture.record(fixture.items[0]!.id, fixture.pins[0]!, {});
    const client = {
      ...fixture.client,
      listResults: async () => ({
        items: Array<StoredResult>(500_001).fill(result),
        nextCursor: null,
      }),
    };
    await expect(
      waitForResults(client, {
        runId: fixture.runId,
        scorerVersionIds: fixture.pins,
        timeoutMillis: 0,
      }),
    ).rejects.toThrow("Runs of more than 500000 result rows are unsupported");
    expect(fixture.calls.reads).toBe(0);
  });

  test.each([
    ["malformed cursor", "not-a-uuid", false, 1, "Expected a UUID"],
    ["repeated cursor", randomUUID(), false, 2, "API pagination repeated a cursor"],
    ["empty page with a cursor", randomUUID(), true, 1, "API pagination returned an empty page"],
  ] as const)(
    "rejects pagination with %s",
    async (_name, nextCursor, empty, expectedPages, error) => {
      const fixture = run();
      const result = fixture.record(fixture.items[0]!.id, fixture.pins[0]!, {});
      let pages = 0;
      const client = {
        ...fixture.client,
        listResults: async () => {
          if (++pages > expectedPages) throw new Error("Read too many result pages");
          return { items: empty ? [] : [result], nextCursor };
        },
      };
      await expect(
        waitForResults(client, {
          runId: fixture.runId,
          scorerVersionIds: fixture.pins,
          timeoutMillis: 0,
        }),
      ).rejects.toThrow(error);
      expect(pages).toBe(expectedPages);
    },
  );

  test("waits until deferred results appear for every item and pin", async () => {
    const fixture = run({ resultsAfterPolls: 2 });
    for (const item of fixture.items) fixture.record(item.id, fixture.pins[0]!, {});
    const results = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      timeoutMillis: 10_000,
      pollIntervalMillis: 250,
    });
    expect(results.complete).toBe(true);
    expect(fixture.calls.results).toBe(3);
    expect(results.items).toEqual(fixture.items.map(({ id, subjectId }) => ({ id, subjectId })));
    expect(results.results).toHaveLength(2);
    expect(results.results[0]).toMatchObject({
      itemId: fixture.items[0]!.id,
      subjectId: fixture.items[0]!.subjectId,
      scorerVersionId: fixture.pins[0],
      state: "scored",
      metrics: [{ name: "resolved", value: true, passed: true }],
      explanation: "The refund was recorded.",
      error: null,
    });
  });

  test("returns the partial state when the budget elapses or the caller aborts", async () => {
    const fixture = run({ resultsAfterPolls: 1000, pins: 2 });
    const started = Date.now();
    const timedOut = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      timeoutMillis: 600,
      pollIntervalMillis: 250,
    });
    expect(timedOut.complete).toBe(false);
    expect(timedOut.results).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(fixture.calls.results).toBeGreaterThanOrEqual(2);

    const once = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      timeoutMillis: 0,
    });
    expect(once.complete).toBe(false);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const aborted = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      timeoutMillis: 60_000,
      pollIntervalMillis: 5_000,
      signal: controller.signal,
    });
    expect(aborted.complete).toBe(false);
  });

  test.each(["abort", "budget", "read once"] as const)(
    "reads result details over HTTP: %s",
    async (mode) => {
      const fixture = run({ itemCount: 3 });
      const pin = fixture.pins[0]!;
      const stored = fixture.items.map(({ id }) => fixture.record(id, pin, {}));
      const summaries = stored.map(({ id, itemId, scorerVersionId, state }) => ({
        id,
        itemId,
        scorerVersionId,
        state,
      }));
      const controller = new AbortController();
      const detailReads: string[] = [];
      const lists: string[] = [];
      const runPath = `/api/v1/evaluation-runs/${fixture.runId}`;
      const budget = 1000;
      const secondAborted = Promise.withResolvers<boolean>();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const { pathname } = new URL(request.url);
          if (pathname === `${runPath}/items` || pathname === `${runPath}/results`) {
            lists.push(pathname);
            return Response.json({
              items: pathname.endsWith("/items") ? fixture.items : summaries,
              nextCursor: null,
            });
          }
          const result = stored.find(({ id }) => pathname === `/api/v1/evaluation-results/${id}`);
          if (!result) return new Response(null, { status: 404 });
          detailReads.push(result.id);
          if (result !== stored[1] || mode === "read once") return Response.json(result);
          return new Promise<Response>((resolve) => {
            const fallback = setTimeout(() => finish(false), budget * 2);
            function finish(aborted: boolean) {
              clearTimeout(fallback);
              secondAborted.resolve(aborted);
              resolve(Response.json(result));
            }
            request.signal.addEventListener("abort", () => finish(true), { once: true });
            if (mode === "abort") controller.abort();
          });
        },
      });
      try {
        const client = createEvaluationClient({
          apiKey: "synthetic-key",
          baseUrl: server.url.origin,
        });
        const result = await waitForResults(client, {
          runId: fixture.runId,
          scorerVersionIds: fixture.pins,
          timeoutMillis: mode === "read once" ? 0 : mode === "budget" ? budget : 30_000,
          signal: controller.signal,
        });
        const ids = stored.map(({ id }) => id);
        expect(lists).toEqual([`${runPath}/items`, `${runPath}/results`]);
        expect(result.items).toEqual(fixture.items.map(({ id, subjectId }) => ({ id, subjectId })));
        expect({
          complete: result.complete,
          returned: result.results.map(({ id }) => id),
          requested: detailReads,
        }).toEqual(
          mode === "read once"
            ? { complete: true, returned: ids, requested: ids }
            : { complete: false, returned: ids.slice(0, 1), requested: ids.slice(0, 2) },
        );
        if (mode !== "read once") expect(await secondAborted.promise).toBe(true);
      } finally {
        await server.stop(true);
      }
    },
  );

  test("makes no requests with an already-aborted signal", async () => {
    const fixture = run();
    expect(
      await waitForResults(fixture.client, {
        runId: fixture.runId,
        scorerVersionIds: fixture.pins,
        signal: AbortSignal.abort(),
      }),
    ).toEqual({ complete: false, items: [], results: [] });
    expect(fixture.calls).toEqual({ items: 0, results: 0, reads: 0 });
  });

  test("propagates a detail request failure when not cancelled", async () => {
    const fixture = run({ itemCount: 1 });
    fixture.record(fixture.items[0]!.id, fixture.pins[0]!, {});
    const failure = new HueApiError(404);
    const client = {
      ...fixture.client,
      getResult: async () => {
        throw failure;
      },
    };
    await expect(
      waitForResults(client, { runId: fixture.runId, scorerVersionIds: fixture.pins }),
    ).rejects.toBe(failure);
  });

  test("restricts the wait to the requested subjects and needs every pin per item", async () => {
    const fixture = run({ pins: 2 });
    const [first, second] = fixture.items;
    fixture.record(first!.id, fixture.pins[0]!, {});
    let results = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      subjectIds: [first!.subjectId],
      timeoutMillis: 0,
    });
    expect(results.complete).toBe(false);
    expect(results.items).toHaveLength(1);
    fixture.record(first!.id, fixture.pins[1]!, { state: "skipped", explanation: "n/a" });
    results = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      subjectIds: [first!.subjectId],
      timeoutMillis: 0,
    });
    expect(results.complete).toBe(true);
    expect(results.results.map((result) => result.state)).toEqual(["scored", "skipped"]);
    expect(results.results[1]!.metrics).toEqual([]);
    results = await waitForResults(fixture.client, {
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      subjectIds: [first!.subjectId, second!.subjectId],
      timeoutMillis: 0,
    });
    expect(results.complete).toBe(false);
    expect(results.results).toHaveLength(2);
  });

  test("rejects invalid budgets before reading", async () => {
    const fixture = run();
    await expect(
      waitForResults(fixture.client, {
        runId: fixture.runId,
        scorerVersionIds: fixture.pins,
        pollIntervalMillis: 10,
      }),
    ).rejects.toThrow("pollIntervalMillis must be 250–60000");
    await expect(
      waitForResults(fixture.client, {
        runId: fixture.runId,
        scorerVersionIds: fixture.pins,
        timeoutMillis: -1,
      }),
    ).rejects.toThrow("timeoutMillis must be ≥ 0");
    expect(fixture.calls.items).toBe(0);
  });
});

function item(externalKey: string, subjectId: string | null): ExperimentItem {
  return {
    id: randomUUID(),
    externalKey,
    hasExpected: true,
    execution: subjectId
      ? { id: randomUUID(), attempt: 1, state: "succeeded", traceExternalId: null, subjectId }
      : null,
  };
}

describe("summarizeVerdicts", () => {
  test("derives passed, failed, error, skipped and pending rows with totals", () => {
    const pin = randomUUID();
    const passed = item("passed", randomUUID());
    const failed = item("failed", randomUUID());
    const errored = item("errored", randomUUID());
    const skipped = item("skipped", randomUUID());
    const pending = item("pending", randomUUID());
    const unstarted = item("unstarted", null);
    const subject = (value: ExperimentItem) => value.execution!.subjectId!;
    const results: VerdictResults = {
      complete: false,
      items: [],
      results: [
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId: subject(passed),
          scorerVersionId: pin,
          state: "scored",
          metrics: [
            { name: "resolved", value: true },
            { name: "steps", value: 3 },
            { name: "tone", value: "polite" },
          ],
          explanation: "Done.",
          error: null,
        },
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId: subject(failed),
          scorerVersionId: pin,
          state: "scored",
          metrics: [{ name: "resolved", value: false }],
          explanation: "No refund was recorded.",
          error: null,
        },
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId: subject(errored),
          scorerVersionId: pin,
          state: "error",
          metrics: [],
          explanation: null,
          error: { type: "JudgeUnavailable" },
        },
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId: subject(skipped),
          scorerVersionId: pin,
          state: "skipped",
          metrics: [],
          explanation: "Environment incomplete.",
          error: null,
        },
      ],
    };
    const summary = summarizeVerdicts(results, {
      experimentItems: [passed, failed, errored, skipped, pending, unstarted],
      scorerVersionIds: [pin],
    });
    expect(summary.cases.map((row) => [row.externalKey, row.state, row.passed])).toEqual([
      ["passed", "passed", true],
      ["failed", "failed", false],
      ["errored", "error", false],
      ["skipped", "skipped", false],
      ["pending", "pending", false],
      ["unstarted", "pending", false],
    ]);
    expect(summary.cases[0]!.metrics).toEqual([
      { name: "resolved", value: true, scorerVersionId: pin },
      { name: "steps", value: 3, scorerVersionId: pin },
      { name: "tone", value: "polite", scorerVersionId: pin },
    ]);
    expect(summary.cases[0]!.explanations).toEqual([]);
    expect(summary.cases[1]!.explanations).toEqual(["No refund was recorded."]);
    expect(summary.cases[2]!.errors).toEqual(["JudgeUnavailable"]);
    expect(summary.cases[3]!.explanations).toEqual(["Environment incomplete."]);
    expect(summary.cases[5]!.subjectId).toBeNull();
    expect(summary.totals).toEqual({
      cases: 6,
      passed: 1,
      failed: 1,
      error: 1,
      skipped: 1,
      pending: 2,
      notApplicable: 0,
    });
  });

  test("a missing pin keeps a case pending and explicit passed flags win", () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const scored = item("scored", randomUUID());
    const results: VerdictResults = {
      complete: false,
      items: [],
      results: [
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId: scored.execution!.subjectId!,
          scorerVersionId: first,
          state: "scored",
          metrics: [{ name: "score", value: 0.4, passed: true }],
          explanation: null,
          error: null,
        },
      ],
    };
    expect(
      summarizeVerdicts(results, { experimentItems: [scored], scorerVersionIds: [first, second] })
        .cases[0]!.state,
    ).toBe("pending");
    expect(
      summarizeVerdicts(results, { experimentItems: [scored], scorerVersionIds: [first] }).cases[0]!
        .state,
    ).toBe("passed");
    expect(metricPassed({ name: "x", value: true, passed: false })).toBe(false);
    expect(metricPassed({ name: "x", value: false })).toBe(false);
    expect(metricPassed({ name: "x", value: 0 })).toBe(true);
    expect(metricPassed({ name: "x", value: "any" })).toBe(true);
  });

  test("links cases through supplied subjects when items omit the subject", () => {
    const pin = randomUUID();
    const unlinked = item("unlinked", null);
    const subjectId = randomUUID();
    const results: VerdictResults = {
      complete: true,
      items: [{ id: randomUUID(), subjectId }],
      results: [
        {
          id: randomUUID(),
          itemId: randomUUID(),
          subjectId,
          scorerVersionId: pin,
          state: "scored",
          metrics: [{ name: "resolved", value: true }],
          explanation: null,
          error: null,
        },
      ],
    };
    expect(summarizeVerdicts(results, { experimentItems: [unlinked] }).cases[0]!.state).toBe(
      "pending",
    );
    expect(
      summarizeVerdicts(results, {
        experimentItems: [unlinked],
        subjects: [{ id: subjectId, caseId: unlinked.id }],
      }).cases[0],
    ).toMatchObject({ state: "passed", subjectId });
  });
});

describe("evaluators that do not apply", () => {
  const notApplicable = {
    state: "skipped" as const,
    metrics: [],
    explanation: "Not applicable: the case has no outcome criteria",
    evidence: {
      state: "not_applicable",
      entry: "hue.outcome_assertions.v3",
      requires: "outcome_criteria",
    },
  };

  test("only Hue's notApplicable flag marks a result not applicable", async () => {
    const { runId, pins, items, client, record } = run({ itemCount: 2 });
    record(items[0]!.id, pins[0]!, { ...notApplicable, notApplicable: true });
    // The same skipped result and evidence without the flag, as a submitted result would read.
    record(items[1]!.id, pins[0]!, notApplicable);
    const results = await waitForResults(client, { runId, scorerVersionIds: pins });
    const byItem = new Map(results.results.map((result) => [result.itemId, result]));
    expect(byItem.get(items[0]!.id)).toMatchObject({
      notApplicable: true,
      requires: "outcome_criteria",
    });
    expect(byItem.get(items[1]!.id)!.notApplicable).toBe(false);
    expect(byItem.get(items[1]!.id)).not.toHaveProperty("requires");
  });

  test("the flag never turns an errored or failing result into a pass", async () => {
    const { runId, pins, items, client, record } = run({ itemCount: 2, pins: 2 });
    const flagged = { notApplicable: true, evidence: notApplicable.evidence };
    for (const value of items) record(value.id, pins[0]!, {});
    record(items[0]!.id, pins[1]!, {
      ...flagged,
      state: "error",
      metrics: [],
      error: { type: "ScorerError" },
    });
    record(items[1]!.id, pins[1]!, {
      ...flagged,
      metrics: [{ name: "resolved", value: false, passed: false }],
    });
    const results = await waitForResults(client, { runId, scorerVersionIds: pins });
    expect(results.results.filter((result) => result.notApplicable)).toEqual([]);
    expect(results.results.some((result) => "requires" in result)).toBe(false);
    const cases = [item("errored", items[0]!.subjectId), item("failing", items[1]!.subjectId)];
    const summary = summarizeVerdicts(results, { experimentItems: cases, scorerVersionIds: pins });
    expect(summary.cases.map((row) => [row.state, row.notApplicable])).toEqual([
      ["error", []],
      ["failed", []],
    ]);
    // A hand-built result gets the same treatment from summarizeVerdicts itself.
    const forged = summarizeVerdicts(
      {
        ...results,
        results: results.results.map((result) => ({ ...result, notApplicable: true })),
      },
      { experimentItems: cases, scorerVersionIds: pins },
    );
    expect(forged.cases.map((row) => row.state)).toEqual(["error", "failed"]);
    expect(forged.totals.notApplicable).toBe(0);
  });

  test("a mixed set passes each case on its own evaluator; none applying is an error", () => {
    const [outcome, rubric] = [randomUUID(), randomUUID()];
    const traced = item("trace-built", randomUUID());
    const authored = item("hand-authored", randomUUID());
    const neither = item("neither", randomUUID());
    const incomplete = item("incomplete-world", randomUUID());
    const subject = (value: ExperimentItem) => value.execution!.subjectId!;
    const scored = (value: ExperimentItem, pin: string) => ({
      id: randomUUID(),
      itemId: randomUUID(),
      subjectId: subject(value),
      scorerVersionId: pin,
      state: "scored" as const,
      metrics: [{ name: pin === outcome ? "outcome" : "rubric", value: true }],
      explanation: null,
      error: null,
    });
    const skipped = (value: ExperimentItem, pin: string, flagged: boolean) => ({
      id: randomUUID(),
      itemId: randomUUID(),
      subjectId: subject(value),
      scorerVersionId: pin,
      state: "skipped" as const,
      metrics: [],
      explanation: flagged ? "Not applicable" : "Environment incomplete.",
      error: null,
      notApplicable: flagged,
      ...(flagged ? { requires: pin === outcome ? "outcome_criteria" : "conversion_rubric" } : {}),
    });
    const summary = summarizeVerdicts(
      {
        complete: true,
        items: [],
        results: [
          scored(traced, outcome),
          skipped(traced, rubric, true),
          skipped(authored, outcome, true),
          scored(authored, rubric),
          skipped(neither, outcome, true),
          skipped(neither, rubric, true),
          // A genuine skip for an incomplete environment is still a skip, not n/a.
          skipped(incomplete, outcome, false),
          skipped(incomplete, rubric, false),
        ],
      },
      {
        experimentItems: [traced, authored, neither, incomplete],
        scorerVersionIds: [outcome, rubric],
      },
    );
    expect(summary.cases.map((row) => [row.externalKey, row.state, row.notApplicable])).toEqual([
      ["trace-built", "passed", [rubric]],
      ["hand-authored", "passed", [outcome]],
      ["neither", "error", [outcome, rubric]],
      ["incomplete-world", "skipped", []],
    ]);
    expect(summary.cases[2]!.explanations).toEqual([
      "No pinned evaluator applies to this case (they need outcome_criteria or conversion_rubric); pin one that grades it",
    ]);
    expect(summary.cases[2]!.errors).toEqual([]);
    expect(summary.cases[3]!.explanations).toEqual([
      "Environment incomplete.",
      "Environment incomplete.",
    ]);
    expect(summary.totals).toEqual({
      cases: 4,
      passed: 2,
      failed: 0,
      error: 1,
      skipped: 1,
      pending: 0,
      notApplicable: 4,
    });
  });
});

describe("advisory evaluators", () => {
  test("only a pinned Hue judge's advisory evidence marks a result advisory", async () => {
    const { runId, pins, items, client, record } = run({ itemCount: 5 });
    const verdict = { name: "verdict", value: false };
    const advisory = { entry: "hue.world_judge.v1", advisory: true };
    record(items[0]!.id, pins[0]!, { metrics: [verdict], evidence: advisory });
    record(items[1]!.id, pins[0]!, { metrics: [verdict], evidence: { advisory: "true" } });
    record(items[2]!.id, pins[0]!, { metrics: [verdict], evidence: null });
    // An error, or a metric that says whether it passed, is never advisory.
    record(items[3]!.id, pins[0]!, {
      state: "error",
      metrics: [],
      error: { type: "ScorerError" },
      evidence: advisory,
    });
    record(items[4]!.id, pins[0]!, {
      metrics: [{ ...verdict, passed: false }],
      evidence: advisory,
    });
    const advisoryByItem = async (judgeScorerVersionIds?: string[]) => {
      const results = await waitForResults(client, {
        runId,
        scorerVersionIds: pins,
        ...(judgeScorerVersionIds ? { judgeScorerVersionIds } : {}),
      });
      const byItem = new Map(results.results.map((result) => [result.itemId, result.advisory]));
      return items.map((item) => byItem.get(item.id));
    };
    expect(await advisoryByItem(pins)).toEqual([true, false, false, false, false]);
    // The same evidence from a pin that is not a Hue judge is just evidence.
    expect(await advisoryByItem()).toEqual([false, false, false, false, false]);
  });

  test("an advisory result is listed but never decides a case", () => {
    const [outcome, judge] = [randomUUID(), randomUUID()];
    const passing = item("passing", randomUUID());
    const judgeErred = item("judge-erred", randomUUID());
    const failing = item("failing", randomUUID());
    const onlyJudged = item("only-judged", randomUUID());
    const result = (
      value: ExperimentItem,
      pin: string,
      state: "scored" | "error",
      passed: boolean,
      advisory: boolean,
    ) => ({
      id: randomUUID(),
      itemId: randomUUID(),
      subjectId: value.execution!.subjectId!,
      scorerVersionId: pin,
      state,
      metrics:
        state === "scored"
          ? [{ name: pin === judge ? "verdict" : "task_success", value: passed }]
          : [],
      explanation: passed ? null : `${pin === judge ? "judge" : "outcome"} said no`,
      error: state === "error" ? { type: "JudgeUnavailable" } : null,
      advisory,
    });
    const summary = summarizeVerdicts(
      {
        complete: true,
        items: [],
        results: [
          result(passing, outcome, "scored", true, false),
          result(passing, judge, "scored", false, true),
          result(judgeErred, outcome, "scored", true, false),
          result(judgeErred, judge, "error", false, true),
          result(failing, outcome, "scored", false, false),
          result(failing, judge, "scored", true, true),
          result(onlyJudged, judge, "scored", true, true),
        ],
      },
      {
        experimentItems: [passing, judgeErred, failing, onlyJudged],
        scorerVersionIds: [outcome, judge],
      },
    );
    // An errored result is never advisory: it keeps its details and the case is an error.
    expect(summary.cases.map((row) => [row.externalKey, row.state, row.advisory])).toEqual([
      ["passing", "passed", [judge]],
      ["judge-erred", "error", []],
      ["failing", "failed", [judge]],
      ["only-judged", "pending", [judge]],
    ]);
    // The advisory verdict stays listed; its explanation and error do not become the case's.
    expect(summary.cases[0]!.metrics).toContainEqual({
      name: "verdict",
      value: false,
      scorerVersionId: judge,
    });
    expect(summary.cases[0]!.explanations).toEqual([]);
    expect(summary.cases[1]!.errors).toEqual(["JudgeUnavailable"]);
    expect(summary.cases[2]!.explanations).toEqual(["outcome said no"]);
    // With every pinned result in and only advisory ones among them, nothing decides the case;
    // an advisory evaluator that skipped says why.
    const skipped = {
      ...result(onlyJudged, outcome, "scored", true, true),
      state: "skipped" as const,
      metrics: [],
      explanation: "The judge could not run: Gateway unavailable.",
    };
    const judgedOnly = summarizeVerdicts(
      {
        complete: true,
        items: [],
        results: [result(onlyJudged, judge, "scored", true, true), skipped],
      },
      { experimentItems: [onlyJudged], scorerVersionIds: [judge, outcome] },
    );
    expect(judgedOnly.cases[0]).toMatchObject({
      state: "error",
      explanations: [
        "Only advisory evaluators ran for this case, and they never decide it; pin one that grades it",
        "An advisory evaluator skipped the case: The judge could not run: Gateway unavailable.",
      ],
    });
  });
});

describe("compareVerdicts", () => {
  test("counts improvements, regressions and unchanged cases by key", () => {
    const summary = (states: Record<string, VerdictSummary["cases"][number]["state"]>) => ({
      cases: Object.entries(states).map(([externalKey, state]) => ({
        caseId: randomUUID(),
        externalKey,
        subjectId: null,
        state,
        passed: state === "passed",
        metrics: [],
        explanations: [],
        errors: [],
      })),
      totals: { cases: 0, passed: 0, failed: 0, error: 0, skipped: 0, pending: 0 },
    });
    const comparison = compareVerdicts(
      summary({ a: "passed", b: "failed", c: "passed", d: "error", added: "passed" }),
      summary({ a: "failed", b: "passed", c: "passed", d: "pending", removed: "passed" }),
    );
    expect(comparison).toMatchObject({ improvements: 1, regressions: 1, unchanged: 4 });
    expect(comparison.cases).toEqual([
      { externalKey: "a", before: "failed", after: "passed", change: "improved" },
      { externalKey: "b", before: "passed", after: "failed", change: "regressed" },
      { externalKey: "c", before: "passed", after: "passed", change: "unchanged" },
      { externalKey: "d", before: "pending", after: "error", change: "unchanged" },
      { externalKey: "added", before: "missing", after: "passed", change: "unchanged" },
      { externalKey: "removed", before: "passed", after: "missing", change: "unchanged" },
    ]);
  });
});

describe("collectExperimentVerdicts", () => {
  test("reads the pins, waits for results and links cases, falling back to subjects", async () => {
    const fixture = run({ itemCount: 2 });
    const experimentId = randomUUID();
    const [linked, unlinked] = fixture.items;
    const items = [item("linked", linked!.subjectId), item("unlinked", null)];
    fixture.record(linked!.id, fixture.pins[0]!, {});
    fixture.record(unlinked!.id, fixture.pins[0]!, {
      metrics: [{ name: "resolved", value: false }],
      explanation: "Missed.",
    });
    const subjectReads: string[] = [];
    const client = {
      ...fixture.client,
      getExperiment: async (id: string) => {
        expect(id).toBe(experimentId);
        return {
          id,
          evaluation: {
            id: fixture.runId,
            scorerVersions: fixture.pins.map((pin) => ({ id: pin })),
          },
        };
      },
      listExperimentItems: async () => ({ items, nextCursor: null }),
      getSubject: async (id: string) => {
        subjectReads.push(id);
        return { id, caseId: items[1]!.id };
      },
    } as unknown as EvaluationClient;
    const verdicts = await collectExperimentVerdicts(client, { experimentId, timeoutMillis: 0 });
    expect(verdicts).toMatchObject({
      experimentId,
      runId: fixture.runId,
      scorerVersionIds: fixture.pins,
      results: { complete: true },
    });
    expect(subjectReads).toEqual([unlinked!.subjectId]);
    expect(verdicts.summary.cases.map((row) => [row.externalKey, row.state])).toEqual([
      ["linked", "passed"],
      ["unlinked", "failed"],
    ]);
    expect(verdicts.summary.totals).toMatchObject({ cases: 2, passed: 1, failed: 1 });
  });
});

describe("immutable required outcome policy", () => {
  async function collected(options: {
    outcome:
      | "pass"
      | "fail"
      | "skipped"
      | "counts_only"
      | "pending"
      | "not_applicable"
      | "forged_n_a";
    judge?: "pass" | "fail" | "skipped" | "error";
    required?: boolean;
    unrelated?: boolean;
    advisory?: boolean;
  }) {
    const fixture = run({ itemCount: 1, pins: 2 });
    const [outcome, judge] = fixture.pins;
    const subjectId = fixture.items[0]!.subjectId;
    const experimentItem = item("new-execution", subjectId);
    const definitions: ScorerVersion[] = [
      {
        id: outcome!,
        contentDigest: "a".repeat(64),
        definition: options.unrelated
          ? { kind: "builtin", entry: "hue.exact_match.v1", config: {} }
          : ({
              kind: "world_outcome",
              entry: "hue.answer_outcome.v2",
            } as ScorerVersion["definition"]),
      },
      {
        id: judge!,
        contentDigest: "b".repeat(64),
        definition: (options.unrelated
          ? { kind: "manual", metrics: [{ name: "good", type: "boolean" }] }
          : {
              kind: "world_judge",
              entry: "hue.world_judge.v2",
              config: options.required === false ? {} : { required: true },
            }) as unknown as ScorerVersion["definition"],
      },
    ];
    if (options.outcome !== "pending") {
      const skipped = ["skipped", "not_applicable", "forged_n_a"].includes(options.outcome);
      fixture.record(fixture.items[0]!.id, outcome!, {
        state: skipped ? "skipped" : "scored",
        metrics: skipped
          ? []
          : options.outcome === "counts_only"
            ? [{ name: "judges_passed", value: 0 }]
            : [
                {
                  name: "task_success",
                  value: options.outcome !== "fail",
                  passed: options.outcome !== "fail",
                },
              ],
        explanation: skipped
          ? "Inconclusive: the required answer judge did not decide."
          : "The outcome was graded.",
        ...(options.outcome === "not_applicable" ? { notApplicable: true } : {}),
        evidence: options.outcome === "forged_n_a" ? { state: "not_applicable" } : null,
      });
    }
    const judgeState = options.judge ?? "pass";
    const reported = fixture.record(fixture.items[0]!.id, judge!, {
      state: judgeState === "error" ? "error" : judgeState === "skipped" ? "skipped" : "scored",
      metrics:
        judgeState === "error" || judgeState === "skipped"
          ? []
          : [{ name: "verdict", value: judgeState !== "fail" }],
      explanation: "The separate judge's recorded explanation.",
      // Required policy comes from the immutable definition, never this advisory claim.
      evidence: {
        advisory: options.advisory ?? true,
        calibration: null,
        receipts: { calls: 1, uncostedCalls: 1 },
      },
      error: judgeState === "error" ? { type: "JudgeUnavailable" } : null,
    });
    const evidenceBefore = JSON.stringify(reported.evidence);
    let experimentReads = 0;
    const client = {
      ...fixture.client,
      getExperiment: async () => {
        experimentReads++;
        return {
          id: "new-experiment",
          evaluation: { id: fixture.runId, scorerVersions: definitions },
        };
      },
      listExperimentItems: async () => ({ items: [experimentItem], nextCursor: null }),
      getSubject: async () => {
        throw new Error("The execution already has its immutable subject");
      },
    } as unknown as EvaluationClient;
    const verdicts = await collectExperimentVerdicts(client, {
      experimentId: randomUUID(),
      timeoutMillis: 0,
    });
    expect(experimentReads).toBe(1);
    expect(fixture.calls).toEqual({
      items: 1,
      results: 1,
      reads: options.outcome === "pending" ? 1 : 2,
    });
    expect(JSON.stringify(reported.evidence)).toBe(evidenceBefore);
    expect(reported.evidence).not.toHaveProperty("reportedMicroUsd");
    return { verdicts, experimentItem, definitions };
  }

  test.each([
    ["skipped", "skipped"],
    ["counts_only", "skipped"],
    ["pending", "pending"],
    ["forged_n_a", "skipped"],
  ] as const)(
    "a passing required inline judge waits for the canonical answer outcome (%s)",
    async (outcome, expected) => {
      const { verdicts } = await collected({ outcome });
      expect(verdicts.results.complete).toBe(outcome !== "pending");
      expect(verdicts.summary.cases[0]).toMatchObject({
        state: expected,
        passed: false,
        advisory: [],
      });
      expect(verdicts.summary.totals.passed).toBe(0);
      if (expected === "skipped")
        expect(verdicts.summary.cases[0]!.explanations.join(" ")).toMatch(/Inconclusive:/);
    },
  );

  test("a required version cannot be waived by advisory evidence, while a historical advisory version stays advisory", async () => {
    const required = await collected({ outcome: "pass", judge: "skipped" });
    expect(required.verdicts.summary.cases[0]).toMatchObject({
      state: "skipped",
      passed: false,
      advisory: [],
    });
    const unavailable = await collected({ outcome: "pass", judge: "skipped", advisory: false });
    expect(unavailable.verdicts.summary.cases[0]).toMatchObject({
      state: "skipped",
      passed: false,
      advisory: [],
    });
    const decided = await collected({ outcome: "pass", judge: "fail" });
    expect(decided.verdicts.summary.cases[0]).toMatchObject({
      state: "failed",
      passed: false,
      advisory: [],
    });
    const historical = await collected({ outcome: "pass", judge: "skipped", required: false });
    expect(historical.verdicts.summary.cases[0]).toMatchObject({
      state: "passed",
      passed: true,
      advisory: [historical.definitions[1]!.id],
    });
  });

  test("a genuine n/a exempts a required pin, while an undecided required error cannot override a real failure", async () => {
    const notApplicable = await collected({ outcome: "not_applicable" });
    expect(notApplicable.verdicts.summary.cases[0]).toMatchObject({
      state: "passed",
      passed: true,
      notApplicable: [notApplicable.definitions[0]!.id],
    });
    const failed = await collected({ outcome: "fail", judge: "error" });
    expect(failed.verdicts.summary.cases[0]).toMatchObject({
      state: "failed",
      passed: false,
      errors: ["JudgeUnavailable"],
    });
    const unavailable = await collected({ outcome: "pass", judge: "error" });
    expect(unavailable.verdicts.summary.cases[0]).toMatchObject({ state: "error", passed: false });
  });

  test("unrelated builtin and manual pins retain their existing skip and error rules", async () => {
    const skipped = await collected({ outcome: "skipped", unrelated: true });
    expect(skipped.verdicts.summary.cases[0]).toMatchObject({ state: "passed", passed: true });
    const errored = await collected({ outcome: "fail", judge: "error", unrelated: true });
    expect(errored.verdicts.summary.cases[0]).toMatchObject({ state: "error", passed: false });
  });
});
