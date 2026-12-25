/**
 * Deterministic Quantitative & Financial Preprocessing Engine
 * Moves arithmetic, unit-normalized iFinD Markdown table parsing, multi-period
 * financial dissection, 3-scenario forward valuation + reverse Price-in calculation,
 * and null-safe anomaly scanning into pure deterministic JS code.
 */

import { formatReportLabel } from '../providers/fuyao.mjs';

function toNum(v) {
  if (v === null || v === undefined || v === '' || v === '--') return null;
  const cleaned = String(v).replace(/[,%倍\s]/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a monetary value and normalize it strictly to 亿元 (Yi CNY) based on
 * cell suffix or column header unit (亿 / 万 / 元). Never drops magnitude!
 */
export function toNumInYi(rawVal, colHeader = '') {
  if (rawVal === null || rawVal === undefined || rawVal === '' || rawVal === '--') return null;
  const s = String(rawVal).trim();
  const numMatch = s.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!numMatch) return null;
  const n = Number(numMatch[0]);
  if (!Number.isFinite(n)) return null;

  const unitSource = /[亿万元]/.test(s) ? s : String(colHeader || '');
  if (unitSource.includes('万亿')) return n * 10000;
  if (unitSource.includes('亿')) return n;
  if (unitSource.includes('万')) return n / 10000;
  if (unitSource.includes('元')) return n / 1e8;
  return n;
}

function round(n, digits = 2) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function parseMarkdownTables(mdText = '') {
  const tables = [];
  const lines = String(mdText || '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
      const headers = line.split('|').slice(1, -1).map(s => s.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cols = lines[i].trim().split('|').slice(1, -1).map(s => s.trim());
        const obj = {};
        headers.forEach((h, idx) => { obj[h] = cols[idx] ?? ''; });
        rows.push(obj);
        i += 1;
      }
      tables.push({ headers, rows });
    } else {
      i += 1;
    }
  }
  return tables;
}

export function extractIfindFundamentals(payload) {
  const answer = payload?.data?.answer || payload?.text || '';
  const tables = parseMarkdownTables(answer);
  const out = {
    marketCapYi: null,
    revenueYi: null,
    netProfitYi: null,
    deductProfitYi: null,
    consensusProfitYi: null,
    singleQRevenueYi: null,
    singleQProfitYi: null,
    revenueYoyPct: null,
    netProfitYoyPct: null,
    reportHint: payload?.data?.indicators_params?.['净利润']?.['报告期'] || null
  };

  for (const tbl of tables) {
    const row = tbl.rows[0];
    if (!row) continue;
    for (const [col, val] of Object.entries(row)) {
      if (col.includes('增长')) {
        const pctVal = toNum(val);
        if (pctVal == null) continue;
        if (col.includes('营业收入') && !col.includes('单季度')) out.revenueYoyPct = round(pctVal, 2);
        else if (col.includes('归属母公司股东的净利润') && !col.includes('单季度')) out.netProfitYoyPct = round(pctVal, 2);
        continue;
      }
      const yi = toNumInYi(val, col);
      if (yi == null) continue;
      if (col.includes('总市值')) out.marketCapYi = round(yi, 2);
      else if (col.includes('一致预期') || col.includes('预测净利润')) out.consensusProfitYi = round(yi, 2);
      else if (col.includes('单季度') && col.includes('营业收入')) out.singleQRevenueYi = round(yi, 2);
      else if (col.includes('单季度') && col.includes('归属于母公司')) out.singleQProfitYi = round(yi, 2);
      else if (col.includes('扣除非经常性损益')) out.deductProfitYi = round(yi, 2);
      else if (col.includes('归属于母公司所有者的净利润') && !col.includes('单季度')) out.netProfitYi = round(yi, 2);
      else if (col.includes('营业收入') && !col.includes('单季度')) out.revenueYi = round(yi, 2);
    }
  }
  return out;
}

/**
 * Hard 90-day freshness guard for iFinD news payloads:
 * Parses explicit publish dates, drops stale articles (> maxAgeDays), and attaches exact ageDays
 * so the model NEVER mistakes an old 2024/2025 article for a fresh catalyst.
 */
export function filterFreshNews(payload, maxAgeDays = 90, now = new Date()) {
  const nowMs = now.getTime();
  let items = [];
  const rawData = payload?.data;
  if (typeof rawData === 'string') {
    try {
      const parsed = JSON.parse(rawData);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      // plain text fallback
    }
  } else if (Array.isArray(rawData)) {
    items = rawData;
  }

  if (!items.length) {
    return {
      freshItems: [],
      filteredStaleCount: 0,
      fallbackSnippet: payload ? JSON.stringify(payload).slice(0, 800) : null
    };
  }

  const freshItems = [];
  let filteredStaleCount = 0;

  for (const item of items) {
    const rawDate = String(item['日期'] || item.date || item.publish_time || '').trim();
    const dateMatch = rawDate.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    let isoDate = null;
    let ageDays = null;
    if (dateMatch) {
      isoDate = `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`;
      const ts = Date.parse(isoDate);
      if (Number.isFinite(ts)) {
        ageDays = Math.max(0, Math.round((nowMs - ts) / (24 * 3600 * 1000)));
      }
    }
    if (ageDays != null && ageDays > maxAgeDays) {
      filteredStaleCount += 1;
      continue;
    }
    const title = String(item['资讯标题'] || item.title || '').trim();
    const source = String(item['新闻来源'] || item.source || '财经资讯').trim();
    const content = String(item['资讯内容'] || item.content || '').replace(/\s+/g, ' ').trim();
    freshItems.push({
      date: isoDate || '日期未标明',
      ageDays,
      source,
      title: title.slice(0, 90),
      excerpt: content.slice(0, 220)
    });
  }

  return {
    freshItems: freshItems.slice(0, 5),
    filteredStaleCount,
    fallbackSnippet: null
  };
}

export function extractIfindCapitalFlow(payload) {
  const answer = payload?.data?.answer || payload?.text || '';
  const tables = parseMarkdownTables(answer);
  const daily = [];
  for (const tbl of tables) {
    for (const row of tbl.rows) {
      let date = null;
      let netInflowYi = null;
      let turnoverPct = null;
      let marginYi = null;
      for (const [col, val] of Object.entries(row)) {
        if (col.includes('日期')) date = val;
        else if (col.includes('主力净流入')) netInflowYi = round(toNumInYi(val, col), 4);
        else if (col.includes('换手率')) turnoverPct = toNum(val);
        else if (col.includes('融资余额')) marginYi = round(toNumInYi(val, col), 2);
      }
      if (date || netInflowYi != null || turnoverPct != null) {
        daily.push({ date, netInflowYi, turnoverPct, marginYi });
      }
    }
  }
  if (!daily.length) return null;

  const recent5 = daily.slice(0, 5);
  const inflowVals = recent5.map(d => d.netInflowYi).filter(v => v != null);
  const net5dYi = inflowVals.length ? round(inflowVals.reduce((s, v) => s + v, 0), 3) : null;
  const positiveDays = inflowVals.filter(v => v > 0).length;
  const latestTurnoverPct = recent5.find(d => d.turnoverPct != null)?.turnoverPct ?? null;
  const validTurn = recent5.filter(d => d.turnoverPct != null);
  const avgTurnoverPct = validTurn.length
    ? round(validTurn.reduce((s, d) => s + d.turnoverPct, 0) / validTurn.length, 2)
    : null;
  const latestMarginYi = daily.find(d => d.marginYi != null)?.marginYi ?? null;

  let flowVerdict = '资金面中性震荡';
  if (net5dYi != null) {
    if (net5dYi > 0.5 && positiveDays >= 3) flowVerdict = '主力资金持续净流入，承接偏强';
    else if (net5dYi > 0) flowVerdict = '近5日主力小幅净流入，资金尝试回流';
    else if (net5dYi < -0.5 && positiveDays <= 1) flowVerdict = '主力资金连续净流出，上方筹码抛压较重';
    else flowVerdict = '近5日主力小幅净流出，资金偏观望';
  }

  return {
    daysSampled: recent5.length,
    net5dYi,
    positiveDays,
    latestDayInflowYi: inflowVals[0] ?? null,
    latestTurnoverPct: latestTurnoverPct != null ? round(latestTurnoverPct, 2) : null,
    avgTurnoverPct,
    latestMarginYi: latestMarginYi != null ? round(latestMarginYi, 2) : null,
    flowVerdict,
    daily: recent5
  };
}

export function buildFinancialTrend(periods = []) {
  if (!Array.isArray(periods) || periods.length === 0) return null;
  const rows = periods.map(p => {
    const ind = p.indicators || {};
    const roe = toNum(ind.index_weighted_avg_roe);
    const deductRoe = toNum(ind.index_deduct_weighted_avg_roe);
    const roeGap = roe != null && deductRoe != null ? round(roe - deductRoe, 2) : null;
    const label = p.reportLabel || formatReportLabel(p.report);
    return {
      reportCode: p.report,
      report: label,
      revYoy: round(toNum(ind.calculate_operating_income_yoy_growth_ratio), 2),
      profitYoy: round(toNum(ind.calculate_parent_holder_net_profit_yoy_growth_ratio), 2),
      grossMargin: round(toNum(ind.sale_gross_margin), 2),
      netMargin: round(toNum(ind.sale_net_interest_ratio), 2),
      roe: round(roe, 2),
      deductRoe: round(deductRoe, 2),
      roeGap,
      cashContent: round(toNum(ind.net_profit_cash_content), 1),
      debtRatio: round(toNum(ind.assets_debt_ratio), 2),
      ocfToRev: round(toNum(ind.operating_cash_flow_net_divide_income), 2)
    };
  });

  const latest = rows[0];
  // Prefer same-season YoY comparison if available (e.g., 2026-3 vs 2025-3)
  const latestSeason = String(latest.reportCode || '').split('-')[1];
  const sameSeasonPrev = rows.slice(1).find(r => String(r.reportCode || '').split('-')[1] === latestSeason) || rows[1] || null;
  const grossMarginDelta = latest?.grossMargin != null && sameSeasonPrev?.grossMargin != null
    ? round(latest.grossMargin - sameSeasonPrev.grossMargin, 2)
    : null;

  return {
    latestReport: latest.report,
    comparedPeriod: sameSeasonPrev?.report || null,
    rows,
    latest,
    grossMarginDelta
  };
}

export function computeSensitivityMatrix({
  marketCapYi,
  baseRevTtmYi,
  growth3YPct,
  margins = [],
  exitPes = []
} = {}) {
  const mcap = toNum(marketCapYi);
  const baseRev = toNum(baseRevTtmYi);
  const g = toNum(growth3YPct);
  if (!mcap || mcap <= 0 || !baseRev || baseRev <= 0 || g == null) return null;

  const rev3yYi = round(baseRev * ((1 + g / 100) ** 3), 2);
  const cleanMargins = margins.map(toNum).filter(v => v != null && v > 0 && v <= 90).slice(0, 5);
  const cleanPes = exitPes.map(toNum).filter(v => v != null && v >= 3 && v <= 150).slice(0, 5);
  if (!cleanMargins.length || !cleanPes.length) return null;

  const rows = cleanMargins.map(m => {
    const profit3yYi = round(rev3yYi * (m / 100), 2);
    const impliedPe3y = profit3yYi > 0 ? round(mcap / profit3yYi, 1) : null;
    const cells = cleanPes.map(pe => {
      const estMcap3yYi = round(profit3yYi * pe, 1);
      const upsidePct = mcap > 0 ? round(((estMcap3yYi / mcap) - 1) * 100, 1) : null;
      return {
        netMarginPct: round(m, 1),
        exitPe: round(pe, 1),
        profit3yYi,
        impliedPe3y,
        estMcap3yYi,
        upsidePct
      };
    });
    return { netMarginPct: round(m, 1), profit3yYi, impliedPe3y, cells };
  });

  return {
    marketCapYi: round(mcap, 2),
    baseRevTtmYi: round(baseRev, 2),
    growth3YPct: round(g, 1),
    rev3yYi,
    margins: cleanMargins.map(v => round(v, 1)),
    exitPes: cleanPes.map(v => round(v, 1)),
    rows
  };
}

/**
 * Guard against LLM normalized ("set market cap = 100 units") or mismatched-stock
 * quant_valuation_model calls contaminating the authoritative real-data valuation sandbox.
 */
export function selectSafeValuationModel({
  bbModel = null,
  latestQuantEv = null,
  prevModel = null,
  knownMarketCapYi = null,
  targetName = null,
  targetThscode = null
} = {}) {
  const tagModel = (m) => {
    if (!m) return null;
    return {
      ...m,
      targetName: m.targetName || targetName || null,
      targetThscode: m.targetThscode || targetThscode || null
    };
  };

  const authModel = bbModel?.available ? bbModel : (prevModel?.available ? prevModel : null);
  const refMcap = toNum(knownMarketCapYi) ?? toNum(authModel?.inputs?.marketCapYi);
  const qRaw = latestQuantEv?.raw?.available ? latestQuantEv.raw : null;

  if (qRaw) {
    const qMcap = toNum(qRaw.inputs?.marketCapYi);
    const looksNormalized100 = qMcap === 100 && (!refMcap || Math.abs(refMcap - 100) / Math.max(refMcap, 1) > 0.15);
    const divergesFromTruth = refMcap && qMcap && (Math.abs(qMcap - refMcap) / refMcap > 0.15);

    if (!looksNormalized100 && !divergesFromTruth) {
      if (authModel && latestQuantEv?.args) {
        const merged = computeValuationModel({
          targetName: targetName || authModel.targetName,
          targetThscode: targetThscode || authModel.targetThscode,
          marketCapYi: authModel.inputs.marketCapYi,
          peTtm: authModel.inputs.peTtm,
          psTtm: authModel.inputs.psTtm,
          pbMrq: authModel.inputs.pbMrq,
          revenueAnnualYi: authModel.inputs.baseRevTtmYi,
          profitAnnualYi: authModel.inputs.baseProfitTtmYi,
          netMarginPct: authModel.observedMarginPct,
          growth3YPct: latestQuantEv.args.growth3YPct ?? authModel.inputs.growth3YPct,
          targetNetMarginPct: latestQuantEv.args.targetNetMarginPct ?? authModel.inputs.targetNetMarginPct,
          targetPe: latestQuantEv.args.targetPe ?? authModel.inputs.targetPe,
          archetypeId: authModel.archetypeId
        });
        return tagModel(merged);
      }
      if (!authModel) {
        return tagModel(qRaw);
      }
    }
  }

  return tagModel(authModel || bbModel || prevModel || null);
}

/**
 * Deterministic 3-Scenario Forward Valuation & Reverse Price-in Engine.
 * Handles profitable growth, high-margin fair-value distortion, loss-making tech,
 * and cyclical/PB-ROE archetypes cleanly without mathematical contradictions.
 */
export function computeValuationModel({
  targetName = null,
  targetThscode = null,
  marketCapYi = null,
  peTtm = null,
  psTtm = null,
  pbMrq = null,
  revenueAnnualYi = null,
  profitAnnualYi = null,
  deductProfitAnnualYi = null,
  netMarginPct = null,
  growth3YPct = 18,
  targetNetMarginPct = null,
  targetPe = 25,
  archetypeId = 'GENERAL_GROWTH'
} = {}) {
  let mcap = toNum(marketCapYi);
  const pe = toNum(peTtm);
  const ps = toNum(psTtm);
  const pb = toNum(pbMrq);

  let revTtm = toNum(revenueAnnualYi);
  if (revTtm != null && revTtm <= 0) revTtm = null;
  if ((!revTtm || revTtm <= 0) && mcap && ps && ps > 0) {
    revTtm = round(mcap / ps, 2);
  }
  let profTtm = toNum(profitAnnualYi);
  if (profTtm == null && mcap && pe && pe !== 0) {
    profTtm = round(mcap / pe, 2);
  }
  // Bidirectional TTM sanity normalization using PS_TTM / PE_TTM implied TTM base
  if (mcap && ps && ps > 0) {
    const impliedRevTtm = mcap / ps;
    if (!revTtm || revTtm < impliedRevTtm * 0.65 || revTtm > impliedRevTtm * 1.65) {
      revTtm = round(impliedRevTtm, 2);
    }
  }
  if (mcap && pe && pe > 0 && pe < 200) {
    const impliedProfTtm = mcap / pe;
    if (profTtm == null || profTtm <= 0 || profTtm < impliedProfTtm * 0.65 || profTtm > impliedProfTtm * 1.65) {
      profTtm = round(impliedProfTtm, 2);
    }
  }
  if (!mcap && revTtm && ps && ps > 0) {
    mcap = round(revTtm * ps, 2);
  }
  if (!mcap && profTtm != null && profTtm > 0 && pe && pe > 0) {
    mcap = round(profTtm * pe, 2);
  }

  if (!mcap || mcap <= 0 || !revTtm || revTtm <= 0) {
    return {
      available: false,
      targetName,
      targetThscode,
      reason: '缺少有效总市值或正向 TTM 营收基准，暂不进行定量估值推演（避免估算失真）。'
    };
  }

  const baseRev = revTtm;
  const observedMargin = toNum(netMarginPct)
    ?? (baseRev > 0 && profTtm != null ? round((profTtm / baseRev) * 100, 1) : 15);

  const isLossMaking = (profTtm != null && profTtm <= 0) || (pe != null && pe < 0) || (observedMargin != null && observedMargin < 0);
  const isHighMarginDistorted = !isLossMaking && observedMargin != null && observedMargin > 55 && archetypeId !== 'CONSUMER_MOAT' && archetypeId !== 'FINTECH_BROKER';
  const isCyclicalWarning = archetypeId === 'CYCLICAL_RESOURCE';

  const defaultNormMargin = isLossMaking ? 12 : (isHighMarginDistorted ? 18 : Math.max(4, Math.min(55, observedMargin ?? 16)));
  const safeMargin = Math.max(1, Math.min(60, toNum(targetNetMarginPct) ?? defaultNormMargin));
  const safeGrowth = Math.max(-15, Math.min(80, toNum(growth3YPct) ?? 18));
  const safeTargetPe = Math.max(6, Math.min(80, toNum(targetPe) ?? 25));

  const buildCase = (name, gDelta, mDelta, peDelta) => {
    const g = Math.max(-20, safeGrowth + gDelta);
    const m = Math.max(1, Math.min(65, safeMargin + mDelta));
    const exitPe = Math.max(5, safeTargetPe + peDelta);
    const rev3y = round(baseRev * ((1 + g / 100) ** 3), 2);
    const profit3y = round(rev3y * (m / 100), 2);
    const impliedPe3y = profit3y > 0 ? round(mcap / profit3y, 1) : null;
    const estMcap3y = round(profit3y * exitPe, 1);
    const upsidePct = mcap > 0 ? round(((estMcap3y / mcap) - 1) * 100, 1) : null;
    return {
      name,
      growth3YPct: round(g, 1),
      netMarginPct: round(m, 1),
      exitPe: round(exitPe, 1),
      rev3yYi: rev3y,
      profit3yYi: profit3y,
      impliedPe3y,
      estMcap3yYi: estMcap3y,
      upsidePct
    };
  };

  const scenarios = [
    buildCase('保守情景', -Math.max(5, Math.round(Math.abs(safeGrowth) * 0.4)), -3, -Math.max(3, Math.round(safeTargetPe * 0.2))),
    buildCase('中性情景', 0, 0, 0),
    buildCase('乐观情景', Math.max(6, Math.round(Math.abs(safeGrowth) * 0.45)), 3, Math.max(3, Math.round(safeTargetPe * 0.2)))
  ];

  // Reverse Price-in math: unified base exported so frontend matches 100%
  const priceInProfitYi = round(mcap / safeTargetPe, 2);
  const normalizedCoreProfitYi = round(baseRev * (safeMargin / 100), 2);
  const priceInRevNeedYi = safeMargin > 0 ? round(priceInProfitYi / (safeMargin / 100), 2) : null;
  const priceInRevCagr3YPct = baseRev > 0 && priceInRevNeedYi > 0
    ? round((((priceInRevNeedYi / baseRev) ** (1 / 3)) - 1) * 100, 1)
    : null;

  // Use profit CAGR only when company is profitable, margin is NOT distorted, and PE is not extreme (>200x micro-profit)
  const useRevenueMode = isLossMaking || isHighMarginDistorted || (pe != null && pe > 200) || (profTtm == null || profTtm <= 0);
  const effectiveBaseProfitYi = useRevenueMode ? normalizedCoreProfitYi : profTtm;
  const priceInMultipleOfCurrent = effectiveBaseProfitYi && effectiveBaseProfitYi > 0 ? round(priceInProfitYi / effectiveBaseProfitYi, 2) : null;
  const rawProfitCagr = (!useRevenueMode && effectiveBaseProfitYi && effectiveBaseProfitYi > 0 && priceInProfitYi > 0)
    ? round((((priceInProfitYi / effectiveBaseProfitYi) ** (1 / 3)) - 1) * 100, 1)
    : null;
  const priceInCagr3YPct = rawProfitCagr != null && rawProfitCagr <= 250 ? rawProfitCagr : null;

  let priceInVerdict = '';
  let modelModeLabel = '主业盈利敏感性测算';
  if (isLossMaking) {
    modelModeLabel = '亏损期扭亏敏感性测算';
    priceInVerdict = `当前处于亏损状态（传统 PE 失效），按扭亏后 ${safeMargin}% 稳态净利率与 ${safeTargetPe}x 估值倒推，当前 ¥${mcap} 亿市值隐含未来 3 年营收需达到 ¥${priceInRevNeedYi} 亿（年化增速 ${priceInRevCagr3YPct}%）、对应稳态净利 ¥${priceInProfitYi} 亿。`;
  } else if (isHighMarginDistorted) {
    modelModeLabel = '剥离非经常噪音·主业测算';
    priceInVerdict = `表观净利率高达 ${observedMargin}%（受公允价值或非经常损益扰动），若剥离噪音按主业 ${safeMargin}% 稳态净利率与 ${safeTargetPe}x 估值倒推，当前 ¥${mcap} 亿市值已计入主业未来 3 年营收需扩至 ¥${priceInRevNeedYi} 亿（年化增速 ${priceInRevCagr3YPct}%）、主业净利达 ¥${priceInProfitYi} 亿的预期。`;
  } else if (priceInCagr3YPct != null) {
    if (priceInCagr3YPct <= 5) {
      priceInVerdict = `按 ${safeTargetPe}x 稳态估值倒推，当前 ¥${mcap} 亿市值仅隐含未来 3 年利润年化增速 ${priceInCagr3YPct}%（需净利 ¥${priceInProfitYi} 亿），市场预期偏保守或包含周期折价。`;
    } else if (priceInCagr3YPct <= 22) {
      priceInVerdict = `按 ${safeTargetPe}x 稳态估值倒推，当前 ¥${mcap} 亿市值已计入未来 3 年利润年化复合增长约 ${priceInCagr3YPct}%（需稳态净利 ¥${priceInProfitYi} 亿），估值与成长预期处于需持续验证区间。`;
    } else {
      priceInVerdict = `按 ${safeTargetPe}x 稳态估值倒推，当前 ¥${mcap} 亿市值已提前计价高成长（需未来 3 年净利达 ¥${priceInProfitYi} 亿，年化增速约 ${priceInCagr3YPct}%），容错率较低，对核心催化兑现度要求极高。`;
    }
  } else {
    modelModeLabel = '营收规模反推测算';
    priceInVerdict = `当前利润基数极薄（PE 偏高），按 ${safeMargin}% 稳态净利率与 ${safeTargetPe}x 估值倒推，当前 ¥${mcap} 亿市值隐含未来 3 年营收需达 ¥${priceInRevNeedYi} 亿（年化增速 ${priceInRevCagr3YPct}%）、对应稳态净利 ¥${priceInProfitYi} 亿。`;
  }

  if (isCyclicalWarning) {
    priceInVerdict += `（周期股提示：当前 PB_MRQ=${pb ?? '—'}x，周期景气高点不宜直接线性外推盈利，需结合商品价格与 PB 分位交叉判断。）`;
  }

  const marginStep = safeMargin >= 20 ? 3 : 2;
  const peStep = Math.max(3, Math.round(safeTargetPe * 0.2));
  const defaultMargins = [
    round(Math.max(1, safeMargin - marginStep), 1),
    round(safeMargin, 1),
    round(Math.min(65, safeMargin + marginStep), 1)
  ];
  const defaultExitPes = [
    round(Math.max(5, safeTargetPe - peStep), 1),
    round(safeTargetPe, 1),
    round(safeTargetPe + peStep, 1)
  ];
  const sensitivityMatrix = computeSensitivityMatrix({
    marketCapYi: mcap,
    baseRevTtmYi: baseRev,
    growth3YPct: safeGrowth,
    margins: defaultMargins,
    exitPes: defaultExitPes
  });

  return {
    available: true,
    targetName,
    targetThscode,
    archetypeId,
    modelModeLabel,
    isLossMaking,
    isHighMarginDistorted,
    isCyclicalWarning,
    useRevenueMode,
    observedMarginPct: observedMargin,
    inputs: {
      marketCapYi: round(mcap, 2),
      baseRevTtmYi: round(baseRev, 2),
      baseProfitTtmYi: profTtm != null ? round(profTtm, 2) : null,
      normalizedCoreProfitYi,
      effectiveBaseProfitYi: effectiveBaseProfitYi != null ? round(effectiveBaseProfitYi, 2) : null,
      useRevenueMode,
      isLossMaking,
      isHighMarginDistorted,
      peTtm: pe != null ? round(pe, 1) : null,
      psTtm: ps != null ? round(ps, 1) : null,
      pbMrq: pb != null ? round(pb, 2) : null,
      growth3YPct: round(safeGrowth, 1),
      targetNetMarginPct: round(safeMargin, 1),
      targetPe: round(safeTargetPe, 1)
    },
    reversePriceIn: {
      assumedTargetPe: round(safeTargetPe, 1),
      impliedSteadyProfitYi: priceInProfitYi,
      impliedRevNeedYi: priceInRevNeedYi,
      multipleOfCurrentProfit: priceInMultipleOfCurrent,
      impliedProfitCagr3YPct: priceInCagr3YPct,
      impliedRevCagr3YPct: priceInRevCagr3YPct,
      verdict: priceInVerdict
    },
    scenarios,
    sensitivityMatrix,
    formulaNote: '公式：3年后预计营收 = TTM营收 × (1+增速)³；3年后预计净利 = 预计营收 × 稳态净利率；远期隐含PE = 当前总市值 / 3年后预计净利。纯敏感性情景测算，不构成目标价或收益承诺。'
  };
}

/**
 * Null-safe Automated Anomaly & Hidden-Signal Scanner.
 */
export function scanAnomalies({
  financialTrend = null,
  valuation = null,
  technicals = null,
  capitalFlow = null,
  ifindFundamentals = null
} = {}) {
  const anomalies = [];
  const latest = financialTrend?.latest || null;

  // 1. Non-recurring distortion (strict != null guards prevent TypeError when financialTrend is null)
  if (latest?.roeGap != null && Math.abs(latest.roeGap) >= 2.5) {
    anomalies.push({
      code: 'ROE_NON_RECURRING_GAP',
      severity: 'HIGH',
      title: '表观利润与扣非主业存在显著剪刀差',
      detail: `最新报告期（${latest.report}）加权 ROE 为 ${latest.roe}%，而扣非加权 ROE 为 ${latest.deductRoe}%（差值 ${latest.roeGap >= 0 ? '+' : ''}${latest.roeGap}pct），说明非经常性损益（如公允价值变动、投资收益或政府补助）对账面利润影响很大，切忌直接用表观 PE 估值。`,
      drillQuery: '扣非净利润 非经常性损益 公允价值变动 主业经营'
    });
  } else if (ifindFundamentals?.netProfitYi != null && ifindFundamentals?.deductProfitYi != null) {
    const np = ifindFundamentals.netProfitYi;
    const dp = ifindFundamentals.deductProfitYi;
    if (Math.abs(np) > 0.2 && Math.abs(np - dp) / Math.abs(np) >= 0.25) {
      anomalies.push({
        code: 'PROFIT_DEDUCT_GAP',
        severity: 'HIGH',
        title: '归母净利润与扣非净利润偏离超 25%',
        detail: `归母净利润 ${np} 亿元 vs 扣非净利润 ${dp} 亿元，存在较明显非经常性损益扰动，需核验主业真实造血能力。`,
        drillQuery: '非经常性损益 公允价值 主业利润'
      });
    }
  }

  // 2. Profit-to-cash divergence
  const pcf = toNum(valuation?.pcf_ttm);
  if ((latest?.cashContent != null && latest.cashContent < 70) || (pcf != null && pcf < 0)) {
    anomalies.push({
      code: 'CASHFLOW_QUALITY_GAP',
      severity: 'HIGH',
      title: '盈利现金含金量偏弱或经营现金流承压',
      detail: `${latest?.cashContent != null ? `${latest.report}净利现金含量仅 ${latest.cashContent}%` : ''}${pcf != null && pcf < 0 ? `${latest?.cashContent != null ? '，且 ' : ''}PCF_TTM 为负（${round(pcf, 1)}x）` : ''}，需重点查验应收账款回款周期、存货备货与研发/资本开支节奏。`,
      drillQuery: '经营现金流 应收账款 存货 订单回款'
    });
  }

  // 3. Revenue vs Profit growth scissors
  if (latest?.revYoy != null && latest?.profitYoy != null && Math.abs(latest.profitYoy - latest.revYoy) >= 40) {
    anomalies.push({
      code: 'REV_PROFIT_SCISSORS',
      severity: 'MEDIUM',
      title: '营收增速与利润增速出现大幅剪刀差',
      detail: `${latest.report} 营收同比 ${latest.revYoy}% vs 归母净利同比 ${latest.profitYoy}%（剪刀差 ${round(latest.profitYoy - latest.revYoy, 1)}pct），反映经营杠杆释放、毛利率剧变或单期减值/重估效应，需辨别持续性。`,
      drillQuery: '毛利率 费用率 减值 业绩变化原因'
    });
  }

  // 4. Gross margin shift across periods
  if (financialTrend?.grossMarginDelta != null && Math.abs(financialTrend.grossMarginDelta) >= 3.5 && latest?.grossMargin != null) {
    anomalies.push({
      code: 'GROSS_MARGIN_SHIFT',
      severity: 'MEDIUM',
      title: `毛利率较${financialTrend.comparedPeriod || '上期'}${financialTrend.grossMarginDelta > 0 ? '明显改善' : '明显承压'}`,
      detail: `${latest.report}毛利率 ${latest.grossMargin}%（较${financialTrend.comparedPeriod || '上期'}变动 ${financialTrend.grossMarginDelta > 0 ? '+' : ''}${financialTrend.grossMarginDelta}pct），产品定价权或上游成本正在发生变化。`,
      drillQuery: '毛利率 价格 产能利用率 竞争格局'
    });
  }

  // 5. Valuation extreme
  const pe = toNum(valuation?.pe_ttm);
  if (pe != null && (pe < 0 || pe > 85)) {
    anomalies.push({
      code: 'VALUATION_EXTREME',
      severity: 'MEDIUM',
      title: pe < 0 ? '当前处于亏损状态（PE_TTM 为负）' : `表观估值偏高（PE_TTM ${round(pe, 1)}x）`,
      detail: pe < 0
        ? '当期盈利尚未转正，传统 PE 失效，应改用 PS_TTM、在手订单及 2-3 年扭亏情景衡量安全边际。'
        : `静态 PE_TTM 达 ${round(pe, 1)}x，市场已计入高成长预期，任何单季增速不及预期都可能引发估值压缩。`,
      drillQuery: '盈利拐点 订单指引 业绩展望'
    });
  }

  // 6. 52-week technical position extreme
  if (technicals) {
    if (technicals.range_pos_52w_pct >= 88 && technicals.rsi14 >= 68) {
      anomalies.push({
        code: 'TECH_OVERBOUGHT_HIGH',
        severity: 'MEDIUM',
        title: `股价逼近近 1 年高位（52周分位 ${technicals.range_pos_52w_pct}%）且短线偏热`,
        detail: `RSI14=${technicals.rsi14}，高于 20 日均线 ${technicals.pct_vs_ma20}%，处于高位博弈区，需警惕追高后的获利盘回吐波动。`,
        drillQuery: '股价异动 机构调研 最新催化'
      });
    } else if (technicals.range_pos_52w_pct <= 22 && technicals.drawdown_from_52w_high_pct <= -25) {
      anomalies.push({
        code: 'TECH_DEEP_DRAWDOWN',
        severity: 'MEDIUM',
        title: `股价处于近 1 年低位区间（较 52 周高点回撤 ${technicals.drawdown_from_52w_high_pct}%）`,
        detail: `当前 52 周区间分位仅 ${technicals.range_pos_52w_pct}%，需区分「基本面出清的左侧机会」还是「逻辑证伪的价值陷阱」。`,
        drillQuery: '行业拐点 订单恢复 底部信号'
      });
    }
  }

  // 7. Price vs Capital Flow divergence
  if (technicals && capitalFlow?.net5dYi != null) {
    if (technicals.pct_chg_5d >= 4 && capitalFlow.net5dYi < -0.5) {
      anomalies.push({
        code: 'PRICE_FLOW_DIVERGENCE',
        severity: 'MEDIUM',
        title: '短线量价与主力资金出现背离',
        detail: `近 5 日股价上涨 +${technicals.pct_chg_5d}%，但同期主力资金净流出 ${Math.abs(capitalFlow.net5dYi)} 亿元，拉升过程伴随大资金逢高派发迹象。`,
        drillQuery: null
      });
    } else if (technicals.pct_chg_5d <= -3 && capitalFlow.net5dYi > 0.5) {
      anomalies.push({
        code: 'PRICE_FLOW_ACCUMULATION',
        severity: 'LOW',
        title: '股价回调但主力资金逆势净流入',
        detail: `近 5 日股价回撤 ${technicals.pct_chg_5d}%，但主力资金净流入 +${capitalFlow.net5dYi} 亿元，存在低位承接迹象。`,
        drillQuery: null
      });
    }
  }

  return anomalies;
}
