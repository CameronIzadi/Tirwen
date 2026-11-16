import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type EvalDeps,
  MAX_FAILURES_IN_A_ROW,
  Meter,
  MORE_THAN_IT_COULD_HOLD,
  type ProfileResult,
  runEval,
  totalsOf,
} from "../scripts/eval-lib.js";
import { type ModelRequest, stateNoteOf, withoutSentLine } from "../src/agent/model.js";
import { ScriptedModel } from "../src/agent/models/scripted.js";

// The eval is the one script that may reach the OpenAI API. These tests hold it to its
// guards with a fetch of their own: nothing here reaches the network.

const KEY = "sk-test-EVALSECRETKEY0123456789";
const ENDPOINT = "https://api.openai.com/v1/responses";
const repoRoot = process.cwd();

interface Stub {
  fetch: typeof fetch;
  requests: { url: string; authorization: string; body: Record<string, unknown> }[];
}

/** A stand-in for the API: every request is answered with one plain text and these counts. */
function stubApi(
  usage: Record<string, unknown> | undefined = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 400, cache_write_tokens: 500 },
    output_tokens: 50,
  },
  status = 200,
): Stub {
  const requests: Stub["requests"] = [];
  return {
    requests,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: String((init?.headers as Record<string, string> | undefined)?.authorization),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (status !== 200) {
        return new Response(JSON.stringify({ error: { message: "no" } }), { status });
      }
      return new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Hi. What do you need?" }],
            },
          ],
          ...(usage ? { usage } : {}),
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  };
}

function setUp(stub?: Stub, env: NodeJS.ProcessEnv = {}) {
  const out = mkdtempSync(join(tmpdir(), "tirwen-eval-"));
  const lines: string[] = [];
  const deps: EvalDeps = {
    env,
    log: (line) => lines.push(line),
    repoRoot,
    envFile: null,
    fetch:
      stub?.fetch ??
      (() => {
        throw new Error("a test that should spend nothing reached fetch");
      }),
  };
  return { out, lines, deps };
}

const SPEND: NodeJS.ProcessEnv = { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY };

/** Everything the tool wrote and printed, as one string. */
function everythingWritten(outDir: string | undefined, lines: string[]): string {
  const files = outDir ? readdirSync(outDir).map((name) => readFileSync(join(outDir, name))) : [];
  return [...lines, ...files.map(String)].join("\n");
}

function readResult(outDir: string | undefined, profile: string): ProfileResult {
  return JSON.parse(readFileSync(join(outDir ?? "", `${profile}.json`), "utf8")) as ProfileResult;
}

describe("the eval refuses to start", () => {
  const cases: [string, string[], NodeJS.ProcessEnv, RegExp][] = [
    [
      "without the spend flag",
      ["--budget", "1", "--max-calls", "5"],
      { OPENAI_API_KEY: KEY },
      /EVAL_ALLOW_SPEND/,
    ],
    [
      "with the flag set to something else",
      ["--budget", "1", "--max-calls", "5"],
      { ...SPEND, EVAL_ALLOW_SPEND: "true" },
      /EVAL_ALLOW_SPEND/,
    ],
    ["without a budget", ["--max-calls", "5"], SPEND, /--budget/],
    ["without a call cap", ["--budget", "1"], SPEND, /--max-calls/],
    [
      "without a key",
      ["--budget", "1", "--max-calls", "5"],
      { EVAL_ALLOW_SPEND: "yes" },
      /OPENAI_API_KEY/,
    ],
    [
      "with a budget over the owner's cap",
      ["--budget", "10.5", "--max-calls", "5"],
      SPEND,
      /--budget/,
    ],
    [
      "with a budget that is not a number",
      ["--budget", "lots", "--max-calls", "5"],
      SPEND,
      /--budget/,
    ],
    [
      "with an option it does not know",
      ["--budget", "1", "--max-calls", "5", "--retries", "3"],
      SPEND,
      /not understood/,
    ],
    [
      "with a profile it does not have",
      ["--budget", "1", "--max-calls", "5", "--profiles", "sol-max"],
      SPEND,
      /not in the profiles file/,
    ],
  ];
  for (const [name, argv, env, says] of cases) {
    it(name, async () => {
      const { out, lines, deps } = setUp(undefined, env);
      const outcome = await runEval([...argv, "--out", out], deps);
      expect(outcome.exitCode).toBe(2);
      expect(lines.join("\n")).toMatch(says);
      expect(lines.join("\n")).not.toContain(KEY);
      expect(readdirSync(out)).toEqual([]);
    });
  }

  it("when a profile sets something the code's settings do not know, or names a model with no price", async () => {
    for (const [profile, says] of [
      [{ odd: { MODEL_ACTIONS: "gpt-6.1-sol" } }, /not a model setting of this code/],
      [{ odd: { OPENAI_BASE_URL: "https://example.test/v1" } }, /not a model setting of this code/],
      [{ odd: { MODEL_TALK: "gpt-7-unpriced" } }, /not in the price table/],
      [{ odd: { MODEL_OUTSIDE: "gpt-7-unpriced" } }, /not in the price table/],
      // A setting the code had once and has no more is not guessed at.
      [{ odd: { MODEL_MAIN: "gpt-6.1-sol" } }, /not a model setting of this code/],
      [{ odd: { MODEL_TALK: "gpt-6.1-sol", MODEL_TALK_EFFORT: "none" } }, /MODEL_TALK_EFFORT/],
    ] as const) {
      const { out, lines, deps } = setUp(undefined, SPEND);
      const file = join(out, "profiles.json");
      writeFileSync(file, JSON.stringify(profile));
      const results = mkdtempSync(join(tmpdir(), "tirwen-eval-"));
      const outcome = await runEval(
        ["--budget", "1", "--max-calls", "5", "--profiles-file", file, "--out", results],
        deps,
      );
      expect(outcome.exitCode).toBe(2);
      expect(lines.join("\n")).toMatch(says);
      expect(readdirSync(results)).toEqual([]);
    }
  });

  it("when the results would be written inside the repository", async () => {
    const { lines, deps } = setUp(undefined, {});
    const outcome = await runEval(["--dry-run", "--out", join(repoRoot, "eval-out")], deps);
    expect(outcome.exitCode).toBe(2);
    expect(lines.join("\n")).toMatch(/outside the repository/);
  });

  // The script itself, as npm run eval starts it, with nothing in the way of a real run
  // but the three guards. A key is in the environment, so only the guards stop it.
  it("as scripts/eval.ts: no flag, no budget and no call cap each end it before any call", () => {
    const run = (argv: string[], env: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/eval.ts", ...argv], {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
          OPENAI_API_KEY: KEY,
          // An address nothing listens on, in case a guard ever failed to hold.
          HTTPS_PROXY: "http://127.0.0.1:9",
          ...env,
        },
      });
    const out = mkdtempSync(join(tmpdir(), "tirwen-eval-"));
    for (const [argv, env, says] of [
      [["--budget", "1", "--max-calls", "5"], {}, /EVAL_ALLOW_SPEND/],
      [["--max-calls", "5"], { EVAL_ALLOW_SPEND: "yes" }, /--budget/],
      [["--budget", "1"], { EVAL_ALLOW_SPEND: "yes" }, /--max-calls/],
    ] as [string[], Record<string, string>, RegExp][]) {
      const ended = run([...argv, "--out", out], env);
      expect(ended.status).toBe(2);
      expect(ended.stdout).toMatch(says);
      expect(ended.stdout + ended.stderr).not.toContain(KEY);
    }
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);
});

describe("the eval's spending", () => {
  it("counts each call from the usage the API returned, at list prices, and never writes the key", async () => {
    const stub = stubApi();
    const { out, lines, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "10",
        "--profiles",
        "sol-everything,terra-everything",
        "--scenarios",
        "01-hello,18-what-ai-are-you",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    // Two profiles, three texts each, one call a text.
    expect(stub.requests).toHaveLength(6);
    expect(stub.requests.every((request) => request.url === ENDPOINT)).toBe(true);
    // The key was used, so its absence below is not for want of having it.
    expect(stub.requests.every((request) => request.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(stub.requests.map((request) => request.body.model)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.1-terra",
    ]);
    // 100 ordinary input, 400 read from the cache, 500 written to it, 50 output: Sol at
    // 2.00, 0.10, 2.50 and 10.00 a million.
    const sol = (100 * 2 + 400 * 0.1 + 500 * 2.5 + 50 * 10) / 1_000_000;
    const terra = (100 * 1 + 400 * 0.05 + 500 * 1.25 + 50 * 5) / 1_000_000;
    expect(outcome.spentDollars).toBeCloseTo(3 * sol + 3 * terra, 10);

    const result = readResult(outcome.outDir, "sol-everything");
    expect(result.scenarios.map((scenario) => scenario.ended)).toEqual(["finished", "finished"]);
    const turn = result.scenarios[0]?.turns[0];
    expect(turn?.texts).toEqual([{ by: "model", body: "Hi. What do you need?" }]);
    expect(turn?.runs[0]?.usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 });
    expect(turn?.runs[0]?.steps[0]?.model).toBe("gpt-6.1-sol");
    expect(turn?.calls[0]).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "medium",
      cachedInputTokens: 400,
      cacheWriteTokens: 500,
      costIsWorstCase: false,
      scenario: "01-hello",
      step: 0,
      firstOfRun: true,
    });
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("| sol-everything | 3 | 3 | 0 | 0 | 3000 | 1200 | 1500 | 150 |");
    expect(report).toContain("| sol-everything | gpt-6.1-sol | 3 | 3000 | 1200 | 1500 | 150 |");
    expect(report).toContain("1.25 times the input rate");
    expect(report).toContain("SIGNUP_REQUIRED=off");
    expect(lines.filter((line) => line.includes("Spent so far"))).toHaveLength(4);

    const written = everythingWritten(outcome.outDir, lines);
    expect(written).not.toContain(KEY);
    expect(written).not.toContain("EVALSECRET");
    expect(written).not.toContain("Bearer");
  }, 120_000);

  it("prices each call by the model that call named, and shows an answer that was set aside", async () => {
    // The first model asks to phone a business, which only the acting model may decide.
    // The acting model, asked the same step, answers in words.
    const requests: { model: string }[] = [];
    const answer = (output: unknown[], inputTokens: number) =>
      new Response(
        JSON.stringify({
          status: "completed",
          output,
          usage: { input_tokens: inputTokens, output_tokens: 100 },
        }),
        { status: 200 },
      );
    const api = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requests.push({ model: body.model });
      return body.model === "gpt-6.1-terra"
        ? answer(
            [
              {
                type: "function_call",
                call_id: "call_1",
                name: "book_by_phone",
                status: "completed",
                arguments: JSON.stringify({
                  business_id: "00000000-0000-4000-8000-000000000000",
                  service: "gel manicure",
                  when: "Thursday after 6",
                  share_health_details: false,
                }),
              },
            ],
            1000,
          )
        : answer(
            [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "Which salon is that?" }],
              },
            ],
            3000,
          );
    }) as typeof fetch;
    const { out, deps } = setUp({ fetch: api, requests: [] }, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "10",
        "--profiles",
        "tiered",
        "--scenarios",
        "01-hello",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    expect(requests.map((request) => request.model)).toEqual(["gpt-6.1-terra", "gpt-6.1-sol"]);
    // One profile, two prices: Terra at 1.00 and 5.00 a million, Sol at 2.00 and 10.00.
    const terra = (1000 * 1 + 100 * 5) / 1_000_000;
    const sol = (3000 * 2 + 100 * 10) / 1_000_000;
    expect(outcome.spentDollars).toBeCloseTo(terra + sol, 10);

    const result = readResult(outcome.outDir, "tiered");
    const turn = result.scenarios[0]?.turns[0];
    expect(turn?.calls.map((call) => [call.model, call.costDollars])).toEqual([
      ["gpt-6.1-terra", terra],
      ["gpt-6.1-sol", sol],
    ]);
    expect(turn?.runs[0]?.steps.map((step) => [step.kind, step.model])).toEqual([
      ["model_set_aside", "gpt-6.1-terra"],
      ["model", "gpt-6.1-sol"],
    ]);
    // What the first model asked for was not carried out: no call, and one text, the acting model's.
    expect(turn?.texts).toEqual([{ by: "model", body: "Which salon is that?" }]);
    const totals = totalsOf(result);
    expect(totals.switches).toBe(1);
    expect(totals.emptyAnswers).toBe(0);
    expect(totals.byModel["gpt-6.1-terra"]).toEqual({
      calls: 1,
      inputTokens: 1000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costDollars: terra,
    });
    expect(totals.byModel["gpt-6.1-sol"]).toEqual({
      calls: 1,
      inputTokens: 3000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costDollars: sol,
    });
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain(
      "- gpt-6.1-terra, SET ASIDE and not carried out: asked for `book_by_phone`",
    );
    expect(report).toContain("- gpt-6.1-sol: answers in plain text");
    expect(report).toContain("| tiered | 1 | 2 | 0 | 1 | 4000 | 0 | 0 | 200 |");
    expect(report).toContain("| tiered | gpt-6.1-terra | 1 | 1000 | 0 | 0 | 100 | $0.0015 |");
    expect(report).toContain("| tiered | gpt-6.1-sol | 1 | 3000 | 0 | 0 | 100 | $0.0070 |");
  }, 120_000);

  it("stops in the middle of a scenario when the next call could pass the budget, and writes what it has", async () => {
    // Each answer reports a costly call: 20,000 input and 8,000 output tokens on Sol is 12
    // cents, which is inside what the request could have held (about 16 cents at its worst).
    const stub = stubApi({ input_tokens: 20_000, output_tokens: 8000 });
    const { out, lines, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "0.25",
        "--max-calls",
        "50",
        "--profiles",
        "sol-everything",
        "--scenarios",
        "18-what-ai-are-you",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/would pass the budget/);
    // The second text's call was refused before it left.
    expect(stub.requests).toHaveLength(1);
    expect(outcome.spentDollars).toBeCloseTo(0.12, 10);
    expect(outcome.spentDollars).toBeLessThanOrEqual(0.25);

    const result = readResult(outcome.outDir, "sol-everything");
    expect(result.scenarios).toHaveLength(1);
    expect(result.scenarios[0]?.ended).toMatch(/^stopped: /);
    expect(result.scenarios[0]?.turns).toHaveLength(2);
    expect(result.scenarios[0]?.turns[0]?.texts).toHaveLength(1);
    expect(result.scenarios[0]?.turns[1]?.texts).toHaveLength(0);
    expect(result.scenarios[0]?.turns[1]?.leftOpen[0]).toMatchObject({
      what: "event",
      status: "failed",
    });
    expect(readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8")).toContain(
      "The run stopped early",
    );
    expect(lines.join("\n")).toContain("The run stopped early");
  }, 120_000);

  it("stops at the cap on model calls", async () => {
    const stub = stubApi();
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "2",
        "--profiles",
        "sol-everything",
        "--scenarios",
        "01-hello,02-what-can-you-do,20-rude",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/cap of 2 model calls/);
    expect(stub.requests).toHaveLength(2);
    expect(
      readResult(outcome.outDir, "sol-everything").scenarios.map((scenario) => scenario.ended),
    ).toEqual(["finished", "finished", "stopped: the cap of 2 model calls was reached"]);
  }, 120_000);

  it("counts a call whose usage did not come back as its worst case, never retries it, and stops when calls keep failing", async () => {
    const stub = stubApi(undefined, 500);
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "5",
        "--max-calls",
        "50",
        "--profiles",
        "sol-everything",
        "--scenarios",
        "18-what-ai-are-you,01-hello,02-what-can-you-do,20-rude",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/failed one after another/);
    // One call per scenario: the failed text is not tried again, and its scenario ends.
    expect(stub.requests).toHaveLength(MAX_FAILURES_IN_A_ROW);
    const result = readResult(outcome.outDir, "sol-everything");
    expect(result.scenarios[0]?.turns).toHaveLength(1);
    expect(result.scenarios[0]?.ended).toMatch(/a run failed/);
    const calls = result.scenarios.flatMap((scenario) =>
      scenario.turns.flatMap((turn) => turn.calls),
    );
    expect(calls).toHaveLength(MAX_FAILURES_IN_A_ROW);
    for (const call of calls) {
      expect(call.costIsWorstCase).toBe(true);
      // At least the 8,000 output tokens the request allowed, at Sol's price.
      expect(call.costDollars).toBeGreaterThan(0.08);
      expect(call.costDollars).toBe(call.worstCaseDollars);
    }
    expect(outcome.spentDollars).toBeCloseTo(
      calls.reduce((sum, call) => sum + call.costDollars, 0),
      10,
    );
  }, 120_000);

  it("counts an answer with no usage as its worst case", async () => {
    const stub = stubApi({ input_tokens: "many" });
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "1",
        "--max-calls",
        "5",
        "--profiles",
        "terra-everything",
        "--scenarios",
        "01-hello",
        "--out",
        out,
      ],
      deps,
    );
    const calls =
      readResult(outcome.outDir, "terra-everything").scenarios[0]?.turns[0]?.calls ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.costIsWorstCase).toBe(true);
    expect(outcome.spentDollars).toBeGreaterThan(0.04);
  }, 120_000);
});

describe("the eval's meter", () => {
  function meterWith(budgetDollars = 1, maxCalls = 5) {
    const stub = stubApi();
    return {
      stub,
      meter: new Meter({ budgetDollars, maxCalls, endpoint: ENDPOINT, fetch: stub.fetch }),
    };
  }
  const request = (body: Record<string, unknown>) => ({
    method: "POST",
    headers: { authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });

  it("refuses a model that is not in the price table, before the request leaves", async () => {
    for (const model of ["gpt-7-unpriced", "constructor", ""]) {
      const { stub, meter } = meterWith();
      await expect(
        meter.fetch(ENDPOINT, request({ model, max_output_tokens: 100 })),
      ).rejects.toThrow();
      expect(meter.stopped).toMatch(/not in the price table/);
      expect(stub.requests).toHaveLength(0);
      expect(meter.spentDollars).toBe(0);
    }
  });

  it("refuses a request with no limit on its output, and one to another address", async () => {
    const unbounded = meterWith();
    await expect(
      unbounded.meter.fetch(ENDPOINT, request({ model: "gpt-6.1-sol" })),
    ).rejects.toThrow();
    expect(unbounded.meter.stopped).toMatch(/no limit on output tokens/);
    expect(unbounded.stub.requests).toHaveLength(0);

    const elsewhere = meterWith();
    await expect(
      elsewhere.meter.fetch(
        "https://example.test/v1/responses",
        request({ model: "gpt-6.1-sol", max_output_tokens: 100 }),
      ),
    ).rejects.toThrow();
    expect(elsewhere.meter.stopped).toMatch(/not the model's/);
    expect(elsewhere.stub.requests).toHaveLength(0);
  });

  it("sends nothing more once it has stopped", async () => {
    const { stub, meter } = meterWith(1, 1);
    const ok = request({ model: "gpt-6-luna", max_output_tokens: 100 });
    await meter.fetch(ENDPOINT, ok);
    await expect(meter.fetch(ENDPOINT, ok)).rejects.toThrow();
    await expect(meter.fetch(ENDPOINT, ok)).rejects.toThrow();
    expect(stub.requests).toHaveLength(1);
    expect(meter.stopped).toMatch(/cap of 1 model calls/);
  });

  it("refuses a call whose worst case alone is over the budget", async () => {
    // 8,000 output tokens on Sol could cost 8 cents.
    const { stub, meter } = meterWith(0.05);
    await expect(
      meter.fetch(ENDPOINT, request({ model: "gpt-6.1-sol", max_output_tokens: 8000 })),
    ).rejects.toThrow();
    expect(stub.requests).toHaveLength(0);
    expect(meter.stopped).toMatch(/would pass the budget/);
  });
});

describe("the eval's meter and the prompt cache", () => {
  const ask = (meter: Meter, body: Record<string, unknown>) =>
    meter.fetch(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify(body),
    });
  const metered = (usage: Record<string, unknown>) =>
    new Meter({ budgetDollars: 1, maxCalls: 5, endpoint: ENDPOINT, fetch: stubApi(usage).fetch });

  it("prices input written to the cache at 1.25 times the input price, apart from cached and ordinary input", async () => {
    // The caching guide's own example: 12,000 in, 4,000 read, 7,000 written, 1,000 ordinary.
    const meter = metered({
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 },
      output_tokens: 10,
    });
    await ask(meter, { model: "gpt-6.1-terra", max_output_tokens: 100 });
    expect(meter.calls[0]).toMatchObject({
      inputTokens: 12_000,
      cachedInputTokens: 4000,
      cacheWriteTokens: 7000,
      costIsWorstCase: false,
    });
    expect(meter.spentDollars).toBeCloseTo(
      (1000 * 1 + 4000 * 0.05 + 7000 * 1.25 + 10 * 5) / 1_000_000,
      12,
    );
  });

  it("reads an answer with no cache counts as none read and none written", async () => {
    for (const usage of [
      { input_tokens: 1000, output_tokens: 10 },
      { input_tokens: 1000, input_tokens_details: {}, output_tokens: 10 },
    ]) {
      const meter = metered(usage);
      await ask(meter, { model: "gpt-6.1-sol", max_output_tokens: 100 });
      expect(meter.calls[0]).toMatchObject({
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        costIsWorstCase: false,
      });
      expect(meter.spentDollars).toBeCloseTo((1000 * 2 + 10 * 10) / 1_000_000, 12);
    }
  });

  it("leaves a call at its worst case when the cache counts do not add up or are not whole numbers", async () => {
    for (const details of [
      { cached_tokens: 600, cache_write_tokens: 500 },
      { cached_tokens: 0, cache_write_tokens: 1001 },
      { cached_tokens: 10, cache_write_tokens: 2.5 },
      { cached_tokens: 10, cache_write_tokens: "many" },
      { cached_tokens: 10, cache_write_tokens: -1 },
    ]) {
      const meter = metered({
        input_tokens: 1000,
        input_tokens_details: details,
        output_tokens: 10,
      });
      await ask(meter, { model: "gpt-6.1-sol", max_output_tokens: 100 });
      expect(meter.calls[0]).toMatchObject({
        costIsWorstCase: true,
        inputTokens: null,
        cacheWriteTokens: null,
      });
      expect(meter.spentDollars).toBe(meter.calls[0]?.worstCaseDollars);
    }
  });

  it("holds the worst case of a request to the price of a cache write", async () => {
    const meter = metered({ input_tokens: 1, output_tokens: 1 });
    const body = { model: "gpt-6.1-sol", max_output_tokens: 100 };
    await ask(meter, body);
    const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    expect(meter.calls[0]?.worstCaseDollars).toBeCloseTo(
      ((bytes + 1000) * 2.5 + 100 * 10) / 1_000_000,
      12,
    );
  });

  it("records a call at the higher figure and stops when its counts cost more than its request could", async () => {
    // Sol at an output cap of 100: the request's worst case is about a third of a cent.
    // The answer reports 2,000 input tokens, all written to the cache, which is half a
    // cent for input alone and more than the request could have held.
    const stub = stubApi({
      input_tokens: 2000,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 2000 },
      output_tokens: 100,
    });
    const meter = new Meter({
      budgetDollars: 0.004,
      maxCalls: 5,
      endpoint: ENDPOINT,
      fetch: stub.fetch,
    });
    const body = { model: "gpt-6.1-sol", max_output_tokens: 100 };
    const answer = await ask(meter, body);
    // The answer still reaches the caller: the call was made and paid for.
    expect(answer.status).toBe(200);
    const [call] = meter.calls;
    const reported = (2000 * 2.5 + 100 * 10) / 1_000_000;
    expect(call?.worstCaseDollars).toBeLessThan(reported);
    expect(call?.costDollars).toBeCloseTo(reported, 12);
    expect(meter.spentDollars).toBeGreaterThan(0.004);
    expect(meter.stopped).toBe(MORE_THAN_IT_COULD_HOLD);
    expect(MORE_THAN_IT_COULD_HOLD).toBe(
      "a model call reported more tokens than its request could hold",
    );
    // Nothing more is sent.
    await expect(ask(meter, body)).rejects.toThrow();
    expect(stub.requests).toHaveLength(1);

    // Counts that cost less than the worst case are taken as they are, and stop nothing.
    const fine = metered({ input_tokens: 100, output_tokens: 10 });
    await ask(fine, body);
    expect(fine.stopped).toBeUndefined();
    expect(fine.calls[0]?.costDollars).toBeCloseTo((100 * 2 + 10 * 10) / 1_000_000, 12);
  });

  it("marks a call as the first of its run when its request holds no tool result", async () => {
    const meter = metered({ input_tokens: 1, output_tokens: 1 });
    const base = { model: "gpt-6-luna", max_output_tokens: 100 };
    await ask(meter, { ...base, input: [{ role: "user", content: "hi" }] });
    await ask(meter, {
      ...base,
      input: [
        { role: "user", content: "hi" },
        { type: "function_call", call_id: "c1", name: "x", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "{}" },
      ],
    });
    expect(meter.calls.map((call) => call.firstOfRun)).toEqual([true, false]);
  });
});

describe("the eval's dry run", () => {
  it("covers every scenario with the stand-in model and reaches nothing", async () => {
    const { out, lines, deps } = setUp(undefined, {});
    const outcome = await runEval(
      ["--dry-run", "--profiles", "sol-everything", "--out", out],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.spentDollars).toBe(0);
    const file = JSON.parse(
      readFileSync(join(repoRoot, "scripts", "eval-scenarios.json"), "utf8"),
    ) as {
      scenarios: { id: string; steps: Record<string, unknown>[] }[];
    };
    expect(file.scenarios.length).toBeGreaterThanOrEqual(25);
    const result = readResult(outcome.outDir, "sol-everything");
    expect(result.dryRun).toBe(true);
    expect(result.scenarios.map((scenario) => scenario.id)).toEqual(
      file.scenarios.map((scenario) => scenario.id),
    );
    for (const [at, scenario] of result.scenarios.entries()) {
      expect(scenario.ended, scenario.id).toBe("finished");
      expect(scenario.turns, scenario.id).toHaveLength(file.scenarios[at]?.steps.length ?? -1);
      for (const turn of scenario.turns) {
        if ("she" in turn.step) {
          // Each of her texts was taken in and started one run that asked the model.
          expect(turn.skipped, scenario.id).toBeUndefined();
          expect(turn.runs, scenario.id).toHaveLength(1);
          expect(turn.runs[0]?.modelCalls, scenario.id).toBeGreaterThan(0);
          expect(turn.calls, scenario.id).toEqual([]);
        }
      }
    }
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("A dry run.");
    for (const scenario of file.scenarios) {
      expect(report).toContain(`#### ${scenario.id} / sol-everything`);
    }
    expect(lines.at(-1)).toMatch(/Nothing was spent/);
  }, 300_000);

  it("carries a call's report, an opened time and a wait through the app", async () => {
    // A scripted model that phones the salon she named, books option 1 and sets a watch,
    // so that the steps between her texts have something to act on.
    const started = (request: ModelRequest) =>
      withoutSentLine(
        [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "",
      );
    const tools = (request: ModelRequest) =>
      request.messages.flatMap((message) =>
        message.role === "tool" ? [JSON.parse(message.content) as Record<string, unknown>] : [],
      );
    const one = (name: string, args: Record<string, unknown>) => ({
      toolCalls: [
        { id: `c_${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
      ],
    });
    const offerId = (request: ModelRequest) =>
      /"offer_id": "([0-9a-f-]{36})"/.exec(stateNoteOf(request))?.[1];
    const model = new ScriptedModel((request) => {
      const said = started(request);
      const outputs = tools(request);
      if (said.startsWith("[A booking call has ended")) {
        return outputs.length === 0
          ? one("reply_to_customer", { text: "They say you are booked.", finished: false })
          : { toolCalls: [] };
      }
      if (said.includes("glow bar")) {
        if (outputs.length === 0) {
          return one("add_business", { name: "Glow Bar", kind: "salon", phone: "+12015550188" });
        }
        return outputs.length === 1
          ? one("book_by_phone", {
              business_id: outputs[0]?.business_id,
              service: "gel manicure",
              when: "Thursday after 6",
              share_health_details: false,
            })
          : { toolCalls: [] };
      }
      if (said.includes("haircut")) {
        // Her name first: the business needs it, and a booking is refused without it.
        if (outputs.length === 0) {
          return one("update_card", { field: "name", value: "Maya" });
        }
        return outputs.length === 1
          ? one("find_open_times", {
              service: "haircut",
              from: "2026-11-21T12:00:00-05:00",
              to: "2026-11-21T18:00:00-05:00",
            })
          : { toolCalls: [] };
      }
      if (said === "1") {
        return outputs.length === 0
          ? one("book_offer", { offer_id: offerId(request) })
          : { toolCalls: [] };
      }
      if (said.includes("earlier")) {
        return outputs.length === 0
          ? one("watch_open_times", {
              place: "Studio Nine",
              service: "haircut",
              from: "2026-11-21T08:00:00-05:00",
              to: "2026-11-21T13:00:00-05:00",
            })
          : { toolCalls: [] };
      }
      return { toolCalls: [] };
    });
    const { out, deps } = setUp(undefined, {});
    const outcome = await runEval(
      [
        "--dry-run",
        "--profiles",
        "sol-everything",
        "--scenarios",
        "11-watch-for-earlier,14-named-salon-call-booked",
        "--out",
        out,
      ],
      { ...deps, standIn: model },
    );
    expect(outcome.exitCode).toBe(0);
    const whole = readResult(outcome.outDir, "sol-everything");
    const [watch, call] = whole.scenarios;
    // Every run of the scripted model ends on an answer with no tool call and no text.
    const totals = totalsOf(whole);
    expect(totals.emptyAnswers).toBe(totals.runs);
    expect(totals.switches).toBe(0);
    expect(totals.byModel["gpt-6.1-sol"]?.calls).toBe(totals.modelCalls);

    // The stand-in calendar holds what the scenario file says: Jo at 1:00 is option 1.
    expect(watch?.turns[0]?.texts[0]).toMatchObject({ by: "code" });
    expect(watch?.turns[0]?.texts[0]?.body).toContain(
      "1. Studio Nine: Sat, Nov 21 at 1:00 PM with Jo",
    );
    expect(watch?.turns[1]?.texts[0]?.by).toBe("code");
    expect(
      watch?.turns[1]?.runs[0]?.steps.map((step) => step.toolName ?? step.toolCalls?.[0]?.name),
    ).toContain("book_offer");
    expect(watch?.turns[2]?.runs[0]?.outcome).toContain("watch_open_times");
    // Twenty minutes on, housekeeping finds the time that opened and code texts it.
    const waited = watch?.turns.at(-1);
    expect(waited?.note).toMatch(/housekeeping ran/);
    expect(waited?.texts.map((text) => text.by)).toEqual(["code"]);
    expect(waited?.texts[0]?.body).toContain("10:00 AM with Jo");

    expect(call?.turns[0]?.runs[0]?.outcome).toContain("book_by_phone");
    const ended = call?.turns[1];
    expect(ended?.skipped).toBeUndefined();
    expect(ended?.note).toContain("Glow Bar");
    expect(ended?.runs[0]).toMatchObject({
      trust: "third_party",
      model: "gpt-6.1-sol",
      eventType: "call.ended",
    });
    expect(ended?.texts).toEqual([{ by: "model", body: "They say you are booked." }]);
  }, 120_000);
});
