import { CONFIG } from '../config.mjs';

function redactSecrets(text, apiKey = '') {
  let out = String(text || '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***REDACTED***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***REDACTED***');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('***REDACTED***');
  }
  return out;
}

export async function callLLM({
  messages,
  tools = null,
  toolChoice = 'auto',
  temperature = 1,
  maxTokens = 16000,
  reasoningEffort = null,
  jsonMode = false,
  apiKeyOverride = '',
  signal = null
}) {
  const apiKey = apiKeyOverride || CONFIG.llmApiKey;
  if (!apiKey) {
    throw new Error('LLM_API_KEY 未配置（请在服务端环境或设置抽屉中填入 Key）');
  }

  // Only keep reasoning_content on active trailing tool-call turns (string-only, never null)
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { lastUserIdx = i; break; }
  }

  const cleanMessages = messages.map((m, idx) => {
    const out = { role: m.role, content: m.content ?? '' };
    if (idx > lastUserIdx && m.role === 'assistant' && m.tool_calls && typeof m.reasoning_content === 'string') {
      out.reasoning_content = m.reasoning_content;
    }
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
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  if (jsonMode) body.response_format = { type: 'json_object' };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json'
  };
  if (CONFIG.llmUserAgent) headers['User-Agent'] = CONFIG.llmUserAgent;

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) {
      const abortErr = new Error('ABORTED_BY_STEER');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const t0 = Date.now();
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 110000);
    try {
      const res = await fetch(`${CONFIG.llmBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const errMsg = redactSecrets(`LLM HTTP ${res.status}: ${data?.error?.message || res.statusText}`, apiKey);
        if (attempt === 0 && (res.status === 429 || res.status >= 500) && !signal?.aborted) {
          await new Promise(r => setTimeout(r, 900));
          continue;
        }
        throw new Error(errMsg);
      }
      const choice = data?.choices?.[0];
      if (!choice?.message) throw new Error('LLM 返回空响应');
      const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      const latencyMs = Date.now() - t0;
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
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (signal?.aborted) {
        const abortErr = new Error('ABORTED_BY_STEER');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      lastErr = new Error(redactSecrets(err.message || 'LLM 请求异常', apiKey));
      if (attempt === 0 && /abort|timeout|network|ECONNRESET|fetch failed/i.test(lastErr.message)) {
        await new Promise(r => setTimeout(r, 700));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}
