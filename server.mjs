import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG, getPublicHealth } from './server/config.mjs';
import { FileStore } from './server/engine/store.mjs';
import { LiveToolRegistry } from './server/engine/toolRegistry.mjs';
import { ResearchHarness } from './server/engine/harness.mjs';
import { computeContextMetrics } from './server/engine/context.mjs';
import { runThesisWatch } from './server/engine/thesisWatch.mjs';
import { runTradeReview, ANONYMOUS_SAMPLE_TRADES } from './server/engine/tradeReview.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const store = new FileStore();
const toolRegistry = new LiveToolRegistry();
const harness = new ResearchHarness({ store, toolRegistry });

// Per-IP hourly rate limiter for public exposure protection
const rateHits = new Map();
function checkRateLimit(req, limitPerHour = 25) {
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
  const now = Date.now();
  const windowMs = 3600 * 1000;
  const list = (rateHits.get(ip) || []).filter(ts => now - ts < windowMs);
  if (list.length >= limitPerHour) return false;
  list.push(now);
  rateHits.set(ip, list);
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function serializeThread(thread) {
  if (!thread) return null;
  return {
    ...thread,
    contextMetrics: computeContextMetrics(thread.messages, 10000),
    messagesPreview: (thread.messages || []).map((m, idx) => ({
      index: idx,
      role: m.role,
      cleared: Boolean(m._cleared),
      compactedSummary: Boolean(m._compactedSummary),
      evidenceId: m._evidenceId || null,
      toolName: m._toolName || m.name || null,
      preview: typeof m.content === 'string'
        ? m.content.slice(0, 180)
        : JSON.stringify(m.tool_calls || m.content || '').slice(0, 180)
    }))
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, getPublicHealth());
    }

    if (pathname === '/api/bootstrap' && req.method === 'GET') {
      return sendJson(res, 200, {
        health: getPublicHealth(),
        threads: store.listThreads(),
        memory: store.getMemory(),
        proactiveLog: store.listProactiveLog(),
        latestTradeReview: store.getLatestTradeReview(),
        sampleTrades: ANONYMOUS_SAMPLE_TRADES,
        tools: toolRegistry.listPublic()
      });
    }

    if (pathname === '/api/trades/review' && req.method === 'POST') {
      if (!checkRateLimit(req, 25)) {
        return sendJson(res, 429, { error: '已触发单 IP 频控保护，请稍后再试。' });
      }
      const body = await readBody(req);
      const review = await runTradeReview({
        trades: body.trades || ANONYMOUS_SAMPLE_TRADES,
        apiKeyOverride: body.apiKeyOverride || ''
      });
      store.saveTradeReview(review);
      return sendJson(res, 200, { review });
    }

    if (pathname === '/api/threads' && req.method === 'POST') {
      if (!checkRateLimit(req, 25)) {
        return sendJson(res, 429, { error: '已触发单 IP 频控保护（25 次/小时），请在右侧设置抽屉填入自有 API Key 或稍后再试。' });
      }
      const body = await readBody(req);
      const thread = await harness.startResearch({
        goal: body.goal,
        stopRules: body.stopRules || {},
        faultMode: body.faultMode || 'normal',
        apiKeyOverride: body.apiKeyOverride || '',
        asyncRun: body.async !== false
      });
      return sendJson(res, 200, {
        thread: serializeThread(thread),
        threads: store.listThreads()
      });
    }

    const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)(?:\/(approve|stop|compact|restore|followup))?$/);
    if (threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1]);
      const action = threadMatch[2];

      if (!action && req.method === 'GET') {
        const thread = store.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '未找到线程' });
        return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads() });
      }

      if (action === 'followup' && req.method === 'POST') {
        if (!checkRateLimit(req, 35)) {
          return sendJson(res, 429, { error: '已触发单 IP 频控保护，请稍后再试。' });
        }
        const body = await readBody(req);
        const thread = await harness.followUp({
          threadId,
          question: body.question,
          faultMode: body.faultMode || null,
          apiKeyOverride: body.apiKeyOverride || '',
          asyncRun: body.async !== false
        });
        return sendJson(res, 200, {
          thread: serializeThread(thread),
          threads: store.listThreads()
        });
      }

      if (action === 'approve' && req.method === 'POST') {
        const body = await readBody(req);
        const thread = await harness.resolveApproval({
          threadId,
          decision: body.decision || 'approve',
          apiKeyOverride: body.apiKeyOverride || '',
          asyncRun: body.async !== false
        });
        return sendJson(res, 200, {
          thread: serializeThread(thread),
          threads: store.listThreads()
        });
      }

      if (action === 'stop' && req.method === 'POST') {
        const thread = harness.requestStop(threadId);
        return sendJson(res, 200, {
          thread: serializeThread(thread),
          threads: store.listThreads()
        });
      }

      if (action === 'compact' && req.method === 'POST') {
        const result = harness.manualCompact(threadId);
        return sendJson(res, 200, {
          thread: serializeThread(result.thread),
          compaction: result.compaction
        });
      }

      if (action === 'restore' && req.method === 'POST') {
        const body = await readBody(req);
        const thread = await harness.restoreCheckpoint({
          threadId,
          ckptId: body.ckptId,
          resume: Boolean(body.resume),
          faultMode: body.faultMode || null,
          apiKeyOverride: body.apiKeyOverride || '',
          asyncRun: body.async !== false
        });
        return sendJson(res, 200, {
          thread: serializeThread(thread),
          threads: store.listThreads()
        });
      }
    }

    if (pathname === '/api/memory' && req.method === 'PATCH') {
      const body = await readBody(req);
      const memory = store.updateMemory(body);
      return sendJson(res, 200, { memory });
    }

    if (pathname === '/api/memory/theses' && req.method === 'POST') {
      const body = await readBody(req);
      const thesis = store.addThesis(body);
      return sendJson(res, 200, { thesis, memory: store.getMemory() });
    }

    if (pathname === '/api/proactive/run' && req.method === 'POST') {
      if (!checkRateLimit(req, 30)) {
        return sendJson(res, 429, { error: '已触发单 IP 频控保护，请稍后再试。' });
      }
      const body = await readBody(req);
      const entry = await runThesisWatch({
        store,
        thesisId: body.thesisId || null,
        mode: body.mode || 'watch'
      });
      return sendJson(res, 200, {
        entry,
        proactiveLog: store.listProactiveLog(),
        memory: store.getMemory()
      });
    }

    if (pathname === '/api/proactive/feedback' && req.method === 'POST') {
      const body = await readBody(req);
      const out = store.recordProactiveFeedback(body.logId, body.feedback);
      return sendJson(res, 200, { ...out, proactiveLog: store.listProactiveLog() });
    }

    // Static assets
    const rel = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(PUBLIC_DIR, `.${rel}`);
    if (!resolved.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    try {
      const data = await fs.readFile(resolved);
      const ext = path.extname(resolved);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return res.end(data);
    } catch {
      res.writeHead(404);
      return res.end('Not Found');
    }
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`Invest X Buddy v2 listening on http://0.0.0.0:${CONFIG.port}`);
});
