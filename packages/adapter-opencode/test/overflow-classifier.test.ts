import { describe, test, expect } from "bun:test";
import { classifyPreviousOverflow, type AssistantOutcomeRow } from "../src/overflow-classifier";
import { runCompartmentTransform } from "../../core/src/context-compressor";
import { buildDeps, makeMsg, BASE_TIME } from "../../core/test/fixtures";

// Fixtures mirror REAL rows read (read-only) from opencode.db on 2026-12-02. Each cites the
// session it was lifted from so the regression stays anchored to production error shapes.
function row(partial: Partial<AssistantOutcomeRow>): AssistantOutcomeRow {
  return {
    id: "msg_x",
    ename: null,
    hasError: false,
    finish: null,
    completed: null,
    errorMessage: null,
    errorDataMessage: null,
    responseBody: null,
    ...partial,
  };
}

describe("classifyPreviousOverflow — three-state contract", () => {
  test("explicit ContextOverflowError with token figures → overflowed:true + figures", () => {
    const r = row({
      id: "t1",
      ename: "ContextOverflowError",
      hasError: true,
      responseBody:
        '{"error":{"code":"UPSTREAM_LLM_ERROR","message":"{\\"message\\":\\"prompt is too long: 6409026 tokens > 1000000 maximum\\"}\\n","type":"upstream_error"},"type":"error"}',
    });
    expect(classifyPreviousOverflow(r)).toEqual({
      overflowed: true,
      tokensUsed: 6409026,
      tokensLimit: 1000000,
      observedOnTurnId: "t1",
    });
  });

  // ses_166d0e7b9ffeBpCjAtqVkPPkP4 — the huge session's ACTUAL last assistant message.
  // Pre-fix this fell through to { overflowed:false } (false reset) because ename !== "ContextOverflowError".
  test("APIError 'Input is too long.' (hai proxy) → overflowed:true, no figures", () => {
    const r = row({
      id: "msg_233ea64b4001eOKATQ0xGbw7ND",
      ename: "APIError",
      hasError: true,
      errorDataMessage: '{"message":"Input is too long."}',
      responseBody:
        '{"error":{"code":"UPSTREAM_LLM_ERROR","message":"{\\"message\\":\\"Input is too long.\\"}\\n","type":"upstream_error"},"type":"error"}',
    });
    const out = classifyPreviousOverflow(r);
    expect(out).toEqual({
      overflowed: true,
      tokensUsed: undefined,
      tokensLimit: undefined,
      observedOnTurnId: "msg_233ea64b4001eOKATQ0xGbw7ND",
    });
  });

  test("regression: huge-session overflow row is NOT classified as success", () => {
    const r = row({ id: "t", ename: "APIError", hasError: true, errorDataMessage: '{"message":"Input is too long."}' });
    const out = classifyPreviousOverflow(r);
    expect(out?.overflowed).toBe(true);
    expect(out).not.toEqual({ overflowed: false });
  });

  test("APIError 'prompt is too long: N tokens > M' without ContextOverflowError name → overflowed:true + figures", () => {
    const r = row({
      id: "t2",
      ename: "APIError",
      hasError: true,
      errorDataMessage: "prompt is too long: 250,123 tokens > 200000 maximum",
    });
    expect(classifyPreviousOverflow(r)).toEqual({
      overflowed: true,
      tokensUsed: 250123,
      tokensLimit: 200000,
      observedOnTurnId: "t2",
    });
  });

  test("OpenAI-style context_length_exceeded → overflowed:true", () => {
    const r = row({
      id: "t3",
      ename: "APIError",
      hasError: true,
      errorDataMessage: "This model's maximum context length is 128000 tokens. However, your messages resulted in context_length_exceeded",
    });
    expect(classifyPreviousOverflow(r)?.overflowed).toBe(true);
  });

  describe("unrelated errors → undefined (never a false reset)", () => {
    const cases: Array<[string, Partial<AssistantOutcomeRow>]> = [
      ["encrypted-content verification (Dec-2)", {
        ename: "APIError", hasError: true,
        errorDataMessage: "The encrypted content gAAA...Zww= could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
        responseBody: '{"error":{"code":"invalid_encrypted_content","message":"The encrypted content gAAA...Zww= could not be verified."}}',
      }],
      ["network / Bad Gateway", {
        ename: "APIError", hasError: true,
        errorDataMessage: "Bad Gateway: Network error: you are offline or connection may have changed or been interrupted",
        responseBody: "Network error: you are offline or connection may have changed or been interrupted",
      }],
      ["monthly spending cap", {
        ename: "APIError", hasError: true,
        errorDataMessage: "Monthly spending limit reached (€1000.09 of €1000.00). Requests are paused until the limit resets at the start of the UTC month.",
      }],
      ["invalid model", {
        ename: "APIError", hasError: true,
        errorDataMessage: "Invalid model specified. The model gpt-5.4-mini is either not supported or misspelled.",
      }],
      ["MessageAbortedError", { ename: "MessageAbortedError", hasError: true }],
      ["UnknownError", { ename: "UnknownError", hasError: true }],
      ["error object without a name", { ename: null, hasError: true, errorMessage: "something broke" }],
    ];
    for (const [name, partial] of cases) {
      test(name, () => {
        expect(classifyPreviousOverflow(row({ id: "e", ...partial }))).toBeUndefined();
      });
    }
  });

  test("in-flight (no error, no finish, no completed) → undefined", () => {
    expect(classifyPreviousOverflow(row({ id: "i", finish: null, completed: null }))).toBeUndefined();
  });

  test("no error but finished without completion timestamp → undefined", () => {
    expect(classifyPreviousOverflow(row({ id: "i", finish: "tool-calls", completed: null }))).toBeUndefined();
  });

  test("authoritative success (no error, finish + completed) → overflowed:false (the only reset)", () => {
    expect(classifyPreviousOverflow(row({ id: "ok", finish: "tool-calls", completed: 1796168488847 }))).toEqual({ overflowed: false });
    expect(classifyPreviousOverflow(row({ id: "ok2", finish: "stop", completed: 1796168488847 }))).toEqual({ overflowed: false });
  });

  test("null / undefined row → undefined", () => {
    expect(classifyPreviousOverflow(undefined)).toBeUndefined();
    expect(classifyPreviousOverflow(null)).toBeUndefined();
  });

  test("bare '413' in an unrelated body does NOT false-positive as overflow", () => {
    const r = row({ id: "b", ename: "APIError", hasError: true, errorDataMessage: "request id 413 failed: upstream returned HTTP 500" });
    expect(classifyPreviousOverflow(r)).toBeUndefined();
  });

  test("large malformed upstream bodies cannot stall token extraction", () => {
    const started = performance.now();
    const result = classifyPreviousOverflow(row({
      ename: "APIError", hasError: true,
      errorDataMessage: "Input is too long.",
      responseBody: "1,".repeat(1000000),
    }));
    expect(result?.overflowed).toBe(true);
    if (result?.overflowed) expect(result.tokensUsed).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a context limit mentioned alone is not reported as used tokens", () => {
    const result = classifyPreviousOverflow(row({
      ename: "APIError", hasError: true,
      errorDataMessage: "maximum context length is 128000 tokens",
    }));
    expect(result?.overflowed).toBe(true);
    if (result?.overflowed) {
      expect(result.tokensUsed).toBeUndefined();
      expect(result.tokensLimit).toBeUndefined();
    }
  });

  test("proxy overflow reaches the real compressor and shrinks its tail without losing the newest input", async () => {
    const outcome = classifyPreviousOverflow(row({
      id: "failed-turn", ename: "APIError", hasError: true,
      errorDataMessage: '{"message":"Input is too long."}',
    }));
    const messages = Array.from({ length: 600 }, (_, i) => makeMsg(
      i % 2 === 0 ? "assistant" : "user", `m${i}`,
      `message ${i}: ${"different meaningful historical content ".repeat(30)}`,
      "test-session", BASE_TIME + i * 1000,
    ));
    const baseline = buildDeps({ previousOverflow: { overflowed: false } });
    const fixed = buildDeps({ previousOverflow: outcome });
    baseline.deps.pluginConfig.contextWindowTokens = 20000;
    fixed.deps.pluginConfig.contextWindowTokens = 20000;
    const oldOutput = { messages: structuredClone(messages) };
    const newOutput = { messages: structuredClone(messages) };
    await runCompartmentTransform({}, oldOutput, baseline.deps);
    await runCompartmentTransform({}, newOutput, fixed.deps);
    expect(newOutput.messages.length).toBeLessThan(oldOutput.messages.length);
    expect(newOutput.messages.at(-1)?.info.id).toBe("m599");
    expect(newOutput.messages.at(-1)?.parts[0].text).toContain("message 599:");
  });
});
