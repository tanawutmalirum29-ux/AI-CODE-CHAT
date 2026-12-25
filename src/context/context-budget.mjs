// Keep shared context windows distinct from independent input/output limits.
function positive(...values) {
  for (const value of values) {
    if (typeof value!=='number' && !/^\d+$/.test(String(value))) continue;
    const n=Number(value);
    if (Number.isSafeInteger(n) && n>0) return n;
  }
}

export function modelLimits(m={}) {
  const limits={};
  const native=positive(m.context_length,m.context_window,m.contextWindow,m.max_context_length,
    m.max_position_embeddings,m.n_ctx,m.meta?.n_ctx_train,m.top_provider?.context_length);
  const runtime=positive(m.runtime_context_length,m.loaded_context_length,m.default_generation_settings?.n_ctx);
  const input=positive(m.inputTokenLimit,m.max_input_tokens,m.input_token_limit);
  const output=positive(m.outputTokenLimit,m.max_output_tokens,m.max_completion_tokens,
    m.maxOutputTokens,m.top_provider?.max_completion_tokens,m.max_tokens);
  if (native) limits.context_length=native;
  if (runtime) limits.runtime_context_length=runtime;
  if (input) limits.max_input_tokens=input;
  if (output) limits.max_output_tokens=output;
  return limits;
}

// Approximation only when a provider does not expose its chat tokenizer.
// Exclude the encoded bytes. Media accounting is runtime-specific.
function textTokens(value) {
  if (!value) return 0;
  const str=typeof value==='string'?value:JSON.stringify(value);
  const bytes=Buffer.byteLength(str);
  return Math.ceil(Math.max(str.length/3.5,bytes/3));
}

export function tokenBudget(provider,system,messages,tools) {
  const limits=modelLimits(provider.limits);
  const context=Math.min(limits.context_length || Infinity, limits.runtime_context_length || Infinity);
  let input=4+textTokens(system)+textTokens(tools), media=0;
  for (const m of messages) {
    input+=6+textTokens(m.text)+textTokens(m.reasoningContent)+textTokens(m.results)+textTokens(m.toolCalls);
    for (const item of m.images || []) {
      media++;
      input+=item.mime?.startsWith('video/')?1024:256;
    }
  }
  const explicit=provider.autoTokens ? undefined : positive(provider.maxTokens);
  const ceiling=Math.min(explicit || Infinity,limits.max_output_tokens || Infinity);
  const available=context-input-16;
  // Estimates cannot veto a request. If the estimate itself exceeds the window,
  // ask the runtime to decide instead of silently shortening the prompt.
  const planned=Math.min(ceiling, available>0 ? available : Infinity);
  const maxTokens=Number.isFinite(planned) ? planned :
    provider.type==='anthropic' ? positive(provider.maxTokens) || 65536 : undefined;
  return {inputEstimate:input,media,context:Number.isFinite(context)?context:null,
    maxTokens, inputLimit:limits.max_input_tokens, outputLimit:limits.max_output_tokens};
}
