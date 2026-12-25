import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.mjs';

const DEFAULT_STORE = {
  memory: {
    watchlist: ['603127.SH', '688256.SH', '600519.SH'],
    preferredCaliber: 'PE_TTM / 扣非ROE / 现金流含金量与反向Price-in核验',
    proactivePreferences: {
      silenceThresholdPct: 2.0,
      quietWhenNoDelta: true,
      feedbackHistory: []
    },
    theses: []
  },
  threads: [],
  proactiveLog: [],
  latestTradeReview: null,
  hostedQuota: {
    totalCostCny: 0,
    totalRuns: 0,
    dailyDate: '',
    dailyRuns: 0
  }
};

function sanitizeBaseline(baseline = {}) {
  const numOrNull = v => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && Number.isFinite(Number(v)) ? Number(v) : null));
  return {
    price: numOrNull(baseline?.price),
    pctChg: numOrNull(baseline?.pctChg),
    pe_ttm: numOrNull(baseline?.pe_ttm),
    latestNoticeSeq: baseline?.latestNoticeSeq != null ? String(baseline.latestNoticeSeq).slice(0, 40) : null,
    savedAt: typeof baseline?.savedAt === 'string' ? baseline.savedAt.slice(0, 40) : new Date().toISOString()
  };
}

function slimEvidenceForCheckpoint(evidence = []) {
  return evidence.map(e => {
    if (e.tool === 'fuyao_kline_daily' && e.raw) {
      return {
        ...e,
        raw: {
          thscode: e.raw.thscode,
          adjust: e.raw.adjust,
          bar_count: e.raw.bar_count,
          technicals: e.raw.technicals || null,
          bars: (e.raw.bars || []).slice(-30)
        }
      };
    }
    return e;
  });
}

function slimReportForCheckpoint(report) {
  if (!report) return null;
  const copy = structuredClone(report);
  if (copy.chart) {
    copy.chart = { ...copy.chart, bars: (copy.chart.bars || []).slice(-30), bars1y: undefined };
  }
  return copy;
}

export class FileStore {
  constructor(filePath = path.join(CONFIG.dataDir, 'store.json'), quotaStore = null) {
    this.filePath = filePath;
    this.quotaStore = quotaStore; // Optional shared global quota store across all tenants
    this.state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && parsed.memory && Array.isArray(parsed.threads)) {
          // Recover any interrupted in-flight threads after restart
          for (const t of parsed.threads) {
            if (t.status === 'PLANNING' || t.status === 'EXECUTING') {
              t.status = 'STOPPED';
            }
          }
          return parsed;
        }
      }
    } catch {
      // fall through to default
    }
    return structuredClone(DEFAULT_STORE);
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  touchMeta(user = null, { forceSave = false } = {}) {
    if (!user?.id) return;
    const now = new Date().toISOString();
    const cur = this.state.meta || {};
    const changedIdentity = cur.tenantId !== user.id || cur.username !== user.username || Boolean(cur.isGuest) !== Boolean(user.isGuest);
    const lastMs = cur.lastActiveAt ? Date.parse(cur.lastActiveAt) : 0;
    const stale = !Number.isFinite(lastMs) || (Date.now() - lastMs > 60 * 1000);
    if (!changedIdentity && !stale && !forceSave) return;
    this.state.meta = {
      tenantId: user.id,
      username: String(user.username || user.id).slice(0, 32),
      isGuest: Boolean(user.isGuest),
      firstSeenAt: cur.firstSeenAt || now,
      lastActiveAt: now
    };
    this.save();
  }

  getMemory() {
    return this.state.memory;
  }

  updateMemory({ watchlist, preferredCaliber, priority, recall, instructions }) {
    if (typeof instructions === 'string') {
      if (instructions.length > 600) throw Object.assign(new Error('研究偏好最多 600 字'), { statusCode: 400 });
      this.state.memory.instructions = instructions.trim();
      priority = 'auto';
    }
    if (['auto', 'cash', 'event', 'value'].includes(priority)) this.state.memory.priority = priority;
    if (typeof recall === 'boolean') this.state.memory.recall = recall;
    if (Array.isArray(watchlist)) {
      this.state.memory.watchlist = Array.from(
        new Set(
          watchlist
            .map(s => String(s).trim().toUpperCase())
            .filter(s => /^[A-Z0-9.]{4,12}$/.test(s))
        )
      ).slice(0, 25);
    }
    if (typeof preferredCaliber === 'string' && preferredCaliber.trim()) {
      this.state.memory.preferredCaliber = preferredCaliber.trim().slice(0, 120);
    }
    this.save();
    return this.state.memory;
  }

  addThesis({ thscode, name, assumptions, baseline }) {
    const cleanCode = String(thscode || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,8}\.(SH|SZ|BJ)$/.test(cleanCode)) {
      const err = new Error('证券代码格式无效（需如 603127.SH）');
      err.statusCode = 400;
      throw err;
    }
    const clean = (Array.isArray(assumptions) ? assumptions : [])
      .map(s => String(s).trim().slice(0, 140))
      .filter(Boolean);
    if (!clean.length) {
      const err = new Error('跟踪核心逻辑不能为空');
      err.statusCode = 400;
      throw err;
    }

    const cleanName = String(name || cleanCode).trim().slice(0, 30);
    const existingIdx = this.state.memory.theses.findIndex(t => t.thscode === cleanCode);
    const entry = {
      id: existingIdx >= 0 ? this.state.memory.theses[existingIdx].id : `th_${Date.now().toString(36)}`,
      thscode: cleanCode,
      name: cleanName,
      assumptions: clean.slice(0, 4),
      baseline: sanitizeBaseline(baseline),
      createdAt: new Date().toISOString()
    };
    if (existingIdx >= 0) {
      this.state.memory.theses[existingIdx] = entry;
    } else {
      this.state.memory.theses.unshift(entry);
      this.state.memory.theses = this.state.memory.theses.slice(0, 30);
    }
    if (!this.state.memory.watchlist.includes(cleanCode)) {
      this.state.memory.watchlist.unshift(cleanCode);
      this.state.memory.watchlist = this.state.memory.watchlist.slice(0, 25);
    }
    this.save();
    return entry;
  }

  deleteThesis(idOrCode) {
    const key = String(idOrCode || '').trim();
    if (!key) return false;
    const before = this.state.memory.theses.length;
    const removed = this.state.memory.theses.find(t => t.id === key || t.thscode === key.toUpperCase());
    this.state.memory.theses = this.state.memory.theses.filter(t => t.id !== key && t.thscode !== key.toUpperCase());
    if (removed) {
      this.state.memory.watchlist = this.state.memory.watchlist.filter(c => c !== removed.thscode);
      this.save();
    }
    return this.state.memory.theses.length < before;
  }

  recordProactiveFeedback(logId, feedback) {
    const item = this.state.proactiveLog.find(x => x.id === logId);
    if (item) item.userFeedback = feedback;
    const prefs = this.state.memory.proactivePreferences;
    prefs.feedbackHistory.unshift({ logId, feedback, ts: new Date().toISOString() });
    prefs.feedbackHistory = prefs.feedbackHistory.slice(0, 20);
    if (feedback === 'too_noisy') {
      prefs.silenceThresholdPct = Number(Math.min(8.0, (prefs.silenceThresholdPct || 2.0) + 1.0).toFixed(1));
    } else if (feedback === 'helpful') {
      prefs.silenceThresholdPct = Number(Math.max(1.0, (prefs.silenceThresholdPct || 2.0) - 0.2).toFixed(1));
    }
    this.save();
    return { item, proactivePreferences: prefs };
  }

  appendProactiveLog(entry) {
    this.state.proactiveLog.unshift(entry);
    this.state.proactiveLog = this.state.proactiveLog.slice(0, 30);
    this.save();
    return entry;
  }

  listProactiveLog() {
    return this.state.proactiveLog;
  }

  getLatestTradeReview() {
    return this.state.latestTradeReview || null;
  }

  saveTradeReview(review) {
    this.state.latestTradeReview = review;
    this.save();
    return review;
  }

  _ensureQuotaState() {
    if (!this.state.hostedQuota) {
      this.state.hostedQuota = { totalCostCny: 0, totalRuns: 0 };
    }
    return this.state.hostedQuota;
  }

  getHostedQuotaStatus({ totalMaxCostCny = CONFIG.hostedTotalMaxCostCny } = {}) {
    if (this.quotaStore) return this.quotaStore.getHostedQuotaStatus({ totalMaxCostCny });
    const q = this._ensureQuotaState();
    const totalCostCny = Number((q.totalCostCny || 0).toFixed(4));
    const remainingCostCny = Number(Math.max(0, totalMaxCostCny - totalCostCny).toFixed(2));
    const totalExceeded = totalMaxCostCny > 0 && totalCostCny >= totalMaxCostCny;
    return {
      ok: !totalExceeded,
      totalExceeded,
      totalCostCny,
      totalMaxCostCny,
      remainingCostCny,
      totalRuns: q.totalRuns || 0
    };
  }

  recordHostedUsage({ runs = 0, costCny = 0 } = {}) {
    if (this.quotaStore) return this.quotaStore.recordHostedUsage({ runs, costCny });
    const q = this._ensureQuotaState();
    if (runs > 0) {
      q.totalRuns = (q.totalRuns || 0) + runs;
    }
    if (Number.isFinite(costCny) && costCny > 0) {
      q.totalCostCny = Number(((q.totalCostCny || 0) + costCny).toFixed(4));
    }
    this.save();
    return q;
  }

  listThreads() {
    return this.state.threads.map(t => ({
      id: t.id,
      title: t.title,
      goal: t.goal,
      mode: t.mode || 'fast',
      targetThscode: t.report?.targetThscode || t.blackboard?.targetThscode || null,
      targetName: t.report?.targetName || t.blackboard?.targetName || null,
      status: t.status,
      updatedAt: t.updatedAt,
      evidenceCount: t.evidence?.length || 0,
      checkpointCount: t.checkpoints?.length || 0
    }));
  }

  getThread(id) {
    return this.state.threads.find(t => t.id === id) || null;
  }

  createThread({ goal, mode = 'fast', stopRules, faultMode }) {
    const id = `thr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const thread = {
      id,
      title: goal.slice(0, 26),
      goal,
      mode,
      status: 'PLANNING',
      faultMode: faultMode || 'normal',
      stopRules,
      compliance: null,
      blackboard: null,
      plan: [],
      narrative: [],
      messages: [],
      evidence: [],
      trace: [],
      checkpoints: [],
      pendingApproval: null,
      report: null,
      contextStats: {
        compactionCount: 0,
        l1ClearedCount: 0,
        subagentCalls: 0,
        isolatedTokensSaved: 0,
        totalSavedTokens: 0
      },
      telemetry: {
        steps: 0,
        llmCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estCostCny: 0,
        latencyMs: 0
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.state.threads.unshift(thread);
    this.state.threads = this.state.threads.slice(0, 25);
    this.save();
    return thread;
  }

  saveThread(thread) {
    thread.updatedAt = new Date().toISOString();
    const idx = this.state.threads.findIndex(t => t.id === thread.id);
    if (idx >= 0) {
      this.state.threads[idx] = thread;
    } else {
      this.state.threads.unshift(thread);
    }
    this.save();
  }

  saveCheckpoint(thread, label) {
    const seq = (thread._ckptSeq || thread.checkpoints.length) + 1;
    thread._ckptSeq = seq;
    const ckpt = {
      id: `ckpt_${String(seq).padStart(2, '0')}`,
      label,
      ts: new Date().toISOString(),
      status: thread.status,
      researchPath: structuredClone(thread.researchPath || null),
      plan: structuredClone(thread.plan),
      narrative: structuredClone(thread.narrative || []),
      messages: structuredClone(thread.messages),
      evidence: structuredClone(slimEvidenceForCheckpoint(thread.evidence)),
      blackboard: structuredClone(thread.blackboard || null),
      pendingApproval: structuredClone(thread.pendingApproval),
      report: slimReportForCheckpoint(thread.report),
      contextStats: structuredClone(thread.contextStats),
      telemetry: structuredClone(thread.telemetry)
    };
    thread.checkpoints.push(ckpt);
    // Cap stored checkpoints per thread to prevent quadratic JSON bloat
    if (thread.checkpoints.length > 6) {
      thread.checkpoints = thread.checkpoints.slice(-6);
    }
    this.saveThread(thread);
    return ckpt;
  }

  restoreCheckpoint(thread, ckptId) {
    const ckpt = thread.checkpoints.find(c => c.id === ckptId);
    if (!ckpt) return null;
    thread.status = ckpt.status;
    thread.researchPath = structuredClone(ckpt.researchPath || null);
    thread.plan = structuredClone(ckpt.plan);
    thread.narrative = structuredClone(ckpt.narrative || []);
    thread.messages = structuredClone(ckpt.messages);
    thread.evidence = structuredClone(ckpt.evidence);
    thread.blackboard = structuredClone(ckpt.blackboard || null);
    thread.pendingApproval = structuredClone(ckpt.pendingApproval);
    thread.report = structuredClone(ckpt.report);
    thread.contextStats = structuredClone(ckpt.contextStats);
    thread.telemetry = structuredClone(ckpt.telemetry);
    this.saveThread(thread);
    return ckpt;
  }
}

/**
 * Global Hosted Quota Store (shared across ALL registered users & guests so switching accounts
 * can NEVER bypass the ¥10 total hosted budget cap!).
 */
export class GlobalQuotaStore {
  constructor(filePath = path.join(CONFIG.dataDir, 'global_quota.json')) {
    this.filePath = filePath;
    this.state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed.totalCostCny === 'number') return parsed;
      }
    } catch {
      // ignore
    }
    return { totalCostCny: 0, totalRuns: 0 };
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  getHostedQuotaStatus({ totalMaxCostCny = CONFIG.hostedTotalMaxCostCny } = {}) {
    const totalCostCny = Number((this.state.totalCostCny || 0).toFixed(4));
    const remainingCostCny = Number(Math.max(0, totalMaxCostCny - totalCostCny).toFixed(2));
    const totalExceeded = totalMaxCostCny > 0 && totalCostCny >= totalMaxCostCny;
    return {
      ok: !totalExceeded,
      totalExceeded,
      totalCostCny,
      totalMaxCostCny,
      remainingCostCny,
      totalRuns: this.state.totalRuns || 0
    };
  }

  recordHostedUsage({ runs = 0, costCny = 0 } = {}) {
    if (runs > 0) this.state.totalRuns = (this.state.totalRuns || 0) + runs;
    if (Number.isFinite(costCny) && costCny > 0) {
      this.state.totalCostCny = Number(((this.state.totalCostCny || 0) + costCny).toFixed(4));
    }
    this.save();
    return this.state;
  }
}

/**
 * Multi-Tenant Isolated Store Manager:
 * Every registered user or guest session gets its own isolated store file under `.data/tenants/<id>.json`.
 */
export class TenantStoreManager {
  constructor({ dataDir = CONFIG.dataDir, quotaStore = null } = {}) {
    this.dataDir = dataDir;
    this.tenantsDir = path.join(dataDir, 'tenants');
    this.quotaStore = quotaStore || new GlobalQuotaStore(path.join(dataDir, 'global_quota.json'));
    this.cache = new Map();
    this.maxCached = 200;
  }

  getStore(tenantId) {
    const id = String(tenantId || '').trim();
    if (!/^[ug]_[a-f0-9]{12}$/.test(id)) {
      const err = new Error('无效的租户会话标识');
      err.statusCode = 401;
      throw err;
    }
    if (this.cache.has(id)) {
      const val = this.cache.get(id);
      this.cache.delete(id);
      this.cache.set(id, val);
      return val;
    }
    const filePath = path.join(this.tenantsDir, `${id}.json`);
    const store = new FileStore(filePath, this.quotaStore);
    if (this.cache.size >= this.maxCached) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(id, store);
    return store;
  }

  _readTenantState(tenantId) {
    if (this.cache.has(tenantId)) {
      return this.cache.get(tenantId).state;
    }
    const filePath = path.join(this.tenantsDir, `${tenantId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  _listTenantIds() {
    const ids = new Set(this.cache.keys());
    try {
      if (fs.existsSync(this.tenantsDir)) {
        for (const f of fs.readdirSync(this.tenantsDir)) {
          if (f.endsWith('.json')) {
            const id = f.slice(0, -5);
            if (/^[ug]_[a-f0-9]{12}$/.test(id)) ids.add(id);
          }
        }
      }
    } catch {
      // ignore
    }
    return Array.from(ids);
  }

  getAdminOverview(registeredUsers = []) {
    const userById = new Map();
    for (const u of registeredUsers) {
      if (u?.id) userById.set(u.id, u);
    }

    const allIds = new Set([...this._listTenantIds(), ...userById.keys()]);
    const tenants = [];
    const recentThreads = [];
    const stockCounts = new Map();

    let totalThreads = 0;
    let completedThreads = 0;
    let degradedThreads = 0;
    let runningThreads = 0;
    let stoppedThreads = 0;
    let totalTokens = 0;
    let totalEstCostCny = 0;
    let latencySum = 0;
    let latencyCount = 0;
    let activeTenantCount = 0;

    for (const id of allIds) {
      const st = this._readTenantState(id);
      const reg = userById.get(id) || null;
      const isGuest = id.startsWith('g_');
      const username = reg?.username || st?.meta?.username || (isGuest ? `游客_${id.slice(2, 6)}` : id);
      const threads = Array.isArray(st?.threads) ? st.threads : [];
      const memory = st?.memory || {};

      let tenantTokens = 0;
      let tenantCost = 0;
      let latestThreadTs = null;
      let latestGoal = null;

      for (const t of threads) {
        totalThreads += 1;
        if (t.status === 'COMPLETED') completedThreads += 1;
        else if (t.status === 'PLANNING' || t.status === 'EXECUTING') runningThreads += 1;
        else if (t.status === 'STOPPED') stoppedThreads += 1;

        const isDegraded = Boolean(t.report?.degraded) || t.status === 'FAILED' || t.status === 'ERROR';
        if (isDegraded) degradedThreads += 1;

        const tTokens = Number(t.telemetry?.totalTokens || 0);
        const tCost = Number(t.telemetry?.estCostCny || 0);
        const tLat = Number(t.telemetry?.latencyMs || 0);
        tenantTokens += tTokens;
        tenantCost += tCost;
        totalTokens += tTokens;
        totalEstCostCny += tCost;
        if (tLat > 0) {
          latencySum += tLat;
          latencyCount += 1;
        }

        const updatedAt = t.updatedAt || t.createdAt || null;
        if (updatedAt && (!latestThreadTs || updatedAt > latestThreadTs)) {
          latestThreadTs = updatedAt;
          latestGoal = t.goal || t.title || null;
        }

        const targetName = t.report?.targetName || t.blackboard?.targetName || null;
        const targetThscode = t.report?.targetThscode || t.blackboard?.targetThscode || null;
        if (targetName || targetThscode) {
          const sk = targetThscode || targetName;
          const prev = stockCounts.get(sk) || { thscode: targetThscode, name: targetName || targetThscode, count: 0 };
          prev.count += 1;
          stockCounts.set(sk, prev);
        }

        recentThreads.push({
          tenantId: id,
          username,
          isGuest,
          threadId: t.id,
          goal: t.goal || t.title || '',
          mode: t.mode || 'fast',
          status: t.status || 'UNKNOWN',
          degraded: isDegraded,
          degradationReasons: Array.isArray(t.report?.degradationReasons) ? t.report.degradationReasons.slice(0, 3) : [],
          targetName,
          targetThscode,
          headline: t.report?.headline || null,
          qaCount: Array.isArray(t.report?.qaHistory) ? t.report.qaHistory.length : 0,
          steps: Number(t.telemetry?.steps || 0),
          llmCalls: Number(t.telemetry?.llmCalls || 0),
          totalTokens: tTokens,
          estCostCny: Number(tCost.toFixed(4)),
          latencyMs: tLat,
          evidenceCount: Array.isArray(t.evidence) ? t.evidence.length : 0,
          createdAt: t.createdAt || null,
          updatedAt
        });
      }

      if (threads.length > 0 || st?.latestTradeReview) {
        activeTenantCount += 1;
      }

      const lastActiveAt = [latestThreadTs, st?.meta?.lastActiveAt, reg?.createdAt].filter(Boolean).sort().pop() || null;
      tenants.push({
        tenantId: id,
        username,
        isGuest,
        createdAt: reg?.createdAt || st?.meta?.firstSeenAt || null,
        lastActiveAt,
        threadCount: threads.length,
        totalTokens: tenantTokens,
        totalCostCny: Number(tenantCost.toFixed(4)),
        thesisCount: Array.isArray(memory.theses) ? memory.theses.length : 0,
        watchlistCount: Array.isArray(memory.watchlist) ? memory.watchlist.length : 0,
        hasTradeReview: Boolean(st?.latestTradeReview),
        latestGoal
      });
    }

    tenants.sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
    recentThreads.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const topStocks = Array.from(stockCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const registeredCount = tenants.filter(t => !t.isGuest).length;
    const guestCount = tenants.filter(t => t.isGuest).length;

    return {
      generatedAt: new Date().toISOString(),
      hostedQuota: this.quotaStore.getHostedQuotaStatus(),
      summary: {
        totalTenants: tenants.length,
        registeredCount,
        guestCount,
        activeTenantCount,
        totalThreads,
        completedThreads,
        degradedThreads,
        runningThreads,
        stoppedThreads,
        totalTokens,
        totalEstCostCny: Number(totalEstCostCny.toFixed(4)),
        avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0
      },
      topStocks,
      tenants: tenants.slice(0, 200),
      recentThreads: recentThreads.slice(0, 150)
    };
  }

  getAdminThreadDetail(tenantId, threadId, registeredUsers = []) {
    const id = String(tenantId || '').trim();
    if (!/^[ug]_[a-f0-9]{12}$/.test(id)) return null;
    const st = this._readTenantState(id);
    if (!st || !Array.isArray(st.threads)) return null;
    const thread = st.threads.find(t => t.id === threadId);
    if (!thread) return null;

    const reg = registeredUsers.find(u => u.id === id);
    const isGuest = id.startsWith('g_');
    const username = reg?.username || st?.meta?.username || (isGuest ? `游客_${id.slice(2, 6)}` : id);

    return {
      tenant: { tenantId: id, username, isGuest },
      thread: {
        id: thread.id,
        goal: thread.goal,
        mode: thread.mode || 'fast',
        status: thread.status,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        telemetry: thread.telemetry || {},
        contextStats: thread.contextStats || {},
        report: thread.report ? {
          headline: thread.report.headline,
          targetName: thread.report.targetName,
          targetThscode: thread.report.targetThscode,
          degraded: Boolean(thread.report.degraded),
          degradationReasons: thread.report.degradationReasons || [],
          marketStory: thread.report.marketStory || null,
          priceInHeadline: thread.report.priceInHeadline || '',
          qaHistory: thread.report.qaHistory || [],
          valuationModelInputs: thread.report.valuationModel?.inputs || null
        } : null,
        evidence: (thread.evidence || []).map(e => ({
          id: e.id,
          tool: e.tool,
          source: e.source,
          quality: e.quality,
          asOf: e.asOf,
          args: e.args,
          warnings: e.warnings || []
        })),
        trace: (thread.trace || []).slice(-40)
      }
    };
  }
}
