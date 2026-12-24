import { CONFIG } from '../config.mjs';

function formatTs(ms) {
  if (!ms) return new Date().toISOString();
  try {
    return new Date(Number(ms)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-') + ' +08:00';
  } catch {
    return new Date().toISOString();
  }
}

async function fuyaoGet(endpointPath, params = {}) {
  if (!CONFIG.fuyaoApiKey) {
    throw new Error('FUYAO_API_KEY 未配置');
  }
  const url = new URL(endpointPath, CONFIG.fuyaoBaseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, {
        headers: { 'X-api-key': CONFIG.fuyaoApiKey, Accept: 'application/json' },
        signal: controller.signal
      });
      clearTimeout(timer);
      const body = await res.json().catch(() => null);

      if (res.status === 429 || body?.code === 4001) {
        const msg = body?.message || 'rate_limited';
        if (msg.includes('daily_limited')) {
          throw new Error(`Fuyao API 日额度已达上限 (4001: ${msg})`);
        }
        if (attempt === 0) {
          await new Promise(r => setTimeout(r, 800));
          continue;
        }
        throw new Error(`Fuyao API 触发限流 (429/4001: ${msg})`);
      }
      if (!res.ok) {
        throw new Error(`Fuyao HTTP ${res.status}: ${body?.message || res.statusText}`);
      }
      if (!body || body.code !== 0) {
        throw new Error(`Fuyao 业务错误 code=${body?.code}: ${body?.message || 'unknown'}`);
      }
      return body;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt === 0 && !String(err.message).includes('daily_limited')) {
        await new Promise(r => setTimeout(r, 400));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

export async function searchTicker(query) {
  const body = await fuyaoGet('/api/meta/tickers/search', {
    q: query,
    asset_type: 'a-share,a-share-index',
    limit: 8
  });
  const items = body.data?.item || [];
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/meta/tickers/search',
    requestId: body.request_id,
    asOf: formatTs(body.data?.timestamp),
    unit: '证券代码表',
    caliber: 'A 股及指数代码消歧检索（精确/子串匹配）',
    raw: { query, count: items.length, items: items.slice(0, 6) }
  };
}

export async function getQuoteSnapshot(thscodes) {
  const body = await fuyaoGet('/api/a-share/prices/snapshot', { thscodes });
  const items = body.data?.item || [];
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/prices/snapshot',
    requestId: body.request_id,
    asOf: formatTs(body.data?.timestamp),
    unit: 'CNY / 股 / %',
    caliber: 'A 股实时或最新收盘行情快照（原始货币 CNY）',
    raw: { thscodes, timestamp: body.data?.timestamp, items }
  };
}

export function computeTechnicalStructure(allBars = []) {
  if (!Array.isArray(allBars) || allBars.length < 6) return null;
  const last = allBars[allBars.length - 1];
  const barAtBack = n => allBars[Math.max(0, allBars.length - 1 - n)];
  const win20 = allBars.slice(-20);
  const win60 = allBars.slice(-60);
  const win250 = allBars.slice(-250);

  const high20 = Math.max(...win20.map(b => b.high || b.close));
  const low20 = Math.min(...win20.map(b => b.low || b.close));
  const pos20 = high20 > low20 ? Math.round(((last.close - low20) / (high20 - low20)) * 100) : 50;

  const high52w = Math.max(...win250.map(b => b.high || b.close));
  const low52w = Math.min(...win250.map(b => b.low || b.close));
  const pos52w = high52w > low52w ? Math.round(((last.close - low52w) / (high52w - low52w)) * 100) : 50;

  // Max drawdown over 1Y window
  let peak = win250[0]?.high || win250[0]?.close || 1;
  let maxDd = 0;
  for (const b of win250) {
    if ((b.high || b.close) > peak) peak = b.high || b.close;
    const dd = peak > 0 ? ((b.low || b.close) - peak) / peak : 0;
    if (dd < maxDd) maxDd = dd;
  }
  const ddFrom52wHigh = high52w > 0 ? Number((((last.close / high52w) - 1) * 100).toFixed(2)) : 0;

  const avgVol = list => list.length ? list.reduce((s, b) => s + Number(b.volume || 0), 0) / list.length : 0;
  const vol5 = avgVol(allBars.slice(-5));
  const vol20 = avgVol(win20);
  const vol60 = avgVol(win60);
  const volRatio = vol20 > 0 ? Number((vol5 / vol20).toFixed(2)) : 1;
  const volRatio60 = vol60 > 0 ? Number((vol5 / vol60).toFixed(2)) : 1;

  // 14-day RSI
  const rsiBars = allBars.slice(-15);
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < rsiBars.length; i++) {
    const diff = rsiBars[i].close - rsiBars[i - 1].close;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  const rsi14 = Number((100 - 100 / (1 + rs)).toFixed(1));

  // Annualized volatility (20D)
  const rets = [];
  for (let i = Math.max(1, allBars.length - 20); i < allBars.length; i++) {
    const prev = allBars[i - 1].close;
    if (prev > 0) rets.push((allBars[i].close - prev) / prev);
  }
  const meanRet = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const varRet = rets.length > 1 ? rets.reduce((s, r) => s + (r - meanRet) ** 2, 0) / (rets.length - 1) : 0;
  const annualizedVolPct = Number((Math.sqrt(varRet * 250) * 100).toFixed(1));

  const maAlignment = last.ma5 > last.ma10 && last.ma10 > last.ma20 && (last.ma60 ? last.ma20 > last.ma60 : true)
    ? '多头排列（短中期均线向上发散）'
    : last.ma5 > last.ma10 && last.ma10 > last.ma20
      ? '短线多头（MA5 > MA10 > MA20）'
      : last.ma5 < last.ma10 && last.ma10 < last.ma20 && (last.ma60 ? last.ma20 < last.ma60 : true)
        ? '空头排列（均线压制下行）'
        : last.ma5 < last.ma10 && last.ma10 < last.ma20
          ? '短线偏弱（MA5 < MA10 < MA20）'
          : '均线震荡缠绕';

  const pct = (cur, base) => (base ? Number((((cur / base) - 1) * 100).toFixed(2)) : 0);
  const pctVsMa20 = pct(last.close, last.ma20);
  const pctVsMa60 = last.ma60 ? pct(last.close, last.ma60) : null;
  const pctVsMa250 = last.ma250 ? pct(last.close, last.ma250) : null;
  const pctChg5d = pct(last.close, barAtBack(5).close);
  const pctChg20d = pct(last.close, barAtBack(20).close);
  const pctChg60d = allBars.length > 60 ? pct(last.close, barAtBack(60).close) : null;
  const pctChg250d = allBars.length > 120 ? pct(last.close, win250[0].close) : null;

  // Deterministic trend score (0-100)
  let score = 50;
  if (last.close > last.ma5) score += 6; else score -= 6;
  if (last.close > last.ma20) score += 10; else score -= 10;
  if (last.ma60 && last.close > last.ma60) score += 10; else if (last.ma60) score -= 10;
  if (last.ma250 && last.close > last.ma250) score += 8; else if (last.ma250) score -= 8;
  if (volRatio >= 1.2 && pctChg5d > 0) score += 8;
  if (volRatio >= 1.2 && pctChg5d < -3) score -= 8;
  if (rsi14 >= 75) score -= 5;
  if (rsi14 <= 25) score += 4;
  score = Math.max(5, Math.min(95, Math.round(score)));

  const trendGrade = score >= 72 ? '强势多头' : score >= 56 ? '震荡偏强' : score >= 44 ? '箱体震荡' : score >= 28 ? '震荡偏弱' : '弱势下行';

  return {
    window_bars: allBars.length,
    latest_date: last.fullDate || last.date,
    latest_close: last.close,
    ma5: last.ma5,
    ma10: last.ma10,
    ma20: last.ma20,
    ma60: last.ma60 ?? null,
    ma120: last.ma120 ?? null,
    ma250: last.ma250 ?? null,
    ma_alignment: maAlignment,
    trend_score: score,
    trend_grade: trendGrade,
    pct_vs_ma20: pctVsMa20,
    pct_vs_ma60: pctVsMa60,
    pct_vs_ma250: pctVsMa250,
    pct_chg_5d: pctChg5d,
    pct_chg_20d: pctChg20d,
    pct_chg_60d: pctChg60d,
    pct_chg_250d: pctChg250d,
    support_20d_low: Number(low20.toFixed(2)),
    resistance_20d_high: Number(high20.toFixed(2)),
    range_pos_20d_pct: pos20,
    low_52w: Number(low52w.toFixed(2)),
    high_52w: Number(high52w.toFixed(2)),
    range_pos_52w_pct: pos52w,
    drawdown_from_52w_high_pct: ddFrom52wHigh,
    max_drawdown_1y_pct: Number((maxDd * 100).toFixed(2)),
    vol_ratio_5_vs_20: volRatio,
    vol_ratio_5_vs_60: volRatio60,
    annualized_vol_20d_pct: annualizedVolPct,
    rsi14
  };
}

export async function getHistoricalKline(thscode, days = 370) {
  const end = Date.now();
  const clampedDays = Math.min(Math.max(days, 30), 400);
  const start = end - clampedDays * 24 * 3600 * 1000;
  const body = await fuyaoGet('/api/a-share/prices/historical', {
    thscode,
    interval: '1d',
    start,
    end,
    adjust: 'forward'
  });
  const items = body.data?.item || [];
  const rawBars = items.slice(-260);
  const allBars = rawBars.map((b, idx, arr) => {
    const avg = n => {
      if (idx + 1 < Math.min(n, 25)) {
        const win = arr.slice(0, idx + 1);
        return Number((win.reduce((s, x) => s + Number(x.close_price || 0), 0) / win.length).toFixed(2));
      }
      if (idx + 1 < n) return null;
      const win = arr.slice(idx - (n - 1), idx + 1);
      return Number((win.reduce((s, x) => s + Number(x.close_price || 0), 0) / win.length).toFixed(2));
    };
    const d = new Date(Number(b.date_ms));
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return {
      date: `${mm}-${dd}`,
      fullDate: `${yyyy}-${mm}-${dd}`,
      open: Number(b.open_price),
      high: Number(b.high_price),
      low: Number(b.low_price),
      close: Number(b.close_price),
      ma5: avg(5),
      ma10: avg(10),
      ma20: avg(20),
      ma60: avg(60),
      ma120: avg(120),
      ma250: avg(250),
      volume: Number(b.volume || 0),
      turnover: Number(b.turnover || 0)
    };
  });

  const technicals = computeTechnicalStructure(allBars);

  // Downsample 1Y chart bars if > 120 points to keep frontend SVG crisp & fast
  const chartBars1Y = allBars.length > 130
    ? allBars.filter((_, idx) => idx % 2 === 0 || idx === allBars.length - 1)
    : allBars;

  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/prices/historical',
    requestId: body.request_id,
    asOf: formatTs(body.data?.timestamp),
    unit: 'CNY（前复权）',
    caliber: `近 ${allBars.length} 个交易日（约 1 年）日线前复权收盘价、MA5/10/20/60/120/250、52周分位、最大回撤、量比与 RSI14`,
    raw: {
      thscode,
      adjust: 'forward',
      bar_count: allBars.length,
      technicals,
      bars: allBars.slice(-60),
      bars1y: chartBars1Y
    },
    // Full unsampled 1Y daily bars kept off persisted raw JSON for exact trade-review matching
    allBars
  };
}

export async function getValuationSnapshot(thscodes) {
  const body = await fuyaoGet('/api/a-share/valuations/snapshot', { thscodes });
  const items = body.data?.item || [];
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/valuations/snapshot',
    requestId: body.request_id,
    asOf: formatTs(body.data?.timestamp),
    unit: '倍 (x)',
    caliber: '最新估值快照：PE_TTM / PE_MRQ / PB_MRQ / PS_TTM / PCF_TTM（上游空值保留 null，负值原样返回）',
    raw: { thscodes, timestamp: body.data?.timestamp, items }
  };
}

export function formatReportLabel(rep) {
  const m = String(rep || '').match(/^(\d{4})-([1-4])$/);
  if (!m) return String(rep || '');
  const map = { '1': '一季报', '2': '中报', '3': '三季报', '4': '年报' };
  return `${m[1]}${map[m[2]]}`;
}

export function getCandidateReportPeriods(now = new Date()) {
  const y = now.getFullYear();
  const month = now.getMonth() + 1;
  const list = [];
  // Build recent plausible published A-share reporting periods in reverse chronological order
  if (month >= 11) list.push(`${y}-3`, `${y}-2`, `${y}-1`, `${y - 1}-4`, `${y - 1}-3`);
  else if (month >= 9) list.push(`${y}-2`, `${y}-1`, `${y - 1}-4`, `${y - 1}-3`, `${y - 1}-2`);
  else if (month >= 5) list.push(`${y}-1`, `${y - 1}-4`, `${y - 1}-3`, `${y - 1}-2`, `${y - 2}-4`);
  else list.push(`${y - 1}-4`, `${y - 1}-3`, `${y - 1}-2`, `${y - 1}-1`, `${y - 2}-4`);
  return list;
}

export async function getFinancialIndicators(thscode, report) {
  const candidateReports = report ? [report] : getCandidateReportPeriods();
  let chosen = null;
  let lastErr = null;
  for (const rep of candidateReports) {
    try {
      const body = await fuyaoGet('/api/a-share/financials/indicators', { thscode, report: rep });
      const abilities = body.data?.abilities || [];
      const flat = {};
      let nonNullCount = 0;
      for (const blk of abilities) {
        for (const ind of blk.indicators || []) {
          flat[ind.index_id] = ind.value;
          if (ind.value !== null && ind.value !== undefined) nonNullCount += 1;
        }
      }
      if (nonNullCount > 0 || rep === candidateReports[candidateReports.length - 1]) {
        chosen = { body, rep, flat, nonNullCount };
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (!chosen) {
    throw lastErr || new Error(`未查到 ${thscode} 的财务指标数据`);
  }
  const reportLabel = formatReportLabel(chosen.rep);
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/financials/indicators',
    requestId: chosen.body.request_id,
    asOf: reportLabel,
    unit: '% / 倍 / 次（保留上游原始字符串精度）',
    caliber: `A 股定期报告（${reportLabel}）成长、盈利、偿债、营运、现金流五类财务指标`,
    raw: { thscode, report: chosen.rep, reportLabel, non_null_count: chosen.nonNullCount, indicators: chosen.flat }
  };
}

export async function getMultiPeriodFinancials(thscode, periods = null) {
  const targets = Array.isArray(periods) && periods.length ? periods : getCandidateReportPeriods().slice(0, 4);
  const settled = await Promise.allSettled(
    targets.map(rep => getFinancialIndicators(thscode, rep))
  );
  const valid = [];
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i];
    if (s.status === 'fulfilled' && s.value?.raw?.non_null_count > 0) {
      valid.push({
        report: s.value.raw.report,
        reportLabel: s.value.raw.reportLabel || formatReportLabel(s.value.raw.report),
        indicators: s.value.raw.indicators,
        requestId: s.value.requestId
      });
    }
  }
  if (!valid.length) {
    throw new Error(`未查到 ${thscode} 的多期财务指标数据`);
  }
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/financials/indicators (multi-period)',
    requestId: valid[0]?.requestId || null,
    asOf: `${valid[0].reportLabel} 等 ${valid.length} 期`,
    unit: '% / 倍 / 次',
    caliber: `A 股近 ${valid.length} 期定期报告（${valid.map(v => v.reportLabel).join(' / ')}）盈利、成长、偿债、营运与现金流对比`,
    raw: {
      thscode,
      periods: valid,
      latestReport: valid[0].reportLabel,
      latestReportCode: valid[0].report,
      indicators: valid[0].indicators
    }
  };
}

export async function getNoticeList(thscode, limit = 8) {
  const body = await fuyaoGet('/api/news/notice/list', {
    thscode,
    ctime: '0',
    limit: Math.min(Math.max(limit, 1), 15),
    classify: 'all'
  });
  const items = (body.data?.items || []).map(n => ({
    seq: n.seq,
    date: n.date,
    title: n.title,
    pc_url: n.pc_url
  }));
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/news/notice/list',
    requestId: body.request_id,
    asOf: items[0]?.date || new Date().toISOString().slice(0, 10),
    unit: '条',
    caliber: '交易所最新上市公司公告列表（按发布时间倒序）',
    raw: { thscode, total_ref: body.data?.total ?? items.length, items }
  };
}
