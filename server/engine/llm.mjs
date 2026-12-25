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

const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[?::1\]?$|\[?fe80:|\[?fc00:|\[?fd00:|172\.(1[6-9]|2\d|3[01])\.)/i;

/**
 * Strict SSRF guard for user-supplied custom LLM Base URLs.
 * Only permits public HTTPS endpoints; blocks loopback, RFC1918 private ranges, link-local metadata, and internal domains.
 */
export function validateCustomBaseUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    const err = new Error('自定义接口地址格式无效，请输入完整的 https:// 地址');
    err.statusCode = 400;
    throw err;
  }
  if (parsed.protocol !== 'https:') {
    const err = new Error('出于安全限制，自定义模型接口仅支持 https:// 协议');
    err.statusCode = 400;
    throw err;
  }
  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_HOST_RE.test(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    const err = new Error('不允许将模型接口指向本机或内网地址');
    err.statusCode = 400;
    throw err;
  }
  return s.replace(/\/+$/, '');
}

export function sanitizeModelName(rawModel = '') {
  const s = String(rawModel || '').trim();
  if (!s) return '';
  if (!/^[A-Za-z0-9._:/-]{2,80}$/.test(s)) {
    const err = new Error('模型名称格式无效（仅支持字母、数字及 . _ : / -）');
    err.statusCode = 400;
    throw err;
  }
  return s;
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
  modelOverride = '',
  baseUrlOverride = '',
  signal = null
}) {
  const cleanBaseUrl = baseUrlOverride ? validateCustomBaseUrl(baseUrlOverride) : CONFIG.llmBaseUrl;
  const cleanModel = modelOverride ? sanitizeModelName(modelOverride) : CONFIG.llmModel;
  const isCustomProvider = Boolean(baseUrlOverride && cleanBaseUrl !== CONFIG.llmBaseUrl);
  const apiKey = apiKeyOverride || (isCustomProvider ? '' : CONFIG.llmApiKey);

  if (!apiKey) {
    throw new Error(isCustomProvider
      ? '使用自定义接口地址时，请在「设置」中填写对应的 API Key'
      : 'LLM_API_KEY 未配置（请在服务端环境或设置弹窗中填入 Key）');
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
    model: cleanModel,
    messages: cleanMessages,
    temperature,
    max_tokens: maxTokens
  };
  // Only pass reasoning_effort to models known to support it (k3.2 / o1 / o3 / o4 / gpt-5 / kimi-k2)
  const supportsReasoningEffort = /(k3\.2|kimi-k2|o1|o3|o4|gpt-5)/i.test(cleanModel);
  if (reasoningEffort && supportsReasoningEffort) {
    body.reasoning_effort = reasoningEffort;
  }
  if (jsonMode) body.response_format = { type: 'json_object' };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json'
  };
  if (!isCustomProvider && CONFIG.llmUserAgent) {
    headers['User-Agent'] = CONFIG.llmUserAgent;
  }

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
      const res = await fetch(`${cleanBaseUrl}/chat/completions`, {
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
        modelUsed: cleanModel,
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
