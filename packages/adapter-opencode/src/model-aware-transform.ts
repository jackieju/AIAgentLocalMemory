interface ModelAwareDeps {
  resolveContextWindow: (modelKey: string | undefined) => number;
  setActiveTokenizerModel: (modelKey: string | undefined) => void;
  countClaudeTokens: (text: string) => number;
  msgTokenCache: Map<string, { hash: string; tokens: number }>;
  msgTokensMemo: (message: unknown, billable: (part: unknown) => string, count: (text: string) => number) => number;
  getContextUsage: (sid: string) => { percentage: number; inputTokens: number };
  pluginConfig: { contextWindowTokens?: number };
}

interface TransformOutput { messages?: unknown[] }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export function currentUserModelKey(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = record(record(messages[i])?.info);
    if (info?.role !== "user") continue;
    const model = record(info.model);
    if (typeof model?.providerID !== "string" || typeof model.modelID !== "string") continue;
    if (model.providerID && model.modelID) return `${model.providerID}/${model.modelID}`;
  }
  return undefined;
}

// Keep the frozen compressor intact: resolve its model-dependent collaborators from
// this request's user message, without rewriting historical provider/signature metadata.
export function createModelAwareTransform<D extends ModelAwareDeps>(
  deps: D,
  transform: (input: unknown, output: TransformOutput, deps: D) => Promise<void>,
) {
  let cachedTokenizerModel: string | undefined;
  function selectTokenizer(modelKey: string | undefined) {
    if (cachedTokenizerModel !== modelKey) {
      deps.msgTokenCache.clear();
      cachedTokenizerModel = modelKey;
    }
    deps.setActiveTokenizerModel(modelKey);
  }

  return async (input: unknown, output: TransformOutput): Promise<void> => {
    const requestModel = currentUserModelKey(output.messages ?? []);
    let tokenizerModel = requestModel;
    const modelDeps: D = {
      ...deps,
      resolveContextWindow: (historicalModel: string | undefined) =>
        deps.resolveContextWindow(requestModel ?? historicalModel),
      setActiveTokenizerModel: (historicalModel: string | undefined) => {
        tokenizerModel = requestModel ?? historicalModel;
        selectTokenizer(tokenizerModel);
      },
      countClaudeTokens: (text: string) => {
        selectTokenizer(tokenizerModel);
        return deps.countClaudeTokens(text);
      },
      msgTokensMemo: (message: unknown, billable: (part: unknown) => string, count: (text: string) => number) => {
        // The shared memo keys do not include the tokenizer. Invalidate before lookup
        // on model transitions, including interleaved transforms for different sessions.
        selectTokenizer(tokenizerModel);
        return deps.msgTokensMemo(message, billable, count);
      },
      getContextUsage: (sid: string) => {
        const usage = deps.getContextUsage(sid);
        if (!requestModel || !(usage.inputTokens > 0)) return usage;
        const limit = deps.pluginConfig.contextWindowTokens ?? deps.resolveContextWindow(requestModel);
        if (!(limit > 0) || !Number.isFinite(limit)) return usage;
        return { ...usage, percentage: usage.inputTokens / limit * 100 };
      },
    };
    await transform(input, output, modelDeps);
  };
}
