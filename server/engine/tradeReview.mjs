/**
 * Post-Trade Behavior Review Engine
 * Deterministic math for:
 *  1. Chasing-high / panic-selling diagnosis (20-day range percentile & same-day move)
 *  2. BOTH Positive-T (BUY -> SELL short swing) AND Reverse-T (SELL -> BUY) P&L vs Buy-and-Hold
 *  3. Never silently overwrites user's real price — warns explicitly when price diverges from adjusted bar
 *  4. Natural-language / broker statement parser with DoS caps & strict input validation
 *  5. Full compliance audit on LLM discipline advice & explicit degradation guard (no silent normal output)
 */

import * as fuyao from '../providers/fuyao.mjs';
import { callLLM } from './llm.mjs';
import { sanitizeComplianceText, hasProhibitedOutput } from './compliance.mjs';

export const ANONYMOUS_SAMPLE_TRADES = [
  { id: 'T1', date: '2026-12-02', thscode: '688256.SH', name: '寒武纪', side: 'BUY', price: 1095.0, shares: 100, note: '连涨后追高建仓' },
  { id: 'T2', date: '2026-12-08', thscode: '688256.SH', name: '寒武纪', side: 'SELL', price: 965.0, shares: 100, note: '回撤恐慌减仓做T' },
  { id: 'T3', date: '2026-12-11', thscode: '688256.SH', name: '寒武纪', side: 'BUY', price: 1012.0, shares: 100, note: '反弹追回仓位' },
  { id: 'T4', date: '2026-12-16', thscode: '300502.SZ', name: '新易盛', side: 'BUY', price: 168.5, shares: 300, note: '盘中冲高介入' },
  { id: 'T5', date: '2026-12-19', thscode: '300502.SZ', name: '新易盛', side: 'SELL', price: 174.2, shares: 300, note: '短线高抛正T' },
  { id: 'T6', date: '2026-12-23', thscode: '300502.SZ', name: '新易盛', side: 'BUY', price: 163.0, shares: 300, note: '回调低吸接回' }
];

const FEE_RATE_ONE_WAY = 0.0004;
const MAX_TRADES = 50;
const MAX_CODES = 10;

function sanitizeTradeItem(tr, idx) {
  const code = String(tr?.thscode || '').trim().toUpperCase();
  const price = Number(tr?.price);
  const shares = Math.round(Number(tr?.shares || 100));
  const side = String(tr?.side || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
  const name = String(tr?.name || code || '标的').replace(/[^\u4e00-\u9fa5A-Za-z0-9.*_-]/g, '').slice(0, 20);
  const date = String(tr?.date || '').replace(/[^0-9-]/g, '').slice(0, 10);
  if (!/^[A-Z0-9]{4,8}\.(SH|SZ|BJ)$/.test(code) || !Number.isFinite(price) || price <= 0 || !Number.isFinite(shares) || shares <= 0) {
    return null;
  }
  return {
    id: String(tr?.id || `T${idx + 1}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12),
    date: date || null,
    dateAssumed: Boolean(tr?.dateAssumed || !date),
    thscode: code,
    name: name || code,
    side,
    price: Number(price.toFixed(3)),
    shares: Math.min(shares, 1e7),
    note: String(tr?.note || '').slice(0, 60)
  };
}

export async function parseTradeText(rawText = '') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let arr;
    try {
      arr = JSON.parse(trimmed);
    } catch {
      const err = new Error('JSON 成交记录格式不正确，请改用每行一笔自然语言（如：12-02 寒武纪 买 1095 100股）');
      err.statusCode = 400;
      throw err;
    }
    if (!Array.isArray(arr)) {
      const err = new Error('JSON 成交记录必须是数组格式');
      err.statusCode = 400;
      throw err;
    }
    return arr.slice(0, MAX_TRADES).map(sanitizeTradeItem).filter(Boolean);
  }

  const year = new Date().getFullYear();
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, MAX_TRADES);
  const parsed = [];
  const nameToCodeCache = new Map();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^(日期|时间|date|股票|证券)/i.test(line) && !/\d{2}/.test(line)) continue;

    let date = null;
    let dateAssumed = false;
    const fullDate = line.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
    const shortDate = !fullDate && line.match(/(?:^|\s|,)(\d{1,2})[-/.月](\d{1,2})日?/);
    if (fullDate) {
      date = `${fullDate[1]}-${fullDate[2].padStart(2, '0')}-${fullDate[3].padStart(2, '0')}`;
    } else if (shortDate) {
      date = `${year}-${shortDate[1].padStart(2, '0')}-${shortDate[2].padStart(2, '0')}`;
    } else {
      dateAssumed = true;
    }

    const side = /(卖|减|出|SELL|平仓|高抛)/i.test(line) ? 'SELL' : 'BUY';

    const codeMatch = line.match(/\b(\d{6})(?:\.(SH|SZ|BJ))?\b/i);
    let thscode = null;
    if (codeMatch) {
      const c = codeMatch[1];
      const m = codeMatch[2]?.toUpperCase() || (c.startsWith('6') ? 'SH' : (c.startsWith('0') || c.startsWith('3')) ? 'SZ' : 'BJ');
      thscode = `${c}.${m}`;
    }
    const cnName = line.replace(/(买入|卖出|买|卖|减仓|加仓|建仓|做T|高抛|低吸|股|元|块|年|月|日)/g, ' ')
      .match(/[\u4e00-\u9fa5A-Za-z]{2,8}/)?.[0] || '';

    const stripped = line
      .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, ' ')
      .replace(/(?:^|\s|,)\d{1,2}[-/.月]\d{1,2}日?/g, ' ')
      .replace(/\b\d{6}(?:\.(SH|SZ|BJ))?\b/gi, ' ');
    const nums = (stripped.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter(n => n > 0);
    if (!nums.length) continue;

    let price = nums[0];
    let shares = nums[1] || 100;
    if (nums.length >= 2 && nums[0] >= 100 && nums[0] % 100 === 0 && nums[1] < nums[0] && nums[1] % 100 !== 0) {
      shares = nums[0];
      price = nums[1];
    }

    let name = cnName || thscode || '标的';
    if (!thscode && cnName) {
      if (nameToCodeCache.has(cnName)) {
        const hit = nameToCodeCache.get(cnName);
        thscode = hit.thscode;
        name = hit.name;
      } else if (nameToCodeCache.size < MAX_CODES) {
        try {
          const sRes = await fuyao.searchTicker(cnName);
          const item = sRes.raw?.items?.[0];
          if (item?.thscode) {
            thscode = item.thscode;
            name = item.name || cnName;
            nameToCodeCache.set(cnName, { thscode, name });
          }
        } catch {
          // ignore
        }
      }
    }

    if (thscode) {
      const clean = sanitizeTradeItem({
        id: `U${parsed.length + 1}`,
        date,
        dateAssumed,
        thscode,
        name,
        side,
        price,
        shares
      }, parsed.length);
      if (clean) parsed.push(clean);
    }
  }
  return parsed;
}

function findNearestBarIndex(bars, dateStr) {
  if (!bars.length || !dateStr) return -1;
  const full = String(dateStr).trim();
  const hasFullDates = bars.every(b => Boolean(b.fullDate));
  if (hasFullDates && /^\d{4}-\d{2}-\d{2}$/.test(full)) {
    const firstDate = bars[0].fullDate;
    const lastDate = bars[bars.length - 1].fullDate;
    // Never silently map an out-of-window old trade (e.g., 6 months or 2 years ago) onto today's bar!
    if (full < firstDate || full > lastDate) return -1;
    const exactFull = bars.findIndex(b => b.fullDate === full);
    if (exactFull >= 0) return exactFull;
    let bestIdx = -1;
    for (let i = 0; i < bars.length; i++) {
      if (bars[i].fullDate <= full) bestIdx = i;
    }
    return bestIdx;
  }
  const mmdd = full.slice(-5);
  const exact = bars.findIndex(b => b.date === mmdd);
  if (exact >= 0) return exact;
  let bestIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date <= mmdd) bestIdx = i;
  }
  return bestIdx;
}

function daysBetween(d1, d2) {
  if (!d1 || !d2) return 1;
  const t1 = Date.parse(d1);
  const t2 = Date.parse(d2);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 1;
  return Math.abs(Math.round((t2 - t1) / (24 * 3600 * 1000)));
}

/**
 * Pure deterministic analysis against real historical bars (unit-testable without network).
 * Supports BOTH Positive-T (BUY -> SELL within 10 calendar days) and Reverse-T (SELL -> BUY).
 * NEVER silently overwrites user's entered price — preserves exact price and surfaces explicit warning!
 */
export function analyzeTradesAgainstBars(trades = [], barsByCode = {}) {
  const tradeDiagnostics = [];
  let chasingCount = 0;
  let panicSellCount = 0;

  for (const tr of trades) {
    const bars = barsByCode[tr.thscode] || [];
    const idx = tr.date ? findNearestBarIndex(bars, tr.date) : -1;
    if (idx < 0) {
      tradeDiagnostics.push({
        ...tr,
        effectivePrice: Number(tr.price),
        matchedDate: null,
        rangePosPct: null,
        dayChgPct: null,
        priceWarning: tr.date ? '未匹配到该日期历史 K 线，保留原价核算' : '未识别到交易日期，跳过区间位置判定',
        tag: '行情缺失',
        verdict: tr.date ? '未匹配到该日期历史 K 线，跳过追涨杀跌位置判定' : '缺少有效日期，仅保留成交价用于参考'
      });
      continue;
    }

    const bar = bars[idx];
    const prevBar = idx > 0 ? bars[idx - 1] : bar;
    const win = bars.slice(Math.max(0, idx - 19), idx + 1);
    const high20 = Math.max(...win.map(b => b.high || b.close));
    const low20 = Math.min(...win.map(b => b.low || b.close));
    const span = high20 - low20 || 1;

    // Never silently replace user's price; flag divergence clearly if outside ±20% of 20D adjusted band
    const priceDiverged = tr.price < low20 * 0.8 || tr.price > high20 * 1.2;
    const priceWarning = priceDiverged
      ? `录入价 ¥${tr.price} 与前复权当日收盘 ¥${bar.close} 差异较大（可能为除权前价格或录入误差），做T盈亏按你的原价核算`
      : null;

    const posRefPrice = priceDiverged ? bar.close : tr.price;
    const rangePosPct = Math.round(Math.max(0, Math.min(100, ((posRefPrice - low20) / span) * 100)));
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
      effectivePrice: Number(tr.price),
      matchedDate: bar.date,
      barClose: bar.close,
      rangePosPct,
      dayChgPct,
      priceWarning,
      tag,
      verdict
    });
  }

  // Pair BOTH Reverse-T (SELL -> BUY) and Positive-T (BUY -> SELL within 10 calendar days) via FIFO greedy matching
  const byCode = new Map();
  for (const d of tradeDiagnostics) {
    if (!byCode.has(d.thscode)) byCode.set(d.thscode, []);
    byCode.get(d.thscode).push(d);
  }

  const tPairs = [];
  let positiveTCount = 0;
  let reverseTCount = 0;

  for (const [code, list] of byCode.entries()) {
    const used = new Set();
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue;
      const a = list[i];
      // Look ahead for the earliest opposite-side match within 10 calendar days
      let matchIdx = -1;
      for (let j = i + 1; j < list.length; j++) {
        if (used.has(j)) continue;
        const b = list[j];
        if (b.side !== a.side && daysBetween(a.date, b.date) <= 10) {
          matchIdx = j;
          break;
        }
      }
      if (matchIdx < 0) continue;
      const b = list[matchIdx];
      used.add(i);
      used.add(matchIdx);

      const qty = Math.min(a.shares, b.shares);
      const fee = (a.effectivePrice + b.effectivePrice) * qty * FEE_RATE_ONE_WAY;

      if (a.side === 'SELL' && b.side === 'BUY') {
        reverseTCount += 1;
        const gross = (a.effectivePrice - b.effectivePrice) * qty;
        const net = Number((gross - fee).toFixed(2));
        const pct = Number((((a.effectivePrice - b.effectivePrice) / a.effectivePrice - FEE_RATE_ONE_WAY * 2) * 100).toFixed(2));
        tPairs.push({
          thscode: code,
          name: a.name,
          kind: '反T（先卖后买）',
          openDate: a.date || '—',
          closeDate: b.date || '—',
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
      } else if (a.side === 'BUY' && b.side === 'SELL') {
        positiveTCount += 1;
        const gross = (b.effectivePrice - a.effectivePrice) * qty;
        const net = Number((gross - fee).toFixed(2));
        const pct = Number((((b.effectivePrice - a.effectivePrice) / a.effectivePrice - FEE_RATE_ONE_WAY * 2) * 100).toFixed(2));
        tPairs.push({
          thscode: code,
          name: a.name,
          kind: '正T（先买后卖）',
          openDate: a.date || '—',
          closeDate: b.date || '—',
          buyPrice: a.effectivePrice,
          sellPrice: b.effectivePrice,
          shares: qty,
          netPnlYuan: net,
          netPct: pct,
          success: net > 0,
          summary: net > 0
            ? `低买 ¥${a.effectivePrice} → 高卖 ¥${b.effectivePrice}，净增厚 ¥${net}（+${pct}%），正T成功`
            : `高买 ¥${a.effectivePrice} → 低卖 ¥${b.effectivePrice}，净损耗 ¥${Math.abs(net)}（${pct}%），短线做反`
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
      positiveTCount,
      reverseTCount,
      winCount,
      winRatePct,
      netPnlYuan: totalTPnl,
      pairs: tPairs
    },
    tradeDiagnostics
  };
}

function auditDisciplineAdvice(list) {
  if (!Array.isArray(list)) return [];
  const clean = [];
  for (const item of list.slice(0, 3)) {
    const titleRes = sanitizeComplianceText(String(item?.title || '').slice(0, 24));
    const detailRes = sanitizeComplianceText(String(item?.detail || '').slice(0, 180));
    if (!titleRes.text || !detailRes.text) continue;
    if (hasProhibitedOutput(titleRes.text) || hasProhibitedOutput(detailRes.text)) continue;
    clean.push({ title: titleRes.text, detail: detailRes.text });
  }
  return clean;
}

export async function runTradeReview({ trades = ANONYMOUS_SAMPLE_TRADES, rawText = '', apiKeyOverride = '', modelOverride = '', baseUrlOverride = '', onHostedCost = null }) {
  let cleanTrades;
  let isAnonymousSample = false;

  if (rawText && String(rawText).trim()) {
    const parsed = await parseTradeText(rawText);
    if (!parsed.length) {
      const err = new Error('未能从文本中识别出有效成交记录，请按「日期 股票名 买/卖 价格 股数」格式输入，例如：12-02 寒武纪 买 1095 100');
      err.statusCode = 400;
      throw err;
    }
    cleanTrades = parsed;
    isAnonymousSample = false;
  } else if (trades === ANONYMOUS_SAMPLE_TRADES || !Array.isArray(trades) || trades.length === 0) {
    cleanTrades = ANONYMOUS_SAMPLE_TRADES;
    isAnonymousSample = true;
  } else {
    cleanTrades = trades.slice(0, MAX_TRADES).map(sanitizeTradeItem).filter(Boolean);
    if (!cleanTrades.length) {
      const err = new Error('成交记录格式无效，请检查代码、价格与股数');
      err.statusCode = 400;
      throw err;
    }
    isAnonymousSample = false;
  }

  const codes = Array.from(new Set(cleanTrades.map(t => t.thscode).filter(Boolean))).slice(0, MAX_CODES);
  const barsByCode = {};
  const evidence = [];

  await Promise.all(codes.map(async code => {
    try {
      // Pull full 1-year (375 calendar days / ~250 trading days) unsampled daily bars for accurate trade matching
      const kRes = await fuyao.getHistoricalKline(code, 375);
      barsByCode[code] = kRes.allBars || kRes.raw?.bars || [];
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
  }));

  const metrics = analyzeTradesAgainstBars(cleanTrades, barsByCode);
  const failedEvidence = evidence.filter(e => e.quality !== 'OK');
  const degraded = failedEvidence.length > 0;
  const degradationReasons = failedEvidence.map(e => `[${e.id}] ${e.warnings?.[0] || '历史行情缺失'}`);

  const matchedCount = metrics.tradeDiagnostics.filter(d => d.matchedDate != null).length;
  let disciplineAdvice = [];
  if (degraded) {
    // Hard compliance rule: NEVER output normal/positive behavior assessment when market data failed!
    disciplineAdvice = [
      {
        title: '历史行情缺失（已降级停止评价）',
        detail: `部分标的历史 K 线获取失败（${degradationReasons.join('；')}），为避免失真，系统已停止输出操作习惯评价，请稍后重试。`
      }
    ];
  } else if (matchedCount === 0) {
    disciplineAdvice = [
      {
        title: '交易日期超出近 1 年行情窗口',
        detail: '所录交易日期均超出近 1 年历史行情匹配范围，系统已停止对追涨杀跌位置做评价，请核对日期或录入近 1 年内成交记录。'
      }
    ];
  } else {
    try {
      const prompt = `基于以下个人投资者的匿名历史交易复盘统计，给出 3 条简洁、说人话的「交易行为与纪律改进建议」。
硬性红线：严禁推荐任何具体股票买卖、严禁预测涨跌、严禁给目标价或买卖点位，只针对“追涨杀跌、做T纪律、仓位节奏”提操作习惯建议。
严格输出 JSON 数组：[{"title":"6-10字标题","detail":"1-2句具体改进纪律"}]
复盘统计：${JSON.stringify({
        tradeCount: metrics.tradeCount,
        chasingCount: metrics.chasingCount,
        panicSellCount: metrics.panicSellCount,
        tSummary: {
          pairCount: metrics.tSummary.pairCount,
          positiveTCount: metrics.tSummary.positiveTCount,
          reverseTCount: metrics.tSummary.reverseTCount,
          winRatePct: metrics.tSummary.winRatePct,
          netPnlYuan: metrics.tSummary.netPnlYuan
        },
        samples: metrics.tradeDiagnostics.map(d => ({ side: d.side, tag: d.tag, rangePosPct: d.rangePosPct, dayChgPct: d.dayChgPct }))
      })}`;
      const llmRes = await callLLM({
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 1200,
        reasoningEffort: 'low',
        apiKeyOverride,
        modelOverride,
        baseUrlOverride
      });
      if (!apiKeyOverride && llmRes.estCostCny > 0 && typeof onHostedCost === 'function') {
        onHostedCost(llmRes.estCostCny);
      }
      const txt = llmRes.message?.content || '';
      const s = txt.indexOf('[');
      const e = txt.lastIndexOf(']');
      if (s >= 0 && e > s) {
        const parsed = JSON.parse(txt.slice(s, e + 1));
        disciplineAdvice = auditDisciplineAdvice(parsed);
      }
    } catch {
      // fall through to deterministic audited template
    }

    if (disciplineAdvice.length === 0) {
      const matchedCount = metrics.tradeDiagnostics.filter(d => d.matchedDate != null).length;
      disciplineAdvice = [
        {
          title: '高位买入前先看区间位置',
          detail: matchedCount === 0
            ? '所录交易日期均超出近 1 年历史行情匹配范围，暂不对追涨杀跌位置做评价，请核对日期格式或改录近 1 年内的成交记录。'
            : metrics.chasingCount > 0
              ? `记录中出现 ${metrics.chasingCount} 次近 20 日高位追涨，建议大涨当日先核验基本面与量能再分批决策，避免情绪化一把打满。`
              : '近期已匹配交易的介入位置整体克制，继续保持分批建仓与核验习惯。'
        },
        {
          title: '做 T 必须先算清胜率与摩擦成本',
          detail: metrics.tSummary.pairCount > 0
            ? `共配对 ${metrics.tSummary.pairCount} 笔做 T（正T ${metrics.tSummary.positiveTCount} / 反T ${metrics.tSummary.reverseTCount}，胜率 ${metrics.tSummary.winRatePct}%，净变动 ${metrics.tSummary.netPnlYuan >= 0 ? '+' : ''}¥${metrics.tSummary.netPnlYuan}）。波动剧烈但逻辑未变时，逆势做反容易损耗筹码。`
            : '暂无完整 10 日内做 T 配对记录，建议波段操作前先写下明确的接回与退出纪律。'
        },
        {
          title: '用预设条件替代盘中情绪',
          detail: '每次交易前先写下 1 句核心前提与证伪条件；只要前提没破坏，不因单日 3% 以上的盘中波动临时改主意。'
        }
      ];
    }
  }

  return {
    id: `rev_${Date.now().toString(36)}`,
    generatedAt: new Date().toISOString(),
    isAnonymousSample,
    degraded,
    degradationReasons,
    complianceNotice: '本复盘仅基于历史行情与个人成交记录做客观行为统计与纪律提示，不构成具体股票买卖建议或涨跌预测。',
    metrics,
    disciplineAdvice,
    evidence
  };
}
