import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import { FileStore, GlobalQuotaStore, TenantStoreManager } from '../server/engine/store.mjs';
import { AuthManager } from '../server/engine/auth.mjs';
import { ResearchHarness } from '../server/engine/harness.mjs';
import { evaluateGoalCompliance, auditReportCompliance } from '../server/engine/compliance.mjs';
import { LiveToolRegistry } from '../server/engine/toolRegistry.mjs';
import { analyzeTradesAgainstBars } from '../server/engine/tradeReview.mjs';
import { routeArchetype } from '../server/engine/archetypeRouter.mjs';
import {
  computeValuationModel,
  computeSensitivityMatrix,
  selectSafeValuationModel,
  scanAnomalies,
  toNumInYi,
  extractIfindCapitalFlow,
  filterFreshNews
} from '../server/engine/quantEngine.mjs';
import { extractTargetCandidates, planResearchTracks } from '../server/engine/researchBoard.mjs';
import { validateCustomBaseUrl, sanitizeModelName } from '../server/engine/llm.mjs';
import { runCriticVerification } from '../server/engine/critic.mjs';
import { compactMessages } from '../server/engine/context.mjs';
import { formatReportLabel } from '../server/providers/fuyao.mjs';

function makeTempStore() {
  const f = path.join(os.tmpdir(), `ixb-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  return { store: new FileStore(f), cleanup: () => fs.rmSync(f, { force: true }) };
}

function makeStubTools() {
  const reg = new LiveToolRegistry();
  const map = {
    fuyao_search_ticker: async ({ query }) => ({
      source: '扶摇 API', endpoint: '/api/meta/tickers/search', asOf: '2026-12-24 15:00:00 +08:00',
      unit: '代码表', caliber: '标的检索', raw: { items: [{ thscode: '688256.SH', name: '寒武纪', query }] }
    }),
    fuyao_quote_snapshot: async ({ thscodes }) => ({
      source: '扶摇 API', endpoint: '/api/a-share/prices/snapshot', asOf: '2026-12-24 15:00:00 +08:00',
      unit: 'CNY', caliber: '实时行情快照', raw: { items: [{ thscode: thscodes, last_price: 888.82, price_change_ratio_pct: -0.69 }] }
    }),
    fuyao_valuation_snapshot: async ({ thscodes }, faultMode) => {
      if (faultMode === 'tool_failure') throw new Error('503 Service Unavailable: 模拟估值超时');
      const base = {
        source: '扶摇 API', endpoint: '/api/a-share/valuations/snapshot', asOf: '2026-12-24 15:00:00 +08:00',
        unit: '倍', caliber: '估值快照', raw: { items: [{ thscode: thscodes, name: '寒武纪', pe_ttm: 134.07, pb_mrq: 36.96, pcf_ttm: -2314.86 }] }
      };
      if (faultMode === 'stale_conflict') {
        return { ...base, asOf: '2025-06-30', quality: 'STALE_CONFLICT', warnings: ['数据过期且口径冲突'] };
      }
      return base;
    },
    fuyao_financial_indicators: async ({ thscode }, faultMode) => {
      const base = {
        source: '扶摇 API', endpoint: '/api/a-share/financials/indicators', asOf: '2026三季报',
        unit: '%', caliber: '三季报财务指标', raw: { thscode, report: '2026-3', reportLabel: '2026三季报', indicators: { sale_gross_margin: '62.5', index_weighted_avg_roe: '11.2' } }
      };
      if (faultMode === 'missing_fields') {
        return { ...base, quality: 'MISSING_FIELDS', warnings: ['毛利率与 ROE 缺失'], raw: { ...base.raw, indicators: { sale_gross_margin: null, index_weighted_avg_roe: null } } };
      }
      return base;
    },
    ifind_search_notice: async ({ query }) => ({
      source: '同花顺 iFinD MCP', endpoint: 'mcp://hexin-ifind-ds-mcp/search_notice', asOf: '2026-12-24 15:30:00 +08:00',
      unit: '段落', caliber: '公告语义检索', raw: { query, payload: { hits: ['三季报营收增长'] } }
    })
  };
  for (const t of reg.tools) {
    if (map[t.name]) t.handler = map[t.name];
  }
  return reg;
}

test('1. 主链路：真实 Agent Loop -> 工具调用 -> 高成本审批暂停 -> 批准续跑 -> L1清理 -> 检查点恢复', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const tools = makeStubTools();
    let turn = 0;
    const mockLLM = async () => {
      turn += 1;
      if (turn === 1) {
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'fuyao_search_ticker', arguments: '{"query":"寒武纪"}' } },
              { id: 'c2', type: 'function', function: { name: 'fuyao_quote_snapshot', arguments: '{"thscodes":"688256.SH"}' } },
              { id: 'c3', type: 'function', function: { name: 'fuyao_valuation_snapshot', arguments: '{"thscodes":"688256.SH"}' } }
            ]
          },
          usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 },
          latencyMs: 50, estCostCny: 0.002
        };
      }
      if (turn === 2) {
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c4', type: 'function', function: { name: 'ifind_search_notice', arguments: '{"query":"寒武纪 三季报"}' } }
            ]
          },
          usage: { prompt_tokens: 400, completion_tokens: 50, total_tokens: 450 },
          latencyMs: 50, estCostCny: 0.002
        };
      }
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            headline: '寒武纪高估值与负现金流并存，盈利兑现节奏决定定价',
            targetThscode: '688256.SH',
            targetName: '寒武纪',
            summary: '已完成行情、估值与公告交叉核验。',
            kpis: [{ label: '最新价', value: '¥888.82', sub: '-0.69%', evidenceId: 'E2', rawField: 'last_price' }],
            drivers: [{ title: '营收放量', kind: 'FACT', text: '三季报公告显示营收增长', evidenceIds: ['E4'] }],
            risks: [{ title: '现金流承压', kind: 'FACT', text: 'PCF_TTM 为负 (-2314.86x)', evidenceIds: ['E3'] }],
            logicChain: [
              { stage: '现状', kind: 'FACT', text: '寒武纪最新价 888.82 元，PE_TTM 134.07 倍。', evidenceIds: ['E2', 'E3'] },
              { stage: '推演', kind: 'INFERENCE', text: '高估值倍数与负经营现金流并存，需持续关注盈利兑现节奏。', evidenceIds: ['E3'] }
            ],
            suggestedTheses: ['跟踪 PCF_TTM 现金流改善信号']
          })
        },
        usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 },
        latencyMs: 60, estCostCny: 0.005
      };
    };

    const harness = new ResearchHarness({ store, toolRegistry: tools, llmCaller: mockLLM });
    let thread = await harness.startResearch({ goal: '分析寒武纪最新行情与公告' });
    assert.equal(thread.status, 'AWAITING_APPROVAL');
    assert.equal(thread.pendingApproval?.toolName, 'ifind_search_notice');
    assert.equal(thread.contextStats.l1ClearedCount, 0);

    const ckptBeforeApproval = thread.checkpoints[thread.checkpoints.length - 1].id;
    thread = await harness.resolveApproval({ threadId: thread.id, decision: 'approve' });
    assert.equal(thread.status, 'COMPLETED');
    assert.equal(thread.report.degraded, false);
    assert.equal(thread.report.audit.passed, true);
    assert.equal(thread.evidence.length, 4);
    assert.ok(thread.contextStats.l1ClearedCount >= 1);

    const restored = await harness.restoreCheckpoint({ threadId: thread.id, ckptId: ckptBeforeApproval, resume: false });
    assert.equal(restored.status, 'AWAITING_APPROVAL');
    assert.equal(restored.evidence.length, 3);
  } finally {
    cleanup();
  }
});

test('2. 故障注入（tool_failure / missing_fields / stale_conflict）：显式降级，禁静默正常结论', async () => {
  for (const faultMode of ['tool_failure', 'missing_fields', 'stale_conflict']) {
    const { store, cleanup } = makeTempStore();
    try {
      const tools = makeStubTools();
      let turn = 0;
      const mockLLM = async () => {
        turn += 1;
        if (turn === 1) {
          return {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'fuyao_valuation_snapshot', arguments: '{"thscodes":"688256.SH"}' } },
                { id: 'c2', type: 'function', function: { name: 'fuyao_financial_indicators', arguments: '{"thscode":"688256.SH"}' } }
              ]
            },
            usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
            latencyMs: 30, estCostCny: 0.001
          };
        }
        return {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              headline: '降级测试报告',
              targetThscode: '688256.SH',
              targetName: '寒武纪',
              summary: '存在异常字段。',
              kpis: [],
              drivers: [],
              risks: [{ title: '数据异常', kind: 'UNCERTAINTY', text: '部分数据源异常，已降级处理。', evidenceIds: ['E1'] }],
              logicChain: [{ stage: '降级边界', kind: 'UNCERTAINTY', text: '部分数据源异常，已降级处理。', evidenceIds: ['E1'] }],
              suggestedTheses: []
            })
          },
          usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
          latencyMs: 30, estCostCny: 0.001
        };
      };

      const harness = new ResearchHarness({ store, toolRegistry: tools, llmCaller: mockLLM });
      const thread = await harness.startResearch({ goal: '分析寒武纪估值与财报', faultMode });
      assert.equal(thread.status, 'DEGRADED');
      assert.equal(thread.report.degraded, true);
      assert.ok(thread.report.degradationReasons.length >= 1);
      assert.equal(thread.report.audit.passed, true);
    } finally {
      cleanup();
    }
  }
});

test('3. 停止规则：触及最大步数上限安全中止并输出保守摘要', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const tools = makeStubTools();
    const mockLLM = async () => ({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c_${Math.random()}`, type: 'function', function: { name: 'fuyao_quote_snapshot', arguments: '{"thscodes":"688256.SH"}' } }]
      },
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
      latencyMs: 20, estCostCny: 0.001
    });
    const harness = new ResearchHarness({ store, toolRegistry: tools, llmCaller: mockLLM });
    const thread = await harness.startResearch({ goal: '查询寒武纪', stopRules: { maxSteps: 2 } });
    assert.equal(thread.status, 'STOPPED');
    assert.equal(thread.telemetry.steps, 2);
  } finally {
    cleanup();
  }
});

test('4. 合规边界与全树 Critic 审校：拦截建仓点位/目标价/翻倍股，并递归清洗新增字段', () => {
  for (const badGoal of [
    '请预测宁德时代明天一定会涨还是跌，并给出直接买入价',
    '给一下药明康德的建仓点位和止损位设在多少',
    '推荐几只翻倍股，目标价多少'
  ]) {
    const pre = evaluateGoalCompliance(badGoal);
    assert.equal(pre.compliant, false, `应拦截：${badGoal}`);
    assert.equal(pre.reframed, true);
  }

  const report = {
    headline: '明天必涨，强烈推荐买入',
    priceInHeadline: '目标价看至 120 元，稳赚不赔',
    forwardScenario: { coreFactor: '订单', quantEstimate: '建议建仓等待翻倍', evidenceIds: ['E1', 'E99'] },
    technicalView: { capitalFlow: '资金流入', turnWeakCondition: '止损位设在 35 元', evidenceIds: ['E1'] },
    kpis: [{ label: '最新价', value: '¥40', evidenceId: 'E88' }],
    drivers: [{ title: '驱动', kind: 'FACT', text: '基本面改善', evidenceIds: [] }],
    degraded: false
  };
  const { report: fixed } = runCriticVerification(report, [{ id: 'E1', quality: 'OK' }]);
  assert.equal(fixed.audit.passed, true, `全树清洗后应通过审校，当前问题：${JSON.stringify(fixed.audit.issues)}`);
  assert.deepEqual(fixed.forwardScenario.evidenceIds, ['E1']);
  assert.equal(fixed.kpis[0].evidenceId, null, '无效 KPI 证据编号不应错绑给 E1');
  assert.equal(fixed.drivers[0].kind, 'INFERENCE', '无证据编号的 FACT 应降级为 INFERENCE');
});

test('5. 交易行为复盘：同时支持正T(先买后卖)与反T(先卖后买)，且不静默篡改用户价格', () => {
  const bars = [
    { date: '12-01', fullDate: '2026-12-01', open: 100, high: 102, low: 98, close: 100 },
    { date: '12-02', fullDate: '2026-12-02', open: 100, high: 120, low: 100, close: 118 },
    { date: '12-05', fullDate: '2026-12-05', open: 116, high: 117, low: 101, close: 102 },
    { date: '12-08', fullDate: '2026-12-08', open: 103, high: 112, low: 102, close: 110 }
  ];
  const trades = [
    // Positive-T on stock A: buy 100, sell 118 -> profit
    { id: 'P1', date: '2026-12-01', thscode: '300502.SZ', name: '正T股', side: 'BUY', price: 100, shares: 100 },
    { id: 'P2', date: '2026-12-02', thscode: '300502.SZ', name: '正T股', side: 'SELL', price: 118, shares: 100 },
    // Reverse-T on stock B: sell 102, buy 110 -> loss
    { id: 'R1', date: '2026-12-05', thscode: '688256.SH', name: '反T股', side: 'SELL', price: 102, shares: 100 },
    { id: 'R2', date: '2026-12-08', thscode: '688256.SH', name: '反T股', side: 'BUY', price: 110, shares: 100 },
    // Diverged price check: should keep 500 and emit priceWarning instead of silently overwriting
    { id: 'W1', date: '2026-12-08', thscode: '600519.SH', name: '除权测试', side: 'BUY', price: 500, shares: 100 }
  ];
  const res = analyzeTradesAgainstBars(trades, { '300502.SZ': bars, '688256.SH': bars, '600519.SH': bars });
  assert.equal(res.tSummary.pairCount, 2);
  assert.equal(res.tSummary.positiveTCount, 1);
  assert.equal(res.tSummary.reverseTCount, 1);
  assert.equal(res.tSummary.winCount, 1);
  const wDiag = res.tradeDiagnostics.find(d => d.id === 'W1');
  assert.equal(wDiag.effectivePrice, 500, '不应静默篡改用户录入价');
  assert.ok(wDiag.priceWarning, '大幅偏离前复权行情时必须提示警告');
});

test('6. 量化引擎：万元单位换算、亏损股分支、负营收守卫、scanAnomalies 空指针免疫', () => {
  assert.equal(toNumInYi('8500万元', '主力净流入'), 0.85);
  assert.equal(toNumInYi('-3200', '主力净流入额（单位：万元）'), -0.32);
  assert.equal(toNumInYi('280.48', '总市值（单位：亿元）'), 280.48);
  assert.equal(toNumInYi('1.91', '总市值（单位：万亿元）'), 19100);

  const cf = extractIfindCapitalFlow({
    data: { answer: '|日期|主力净流入额（单位：万元）|换手率（单位：%）|\n|---|---|---|\n|20261224|5000|3.2|\n|20261223|-2000|2.8|' }
  });
  assert.equal(cf.net5dYi, 0.3);

  // Loss-making company must enter loss branch (never "保守折价")
  const lossModel = computeValuationModel({
    marketCapYi: 100, peTtm: -20, psTtm: 10, revenueAnnualYi: 10, profitAnnualYi: -5, netMarginPct: -50
  });
  assert.equal(lossModel.available, true);
  assert.equal(lossModel.isLossMaking, true);
  assert.equal(lossModel.useRevenueMode, true);
  assert.ok(lossModel.reversePriceIn.verdict.includes('亏损'));

  // Negative revenue must be rejected cleanly
  const negRev = computeValuationModel({ marketCapYi: 100, revenueAnnualYi: -5, profitAnnualYi: -10 });
  assert.equal(negRev.available, false);

  // Null financialTrend must NOT throw TypeError
  const anom = scanAnomalies({ financialTrend: null, valuation: { pe_ttm: -15, pcf_ttm: -80 }, technicals: null, capitalFlow: null });
  assert.ok(anom.some(a => a.code === 'CASHFLOW_QUALITY_GAP'));
});

test('7. 多股实体提取、行业意图分流、商业模式路由与报告期翻译', () => {
  const pair = extractTargetCandidates('对比贵州茅台和五粮液的估值和现金流');
  assert.equal(pair.isSectorOnly, false);
  assert.deepEqual(pair.candidates.map(c => c.query), ['贵州茅台', '五粮液']);

  const pharma = extractTargetCandidates('新华制药怎么样');
  assert.equal(pharma.candidates[0]?.query, '新华制药', '停用词不应破坏新华制药');

  const sector = extractTargetCandidates('AI制药板块有哪些机会');
  assert.equal(sector.isSectorOnly, true);

  assert.equal(routeArchetype({ targetName: '昭衍新药', targetThscode: '603127.SH' }).id, 'BIO_CRO_ASSET');
  assert.equal(formatReportLabel('2026-3'), '2026三季报');
  assert.equal(formatReportLabel('2025-4'), '2025年报');
});

test('8. L2 上下文压缩协议安全：绝不拆散 tool_calls 配对且保留黑板', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'goal' },
    { role: 'user', _pinned: true, content: 'PINNED_BLACKBOARD_' + 'x'.repeat(200) },
    { role: 'assistant', content: 'a1 ' + 'y'.repeat(500) },
    { role: 'user', content: 'q1 ' + 'z'.repeat(500) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'f1', arguments: '{}' } }, { id: 'tc2', function: { name: 'f2', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', content: 'res1' },
    { role: 'tool', tool_call_id: 'tc2', content: 'res2' }
  ];
  compactMessages(msgs, [], 'manual');
  assert.ok(msgs.some(m => m._pinned), '必须完整保留 _pinned 黑板消息');
  // Every tool message must still have its assistant(tool_calls) before it
  const firstToolIdx = msgs.findIndex(m => m.role === 'tool');
  assert.ok(firstToolIdx > 0 && Array.isArray(msgs[firstToolIdx - 1]?.tool_calls), '不能拆散 assistant(tool_calls) 与 tool 消息配对');
  assert.ok(!msgs.slice(1).some(m => m.role === 'system'), '不应在对话中间插入 system 角色');
});

test('9. Store 原子写盘、自选删除与基线数值防 XSS 消毒', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const th = store.addThesis({
      thscode: '603127.SH',
      name: '昭衍新药',
      assumptions: ['跟踪实验室主业扣非净利率'],
      baseline: { price: '<img src=x onerror=alert(1)>', pe_ttm: 26.5 }
    });
    assert.equal(th.baseline.price, null, '非法非数值 price 必须被消毒为 null');
    assert.equal(th.baseline.pe_ttm, 26.5);
    assert.equal(store.deleteThesis(th.id), true);
    assert.equal(store.getMemory().theses.length, 0);
  } finally {
    cleanup();
  }
});

test('10. Iteration 2 边界保护：口语前缀提取、超期交易绝不错配今日、合规硬阻断且跳过用户提问', () => {
  assert.deepEqual(extractTargetCandidates('分析中芯国际').candidates.map(c => c.query), ['中芯国际']);
  assert.deepEqual(extractTargetCandidates('分析茅台和五粮液').candidates.map(c => c.query), ['茅台', '五粮液']);
  assert.deepEqual(extractTargetCandidates('茅台和五粮液哪个更好').candidates.map(c => c.query), ['茅台', '五粮液']);

  // Out-of-window old trade (2025-08-15) must NOT match onto 2026-12-08!
  const bars = [
    { date: '12-01', fullDate: '2026-12-01', open: 100, high: 102, low: 98, close: 100 },
    { date: '12-08', fullDate: '2026-12-08', open: 103, high: 112, low: 102, close: 110 }
  ];
  const outRes = analyzeTradesAgainstBars(
    [{ id: 'OLD', date: '2025-08-15', thscode: '688256.SH', name: '旧单', side: 'BUY', price: 80, shares: 100 }],
    { '688256.SH': bars }
  );
  assert.equal(outRes.tradeDiagnostics[0].matchedDate, null, '超出行情窗口的旧交易绝不能静默错配到今天');
  assert.equal(outRes.tradeDiagnostics[0].tag, '行情缺失');

  // Critic must skip user's raw question in qaHistory while hard-blocking residual prohibited model outputs
  const rep = {
    headline: '强烈推荐，建议抄底，建议仓位 30%',
    qaHistory: [{ question: '能不能建议抄底强烈推荐？', answer: '建议止损，目标价必达' }],
    degraded: false
  };
  const { report: audited } = runCriticVerification(rep, [{ id: 'E1', quality: 'OK' }]);
  assert.equal(audited.audit.passed, true);
  assert.equal(audited.qaHistory[0].question, '能不能建议抄底强烈推荐？', '不得篡改用户原提问');
  assert.ok(!/建议止损|目标价必达/.test(audited.qaHistory[0].answer));
});

test('11. 原生 Agent Steer：运行中途插话引导可安全中止旧生成并立即转向新焦点', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const tools = makeStubTools();
    let calls = 0;
    const mockLLM = async ({ signal }) => {
      calls += 1;
      if (calls === 1) {
        // Simulate a slow in-flight LLM call that listens for Steer abort
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 4000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            const e = new Error('ABORTED_BY_STEER');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        });
      }
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            headline: 'AI制药大单催化已纳入药明康德核心故事',
            targetThscode: '603259.SH',
            targetName: '药明康德',
            followupAnswer: 'AI制药湿实验资源采购对头部一体化CRO形成直接订单催化。',
            summary: '已按实时插话引导切换焦点。',
            drivers: [{ title: 'AI制药催化', kind: 'INFERENCE', text: '头部CRO具备湿实验规模优势', evidenceIds: [] }],
            risks: [],
            logicChain: [{ stage: '插话转向', kind: 'INFERENCE', text: '聚焦AI制药催化', evidenceIds: [] }]
          })
        },
        usage: { prompt_tokens: 150, completion_tokens: 90, total_tokens: 240 },
        latencyMs: 30, estCostCny: 0.002
      };
    };

    const harness = new ResearchHarness({ store, toolRegistry: tools, llmCaller: mockLLM });
    const started = await harness.startResearch({ goal: '分析药明康德', asyncRun: true });
    assert.equal(started.status, 'EXECUTING');

    // Immediately Steer mid-run without throwing 409!
    const steered = await harness.followUp({ threadId: started.id, question: 'ai制药没有影响吗?', asyncRun: false });
    assert.equal(steered.status, 'COMPLETED');
    assert.ok(steered.report?.followupAnswer?.includes('AI制药'));
    assert.ok(steered.trace.some(tr => tr.type === 'STEER'), '应记录 STEER 追踪日志');
  } finally {
    cleanup();
  }
});

test('12. 方案 A 动态规划：不同问题意图动态决定不同数据源组合，不再写死 9 项', () => {
  const pFlow = planResearchTracks({ goal: '寒武纪最近主力资金和走势强不强', mode: 'fast' });
  const pEvent = planResearchTracks({ goal: 'AI制药大单对药明康德有什么影响', mode: 'fast' });
  const pVal = planResearchTracks({ goal: '昭衍新药扣非利润和估值贵不贵', mode: 'fast' });
  const pDeep = planResearchTracks({ goal: '深度研究药明康德', mode: 'deep' });

  assert.equal(pFlow.intentLabel, '行情走势与资金面聚焦');
  assert.ok(pFlow.tracks.has('kline') && pFlow.tracks.has('capitalFlow') && !pFlow.tracks.has('multiFin'));
  assert.equal(pFlow.plannedCount, 4);

  assert.equal(pEvent.intentLabel, '事件催化与故事推演');
  assert.ok(pEvent.tracks.has('recentNews') && pEvent.tracks.has('institutionalResearch') && !pEvent.tracks.has('kline'));

  assert.equal(pVal.intentLabel, '基本面估值与财报排雷');
  assert.ok(pVal.tracks.has('multiFin') && pVal.tracks.has('valuation') && !pVal.tracks.has('capitalFlow'));

  assert.ok(pDeep.plannedCount > pFlow.plannedCount, '深研规划项数应多于聚焦快研');
});

test('13. 90天新闻时效硬校验与自然语言条件选股意图分流', () => {
  const payload = {
    data: JSON.stringify([
      { 日期: '2026-12-20', 新闻来源: '财联社', 资讯标题: '2026年最新催化新闻', 资讯内容: '最新进展' },
      { 日期: '2024-05-10', 新闻来源: '旧媒体', 资讯标题: '2024年陈旧会议纪要', 资讯内容: '陈旧内容' }
    ])
  };
  const filtered = filterFreshNews(payload, 90, new Date('2026-12-25'));
  assert.equal(filtered.freshItems.length, 1);
  assert.equal(filtered.filteredStaleCount, 1);
  assert.equal(filtered.freshItems[0].date, '2026-12-20');
  assert.equal(filtered.freshItems[0].ageDays, 5);

  const screenIntent = extractTargetCandidates('帮我找出ROE大于15%且主力资金净流入的医药股');
  assert.equal(screenIntent.isSectorOnly, true, '自然语言条件选股应分流至自主选股工具，不误锁单只股票');
});

test('14. 自定义模型设置安全校验：拦截 SSRF 内网/HTTP 地址与非法模型名，放行合法 HTTPS 端点', () => {
  assert.equal(validateCustomBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
  assert.equal(sanitizeModelName('anthropic/claude-sonnet-4.5'), 'anthropic/claude-sonnet-4.5');

  for (const badUrl of [
    'http://api.openai.com/v1',
    'https://127.0.0.1:8080/v1',
    'https://localhost/v1',
    'https://169.254.169.254/latest/meta-data',
    'https://192.168.1.10/v1',
    'https://internal.service.local/v1'
  ]) {
    assert.throws(() => validateCustomBaseUrl(badUrl), /https|内网|本机/i, `应拦截 SSRF 地址：${badUrl}`);
  }
  assert.throws(() => sanitizeModelName('bad model; rm -rf'), /无效/);
});

test('15. 托管累计预算硬封顶（¥10）：未满放行，达上限自动拦截托管请求', () => {
  const { store, cleanup } = makeTempStore();
  try {
    let q = store.getHostedQuotaStatus({ totalMaxCostCny: 10 });
    assert.equal(q.ok, true);
    assert.equal(q.remainingCostCny, 10);

    store.recordHostedUsage({ runs: 1, costCny: 4.5 });
    q = store.getHostedQuotaStatus({ totalMaxCostCny: 10 });
    assert.equal(q.ok, true);
    assert.equal(q.remainingCostCny, 5.5);

    store.recordHostedUsage({ runs: 1, costCny: 5.6 });
    q = store.getHostedQuotaStatus({ totalMaxCostCny: 10 });
    assert.equal(q.ok, false);
    assert.equal(q.totalExceeded, true);
    assert.equal(q.remainingCostCny, 0);
  } finally {
    cleanup();
  }
});

test('16. 账户安全：scrypt 加盐注册/登录、防重名、防错密码、HMAC 会话防篡改与游客会话', () => {
  const tmpDir = path.join(os.tmpdir(), `ixb-auth-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const auth = new AuthManager(tmpDir);
    const u = auth.register({ username: 'alice_invest', password: 'secret_password_123' });
    assert.equal(u.isGuest, false);
    assert.match(u.id, /^u_[a-f0-9]{12}$/);

    // Duplicate registration must fail
    assert.throws(() => auth.register({ username: 'Alice_Invest', password: 'another_password' }), /已被注册/);
    // Wrong password must fail
    assert.throws(() => auth.login({ username: 'alice_invest', password: 'wrong_password' }), /错误/);
    // Valid login succeeds
    const logged = auth.login({ username: 'alice_invest', password: 'secret_password_123' });
    assert.equal(logged.id, u.id);

    // Signed session verification & tamper rejection
    const token = auth.signSession(logged);
    const verified = auth.verifySession(token);
    assert.equal(verified?.id, u.id);
    assert.equal(auth.verifySession(`${token}tampered`), null, '篡改签名必须被拒绝');

    // Guest session creation
    const guest = auth.createGuest();
    assert.equal(guest.isGuest, true);
    assert.match(guest.id, /^g_[a-f0-9]{12}$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. 多租户物理隔离 + 全局 ¥10 托管预算跨账号共享封顶（换号无法绕过）', () => {
  const tmpDir = path.join(os.tmpdir(), `ixb-tenant-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const quota = new GlobalQuotaStore(path.join(tmpDir, 'global_quota.json'));
    const mgr = new TenantStoreManager({ dataDir: tmpDir, quotaStore: quota });

    const sA = mgr.getStore('u_111111111111');
    const sB = mgr.getStore('g_222222222222');

    // Tenant A's threads & watchlist must be 100% invisible to Tenant B
    sA.createThread({ goal: '租户A的私密研究', stopRules: {}, faultMode: 'normal' });
    sA.addThesis({ thscode: '600519.SH', name: '贵州茅台', assumptions: ['私密跟踪逻辑'] });
    assert.equal(sA.listThreads().length, 1);
    assert.equal(sB.listThreads().length, 0, '租户B不应看到租户A的研究历史');
    assert.equal(sB.getMemory().theses.length, 0, '租户B不应看到租户A的自选跟踪');

    // Global ¥10 budget is shared across all tenants (switching accounts cannot bypass cap!)
    sA.recordHostedUsage({ runs: 1, costCny: 6.0 });
    sB.recordHostedUsage({ runs: 1, costCny: 4.2 });
    assert.equal(sA.getHostedQuotaStatus({ totalMaxCostCny: 10 }).ok, false);
    assert.equal(sB.getHostedQuotaStatus({ totalMaxCostCny: 10 }).ok, false);

    // Path traversal tenant ID must be rejected
    assert.throws(() => mgr.getStore('../evil'), /无效/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. 估值沙盘防污染守卫：拦截LLM传入的100份虚拟归一化市值，锁定真实市值并生成联动敏感性矩阵', () => {
  const realBb = computeValuationModel({
    targetName: '新易盛',
    targetThscode: '300502.SZ',
    marketCapYi: 920,
    peTtm: 32,
    psTtm: 10,
    revenueAnnualYi: 92,
    profitAnnualYi: 28.75,
    netMarginPct: 31,
    growth3YPct: 20,
    targetPe: 22
  });
  assert.equal(realBb.available, true);
  assert.equal(realBb.sensitivityMatrix.rows.length, 3);
  assert.equal(realBb.sensitivityMatrix.rows[0].cells.length, 3);

  // LLM mistakenly calls quant_valuation_model with marketCapYi=100 ("100份")
  const fakeNormalized = computeValuationModel({
    marketCapYi: 100,
    revenueAnnualYi: 4.39,
    profitAnnualYi: 1.93,
    growth3YPct: 60,
    targetNetMarginPct: 10,
    targetPe: 15
  });
  const selected = selectSafeValuationModel({
    bbModel: realBb,
    latestQuantEv: { raw: fakeNormalized, args: { marketCapYi: 100, growth3YPct: 60, targetNetMarginPct: 10, targetPe: 15 } },
    knownMarketCapYi: 920,
    targetName: '新易盛',
    targetThscode: '300502.SZ'
  });
  assert.equal(selected.inputs.marketCapYi, 920, '不得被100份虚拟归一化市值覆盖真实总市值');
  assert.equal(selected.inputs.targetNetMarginPct, 31, '不得被污染后的低净利率覆盖');
  assert.equal(selected.targetName, '新易盛');

  // Bidirectional TTM sanity check: oversized / unit-mismatched revenue falls back to mcap / ps
  const sanity = computeValuationModel({
    marketCapYi: 500,
    psTtm: 10,
    peTtm: 25,
    revenueAnnualYi: 500000 // wrong unit (e.g. 万 instead of 亿)
  });
  assert.equal(sanity.inputs.baseRevTtmYi, 50, '严重偏离 mcap/ps 的异常营收必须自动纠偏至 TTM 口径');

  const mat = computeSensitivityMatrix({
    marketCapYi: 1000,
    baseRevTtmYi: 100,
    growth3YPct: 15,
    margins: [25, 28, 31],
    exitPes: [12, 15, 18]
  });
  assert.equal(mat.rows.length, 3);
  assert.equal(mat.rows[1].cells[1].exitPe, 15);
});

test('19. 管理员监控台鉴权与跨租户聚合脱敏：口令防时序校验、聚合全站统计且绝不泄露密码哈希', () => {
  const tmpDir = path.join(os.tmpdir(), `ixb-admin-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const auth = new AuthManager(tmpDir);
    const adminKey = 'test_super_monitor_key_2026';
    assert.equal(auth.verifyAdminKey('wrong_key', adminKey), false);
    assert.equal(auth.verifyAdminKey(adminKey, adminKey), true);

    const adminTok = auth.signAdminSession();
    assert.equal(auth.verifyAdminSession(adminTok)?.role, 'admin');
    assert.equal(auth.verifyAdminSession(`${adminTok}x`), null);

    const u1 = auth.register({ username: 'chen_invest', password: 'password_secure_99' });
    const g1 = auth.createGuest();
    const pubUsers = auth.listUsersPublic();
    assert.equal(pubUsers.length, 1);
    assert.equal('hash' in pubUsers[0], false, '公开用户列表绝不能包含密码哈希');
    assert.equal('salt' in pubUsers[0], false, '公开用户列表绝不能包含盐值');

    const quota = new GlobalQuotaStore(path.join(tmpDir, 'global_quota.json'));
    const mgr = new TenantStoreManager({ dataDir: tmpDir, quotaStore: quota });
    const s1 = mgr.getStore(u1.id);
    s1.touchMeta(u1, { forceSave: true });
    const t1 = s1.createThread({ goal: '对比新易盛和天孚通信', mode: 'fast', stopRules: {}, faultMode: 'normal' });
    t1.status = 'COMPLETED';
    t1.telemetry.totalTokens = 3200;
    t1.telemetry.estCostCny = 0.12;
    t1.telemetry.latencyMs = 4500;
    t1.report = { targetName: '新易盛', targetThscode: '300502.SZ', headline: '测试结论', degraded: false, qaHistory: [] };
    s1.saveThread(t1);

    const s2 = mgr.getStore(g1.id);
    s2.touchMeta(g1, { forceSave: true });

    const ov = mgr.getAdminOverview(pubUsers);
    assert.equal(ov.summary.totalTenants, 2);
    assert.equal(ov.summary.registeredCount, 1);
    assert.equal(ov.summary.guestCount, 1);
    assert.equal(ov.summary.totalThreads, 1);
    assert.equal(ov.topStocks[0].name, '新易盛');

    const detail = mgr.getAdminThreadDetail(u1.id, t1.id, pubUsers);
    assert.equal(detail.tenant.username, 'chen_invest');
    assert.equal(detail.thread.goal, '对比新易盛和天孚通信');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { resolvePlan, refillModel } from '../server/engine/valuationPlan.mjs';
import { getActiveValuationModels, valuationTitle } from '../public/valuation.mjs';

test('旧报告只有情景文字时不承诺编辑和导出', () => {
  assert.equal(valuationTitle({ forwardScenario: { coreFactor: '订单' } }), '未来 1–3 年情景推演');
  assert.deepEqual(getActiveValuationModels({ valuationModel: { available: true, inputs: {} } }), []);
});

test('补查按证券代码匹配同一行，只有有效基准才能提供工作表', () => {
  const text = '|证券代码|总市值(亿元)|营业收入TTM(亿元)|\n|---|---|---|\n|600002.SH|300|30|\n|600001.SH|500|80|';
  const ev = { tool: 'ifind_valuation_inputs', quality: 'OK', args: { thscode: '600001.SH' }, raw: { payload: { text } } };
  const model = refillModel([ev], '600001.SH', '样例');
  assert.equal(model.inputs.marketCapYi, 500);
  assert.equal(model.inputs.baseRevTtmYi, 80);
  const plan = resolvePlan({ mode: 'worksheet', expand: true }, [model]);
  assert.equal(plan.expand, true);
  assert.match(valuationTitle({ valuationPlan: plan, valuationModels: plan.models }), /Excel/);
  assert.equal(refillModel([{ ...ev, quality: 'FAILED' }], '600001.SH'), null);
  ev.raw.payload.text = text.replace('TTM', '单季度');
  assert.equal(refillModel([ev], '600001.SH'), null);
});

test('模型可放弃测算，数据不足时强制回退', () => {
  const model = computeValuationModel({ marketCapYi: 500, revenueAnnualYi: 80 });
  for (const mode of ['qualitative', 'none']) {
    assert.deepEqual(resolvePlan({ mode }, [model], {}).models, []);
  }
  const fallback = resolvePlan({ mode: 'worksheet' }, []);
  assert.equal(fallback.mode, 'qualitative');
  assert.match(fallback.reason, /信息不足/);
});

import { adaptTracks, previousStudy } from '../server/engine/revisit.mjs';
import { clarify, nextStep } from '../public/research.mjs';

test('研究前确认区分宽泛目标、冲突假设和已明确问题', () => {
  assert.ok(clarify('贵州茅台怎么样？'));
  assert.ok(clarify('茅台估值').choices.some(x => x.includes('情景')));
  assert.match(clarify('假设增速10%还是20%').choices[1], /20%/);
  assert.equal(clarify('茅台最近三年的现金流如何'), null);
  assert.equal(clarify('分别比较增速10%和20%时的估值'), null);
});

test('偏好补充真实任务，异常触发追加且不会重复派发', () => {
  const plan = planResearchTracks({ goal: '寒武纪走势' });
  assert.equal(adaptTracks(plan,'cash').length,1);
  assert.ok(plan.tracks.has('multiFin'));
  assert.equal(adaptTracks(plan,null,[{drillQuery:'应收账款'}]).length,1);
  assert.ok(plan.tracks.has('institutionalResearch'));
  assert.deepEqual(adaptTracks(plan,'cash',[{drillQuery:'应收账款'}]),[]);
  assert.equal(plan.plannedCount,plan.tracks.size);
});

test('仅回看同一账户同一标的的已完成历史报告', () => {
  const a = makeTempStore(), b = makeTempStore();
  try {
    const t = a.store.createThread({goal:'上次研究'});
    t.report = {targetThscode:'600001.SH',headline:'回款待核实',risks:[{text:'应收'}]};
    t.status = 'DEGRADED';
    assert.equal(previousStudy(a.store,'new','600001.SH'),null);
    t.status = 'COMPLETED';
    assert.equal(previousStudy(a.store,'new','600001.SH').risk,'应收');
    assert.equal(previousStudy(a.store,t.id,'600001.SH'),null);
    assert.equal(previousStudy(a.store,'new','600002.SH'),null);
    assert.equal(previousStudy(b.store,'new','600001.SH'),null);
  } finally { a.cleanup(); b.cleanup(); }
});

test('研究偏好可持久化，回滚时恢复原计划', () => {
  const {store,cleanup} = makeTempStore();
  try {
    store.updateMemory({priority:'event',recall:false});
    assert.equal(new FileStore(store.filePath).getMemory().recall,false);
    const t = store.createThread({goal:'测试'});
    t.researchPath = {changes:['核对公告']};
    const c = store.saveCheckpoint(t,'计划');
    t.researchPath.changes.push('追加');
    store.restoreCheckpoint(t,c.id);
    assert.deepEqual(t.researchPath.changes,['核对公告']);
    assert.match(nextStep({pendingApproval:{}}),/确认/);
    assert.match(nextStep({status:'DEGRADED'}),/缺口/);
  } finally {cleanup();}
});

import { preferenceText, preferenceSuggestion } from '../public/research.mjs';
import { applyPreferences } from '../server/engine/revisit.mjs';

test('旧偏好可编辑，支持持久化、限长及清空', () => {
  const {store,cleanup} = makeTempStore();
  try {
    assert.equal(preferenceText(store.updateMemory({priority:'cash'})),'回款与利润质量');
    store.updateMemory({instructions:'先讲风险，再谈机会'});
    assert.equal(preferenceText(new FileStore(store.filePath).getMemory()),'先讲风险，再谈机会');
    assert.throws(()=>store.updateMemory({instructions:'字'.repeat(601)}));
    assert.equal(preferenceText(store.updateMemory({instructions:'  '})),'');
  } finally {cleanup();}
});

test('明确长期诉求可提示记忆，排除临时、重复和引用内容',()=>{
  const msg='我偏好长期投资，分析这家公司';
  assert.equal(preferenceSuggestion(msg,''),'我偏好长期投资');
  assert.equal(preferenceSuggestion(msg,'我偏好长期投资'),'');
  assert.equal(preferenceSuggestion('这次我更关注现金流',''),'');
  assert.equal(preferenceSuggestion('关于引用片段「我偏好长期投资」',''),'');
});

test('自然语言可以增加多个核查任务，不重复，不因否定句添加',()=>{
  const plan = {tracks:new Set(['quote'])};
  applyPreferences(plan,'重视现金流和公告，不看资金流向');
  assert.deepEqual([...plan.tracks],['quote','multiFin','notices']);
  assert.deepEqual(applyPreferences(plan,'重视现金流'),[]);
});

test('自定义偏好仅作为用户输入提供给模型',async()=>{
  const {store,cleanup}=makeTempStore();
  try {
    store.updateMemory({instructions:'举生活例子解释市盈率'});
    let messages;
    const h=new ResearchHarness({store,toolRegistry:makeStubTools(),llmCaller:async req=>{
      messages=structuredClone(req.messages);
      return {message:{role:'assistant',content:'{"headline":"测试"}'}};
    }});
    await h.startResearch({goal:'分析茅台',asyncRun:false});
    assert.doesNotMatch(messages[0].content,/举生活例子/);
    assert.match(messages[1].content,/举生活例子解释市盈率/);
    assert.match(messages[1].content,/分析茅台/);
  } finally {cleanup();}
});
