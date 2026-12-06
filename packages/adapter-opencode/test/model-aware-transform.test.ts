import { describe, expect, test } from "bun:test";
import { createModelAwareTransform, currentUserModelKey } from "../src/model-aware-transform";
import { runCompartmentTransform } from "../../core/src/context-compressor";
import { BASE_TIME, buildDeps, makeMsg, type Msg } from "../../core/test/fixtures";

function switchingMessages(previousModel: string, currentModel: string): Msg[] {
  const previous = makeMsg("assistant", "old-assistant", "Historical answer", "test-session", BASE_TIME);
  previous.info.providerID = previousModel.startsWith("claude") ? "anthropic" : "openai";
  previous.info.modelID = previousModel;
  const current = makeMsg("user", "current-user", "Current request", "test-session", BASE_TIME + 1000);
  current.info.model = {
    providerID: currentModel.startsWith("claude") ? "anthropic" : "openai",
    modelID: currentModel,
  };
  return [previous, current];
}

function diagnostic(events: Array<{file: string; text: string}>, name: string) {
  const event = events.find(e => e.file.endsWith(name));
  if (!event) throw new Error(`Missing diagnostic: ${name}`);
  return JSON.parse(event.text) as {contextLimit: number; tailBudgetTokens: number; tailEstTokens: number; realUsagePct: number};
}

describe("current request model selection", () => {
  test("skips synthetic user/tool messages without a model", () => {
    const messages = switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8");
    messages.push(makeMsg("user", "synthetic", "Please continue."));
    expect(currentUserModelKey(messages)).toBe("anthropic/claude-opus-4-8");
    expect(currentUserModelKey([null, {}, {info:{role:"user",model:{providerID:42,modelID:"x"}}}])).toBeUndefined();
  });

  test("first GPT-to-Claude turn uses the Claude budget and preserves historical metadata", async () => {
    const messages = switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8");
    const {deps, diagCalls} = buildDeps();
    const selected: string[] = [];
    const setTokenizer = deps.setActiveTokenizerModel;
    deps.setActiveTokenizerModel = (key: string) => { selected.push(key); setTokenizer(key); };
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages});
    const result = diagnostic(diagCalls, "neural-rendered-test-session.json");
    expect(result.contextLimit).toBe(200000);
    expect(result.tailBudgetTokens).toBe(74000);
    expect(selected.every(key => key === "anthropic/claude-opus-4-8")).toBe(true);
    expect(messages.find(m => m.info.id === "old-assistant")?.info.modelID).toBe("gpt-5.6-terra-pro");
  });

  test("Claude-to-GPT transition uses the GPT budget", async () => {
    const {deps, diagCalls} = buildDeps();
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages:switchingMessages("claude-opus-4-8", "gpt-6.1-sol")});
    expect(diagnostic(diagCalls, "neural-rendered-test-session.json").contextLimit).toBe(400000);
  });

  test("configured context window remains authoritative", async () => {
    const {deps, diagCalls} = buildDeps();
    deps.pluginConfig.contextWindowTokens = 128000;
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages:switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8")});
    expect(diagnostic(diagCalls, "neural-rendered-test-session.json").contextLimit).toBe(128000);
  });

  test("previous native input usage is divided by the current model window", async () => {
    const {deps, diagCalls} = buildDeps();
    deps.getContextUsage = () => ({percentage:25,inputTokens:100000});
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages:switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8")});
    expect(diagnostic(diagCalls, "neural-compartment-status-test-session.json").realUsagePct).toBe(50);
  });

  test("missing current model retains the legacy historical fallback", async () => {
    const {deps, diagCalls} = buildDeps();
    const messages = switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8");
    delete messages[1].info.model;
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages});
    expect(diagnostic(diagCalls, "neural-rendered-test-session.json").contextLimit).toBe(400000);
  });

  test("token memo results are not reused across tokenizer changes", async () => {
    const {deps, diagCalls} = buildDeps();
    const transform = createModelAwareTransform(deps, runCompartmentTransform);
    const messages = switchingMessages("gpt-5.6-terra-pro", "gpt-6.1-sol");
    messages[0].parts = [{type:"text",text:"Many meaningful words and concrete identifiers. ".repeat(100)}];
    await transform({}, {messages:structuredClone(messages)});
    const before = diagnostic(diagCalls, "neural-rendered-test-session.json").tailEstTokens;
    diagCalls.length = 0;
    messages[1].info.model = {providerID:"anthropic",modelID:"claude-opus-4-8"};
    await transform({}, {messages:structuredClone(messages)});
    const after = diagnostic(diagCalls, "neural-rendered-test-session.json").tailEstTokens;
    expect(after).toBeGreaterThan(before * 1.2);
  });
});

describe("recent conversation protection remains intact", () => {
  test("keeps both recent meaningful user turns and the intervening answer when they fit", async () => {
    const {deps} = buildDeps();
    const previousText = "之前的问题：请比较方案 A、B、C，并说明各自的取舍。";
    const answer = "方案 A 保留现有接口；方案 B 拆分模块；方案 C 采用新的适配层。";
    const currentText = "选择方案 C，请按上一轮的约定实现。";
    const messages = Array.from({length:60},(_,i)=>makeMsg(i%2===0?"user":"assistant",`history-${i}`,"Old context ".repeat(200),"test-session",BASE_TIME+i*1000));
    messages.push(makeMsg("user","previous-user",previousText,"test-session",BASE_TIME+60000));
    messages.push(makeMsg("assistant","previous-answer",answer,"test-session",BASE_TIME+61000));
    messages.at(-1)!.parts.push({type:"reasoning",text:"保留上一轮分析，不能丢失 A/B/C 的对应关系。"});
    messages.push(makeMsg("user","current-user",currentText,"test-session",BASE_TIME+62000));
    messages.at(-1)!.info.model = {providerID:"anthropic",modelID:"claude-opus-4-8"};
    deps.pluginConfig.contextWindowTokens = 12000;
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages});
    for (const [id,text] of [["previous-user",previousText],["previous-answer",answer],["current-user",currentText]]) {
      const message = messages.find(m=>m.info.id===id);
      expect(message?.parts.find(p=>p.type==="text")?.text).toContain(text);
    }
    expect(messages.find(m=>m.info.id==="previous-answer")?.parts.find(p=>p.type==="reasoning")?.text)
      .toBe("保留上一轮分析，不能丢失 A/B/C 的对应关系。");
  });

  test("protected text survives while oversized recent tool output still gets a retrievable stub", async () => {
    const {deps} = buildDeps();
    const messages = switchingMessages("gpt-5.6-terra-pro", "claude-opus-4-8");
    const answer = "保留完整的最近一轮回答文本。";
    messages[0].parts = [{type:"text",text:answer},{type:"tool",tool:"read",callID:"tool-call",state:{status:"completed",input:{filePath:"example.txt"},output:"x".repeat(20000)}}];
    messages.unshift(makeMsg("user", "previous-question", "请检查 example.txt。", "test-session", BASE_TIME - 1000));
    await createModelAwareTransform(deps, runCompartmentTransform)({}, {messages});
    const retained = messages.find(m=>m.info.id==="old-assistant");
    expect(retained?.parts.find(p=>p.type==="text")?.text).toContain(answer);
    const tool = retained?.parts.find(p=>p.type==="tool");
    expect(tool?.state.output.length).toBeLessThan(20000);
    expect(tool?.state.output).toContain("retrieve verbatim");
  });
});
