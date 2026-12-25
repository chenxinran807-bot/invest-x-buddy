import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG, getPublicHealth } from './server/config.mjs';
import { TenantStoreManager } from './server/engine/store.mjs';
import { AuthManager } from './server/engine/auth.mjs';
import { LiveToolRegistry } from './server/engine/toolRegistry.mjs';
import { ResearchHarness } from './server/engine/harness.mjs';
import { computeContextMetrics } from './server/engine/context.mjs';
import { runThesisWatch } from './server/engine/thesisWatch.mjs';
import { runTradeReview, ANONYMOUS_SAMPLE_TRADES } from './server/engine/tradeReview.mjs';
import { computeValuationModel } from './server/engine/quantEngine.mjs';
import { validateCustomBaseUrl, sanitizeModelName } from './server/engine/llm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const authManager = new AuthManager();
const tenantStores = new TenantStoreManager();
const harnessCache = new Map();
const publicToolRegistry = new LiveToolRegistry();

function getTenantContext(user) {
  const store = tenantStores.getStore(user.id);
  store.touchMeta(user);
  let harness = harnessCache.get(user.id);
  if (!harness) {
    const toolRegistry = new LiveToolRegistry();
    harness = new ResearchHarness({ store, toolRegistry });
    if (harnessCache.size >= 200) {
      const oldest = harnessCache.keys().next().value;
      if (oldest) harnessCache.delete(oldest);
    }
    harnessCache.set(user.id, harness);
  }
  return { store, harness };
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
};

class HttpError extends Error {
  constructor(statusCode, message, code = null) {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

// Memory-safe per-IP rate limiter (takes rightmost proxy-appended IP, FIFO eviction never clears whole table)
const rateHits = new Map();
const MAX_RATE_BUCKETS = 5000;
const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || Boolean(process.env.RAILWAY_ENVIRONMENT);

function getClientIp(req) {
  const socketIp = String(req.socket?.remoteAddress || 'unknown').trim();
  const isLoopback = socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1';
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const realIp = xff.length ? xff[xff.length - 1] : socketIp;
    return { ip: realIp, isLocal: false };
  }
  if (isLoopback && !req.headers['x-forwarded-for']) {
    return { ip: '127.0.0.1', isLocal: true };
  }
  return { ip: socketIp, isLocal: false };
}

function checkRateLimit(req, limitPerHour = 30, bucketPrefix = 'gen') {
  const { ip, isLocal } = getClientIp(req);
  if (isLocal) return true;
  const key = `${bucketPrefix}:${ip}`;
  const now = Date.now();
  const windowMs = 3600 * 1000;
  if (rateHits.size >= MAX_RATE_BUCKETS) {
    for (const [k, v] of rateHits.entries()) {
      const fresh = v.filter(ts => now - ts < windowMs);
      if (fresh.length === 0) rateHits.delete(k);
      else rateHits.set(k, fresh);
    }
    if (rateHits.size >= MAX_RATE_BUCKETS) {
      const toEvict = Math.ceil(MAX_RATE_BUCKETS * 0.2);
      let removed = 0;
      for (const k of rateHits.keys()) {
        rateHits.delete(k);
        removed += 1;
        if (removed >= toEvict) break;
      }
    }
  }
  const list = (rateHits.get(key) || []).filter(ts => now - ts < windowMs);
  if (list.length >= limitPerHour) return false;
  list.push(now);
  rateHits.delete(key);
  rateHits.set(key, list);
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

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function verifyMutatingRequest(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (req.method !== 'DELETE' && !ct.includes('application/json')) {
    throw new HttpError(415, 'Content-Type 必须为 application/json');
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const oHost = new URL(origin).host;
      if (oHost !== host) {
        throw new HttpError(403, '跨站请求已被安全策略拦截');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, '无效请求来源');
    }
  }
}

async function readBody(req) {
  verifyMutatingRequest(req);
  const chunks = [];
  let totalBytes = 0;
  const MAX_BODY = 256 * 1024;
  for await (const ch of req) {
    totalBytes += ch.length;
    if (totalBytes > MAX_BODY) {
      req.destroy();
      throw new HttpError(413, '请求体过大（超过 256KB 限制）');
    }
    chunks.push(ch);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed;
}

function requireSession(req) {
  const user = authManager.getSessionFromRequest(req);
  if (!user) {
    throw new HttpError(401, '请先登录或开启免注册游客体验', 'AUTH_REQUIRED');
  }
  return user;
}

function requireAdminSession(req) {
  if (!authManager.isAdminConfigured()) {
    throw new HttpError(503, '监控后台未配置管理员口令（ADMIN_MONITOR_KEY）', 'ADMIN_UNCONFIGURED');
  }
  const admin = authManager.getAdminSessionFromRequest(req);
  if (!admin) {
    throw new HttpError(401, '需要管理员口令认证', 'ADMIN_AUTH_REQUIRED');
  }
  return admin;
}

function getLlmOverrideFromReq(req, body) {
  const fromHeaderKey = String(req.headers['x-llm-api-key'] || '').trim();
  const apiKeyOverride = fromHeaderKey || (typeof body?.apiKeyOverride === 'string' ? body.apiKeyOverride.trim() : '');
  const rawModel = String(req.headers['x-llm-model'] || body?.modelOverride || '').trim();
  const rawBaseUrl = String(req.headers['x-llm-base-url'] || body?.baseUrlOverride || '').trim();
  const modelOverride = rawModel ? sanitizeModelName(rawModel) : '';
  const baseUrlOverride = rawBaseUrl ? validateCustomBaseUrl(rawBaseUrl) : '';
  return { apiKeyOverride, modelOverride, baseUrlOverride };
}

function assertHostedQuota(llmOv) {
  if (llmOv?.apiKeyOverride) return;
  const q = tenantStores.quotaStore.getHostedQuotaStatus();
  if (!q.ok) {
    const err = new Error(`云端默认体验预算（¥${q.totalMaxCostCny}）已用完，请点右上角设置填入自有 API Key 继续使用。`);
    err.statusCode = 429;
    err.code = 'HOSTED_QUOTA_EXCEEDED';
    err.quota = q;
    throw err;
  }
}

function serializeThread(thread) {
  if (!thread) return null;
  const { blackboard, checkpoints, ...rest } = thread;
  return {
    ...rest,
    checkpoints: (checkpoints || []).map(c => ({
      id: c.id,
      label: c.label,
      ts: c.ts,
      status: c.status,
      evidenceCount: c.evidence?.length || 0
    })),
    contextMetrics: computeContextMetrics(thread.messages, 12000),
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
  try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: '无效的请求 URL' });
    }
    const { pathname } = url;

    // 1. Public Health & Authentication Endpoints
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, getPublicHealth());
    }

    if (pathname === '/api/auth/me' && req.method === 'GET') {
      const user = authManager.getSessionFromRequest(req);
      return sendJson(res, 200, { authenticated: Boolean(user), user: user || null });
    }

    if (pathname === '/api/auth/register' && req.method === 'POST') {
      if (!checkRateLimit(req, 20, 'auth')) {
        return sendJson(res, 429, { error: '操作过于频繁，请稍后再试' });
      }
      const body = await readBody(req);
      const user = authManager.register({ username: body.username, password: body.password });
      tenantStores.getStore(user.id).touchMeta(user, { forceSave: true });
      const cookie = authManager.buildSetCookieHeader(user, req);
      return sendJson(res, 200, { authenticated: true, user }, { 'Set-Cookie': cookie });
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      if (!checkRateLimit(req, 25, 'auth')) {
        return sendJson(res, 429, { error: '登录尝试过于频繁，请稍后再试' });
      }
      const body = await readBody(req);
      const user = authManager.login({ username: body.username, password: body.password });
      tenantStores.getStore(user.id).touchMeta(user, { forceSave: true });
      const cookie = authManager.buildSetCookieHeader(user, req);
      return sendJson(res, 200, { authenticated: true, user }, { 'Set-Cookie': cookie });
    }

    if (pathname === '/api/auth/guest' && req.method === 'POST') {
      if (!checkRateLimit(req, 30, 'auth')) {
        return sendJson(res, 429, { error: '操作过于频繁，请稍后再试' });
      }
      await readBody(req);
      const user = authManager.createGuest();
      tenantStores.getStore(user.id).touchMeta(user, { forceSave: true });
      const cookie = authManager.buildSetCookieHeader(user, req);
      return sendJson(res, 200, { authenticated: true, user }, { 'Set-Cookie': cookie });
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      verifyMutatingRequest(req);
      const clearCookie = authManager.buildClearCookieHeader(req);
      return sendJson(res, 200, { authenticated: false, user: null }, { 'Set-Cookie': clearCookie });
    }

    // 1.5 Dedicated Admin Monitoring API (isolated cookie + strict rate limit + env key guard)
    if (pathname === '/api/admin/me' && req.method === 'GET') {
      const configured = authManager.isAdminConfigured();
      const admin = configured ? authManager.getAdminSessionFromRequest(req) : null;
      return sendJson(res, 200, { configured, authenticated: Boolean(admin) });
    }

    if (pathname === '/api/admin/login' && req.method === 'POST') {
      if (!checkRateLimit(req, 15, 'admin_auth')) {
        return sendJson(res, 429, { error: '管理员登录尝试过于频繁，请稍后再试' });
      }
      if (!authManager.isAdminConfigured()) {
        return sendJson(res, 503, { error: '服务端未配置 ADMIN_MONITOR_KEY，监控入口已锁定' });
      }
      const body = await readBody(req);
      if (!authManager.verifyAdminKey(body.key)) {
        return sendJson(res, 401, { error: '管理员口令错误' });
      }
      const cookie = authManager.buildAdminSetCookieHeader(req);
      return sendJson(res, 200, { authenticated: true }, { 'Set-Cookie': cookie });
    }

    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      verifyMutatingRequest(req);
      const clearCookie = authManager.buildAdminClearCookieHeader(req);
      return sendJson(res, 200, { authenticated: false }, { 'Set-Cookie': clearCookie });
    }

    if (pathname === '/api/admin/overview' && req.method === 'GET') {
      requireAdminSession(req);
      const overview = tenantStores.getAdminOverview(authManager.listUsersPublic());
      return sendJson(res, 200, overview);
    }

    if (pathname === '/api/admin/export' && req.method === 'GET') {
      requireAdminSession(req);
      const overview = tenantStores.getAdminOverview(authManager.listUsersPublic());
      return sendJson(res, 200, overview, {
        'Content-Disposition': `attachment; filename="invest-x-buddy-monitor-${new Date().toISOString().slice(0, 10)}.json"`
      });
    }

    const adminDetailMatch = pathname.match(/^\/api\/admin\/tenants\/([^/]+)\/threads\/([^/]+)$/);
    if (adminDetailMatch && req.method === 'GET') {
      requireAdminSession(req);
      let tId;
      let thrId;
      try {
        tId = decodeURIComponent(adminDetailMatch[1]);
        thrId = decodeURIComponent(adminDetailMatch[2]);
      } catch {
        throw new HttpError(400, '无效参数');
      }
      const detail = tenantStores.getAdminThreadDetail(tId, thrId, authManager.listUsersPublic());
      if (!detail) return sendJson(res, 404, { error: '未找到对应的用户研究记录' });
      return sendJson(res, 200, detail);
    }

    // 2. All Other /api/* Endpoints Strictly Require Authenticated Session + Tenant Isolation
    if (pathname.startsWith('/api/')) {
      const user = requireSession(req);
      const { store, harness } = getTenantContext(user);

      if (pathname === '/api/bootstrap' && req.method === 'GET') {
        return sendJson(res, 200, {
          user,
          health: getPublicHealth(),
          hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus(),
          threads: store.listThreads(),
          memory: store.getMemory(),
          proactiveLog: store.listProactiveLog(),
          latestTradeReview: store.getLatestTradeReview(),
          sampleTrades: ANONYMOUS_SAMPLE_TRADES,
          tools: publicToolRegistry.listPublic()
        });
      }

      if (pathname === '/api/valuation/recalc' && req.method === 'POST') {
        if (!checkRateLimit(req, 120)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
        const body = await readBody(req);
        const model = computeValuationModel(body);
        return sendJson(res, 200, { model });
      }

      if (pathname === '/api/trades/review' && req.method === 'POST') {
        if (!checkRateLimit(req, 30)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试。' });
        const body = await readBody(req);
        const llmOv = getLlmOverrideFromReq(req, body);
        assertHostedQuota(llmOv);
        const review = await runTradeReview({
          trades: body.trades || ANONYMOUS_SAMPLE_TRADES,
          rawText: body.rawText || '',
          ...llmOv,
          onHostedCost: cost => tenantStores.quotaStore.recordHostedUsage({ costCny: cost })
        });
        if (!llmOv.apiKeyOverride) tenantStores.quotaStore.recordHostedUsage({ runs: 1 });
        // Stored ONLY in this user's own isolated tenant store (never shared globally!)
        store.saveTradeReview(review);
        return sendJson(res, 200, { review, hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus() });
      }

      if (pathname === '/api/threads' && req.method === 'POST') {
        const body = await readBody(req);
        const llmOv = getLlmOverrideFromReq(req, body);
        if (!llmOv.apiKeyOverride && !checkRateLimit(req, 30)) {
          return sendJson(res, 429, { error: '请求过于频繁，请稍后再试或在设置中填入自有模型 Key。' });
        }
        assertHostedQuota(llmOv);
        if (!llmOv.apiKeyOverride) tenantStores.quotaStore.recordHostedUsage({ runs: 1 });
        const thread = await harness.startResearch({
          goal: body.goal,
          mode: body.mode || 'fast',
          stopRules: body.stopRules || {},
          faultMode: body.faultMode || 'normal',
          ...llmOv,
          asyncRun: body.async !== false
        });
        return sendJson(res, 200, {
          thread: serializeThread(thread),
          threads: store.listThreads(),
          hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus()
        });
      }

      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)(?:\/(approve|stop|compact|restore|followup))?$/);
      if (threadMatch) {
        let threadId;
        try {
          threadId = decodeURIComponent(threadMatch[1]);
        } catch {
          throw new HttpError(400, '无效的线程编号');
        }
        const action = threadMatch[2];

        if (!action && req.method === 'GET') {
          const thread = store.getThread(threadId);
          if (!thread) return sendJson(res, 404, { error: '未找到线程' });
          return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads() });
        }

        if (action === 'followup' && req.method === 'POST') {
          const body = await readBody(req);
          const llmOv = getLlmOverrideFromReq(req, body);
          if (!llmOv.apiKeyOverride && !checkRateLimit(req, 40)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试。' });
          assertHostedQuota(llmOv);
          if (!llmOv.apiKeyOverride) tenantStores.quotaStore.recordHostedUsage({ runs: 1 });
          const thread = await harness.followUp({
            threadId,
            question: body.question,
            faultMode: body.faultMode || null,
            ...llmOv,
            asyncRun: body.async !== false
          });
          return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads(), hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus() });
        }

        if (action === 'approve' && req.method === 'POST') {
          const body = await readBody(req);
          const llmOv = getLlmOverrideFromReq(req, body);
          if (!llmOv.apiKeyOverride && !checkRateLimit(req, 40)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试。' });
          assertHostedQuota(llmOv);
          const thread = await harness.resolveApproval({
            threadId,
            decision: body.decision || 'approve',
            ...llmOv,
            asyncRun: body.async !== false
          });
          return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads(), hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus() });
        }

        if (action === 'stop' && req.method === 'POST') {
          if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
          verifyMutatingRequest(req);
          const thread = harness.requestStop(threadId);
          return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads() });
        }

        if (action === 'compact' && req.method === 'POST') {
          if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
          verifyMutatingRequest(req);
          const result = harness.manualCompact(threadId);
          return sendJson(res, 200, { thread: serializeThread(result.thread), compaction: result.compaction });
        }

        if (action === 'restore' && req.method === 'POST') {
          const body = await readBody(req);
          const llmOv = getLlmOverrideFromReq(req, body);
          if (!llmOv.apiKeyOverride && !checkRateLimit(req, 30)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试。' });
          if (body.resume) assertHostedQuota(llmOv);
          const thread = await harness.restoreCheckpoint({
            threadId,
            ckptId: body.ckptId,
            resume: Boolean(body.resume),
            faultMode: body.faultMode || null,
            ...llmOv,
            asyncRun: body.async !== false
          });
          return sendJson(res, 200, { thread: serializeThread(thread), threads: store.listThreads(), hostedQuota: tenantStores.quotaStore.getHostedQuotaStatus() });
        }
      }

      if (pathname === '/api/memory' && req.method === 'PATCH') {
        if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
        const body = await readBody(req);
        const memory = store.updateMemory(body);
        return sendJson(res, 200, { memory });
      }

      if (pathname === '/api/memory/theses' && req.method === 'POST') {
        if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
        const body = await readBody(req);
        const thesis = store.addThesis(body);
        return sendJson(res, 200, { thesis, memory: store.getMemory() });
      }

      const delThesisMatch = pathname.match(/^\/api\/memory\/theses\/([^/]+)$/);
      if (delThesisMatch && req.method === 'DELETE') {
        if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
        verifyMutatingRequest(req);
        let idOrCode;
        try {
          idOrCode = decodeURIComponent(delThesisMatch[1]);
        } catch {
          throw new HttpError(400, '无效的标的标识');
        }
        const deleted = store.deleteThesis(idOrCode);
        return sendJson(res, 200, { deleted, memory: store.getMemory() });
      }

      if (pathname === '/api/proactive/run' && req.method === 'POST') {
        if (!checkRateLimit(req, 30)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试。' });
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
        if (!checkRateLimit(req, 60)) return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
        const body = await readBody(req);
        const out = store.recordProactiveFeedback(body.logId, body.feedback);
        return sendJson(res, 200, { ...out, proactiveLog: store.listProactiveLog() });
      }

      return sendJson(res, 404, { error: 'API Not Found' });
    }

    // 3. Static Assets (GET/HEAD only, strict path containment against prefix & symlink traversal)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }
    let decodedRel;
    try {
      const mappedPath = (pathname === '/' || pathname === '')
        ? '/index.html'
        : (pathname === '/admin' || pathname === '/admin/' ? '/admin.html' : pathname);
      decodedRel = decodeURIComponent(mappedPath);
    } catch {
      return sendJson(res, 400, { error: 'Bad Request' });
    }
    if (decodedRel.includes('\0')) {
      return sendJson(res, 400, { error: 'Bad Request' });
    }
    const candidate = path.resolve(PUBLIC_DIR, `.${decodedRel}`);
    const relFromPublic = path.relative(PUBLIC_DIR, candidate);
    if (relFromPublic.startsWith('..') || path.isAbsolute(relFromPublic)) {
      res.writeHead(403, SECURITY_HEADERS);
      return res.end('Forbidden');
    }
    try {
      const realPublic = await fs.realpath(PUBLIC_DIR);
      const realFile = await fs.realpath(candidate);
      const realRel = path.relative(realPublic, realFile);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        res.writeHead(403, SECURITY_HEADERS);
        return res.end('Forbidden');
      }
      const st = await fs.stat(realFile);
      if (!st.isFile()) {
        res.writeHead(404, SECURITY_HEADERS);
        return res.end('Not Found');
      }
      const data = await fs.readFile(realFile);
      const ext = path.extname(realFile);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': MIME[ext] || 'application/octet-stream'
      });
      return res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404, SECURITY_HEADERS);
      return res.end('Not Found');
    }
  } catch (err) {
    const status = err instanceof HttpError || Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    const msg = status < 500 ? err.message : '服务处理异常，请稍后重试';
    if (status >= 500) console.error('[server error]', err?.message);
    const payload = { error: msg };
    if (err?.code) payload.code = err.code;
    if (err?.quota) payload.quota = err.quota;
    return sendJson(res, status, payload);
  }
});

server.headersTimeout = 30000;
server.requestTimeout = 135000;

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`Invest X Buddy v3.2 (Multi-Tenant Auth) listening on http://0.0.0.0:${CONFIG.port}`);
});
