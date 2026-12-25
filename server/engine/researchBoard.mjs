/**
 * Phase 1 + 2: Parallel Specialized Research Blackboard & Anomaly-Driven Drilldown
 * Supports single-stock deep/fast research AND multi-stock head-to-head comparison
 * (e.g., "对比茅台和五粮液" / "药明康德 vs 昭衍新药"), while cleanly routing pure
 * sector/macro questions ("AI制药板块有哪些机会") to the flexible Agent Loop.
 */

import { adaptTracks, applyPreferences } from './revisit.mjs';
import * as fuyao from '../providers/fuyao.mjs';
import * as ifind from '../providers/ifind.mjs';
import { routeArchetype } from './archetypeRouter.mjs';
import {
  extractIfindFundamentals,
  extractIfindCapitalFlow,
  buildFinancialTrend,
  computeValuationModel,
  scanAnomalies,
  filterFreshNews
} from './quantEngine.mjs';
import { runPeerAndIndustrySubagent } from './subagent.mjs';

// Carefully curated stop-words that do NOT destroy real stock names like 新华制药/龙头股份
const SAFE_STOP_WORDS = /(深度研究|全面分析|详细分析|帮我看看|帮我分析|请分析|分析一下|研究一下|了解一下|怎么看|怎么样|值不值得|能不能|好不好|拆解|复查|最新|最近|目前|现在|当前|未来|行情|估值|财报|基本面|技术面|资金|走势|主力|同业|可比|横向|对比|比较|比较一下|预期差|催化|逻辑|影响|情况|机会|板块|行业|赛道|概念|股票|个股|公司|A股|深研|快研|一下|请问|什么|哪些|如何|为什么|以及|还有|是否|关于|针对|扣非|主业|生物资产|剪刀差|市值|透支|情景|湿实验|订单|大单|盈利|质量|兑现|复盘|跟踪|现金流|毛利率|净利率|市盈率|市净率|市销率|增长|空间|结构|表现|前景|风险|分歧点|的|了|吗|呢|吧|啊)/g;

const PURE_SECTOR_RE = /(板块|行业|赛道|概念|全市场|大盘).*(机会|有哪些|怎么看|景气|推荐|前景|逻辑)|^(?:哪些|什么|找出|选出|筛选|帮我找|帮我选|帮我筛).*(股票|公司|标的|股)|(?:ROE|PE|PB|市值|净利|资金|股息).*(?:大于|小于|高于|低于|>|<|排名前|筛选|选股)/i;

/**
 * Extract up to 3 candidate tickers/names from natural language input.
 * Returns { isSectorOnly, candidates: Array<{ thscode, query }> }.
 */
export function extractTargetCandidates(goal = '') {
  const candidates = [];
  const seen = new Set();

  // 1. Extract explicit 6-digit A-share codes first
  for (const m of goal.matchAll(/\b(\d{6})(?:\.(SH|SZ|BJ))?\b/gi)) {
    const code = m[1];
    const market = m[2]?.toUpperCase()
      || (code.startsWith('6') ? 'SH' : (code.startsWith('0') || code.startsWith('3')) ? 'SZ' : 'BJ');
    const thscode = `${code}.${market}`;
    if (!seen.has(thscode)) {
      seen.add(thscode);
      candidates.push({ thscode, query: code });
    }
  }

  // If no explicit code and input is clearly a pure sector/macro question, let Agent Loop handle it
  if (candidates.length === 0 && PURE_SECTOR_RE.test(goal)) {
    return { isSectorOnly: true, candidates: [] };
  }

  // 2. Split on comparison connectors & punctuation, then strip common leading/trailing colloquial affixes per token
  const splitText = goal
    .replace(/\b\d{6}(?:\.(?:SH|SZ|BJ))?\b/gi, ' ')
    .replace(/(?:vs\.?|VS|PK|pk|和|与|跟|以及|相比|对比|比起|还是|或者)/g, ' ')
    .replace(/[，。！？、,.!?()（）【】\[\]""''：:；;·/\s]+/g, ' ')
    .replace(SAFE_STOP_WORDS, ' ')
    .trim();

  const rawTokens = splitText
    .split(/\s+/)
    .map(t => t
      .replace(/^(?:请|帮我|给我|我想|麻烦)?(?:分析|研究|看看|聊聊|查查|查一下|解读|评估|诊断|了解|比较|对比)+/g, '')
      .replace(/(?:哪个更好|哪个好|谁更好|怎么选|买哪个|怎么样|怎么看|值不值得)+$/g, '')
      .trim())
    .filter(t => t.length >= 2 && t.length <= 8 && /[\u4e00-\u9fa5]/.test(t));

  for (const tok of rawTokens) {
    if (!seen.has(tok) && candidates.length < 4) {
      seen.add(tok);
      candidates.push({ thscode: null, query: tok });
    }
  }

  return { isSectorOnly: false, candidates: candidates.slice(0, 3) };
}

// Keep backward-compatible single helper export
export function extractTargetCandidate(goal = '') {
  const res = extractTargetCandidates(goal);
  return res.candidates[0] || { thscode: null, query: '' };
}

function recordEvidence(thread, { tool, args, res, ok = true, err = null }) {
  const evId = `E${thread.evidence.length + 1}`;
  const ev = ok
    ? {
        id: evId,
        tool,
        args,
        source: res.source,
        endpoint: res.endpoint || tool,
        requestId: res.requestId || null,
        asOf: res.asOf,
        unit: res.unit,
        caliber: res.caliber,
        quality: res.quality || 'OK',
        warnings: res.warnings || [],
        raw: res.raw
      }
    : {
        id: evId,
        tool,
        args,
        source: tool.startsWith('ifind') ? '同花顺 iFinD MCP' : '扶摇 API',
        endpoint: tool,
        requestId: null,
        asOf: new Date().toISOString(),
        unit: '-',
        caliber: '接口调用降级',
        quality: 'FAILED',
        warnings: [err?.message || '调用异常'],
        raw: null
      };

  thread.evidence.push(ev);
  thread.plan.push({
    callId: `bb_${evId}`,
    tool,
    provider: ev.source,
    args,
    status: ev.quality === 'OK' ? 'completed' : 'degraded',
    evidenceId: evId,
    latencyMs: res?.latencyMs || 0,
    note: ev.warnings[0] || ''
  });
  thread.narrative.push({
    type: 'tool',
    ts: new Date().toISOString(),
    tool,
    provider: ev.source,
    evidenceId: evId,
    status: ev.quality === 'OK' ? 'ok' : 'degraded',
    latencyMs: res?.latencyMs || 0,
    note: ev.warnings[0] || ''
  });
  return ev;
}

/**
 * Resolve one candidate strictly to an A-share equity (never locking a sector index by accident).
 */
async function resolveOneEquity(cand) {
  if (cand.thscode && /^(00|30|60|68|8|4|9)/.test(cand.thscode)) {
    try {
      const s0 = Date.now();
      const sRes = await fuyao.searchTicker(cand.query || cand.thscode.slice(0, 6));
      sRes.latencyMs = Date.now() - s0;
      const items = (sRes.raw?.items || []).filter(i => i.asset_type === 'a-share' || !i.asset_type || /\.(SH|SZ|BJ)$/.test(i.thscode));
      const exact = items.find(i => i.thscode === cand.thscode) || items[0];
      return { thscode: cand.thscode, name: exact?.name || cand.thscode, searchRes: sRes };
    } catch {
      return { thscode: cand.thscode, name: cand.thscode, searchRes: null };
    }
  }
  if (!cand.query) return null;
  try {
    const s0 = Date.now();
    const sRes = await fuyao.searchTicker(cand.query);
    sRes.latencyMs = Date.now() - s0;
    const items = (sRes.raw?.items || []).filter(i => {
      if (i.asset_type && i.asset_type !== 'a-share') return false;
      if (/指数|ETF|基金/.test(i.name || '')) return false;
      return Boolean(i.thscode);
    });
    // Require exact or strong substring match to avoid locking random stocks on vague phrases
    const hit = items.find(i => i.name === cand.query)
      || items.find(i => (i.name || '').includes(cand.query) || cand.query.includes(i.name || ''));
    if (hit?.thscode) {
      return { thscode: hit.thscode, name: hit.name, searchRes: sRes };
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Adaptive Dynamic Planner (Plan A):
 * Chooses ONLY the relevant data tracks for the user's specific question instead of running a fixed 9-tool bundle.
 * Returns { tracks: Set<string>, intentLabel: string, rationale: string }.
 */
export function planResearchTracks({ goal = '', mode = 'fast', hasExplicitPeers = false } = {}) {
  const isDeep = mode === 'deep';
  const g = String(goal || '');

  const asksPriceTechFlow = /(行情|走势|股价|涨跌|技术|均线|资金|主力|换手|融资|抄底|突破|支撑|压力|量价|短线|波段|强弱)/.test(g);
  const asksEventStory = /(新闻|催化|大单|订单|事件|利好|利空|政策|影响|故事|转型|改革|公告|调研|湿实验|AI制药|涨价|降价|产品|新品|发布|合作|并购|回购|减持)/.test(g);
  const asksValFin = /(估值|市盈率|PE|PB|PS|贵不贵|便宜|便宜吗|Price-?in|计价|财报|业绩|利润|扣非|营收|现金流|毛利率|ROE|排雷|水分|生物资产|剪刀差|基本面|分红|股息|盈利|安全边际)/.test(g);
  const asksPeers = hasExplicitPeers || /(同业|对比|可比|横向|竞争对手|同行|vs|PK)/i.test(g);
  const asksComprehensive = isDeep || /(全面|深度|完整|系统|全景|怎么样|怎么看|分析一下|研究一下)/.test(g);

  // Determine whether this is a focused question vs a broad comprehensive study
  const focusedSignalCount = [asksPriceTechFlow, asksEventStory, asksValFin].filter(Boolean).length;
  const isFocused = !isDeep && !hasExplicitPeers && focusedSignalCount === 1 && !/(全面|深度|完整|全景)/.test(g);

  const tracks = new Set(['quote']); // Live quote is always included (~100ms) for the Market Ticker Hero
  let intentLabel = '全面买方研究';
  const parts = ['实时行情'];

  if (isFocused && asksPriceTechFlow) {
    intentLabel = '行情走势与资金面聚焦';
    tracks.add('kline');
    tracks.add('capitalFlow');
    tracks.add('recentNews');
    parts.push('近1年量价走势', '近5日主力资金', '近期催化新闻');
  } else if (isFocused && asksEventStory) {
    intentLabel = '事件催化与故事推演';
    tracks.add('valuation');
    tracks.add('recentNews');
    tracks.add('notices');
    tracks.add('institutionalResearch');
    tracks.add('ifindFund');
    parts.push('估值锚点', '近30天新闻', '交易所公告', '机构调研', '市值与核心盈利');
  } else if (isFocused && asksValFin) {
    intentLabel = '基本面估值与财报排雷';
    tracks.add('valuation');
    tracks.add('multiFin');
    tracks.add('ifindFund');
    tracks.add('notices');
    tracks.add('recentNews');
    parts.push('估值快照', '近4期财报质量', '总市值与扣非盈利', '最新公告', '近期新闻');
  } else {
    // Broad / multi-dimension / deep / head-to-head comparison: pick dynamically based on signals + mode
    tracks.add('valuation');
    tracks.add('recentNews');
    parts.push('估值快照', '近期新闻');

    if (asksComprehensive || asksPriceTechFlow || isDeep) {
      tracks.add('kline');
      tracks.add('capitalFlow');
      parts.push('近1年走势结构', '近5日主力资金');
    }
    if (asksComprehensive || asksValFin || isDeep || hasExplicitPeers) {
      tracks.add('multiFin');
      tracks.add('ifindFund');
      parts.push('近4期财报', '总市值与核心盈利');
    }
    if (asksComprehensive || asksEventStory || isDeep) {
      tracks.add('notices');
      parts.push('交易所公告');
    }
    if (isDeep || (asksEventStory && !isFocused)) {
      tracks.add('institutionalResearch');
      parts.push('机构调研纪要');
    }
  }

  if (asksPeers) {
    tracks.add('peers');
    parts.push('同业估值对比');
  }

  return {
    tracks,
    intentLabel,
    plannedCount: tracks.size,
    rationale: `识别为「${intentLabel}」，动态规划核验：${parts.join('、')}`
  };
}

export async function runParallelBlackboard({ thread, goal, instructions = '', mode = 'fast', faultMode = 'normal', onProgress = null }) {
  const t0 = Date.now();
  const isDeep = mode === 'deep';
  const emit = msg => {
    if (!msg) return;
    thread.narrative.push({ type: 'note', ts: new Date().toISOString(), text: msg });
    if (onProgress) onProgress(msg);
  };

  // Step 0: Resolve 1-3 equity candidates
  const extracted = extractTargetCandidates(goal);
  if (extracted.isSectorOnly || extracted.candidates.length === 0) {
    return { resolved: false, blackboard: null };
  }

  const resolvedList = [];
  const seenCodes = new Set();
  for (const cand of extracted.candidates) {
    const hit = await resolveOneEquity(cand);
    if (hit && !seenCodes.has(hit.thscode)) {
      seenCodes.add(hit.thscode);
      resolvedList.push(hit);
      if (hit.searchRes) {
        recordEvidence(thread, { tool: 'fuyao_search_ticker', args: { query: cand.query }, res: hit.searchRes });
      }
    }
  }

  if (resolvedList.length === 0) {
    return { resolved: false, blackboard: null };
  }

  const primary = resolvedList[0];
  const explicitPeers = resolvedList.slice(1);
  let targetThscode = primary.thscode;
  let targetName = primary.name;

  const initialArchetype = routeArchetype({ goal, targetName, targetThscode });
  const plan = planResearchTracks({ goal, mode, hasExplicitPeers: explicitPeers.length > 0 });
  const path = thread.researchPath ||= { changes: [] };
  path.intent = plan.intentLabel;
  path.changes.push(...adaptTracks(plan, path.priority));
  path.changes.push(...applyPreferences(plan, instructions));
  const peerLabel = explicitPeers.length ? `（对比 ${explicitPeers.map(p => p.name).join('、')}）` : '';
  emit(`已锁定 ${targetName}${peerLabel}｜${plan.rationale}...`);

  const wrapTimed = async (fn) => {
    const st = Date.now();
    const val = await fn();
    if (val && typeof val === 'object') val.latencyMs = Date.now() - st;
    return val;
  };

  const today = new Date();
  const endDateStr = today.toISOString().slice(0, 10);
  const startDateStr = new Date(today.getTime() - 35 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  // Only dispatch the dynamically planned tracks!
  const trackPromises = {};
  const trackMeta = {};

  if (plan.tracks.has('quote')) {
    trackPromises.quote = wrapTimed(() => fuyao.getQuoteSnapshot(targetThscode));
    trackMeta.quote = ['fuyao_quote_snapshot', { thscodes: targetThscode }];
  }
  if (plan.tracks.has('valuation') || faultMode === 'tool_failure' || faultMode === 'stale_conflict') {
    trackPromises.valuation = wrapTimed(async () => {
      if (faultMode === 'tool_failure') {
        throw new Error('503 Service Unavailable: 估值上游超时（故障注入验证）');
      }
      const res = await fuyao.getValuationSnapshot(targetThscode);
      if (faultMode === 'stale_conflict') {
        return {
          ...res,
          asOf: '2025-06-30 15:00:00 +08:00',
          quality: 'STALE_CONFLICT',
          warnings: [
            '数据时点严重过期（asOf=2025-06-30，距今超过 1 年）',
            '跨源口径冲突：估值快照 PE_TTM 与最新行情/财报隐含值存在显著偏离，禁止生成正常估值结论'
          ]
        };
      }
      return res;
    });
    trackMeta.valuation = ['fuyao_valuation_snapshot', { thscodes: targetThscode }];
  }
  if (plan.tracks.has('kline')) {
    trackPromises.kline = wrapTimed(() => fuyao.getHistoricalKline(targetThscode, 375));
    trackMeta.kline = ['fuyao_kline_daily', { thscode: targetThscode, days: 375 }];
  }
  if (plan.tracks.has('multiFin') || faultMode === 'missing_fields') {
    trackPromises.multiFin = wrapTimed(async () => {
      const res = await fuyao.getMultiPeriodFinancials(targetThscode);
      if (faultMode === 'missing_fields') {
        const mutated = { ...res.raw.indicators, sale_gross_margin: null, index_weighted_avg_roe: null, net_profit_yoy_growth_ratio: null };
        const mutatedPeriods = res.raw.periods.map((p, idx) => idx === 0 ? { ...p, indicators: mutated } : p);
        return {
          ...res,
          quality: 'MISSING_FIELDS',
          warnings: ['关键盈利与成长字段缺失（毛利率、ROE、净利润同比为 null），禁止输出完整盈利能力结论'],
          raw: { ...res.raw, indicators: mutated, periods: mutatedPeriods }
        };
      }
      return res;
    });
    trackMeta.multiFin = ['fuyao_financial_indicators', { thscode: targetThscode, periods: 'multi' }];
  }
  if (plan.tracks.has('notices')) {
    trackPromises.notices = wrapTimed(() => fuyao.getNoticeList(targetThscode, isDeep ? 8 : 5));
    trackMeta.notices = ['fuyao_notice_list', { thscode: targetThscode }];
  }
  if (plan.tracks.has('ifindFund')) {
    trackPromises.ifindFund = wrapTimed(() => ifind.callIfindTool('get_security_indicators', {
      market: 'A股',
      query: `${targetName || targetThscode} 总市值 营业收入 归母净利润 扣非净利润 一致预期净利润`
    }));
    trackMeta.ifindFund = ['ifind_core_financials', { target: targetName || targetThscode }];
  }
  if (plan.tracks.has('capitalFlow')) {
    trackPromises.capitalFlow = wrapTimed(() => ifind.callIfindTool('get_security_indicators', {
      market: 'A股',
      query: `${targetName || targetThscode} 近5日主力资金净流入 换手率 融资余额`
    }));
    trackMeta.capitalFlow = ['ifind_capital_flow', { target: targetName || targetThscode }];
  }
  if (plan.tracks.has('recentNews')) {
    trackPromises.recentNews = wrapTimed(() => ifind.callIfindTool('search_news', {
      query: `${targetName || targetThscode} ${explicitPeers.map(p => p.name).join(' ')} ${goal.slice(0, 24)}`,
      size: 5,
      time_start: startDateStr,
      time_end: endDateStr
    }));
    trackMeta.recentNews = ['ifind_search_news', { query: `${targetName || targetThscode} 近期新闻与催化` }];
  }

  const keys = Object.keys(trackPromises);
  const settled = await Promise.allSettled(Object.values(trackPromises));
  const results = {};
  keys.forEach((k, i) => { results[k] = settled[i]; });

  const evMap = {};
  for (const key of keys) {
    const [toolName, args] = trackMeta[key];
    const s = results[key];
    if (s.status === 'fulfilled') {
      evMap[key] = recordEvidence(thread, { tool: toolName, args, res: s.value, ok: true });
    } else {
      evMap[key] = recordEvidence(thread, { tool: toolName, args, ok: false, err: s.reason });
    }
  }

  const quoteItem = evMap.quote?.raw?.items?.[0] || null;
  const valItem = evMap.valuation?.quality === 'OK' ? (evMap.valuation?.raw?.items?.[0] || null) : null;
  if (!targetName || targetName === targetThscode) {
    targetName = valItem?.name || evMap.valuation?.raw?.items?.[0]?.name || targetThscode;
  }

  const technicals = evMap.kline?.raw?.technicals || null;
  const financialTrend = evMap.multiFin?.raw?.periods ? buildFinancialTrend(evMap.multiFin.raw.periods) : null;
  const ifindFundamentals = evMap.ifindFund?.quality === 'OK' ? extractIfindFundamentals(evMap.ifindFund.raw?.payload) : null;
  const capitalFlow = evMap.capitalFlow?.quality === 'OK' ? extractIfindCapitalFlow(evMap.capitalFlow.raw?.payload) : null;

  const archetype = routeArchetype({
    goal,
    targetName,
    targetThscode,
    financials: evMap.multiFin?.raw?.indicators || null
  });

  const anomalies = scanAnomalies({
    financialTrend,
    valuation: valItem,
    technicals,
    capitalFlow,
    ifindFundamentals
  });

  const valuationModel = computeValuationModel({
    targetName,
    targetThscode,
    marketCapYi: ifindFundamentals?.marketCapYi,
    peTtm: valItem?.pe_ttm,
    psTtm: valItem?.ps_ttm,
    pbMrq: valItem?.pb_mrq,
    revenueAnnualYi: ifindFundamentals?.revenueYi,
    profitAnnualYi: ifindFundamentals?.netProfitYi,
    deductProfitAnnualYi: ifindFundamentals?.deductProfitYi,
    netMarginPct: financialTrend?.latest?.netMargin,
    growth3YPct: archetype.defaultGrowth3Y,
    targetPe: archetype.defaultTargetPe,
    archetypeId: archetype.id
  });

  // Step 2: Dynamically planned Peer Comparison & Institutional Research Drilldown
  const peerCodes = Array.from(new Set([
    ...explicitPeers.map(p => p.thscode),
    ...(archetype.suggestedPeers || [])
  ])).filter(c => c && c !== targetThscode).slice(0, 3);

  const wantsPeers = plan.tracks.has('peers');
  const revisions = adaptTracks(plan, null, anomalies, isDeep);
  path.changes.push(...revisions);
  if (revisions.length) emit(revisions[0]);
  const wantsInstResearch = plan.tracks.has('institutionalResearch');
  let peerEvidence = null;
  let drillEvidence = null;

  if ((wantsPeers && peerCodes.length > 0) || wantsInstResearch) {
    emit(explicitPeers.length > 0
      ? `正在拉取 ${targetName} 与 ${explicitPeers.map(p => p.name).join('、')} 的同口径估值与财务质量对比...`
      : wantsInstResearch && anomalies.length > 0
        ? `已发现 ${anomalies.length} 项关键异动，正在定向查阅机构调研纪要${wantsPeers ? '与同业估值' : ''}...`
        : '正在补充核验机构调研与同业数据...');

    const deepTasks = [];
    if (wantsPeers && peerCodes.length > 0) {
      deepTasks.push(
        wrapTimed(() => runPeerAndIndustrySubagent({
          primaryThscode: targetThscode,
          peerThscodes: peerCodes,
          industryQuery: `${targetName} ${explicitPeers.map(p => p.name).join(' ')} ${archetype.shortTag} 行业景气度`,
          faultMode
        })).then(res => {
          peerEvidence = recordEvidence(thread, {
            tool: 'subagent_peer_and_industry',
            args: { primaryThscode: targetThscode, peerThscodes: peerCodes },
            res,
            ok: true
          });
          thread.contextStats.subagentCalls = (thread.contextStats.subagentCalls || 0) + 1;
          thread.contextStats.isolatedTokensSaved = (thread.contextStats.isolatedTokensSaved || 0) + (res.isolatedTokensSaved || 0);
          thread.contextStats.totalSavedTokens = (thread.contextStats.totalSavedTokens || 0) + (res.isolatedTokensSaved || 0);
        }).catch(err => {
          peerEvidence = recordEvidence(thread, {
            tool: 'subagent_peer_and_industry',
            args: { primaryThscode: targetThscode, peerThscodes: peerCodes },
            ok: false,
            err
          });
        })
      );
    }

    // For head-to-head multi-stock comparisons, pull financial quality AND real market cap/revenue for compared peer(s) in parallel!
    let peerFinancials = [];
    const peerIfindMap = {};
    if (explicitPeers.length > 0) {
      for (const peer of explicitPeers.slice(0, 2)) {
        deepTasks.push(
          wrapTimed(() => fuyao.getFinancialIndicators(peer.thscode)).then(res => {
            const pEv = recordEvidence(thread, {
              tool: 'fuyao_financial_indicators',
              args: { thscode: peer.thscode },
              res,
              ok: true
            });
            const ind = res.raw?.indicators || {};
            peerFinancials.push({
              thscode: peer.thscode,
              name: peer.name,
              report: res.raw?.reportLabel || res.raw?.report,
              evidenceId: pEv.id,
              revYoy: ind.calculate_operating_income_yoy_growth_ratio ?? null,
              profitYoy: ind.calculate_parent_holder_net_profit_yoy_growth_ratio ?? null,
              grossMargin: ind.sale_gross_margin ?? null,
              netMargin: ind.sale_net_interest_ratio ?? null,
              roe: ind.index_weighted_avg_roe ?? null,
              deductRoe: ind.index_deduct_weighted_avg_roe ?? null,
              cashContent: ind.net_profit_cash_content ?? null
            });
          }).catch(() => {})
        );
        deepTasks.push(
          wrapTimed(() => ifind.callIfindTool('get_security_indicators', {
            market: 'A股',
            query: `${peer.name || peer.thscode} 总市值 营业收入 归母净利润 扣非净利润`
          })).then(res => {
            const fEv = recordEvidence(thread, {
              tool: 'ifind_core_financials',
              args: { target: peer.name || peer.thscode },
              res,
              ok: true
            });
            if (fEv.quality === 'OK') {
              peerIfindMap[peer.thscode] = extractIfindFundamentals(fEv.raw?.payload);
            }
          }).catch(() => {})
        );
      }
    }

    if (wantsInstResearch) {
      const drillQuery = anomalies.find(a => a.drillQuery)?.drillQuery || `${goal.slice(0, 20)} 在手订单 业绩展望`;
      deepTasks.push(
        wrapTimed(() => ifind.callIfindTool('search_special_text', {
          source: '机构调研',
          security: targetName,
          query: drillQuery,
          size: 4
        })).then(res => {
          drillEvidence = recordEvidence(thread, {
            tool: 'ifind_institutional_research',
            args: { security: targetName, source: '机构调研', query: drillQuery },
            res,
            ok: true
          });
        }).catch(err => {
          drillEvidence = recordEvidence(thread, {
            tool: 'ifind_institutional_research',
            args: { security: targetName, source: '机构调研', query: drillQuery },
            ok: false,
            err
          });
        })
      );
    }

    await Promise.allSettled(deepTasks);
    if (peerFinancials.length) {
      thread._peerFinancials = peerFinancials;
    }
    thread._peerIfindMap = peerIfindMap;
  }

  // Build authoritative multi-stock valuationModels (primary + compared explicit peers with REAL market caps)
  const valuationModels = [];
  if (valuationModel?.available) {
    valuationModels.push(valuationModel);
  }
  if (explicitPeers.length > 0) {
    const peerCompRows = peerEvidence?.raw?.peer_comparison || [];
    const peerFinList = thread._peerFinancials || [];
    const peerFundByCode = thread._peerIfindMap || {};
    for (const peer of explicitPeers.slice(0, 2)) {
      const pVal = peerCompRows.find(r => r.thscode === peer.thscode) || null;
      const pFin = peerFinList.find(f => f.thscode === peer.thscode) || null;
      const pFund = peerFundByCode[peer.thscode] || null;
      const pArch = routeArchetype({ goal, targetName: peer.name, targetThscode: peer.thscode });
      const pVm = computeValuationModel({
        targetName: peer.name,
        targetThscode: peer.thscode,
        marketCapYi: pFund?.marketCapYi,
        peTtm: pVal?.pe_ttm,
        psTtm: pVal?.ps_ttm,
        pbMrq: pVal?.pb_mrq,
        revenueAnnualYi: pFund?.revenueYi,
        profitAnnualYi: pFund?.netProfitYi,
        deductProfitAnnualYi: pFund?.deductProfitYi,
        netMarginPct: pFin?.netMargin,
        growth3YPct: pArch.defaultGrowth3Y,
        targetPe: pArch.defaultTargetPe,
        archetypeId: pArch.id
      });
      if (pVm?.available) {
        valuationModels.push(pVm);
      }
    }
  }

  thread.telemetry.steps += Object.keys(evMap).length + (peerEvidence ? 1 : 0) + (drillEvidence ? 1 : 0);
  thread.telemetry.latencyMs += Date.now() - t0;

  const freshNews = evMap.recentNews?.quality === 'OK'
    ? filterFreshNews(evMap.recentNews.raw?.payload, 90, today)
    : { freshItems: [], filteredStaleCount: 0, fallbackSnippet: null };

  const recentNotices = (evMap.notices?.raw?.items || []).slice(0, 6).map(n => {
    const ts = n.date ? Date.parse(n.date) : NaN;
    const ageDays = Number.isFinite(ts) ? Math.max(0, Math.round((today.getTime() - ts) / (24 * 3600 * 1000))) : null;
    return { date: n.date, ageDays, title: n.title };
  });

  const blackboard = {
    mode,
    asOfDate: endDateStr,
    planIntent: plan.intentLabel,
    plannedTracks: Array.from(plan.tracks),
    isHeadToHeadCompare: explicitPeers.length > 0,
    comparedPeers: explicitPeers.map(p => `${p.name}(${p.thscode})`),
    targetThscode,
    targetName,
    archetype,
    evidenceIndex: {
      quote: evMap.quote?.id,
      valuation: evMap.valuation?.id,
      kline: evMap.kline?.id,
      financials: evMap.multiFin?.id,
      notices: evMap.notices?.id,
      fundamentals: evMap.ifindFund?.id,
      capitalFlow: evMap.capitalFlow?.id,
      recentNews: evMap.recentNews?.id,
      peerComparison: peerEvidence?.id || null,
      institutionalResearch: drillEvidence?.id || null
    },
    quote: quoteItem ? {
      lastPrice: quoteItem.last_price,
      pctChg: quoteItem.price_change_ratio_pct,
      turnoverYuan: quoteItem.turnover,
      high: quoteItem.high_price,
      low: quoteItem.low_price,
      asOf: evMap.quote?.asOf
    } : null,
    valuation: valItem ? {
      pe_ttm: valItem.pe_ttm,
      pe_mrq: valItem.pe_mrq,
      pb_mrq: valItem.pb_mrq,
      ps_ttm: valItem.ps_ttm,
      pcf_ttm: valItem.pcf_ttm,
      asOf: evMap.valuation?.asOf
    } : { degraded: true, warnings: evMap.valuation?.warnings || ['估值数据异常'] },
    ifindFundamentals,
    financialTrend,
    technicals,
    capitalFlow,
    valuationModel,
    valuationModels,
    anomalies,
    recentNotices,
    freshNews: freshNews.freshItems,
    staleNewsFilteredCount: freshNews.filteredStaleCount,
    newsSnippet: freshNews.freshItems.length ? null : freshNews.fallbackSnippet,
    peerComparison: peerEvidence?.raw?.peer_comparison || null,
    peerFinancials: thread._peerFinancials || null,
    institutionalResearchSnippet: drillEvidence?.quality === 'OK'
      ? JSON.stringify(drillEvidence.raw?.payload || {}).slice(0, 1100)
      : null,
    abnormalEvidence: thread.evidence
      .filter(e => e.quality !== 'OK')
      .map(e => ({ id: e.id, tool: e.tool, quality: e.quality, warnings: e.warnings }))
  };

  return { resolved: true, blackboard };
}
