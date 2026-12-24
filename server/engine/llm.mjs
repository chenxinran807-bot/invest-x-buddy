import { CONFIG } from '../config.mjs';

export async function callLLM({ messages, tools = null, toolChoice = 'auto', temperature = 1, maxTokens = 12000, apiKeyOverride = '' }) {
  const apiKey = apiKeyOverride || CONFIG.llmApiKey;
  if (!apiKey) {
    throw new Error('LLM_API_KEY 未配置（请在服务端环境或设置抽屉中填入 Key）');
  }

  // Strip internal underscore metadata before sending to OpenAI-compatible API
  const cleanMessages = messages.map(m => {
    const out = { role: m.role, content: m.content ?? '' };
    if (m.reasoning_content !== undefined) out.reasoning_content = m.reasoning_content;
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name) out.name = m.name;
    return out;
  });

  const body = {
    model: CONFIG.llmModel,
    messages: cleanMessages,
    temperature,
    max_tokens: maxTokens
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json'
  };
  if (CONFIG.llmUserAgent) {
    headers['User-Agent'] = CONFIG.llmUserAgent;
  }

  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetch(`${CONFIG.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}: ${data?.error?.message || res.statusText}`);
    }
    const choice = data?.choices?.[0];
    if (!choice?.message) {
      throw new Error('LLM 返回空响应');
    }
    const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const latencyMs = Date.now() - t0;
    // Rough CNY cost estimate (~¥0.004 / 1k prompt, ¥0.016 / 1k completion)
    const estCostCny = Number((((usage.prompt_tokens || 0) * 0.000004) + ((usage.completion_tokens || 0) * 0.000016)).toFixed(4));
    return {
      message: choice.message,
      finishReason: choice.finish_reason,
      usage,
      latencyMs,
      estCostCny
    };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}
