import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, '..', 'seed.json');

const DEFAULT_STORE = {
  memory: {
    watchlist: ['300033.SZ', '688256.SH', '600519.SH'],
    preferredCaliber: 'PE_TTM / PB_MRQ / 经营现金流质量与公告交叉核验',
    proactivePreferences: {
      silenceThresholdPct: 2.0,
      quietWhenNoDelta: true,
      feedbackHistory: []
    },
    theses: [
      {
        id: 'th_seed_1',
        thscode: '688256.SH',
        name: '寒武纪',
        assumptions: [
          '关注高估值倍数（PE_TTM / PS_TTM）与现金流（PCF_TTM）的匹配度变化',
          '跟踪交易所重大公告与定期报告中的盈利拐点信号'
        ],
        baseline: {
          price: null,
          pe_ttm: null,
          latestNoticeSeq: null,
          savedAt: null
        },
        createdAt: new Date().toISOString()
      }
    ]
  },
  threads: [],
  proactiveLog: []
};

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
          return parsed;
        }
      }
      if (this.filePath === path.join(CONFIG.dataDir, 'store.json') && fs.existsSync(SEED_PATH)) {
        const seeded = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
        if (seeded && seeded.memory && Array.isArray(seeded.threads)) {
          return seeded;
        }
      }
    } catch {
      // fall through to default
    }
    return structuredClone(DEFAULT_STORE);
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  getMemory() {
    return this.state.memory;
  }

  updateMemory({ watchlist, preferredCaliber }) {
    if (Array.isArray(watchlist)) {
      this.state.memory.watchlist = Array.from(new Set(watchlist.map(s => String(s).trim().toUpperCase()).filter(Boolean))).slice(0, 20);
    }
    if (typeof preferredCaliber === 'string' && preferredCaliber.trim()) {
      this.state.memory.preferredCaliber = preferredCaliber.trim().slice(0, 120);
    }
    this.save();
    return this.state.memory;
  }

  addThesis({ thscode, name, assumptions, baseline }) {
    const clean = (assumptions || []).map(s => String(s).trim()).filter(Boolean);
    if (!thscode || !clean.length) throw new Error('thscode 与核心假设不能为空');
    const existingIdx = this.state.memory.theses.findIndex(t => t.thscode === thscode);
    const entry = {
      id: existingIdx >= 0 ? this.state.memory.theses[existingIdx].id : `th_${Date.now().toString(36)}`,
      thscode,
      name: name || thscode,
      assumptions: clean.slice(0, 4),
      baseline: baseline || { price: null, pe_ttm: null, latestNoticeSeq: null, savedAt: new Date().toISOString() },
      createdAt: new Date().toISOString()
    };
    if (existingIdx >= 0) {
      this.state.memory.theses[existingIdx] = entry;
    } else {
      this.state.memory.theses.unshift(entry);
    }
    if (!this.state.memory.watchlist.includes(thscode)) {
      this.state.memory.watchlist.unshift(thscode);
    }
    this.save();
    return entry;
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

  listThreads() {
    return this.state.threads.map(t => ({
      id: t.id,
      title: t.title,
      goal: t.goal,
      status: t.status,
      updatedAt: t.updatedAt,
      evidenceCount: t.evidence?.length || 0,
      checkpointCount: t.checkpoints?.length || 0
    }));
  }

  getThread(id) {
    return this.state.threads.find(t => t.id === id) || null;
  }

  createThread({ goal, stopRules, faultMode }) {
    const id = `thr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const thread = {
      id,
      title: goal.slice(0, 26),
      goal,
      status: 'PLANNING',
      faultMode: faultMode || 'normal',
      stopRules,
      compliance: null,
      plan: [],
      messages: [],
      evidence: [],
      trace: [],
      checkpoints: [],
      pendingApproval: null,
      report: null,
      contextStats: {
        compactionCount: 0,
        l1ClearedCount: 0,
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
    this.state.threads = this.state.threads.slice(0, 40);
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
    const ckpt = {
      id: `ckpt_${String(thread.checkpoints.length + 1).padStart(2, '0')}`,
      label,
      ts: new Date().toISOString(),
      status: thread.status,
      plan: structuredClone(thread.plan),
      messages: structuredClone(thread.messages),
      evidence: structuredClone(thread.evidence),
      pendingApproval: structuredClone(thread.pendingApproval),
      report: structuredClone(thread.report),
      contextStats: structuredClone(thread.contextStats),
      telemetry: structuredClone(thread.telemetry)
    };
    thread.checkpoints.push(ckpt);
    this.saveThread(thread);
    return ckpt;
  }

  restoreCheckpoint(thread, ckptId) {
    const ckpt = thread.checkpoints.find(c => c.id === ckptId);
    if (!ckpt) return null;
    thread.status = ckpt.status;
    thread.plan = structuredClone(ckpt.plan);
    thread.messages = structuredClone(ckpt.messages);
    thread.evidence = structuredClone(ckpt.evidence);
    thread.pendingApproval = structuredClone(ckpt.pendingApproval);
    thread.report = structuredClone(ckpt.report);
    thread.contextStats = structuredClone(ckpt.contextStats);
    thread.telemetry = structuredClone(ckpt.telemetry);
    this.saveThread(thread);
    return ckpt;
  }
}
