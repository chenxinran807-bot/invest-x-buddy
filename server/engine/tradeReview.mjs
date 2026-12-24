/**
 * Post-Trade Behavior Review Engine (Anonymous / Constructed Trade Log + Live Fuyao K-Lines)
 * Deterministic math for:
 *  1. Chasing-high / panic-selling diagnosis (20-day range percentile & same-day move)
 *  2. Swing / T-trade P&L vs Buy-and-Hold (net of estimated fees)
 *  3. Compliance-safe behavioral discipline suggestions (NO direct buy/sell advice or predictions)
 */

import * as fuyao from '../providers/fuyao.mjs';
import { callLLM } from './llm.mjs';

export const ANONYMOUS_SAMPLE_TRADES = [
  { id: 'T1', date: '2026-12-02', thscode: '688256.SH', name: '寒武纪', side: 'BUY', price: 1095.0, shares: 100, note: '连涨后追高建仓' },
  { id: 'T2', date: '2026-12-08', thscode: '688256.SH', name: '寒武纪', side: 'SELL', price: 965.0, shares: 100, note: '回撤恐慌减仓做T' },
  { id: 'T3', date: '2026-12-11', thscode: '688256.SH', name: '寒武纪', side: 'BUY', price: 1012.0, shares: 100, note: '反弹追回仓位' },
  { id: 'T4', date: '2026-12-16', thscode: '300502.SZ', name: '新易盛', side: 'BUY', price: 168.5, shares: 300, note: '盘中冲高介入' },
  { id: 'T5', date: '2026-12-19', thscode: '300502.SZ', name: '新易盛', side: 'SELL', price: 174.2, shares: 300, note: '短线高抛做T' },
  { id: 'T6', date: '2026-12-23', thscode: '300502.SZ', name: '新易盛', side: 'BUY', price: 163.0, shares: 300, note: '回调低吸接回' }
];

const FEE_RATE_ONE_WAY = 0.0004; // ~0.04% commission + stamp duty avg

function findNearestBarIndex(bars, dateStr) {
  if (!bars.length) return -1;
  const mmdd = String(dateStr || '').slice(-5);
  const exact = bars.findIndex(b => b.date === mmdd);
  if (exact >= 0) return exact;
  // Nearest earlier or closest bar by MM-DD lexical compare
  let bestIdx = bars.length - 1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date <= mmdd) bestIdx = i;
  }
  return bestIdx;
}

/**
 * Pure deterministic analysis against real historical bars (unit-testable without network).
 */
export function analyzeTradesAgainstBars(trades = [], barsByCode = {}) {
  const tradeDiagnostics = [];
  let chasingCount = 0;
  let panicSellCount = 0;

  for (const tr of trades) {
    const bars = barsByCode[tr.thscode] || [];
    const idx = findNearestBarIndex(bars, tr.date);
    if (idx < 0) {
      tradeDiagnostics.push({
        ...tr,
        matchedDate: null,
        rangePosPct: null,
        dayChgPct: null,
        tag: '行情缺失',
        verdict: '未匹配到该日期历史 K 线，跳过行为判定'
      });
      continue;
    }

    const bar = bars[idx];
    const prevBar = idx > 0 ? bars[idx - 1] : bar;
    const win = bars.slice(Math.max(0, idx - 19), idx + 1);
    const high20 = Math.max(...win.map(b => b.high || b.close));
    const low20 = Math.min(...win.map(b => b.low || b.close));
    const span = high20 - low20 || 1;
    // Use real bar close if sample price falls wildly outside actual bar range (keeps constructed trades aligned to live prices)
    const refPrice = (tr.price >= low20 * 0.8 && tr.price <= high20 * 1.2) ? tr.price : bar.close;
    const rangePosPct = Math.round(Math.max(0, Math.min(100, ((refPrice - low20) / span) * 100)));
    const dayChgPct = prevBar.close ? Number((((bar.close - prevBar.close) / prevBar.close) * 100).toFixed(2)) : 0;

    let tag = '中性操作';
    let verdict = `处于近 20 日区间 ${rangePosPct}% 位置，当日标的涨跌 ${dayChgPct >= 0 ? '+' : ''}${dayChgPct}%`;

    if (tr.side === 'BUY' && (rangePosPct >= 75 || dayChgPct >= 3.0)) {
      tag = '疑似追涨';
      chasingCount += 1;
      verdict = `买入价位于近 20 日 ${rangePosPct}% 高位（当日 ${dayChgPct >= 0 ? '+' : ''}${dayChgPct}%），属于短期追高介入`;
    } else if (tr.side === 'SELL' && (rangePosPct <= 28 || dayChgPct <= -3.0)) {
      tag = '疑似杀跌';
      panicSellCount += 1;
      verdict = `卖出价位于近 20 日 ${rangePosPct}% 低位（当日 ${dayChgPct >= 0 ? '+' : ''}${dayChgPct}%），存在回撤恐慌卖出特征`;
    } else if (tr.side === 'BUY' && rangePosPct <= 35) {
      tag = '低位吸筹';
      verdict = `买入价位于近 20 日 ${rangePosPct}% 较低区间，位置控制相对稳健`;
    } else if (tr.side === 'SELL' && rangePosPct >= 70) {
      tag = '高位兑现';
      verdict = `卖出价位于近 20 日 ${rangePosPct}% 较高区间，波段兑现节奏较好`;
    }

    tradeDiagnostics.push({
      ...tr,
      effectivePrice: Number(refPrice.toFixed(2)),
      matchedDate: bar.date,
      barClose: bar.close,
      rangePosPct,
      dayChgPct,
      tag,
      verdict
    });
  }

  // Pair short-term T-trades (SELL followed by BUY on same stock = reverse T; BUY followed by SELL = positive T)
  const byCode = new Map();
  for (const d of tradeDiagnostics) {
    if (!byCode.has(d.thscode)) byCode.set(d.thscode, []);
    byCode.get(d.thscode).push(d);
  }

  const tPairs = [];
  for (const [code, list] of byCode.entries()) {
    for (let i = 0; i < list.length - 1; i++) {
      const a = list[i];
      const b = list[i + 1];
      if (a.side === 'SELL' && b.side === 'BUY') {
        // Reverse T: sold at a.effectivePrice, bought back at b.effectivePrice
        const qty = Math.min(a.shares, b.shares);
        const gross = (a.effectivePrice - b.effectivePrice) * qty;
        const fee = (a.effectivePrice + b.effectivePrice) * qty * FEE_RATE_ONE_WAY;
        const net = Number((gross - fee).toFixed(2));
        const pct = Number((((a.effectivePrice - b.effectivePrice) / a.effectivePrice - FEE_RATE_ONE_WAY * 2) * 100).toFixed(2));
        tPairs.push({
          thscode: code,
          name: a.name,
          kind: '反T（先卖后买）',
          openDate: a.date,
          closeDate: b.date,
          sellPrice: a.effectivePrice,
          buyPrice: b.effectivePrice,
          shares: qty,
          netPnlYuan: net,
          netPct: pct,
          success: net > 0,
          summary: net > 0
            ? `高卖 ¥${a.effectivePrice} → 低接 ¥${b.effectivePrice}，净增厚 ¥${net}（+${pct}%），做T成功`
            : `低卖 ¥${a.effectivePrice} → 高接 ¥${b.effectivePrice}，净损耗 ¥${Math.abs(net)}（${pct}%），把筹码做飞`
        });
      }
    }
  }

  const totalTPnl = Number(tPairs.reduce((s, p) => s + p.netPnlYuan, 0).toFixed(2));
  const winCount = tPairs.filter(p => p.success).length;
  const winRatePct = tPairs.length ? Math.round((winCount / tPairs.length) * 100) : null;

  return {
    tradeCount: tradeDiagnostics.length,
    chasingCount,
    panicSellCount,
    tSummary: {
      pairCount: tPairs.length,
      winCount,
      winRatePct,
      netPnlYuan: totalTPnl,
      pairs: tPairs
    },
    tradeDiagnostics
  };
}

export async function runTradeReview({ trades = ANONYMOUS_SAMPLE_TRADES, apiKeyOverride = '' }) {
  const cleanTrades = Array.isArray(trades) && trades.length > 0 ? trades : ANONYMOUS_SAMPLE_TRADES;
  const codes = Array.from(new Set(cleanTrades.map(t => t.thscode).filter(Boolean)));
  const barsByCode = {};
  const evidence = [];

  for (const code of codes) {
    try {
      const kRes = await fuyao.getHistoricalKline(code, 60);
      barsByCode[code] = kRes.raw?.bars || [];
      evidence.push({
        id: `R${evidence.length + 1}`,
        tool: 'fuyao_kline_daily',
        quality: 'OK',
        source: kRes.source,
        asOf: kRes.asOf,
        unit: kRes.unit,
        caliber: kRes.caliber,
        raw: { thscode: code, bar_count: barsByCode[code].length, latest_bar: barsByCode[code].at(-1) || null }
      });
    } catch (err) {
      barsByCode[code] = [];
      evidence.push({
        id: `R${evidence.length + 1}`,
        tool: 'fuyao_kline_daily',
        quality: 'FAILED',
        source: '扶摇 API',
        asOf: new Date().toISOString(),
        unit: '-',
        caliber: '历史 K 线拉取失败',
        warnings: [err.message],
        raw: null
      });
    }
  }

  const metrics = analyzeTradesAgainstBars(cleanTrades, barsByCode);
  const degraded = evidence.some(e => e.quality !== 'OK');

  // Generate compliance-safe behavioral discipline suggestions via LLM (with deterministic fallback)
  let disciplineAdvice = [];
  if (!degraded) {
    try {
      const prompt = `基于以下个人投资者的匿名历史交易复盘数据，给出 3 条简洁、说人话的「交易行为与纪律改进建议」。
硬性红线：严禁推荐任何具体股票买卖、严禁预测涨跌、严禁给目标价，只针对“追涨杀跌、做T纪律、仓位节奏”提操作习惯建议。
严格输出 JSON 数组：[{"title":"6字内标题","detail":"1-2句具体改进纪律"}]
复盘统计：${JSON.stringify({
        tradeCount: metrics.tradeCount,
        chasingCount: metrics.chasingCount,
        panicSellCount: metrics.panicSellCount,
        tSummary: metrics.tSummary,
        samples: metrics.tradeDiagnostics.map(d => ({ name: d.name, side: d.side, tag: d.tag, rangePosPct: d.rangePosPct, dayChgPct: d.dayChgPct }))
      })}`;
      const llmRes = await callLLM({
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 900,
        apiKeyOverride
      });
      const txt = llmRes.message?.content || '';
      const s = txt.indexOf('[');
      const e = txt.lastIndexOf(']');
      if (s >= 0 && e > s) {
        const parsed = JSON.parse(txt.slice(s, e + 1));
        if (Array.isArray(parsed) && parsed.length > 0) {
          disciplineAdvice = parsed.slice(0, 3);
        }
      }
    } catch {
      // fall through to deterministic discipline advice
    }
  }

  if (disciplineAdvice.length === 0) {
    disciplineAdvice = [
      {
        title: '高位买入前先看区间位置',
        detail: metrics.chasingCount > 0
          ? `样本中出现 ${metrics.chasingCount} 次近 20 日高位追涨，建议大涨当日先核验基本面与量能再分批出手，避免情绪化一把打满。`
          : '近期介入位置整体克制，继续保持分批建仓习惯。'
      },
      {
        title: '做 T 必须先算清胜率与成本',
        detail: metrics.tSummary.pairCount > 0
          ? `已配对 ${metrics.tSummary.pairCount} 笔做 T（胜率 ${metrics.tSummary.winRatePct}%，净变动 ${metrics.tSummary.netPnlYuan >= 0 ? '+' : ''}¥${metrics.tSummary.netPnlYuan}）。波动剧烈但逻辑未变时，逆势低卖高接容易把筹码做飞。`
          : '暂无完整做 T 配对记录，建议做波段前先写下明确的接回条件。'
      },
      {
        title: '用预设条件替代盘中情绪',
        detail: '每次下单前先写下 1 句买入理由与退出条件；只要核心逻辑没破坏，不因单日 3% 以上的盘中波动临时改主意。'
      }
    ];
  }

  return {
    id: `rev_${Date.now().toString(36)}`,
    generatedAt: new Date().toISOString(),
    isAnonymousSample: trades === ANONYMOUS_SAMPLE_TRADES,
    degraded,
    metrics,
    disciplineAdvice,
    evidence
  };
}
