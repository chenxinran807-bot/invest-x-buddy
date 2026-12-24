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

export async function getHistoricalKline(thscode, days = 55) {
  const end = Date.now();
  const start = end - Math.min(Math.max(days, 25), 180) * 24 * 3600 * 1000;
  const body = await fuyaoGet('/api/a-share/prices/historical', {
    thscode,
    interval: '1d',
    start,
    end,
    adjust: 'forward'
  });
  const items = body.data?.item || [];
  const rawBars = items.slice(-35);
  const bars = rawBars.map((b, idx, arr) => {
    const avg = n => {
      const win = arr.slice(Math.max(0, idx - (n - 1)), idx + 1);
      return Number((win.reduce((s, x) => s + Number(x.close_price || 0), 0) / win.length).toFixed(2));
    };
    const d = new Date(Number(b.date_ms));
    const date = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return {
      date,
      open: Number(b.open_price),
      high: Number(b.high_price),
      low: Number(b.low_price),
      close: Number(b.close_price),
      ma5: avg(5),
      ma10: avg(10),
      ma20: avg(20),
      volume: Number(b.volume || 0),
      turnover: Number(b.turnover || 0)
    };
  });

  // Deterministic technical analysis indicators
  let technicals = null;
  if (bars.length >= 6) {
    const last = bars[bars.length - 1];
    const bar5 = bars[Math.max(0, bars.length - 6)];
    const bar20 = bars[Math.max(0, bars.length - 21)];
    const win20 = bars.slice(-20);
    const high20 = Math.max(...win20.map(b => b.high));
    const low20 = Math.min(...win20.map(b => b.low));
    const pos20 = high20 > low20 ? Math.round(((last.close - low20) / (high20 - low20)) * 100) : 50;

    const vol5 = bars.slice(-5).reduce((s, b) => s + b.volume, 0) / 5;
    const vol20 = win20.reduce((s, b) => s + b.volume, 0) / win20.length;
    const volRatio = vol20 > 0 ? Number((vol5 / vol20).toFixed(2)) : 1;

    // 14-day RSI
    const rsiBars = bars.slice(-15);
    let gains = 0, losses = 0;
    for (let i = 1; i < rsiBars.length; i++) {
      const diff = rsiBars[i].close - rsiBars[i - 1].close;
      if (diff > 0) gains += diff; else losses += Math.abs(diff);
    }
    const rs = losses === 0 ? 100 : gains / losses;
    const rsi14 = Number((100 - 100 / (1 + rs)).toFixed(1));

    const maAlignment = last.ma5 > last.ma10 && last.ma10 > last.ma20
      ? '多头排列（MA5 > MA10 > MA20）'
      : last.ma5 < last.ma10 && last.ma10 < last.ma20
        ? '空头排列（MA5 < MA10 < MA20）'
        : '均线震荡缠绕';

    technicals = {
      latest_close: last.close,
      ma5: last.ma5,
      ma10: last.ma10,
      ma20: last.ma20,
      ma_alignment: maAlignment,
      pct_vs_ma20: last.ma20 ? Number((((last.close / last.ma20) - 1) * 100).toFixed(2)) : 0,
      pct_chg_5d: bar5.close ? Number((((last.close / bar5.close) - 1) * 100).toFixed(2)) : 0,
      pct_chg_20d: bar20.close ? Number((((last.close / bar20.close) - 1) * 100).toFixed(2)) : 0,
      support_20d_low: Number(low20.toFixed(2)),
      resistance_20d_high: Number(high20.toFixed(2)),
      range_pos_20d_pct: pos20,
      vol_ratio_5_vs_20: volRatio,
      rsi14
    };
  }

  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/prices/historical',
    requestId: body.request_id,
    asOf: formatTs(body.data?.timestamp),
    unit: 'CNY（前复权）',
    caliber: `近 ${bars.length} 个交易日日线前复权收盘价、MA5/MA10/MA20、量比与 RSI14`,
    raw: { thscode, adjust: 'forward', bar_count: bars.length, technicals, bars: bars.slice(-25) }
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

export async function getFinancialIndicators(thscode, report) {
  const candidateReports = report ? [report] : ['2026-3', '2026-2', '2025-4', '2025-3'];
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
  return {
    source: '扶摇金融数据 API',
    endpoint: '/api/a-share/financials/indicators',
    requestId: chosen.body.request_id,
    asOf: `${chosen.rep} 报告期`,
    unit: '% / 倍 / 次（保留上游原始字符串精度）',
    caliber: `A 股定期报告（${chosen.rep}）成长、盈利、偿债、营运、现金流五类财务指标`,
    raw: { thscode, report: chosen.rep, non_null_count: chosen.nonNullCount, indicators: chosen.flat }
  };
}

export async function getNoticeList(thscode, limit = 6) {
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
