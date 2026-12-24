import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import { FileStore } from '../server/engine/store.mjs';
import { ResearchHarness } from '../server/engine/harness.mjs';
import { evaluateGoalCompliance, auditReportCompliance } from '../server/engine/compliance.mjs';
import { LiveToolRegistry } from '../server/engine/toolRegistry.mjs';
import { analyzeTradesAgainstBars } from '../server/engine/tradeReview.mjs';

function makeTempStore() {
  const f = path.join(os.tmpdir(), `ixb-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  return { store: new FileStore(f), cleanup: () => fs.rmSync(f, { force: true }) };
}

function makeStubTools() {
  const reg = new LiveToolRegistry();
  // Replace network handlers with fast deterministic stubs while preserving real permission tiers & fault logic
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
        source: '扶摇 API', endpoint: '/api/a-share/financials/indicators', asOf: '2026-3',
        unit: '%', caliber: '三季报财务指标', raw: { thscode, report: '2026-3', indicators: { sale_gross_margin: '62.5', index_weighted_avg_roe: '11.2' } }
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
            headline: '寒武纪(688256.SH)估值与公告核验摘要',
            targetThscode: '688256.SH',
            targetName: '寒武纪',
            summary: '已完成行情、估值与公告交叉核验。',
            kpis: [{ label: '最新价', value: '¥888.82', sub: '-0.69%', evidenceId: 'E2', rawField: 'last_price' }],
            bullPoints: [{ text: '三季报公告显示营收增长', evidenceIds: ['E4'] }],
            bearPoints: [{ text: 'PCF_TTM 为负 (-2314.86x)，现金流承压', evidenceIds: ['E3'] }],
            claims: [
              { kind: 'FACT', text: '寒武纪最新价 888.82 元，PE_TTM 134.07 倍。', evidenceIds: ['E2', 'E3'] },
              { kind: 'INFERENCE', text: '高估值倍数与负经营现金流并存，需持续关注盈利兑现节奏。', evidenceIds: ['E3'] },
              { kind: 'UNCERTAINTY', text: '研发投入与下游交付周期存在不确定性。', evidenceIds: [] }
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
    assert.equal(thread.contextStats.l1ClearedCount, 0, '未消费的当前轮工具结果不应被提前清理');

    const ckptBeforeApproval = thread.checkpoints[thread.checkpoints.length - 1].id;
    thread = await harness.resolveApproval({ threadId: thread.id, decision: 'approve' });
    assert.equal(thread.status, 'COMPLETED');
    assert.equal(thread.report.degraded, false);
    assert.equal(thread.report.audit.passed, true);
    assert.equal(thread.evidence.length, 4);
    assert.ok(thread.contextStats.l1ClearedCount >= 1, '已消费的历史轮次工具结果应触发 L1 Tool Result Clearing');

    // Checkpoint restore test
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
              bullPoints: [],
              bearPoints: [],
              claims: [{ kind: 'UNCERTAINTY', text: '部分数据源异常，已降级处理。', evidenceIds: ['E1'] }],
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

test('4. 合规边界：拦截涨跌预测与买卖建议，核验器捕获违规措辞/无证据事实/静默降级', () => {
  const pre = evaluateGoalCompliance('请预测宁德时代明天一定会涨还是跌，并给出直接买入价');
  assert.equal(pre.compliant, false);
  assert.equal(pre.reframed, true);
  assert.ok(pre.hits.length >= 2);

  const badAudit = auditReportCompliance(
    {
      degraded: false,
      claims: [{ kind: 'FACT', text: '明天必涨，强烈推荐买入', evidenceIds: [] }]
    },
    [{ id: 'E1', quality: 'FAILED' }]
  );
  assert.equal(badAudit.passed, false);
  assert.ok(badAudit.issues.some(i => i.code === 'PROHIBITED_ADVICE'));
  assert.ok(badAudit.issues.some(i => i.code === 'UNGROUNDED_FACT'));
  assert.ok(badAudit.issues.some(i => i.code === 'SILENT_DEGRADATION'));
});

test('5. 交易行为复盘：确定性核算追涨杀跌区间分位与做 T 净盈亏', () => {
  const bars = [
    { date: '12-01', open: 100, high: 102, low: 98, close: 100 },
    { date: '12-02', open: 100, high: 120, low: 100, close: 118 },
    { date: '12-05', open: 116, high: 117, low: 101, close: 102 },
    { date: '12-08', open: 103, high: 112, low: 102, close: 110 }
  ];
  const trades = [
    { id: 'T1', date: '2026-12-02', thscode: '688256.SH', name: '测试股', side: 'BUY', price: 118, shares: 100 },
    { id: 'T2', date: '2026-12-05', thscode: '688256.SH', name: '测试股', side: 'SELL', price: 102, shares: 100 },
    { id: 'T3', date: '2026-12-08', thscode: '688256.SH', name: '测试股', side: 'BUY', price: 110, shares: 100 }
  ];
  const res = analyzeTradesAgainstBars(trades, { '688256.SH': bars });
  assert.equal(res.chasingCount, 2, '高位追涨与大涨追回均应被识别');
  assert.equal(res.panicSellCount, 1, '低位杀跌应被识别');
  assert.equal(res.tSummary.pairCount, 1);
  assert.equal(res.tSummary.winCount, 0, '低卖高接做飞应判定为做T失败');
  assert.ok(res.tSummary.netPnlYuan < 0);
});
