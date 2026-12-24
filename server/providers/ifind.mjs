import { CONFIG } from '../config.mjs';

let cachedSessionId = null;
let rpcId = 1;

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
  const timer = setTimeout(() => controller.abort(), 22000);
  try {
    const res = await fetch(CONFIG.ifindMcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);
    const sid = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id') || sessionId;
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`iFinD MCP HTTP ${res.status}: ${text.slice(0, 180)}`);
    }
    let jsonText = text.trim();
    if (jsonText.includes('data:')) {
      const dataLines = jsonText
        .split('\n')
        .filter(l => l.startsWith('data:'))
        .map(l => l.slice(5).trim())
        .filter(Boolean);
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

async function ensureSession() {
  if (cachedSessionId) return cachedSessionId;
  const { sid } = await mcpPost({
    jsonrpc: '2.0',
    id: rpcId++,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'invest-x-buddy', version: '2.0.0' }
    }
  });
  cachedSessionId = sid;
  return cachedSessionId;
}

export async function callIfindTool(toolName, args = {}) {
  let sid = await ensureSession();
  try {
    const { result } = await mcpPost({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    }, sid);
    return normalizeMcpResult(toolName, args, result);
  } catch (err) {
    // Re-initialize once if session expired
    cachedSessionId = null;
    sid = await ensureSession();
    const { result } = await mcpPost({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    }, sid);
    return normalizeMcpResult(toolName, args, result);
  }
}

function normalizeMcpResult(toolName, args, result) {
  const blocks = result?.content || [];
  const textParts = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
  let parsed = null;
  try {
    parsed = JSON.parse(textParts);
  } catch {
    parsed = { text: textParts.slice(0, 4000) };
  }
  return {
    source: '同花顺 iFinD MCP',
    endpoint: `mcp://hexin-ifind-ds-mcp/${toolName}`,
    asOf: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-') + ' +08:00',
    unit: '结构化文本 / 指标',
    caliber: `iFinD MCP 工具 ${toolName} 实时返回`,
    raw: { args, truncated: textParts.length > 4000, payload: parsed }
  };
}
