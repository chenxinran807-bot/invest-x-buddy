import { CONFIG } from '../config.mjs';

let cachedSessionId = null;
let initPromise = null;
let rpcId = 1;
let nextDispatchAt = 0;
const MIN_GAP_MS = 450;

/**
 * Token-bucket pacing: spaces outgoing dispatches by MIN_GAP_MS without
 * head-of-line blocking subsequent callers for full 24s response durations.
 */
async function paceDispatch() {
  const now = Date.now();
  const scheduled = Math.max(now, nextDispatchAt);
  nextDispatchAt = scheduled + MIN_GAP_MS;
  const wait = scheduled - now;
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

async function mcpPost(payload, sessionId = null) {
  if (!CONFIG.ifindMcpUrl || !CONFIG.ifindMcpAuth) {
    throw new Error('IFIND_MCP_URL 或 IFIND_MCP_AUTH 未配置');
  }
  const headers = {
    Authorization: CONFIG.ifindMcpAuth,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 24000);
  try {
    const res = await fetch(CONFIG.ifindMcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);
    const sid = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id') || sessionId;
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`iFinD MCP HTTP ${res.status}: ${text.slice(0, 180)}`);
      err.httpStatus = res.status;
      throw err;
    }
    let jsonText = text.trim();
    if (contentType.includes('text/event-stream') || /^event:|^data:/m.test(jsonText)) {
      const dataLines = jsonText
        .split(/\r?\n/)
        .filter(l => l.startsWith('data:'))
        .map(l => l.slice(5).trim())
        .filter(l => l && l !== '[DONE]');
      if (dataLines.length > 0) jsonText = dataLines[dataLines.length - 1];
    }
    const parsed = jsonText ? JSON.parse(jsonText) : {};
    if (parsed.error) {
      throw new Error(`iFinD MCP Error ${parsed.error.code}: ${parsed.error.message}`);
    }
    return { sid, result: parsed.result };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/**
 * Single-flight session initialization (prevents concurrent initialize storm on cold start).
 */
async function ensureSession() {
  if (cachedSessionId) return cachedSessionId;
  if (!initPromise) {
    initPromise = (async () => {
      await paceDispatch();
      const { sid } = await mcpPost({
        jsonrpc: '2.0',
        id: rpcId++,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'invest-x-buddy', version: '3.2.0' }
        }
      });
      cachedSessionId = sid;
      return cachedSessionId;
    })().finally(() => {
      initPromise = null;
    });
  }
  return await initPromise;
}

function isRateLimitPayload(normalized) {
  const txt = JSON.stringify(normalized?.raw?.payload || '');
  return /status:\s*429|请求过于频繁|rate.?limit/i.test(txt);
}

export async function callIfindTool(toolName, args = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sid = await ensureSession();
    await paceDispatch();
    try {
      const { result } = await mcpPost({
        jsonrpc: '2.0',
        id: rpcId++,
        method: 'tools/call',
        params: { name: toolName, arguments: args }
      }, sid);
      const normalized = normalizeMcpResult(toolName, args, result);
      if (isRateLimitPayload(normalized)) {
        if (attempt === 0) {
          await new Promise(r => setTimeout(r, 1100));
          continue;
        }
        throw new Error('iFinD MCP 触发频控限流（429），已降级跳过');
      }
      return normalized;
    } catch (err) {
      const msg = String(err.message || '');
      const isSessionErr = err.httpStatus === 401 || err.httpStatus === 404 || /session|expired|not initialized/i.test(msg);
      if (isSessionErr) cachedSessionId = null;
      if (attempt === 0 && !/400|Invalid arguments/i.test(msg)) {
        await new Promise(r => setTimeout(r, 750));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`iFinD MCP ${toolName} 调用失败`);
}

function normalizeMcpResult(toolName, args, result) {
  const blocks = result?.content || [];
  const textParts = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
  let parsed = null;
  try {
    parsed = JSON.parse(textParts);
  } catch {
    parsed = { text: textParts.slice(0, 4500) };
  }
  return {
    source: '同花顺 iFinD MCP',
    endpoint: `mcp://hexin-ifind-ds-mcp/${toolName}`,
    asOf: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-') + ' +08:00',
    unit: '结构化文本 / 指标',
    caliber: `iFinD MCP 工具 ${toolName} 实时返回`,
    raw: { args, truncated: textParts.length > 4500, payload: parsed }
  };
}
