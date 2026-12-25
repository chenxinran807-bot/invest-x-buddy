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
  constructor(filePath = path.join(CONFIG.dataDir, 'store.json')) {
    this.filePath = filePath;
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

  getMemory() {
    return this.state.memory;
  }

  updateMemory({ watchlist, preferredCaliber }) {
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
