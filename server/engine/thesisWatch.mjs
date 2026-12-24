/**
 * Proactive Thesis Watch
 * Checks ALL tracked theses concurrently when thesisId is omitted (or a single thesis if specified);
 * stays SILENT when no material thesis delta exists; surfaces verified Delta cards with provenance.
 */

import * as fuyao from '../providers/fuyao.mjs';

async function checkSingleThesis(thesis, thresholdPct, baselineRefresh) {
  const evidence = [];
  let quote = null;
  let val = null;
  let notices = null;

  const [qSettled, vSettled, nSettled] = await Promise.allSettled([
    fuyao.getQuoteSnapshot(thesis.thscode),
    fuyao.getValuationSnapshot(thesis.thscode),
    fuyao.getNoticeList(thesis.thscode, 3)
  ]);

  if (qSettled.status === 'fulfilled') {
    evidence.push({ id: 'W1', tool: 'fuyao_quote_snapshot', quality: 'OK', ...qSettled.value });
    quote = qSettled.value.raw?.items?.[0] || null;
  } else {
    evidence.push({ id: 'W1', tool: 'fuyao_quote_snapshot', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [qSettled.reason?.message || '失败'], raw: null });
  }

  if (vSettled.status === 'fulfilled') {
    evidence.push({ id: 'W2', tool: 'fuyao_valuation_snapshot', quality: 'OK', ...vSettled.value });
    val = vSettled.value.raw?.items?.[0] || null;
  } else {
    evidence.push({ id: 'W2', tool: 'fuyao_valuation_snapshot', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [vSettled.reason?.message || '失败'], raw: null });
  }

  if (nSettled.status === 'fulfilled') {
    evidence.push({ id: 'W3', tool: 'fuyao_notice_list', quality: 'OK', ...nSettled.value });
    notices = nSettled.value.raw?.items || [];
  } else {
    evidence.push({ id: 'W3', tool: 'fuyao_notice_list', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [nSettled.reason?.message || '失败'], raw: null });
  }

  const deltas = [];
  const prev = thesis.baseline || {};
  const curPrice = quote?.last_price ?? null;
  const curChgPct = quote?.price_change_ratio_pct ?? null;
  const curPe = val?.pe_ttm ?? null;
  const curPcf = val?.pcf_ttm ?? null;
  const latestNotice = notices?.[0] || null;

  const isFirstScan = prev.price == null && prev.latestNoticeSeq == null;

  if (curPrice != null && prev.price != null && prev.price > 0) {
    const driftPct = ((curPrice - prev.price) / prev.price) * 100;
    if (Math.abs(driftPct) >= thresholdPct) {
      deltas.push({
        type: 'PRICE_THRESHOLD',
        text: `股价相对跟踪基线（¥${prev.price}）变动 ${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(2)}%，超过提醒阈值 ±${thresholdPct}% [W1]`,
        evidenceIds: ['W1']
      });
    }
  } else if (curChgPct != null && Math.abs(curChgPct) >= thresholdPct) {
    deltas.push({
      type: 'INTRADAY_MOVE',
      text: `最新单日涨跌幅 ${curChgPct >= 0 ? '+' : ''}${Number(curChgPct).toFixed(2)}%（最新价 ¥${curPrice}），超过提醒阈值 ±${thresholdPct}% [W1]`,
      evidenceIds: ['W1']
    });
  }

  if (latestNotice && prev.latestNoticeSeq && latestNotice.seq !== prev.latestNoticeSeq) {
    deltas.push({
      type: 'NEW_NOTICE',
      text: `检测到交易所新公告（${latestNotice.date}）：《${latestNotice.title}》[W3]`,
      evidenceIds: ['W3']
    });
  }

  if (curPcf != null && Number(curPcf) < 0 && (isFirstScan || baselineRefresh)) {
    deltas.push({
      type: 'VALUATION_CASHFLOW_WATCH',
      text: `实时估值核验显示 PCF_TTM=${Number(curPcf).toFixed(2)}x 为负、PE_TTM=${curPe != null ? Number(curPe).toFixed(2) + 'x' : '空值'}，触及现金流匹配度关注前提 [W2]`,
      evidenceIds: ['W2']
    });
  }

  const failedEv = evidence.filter(e => e.quality !== 'OK');
  if (failedEv.length > 0) {
    deltas.push({
      type: 'DATA_DEGRADED',
      text: `后台核验存在 ${failedEv.length} 项数据源异常，已标记降级，不做正常结论判断`,
      evidenceIds: failedEv.map(f => f.id)
    });
  }

  thesis.baseline = {
    price: curPrice ?? prev.price ?? null,
    pctChg: curChgPct ?? prev.pctChg ?? null,
    pe_ttm: curPe ?? prev.pe_ttm ?? null,
    latestNoticeSeq: latestNotice?.seq ?? prev.latestNoticeSeq ?? null,
    savedAt: new Date().toISOString()
  };

  const silent = deltas.length === 0;
  return {
    id: `pw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    ts: new Date().toISOString(),
    thesisId: thesis.id,
    thscode: thesis.thscode,
    name: thesis.name,
    status: silent ? 'SILENT' : 'DELTA_CARD',
    thresholdPct,
    summary: silent
      ? `已核验 ${thesis.name}(${thesis.thscode})：最新价 ¥${curPrice ?? '--'}（${curChgPct != null ? (curChgPct >= 0 ? '+' : '') + Number(curChgPct).toFixed(2) + '%' : '--'}），无新公告，未触及 ±${thresholdPct}% 阈值 → 静默。`
      : `已核验 ${thesis.name}(${thesis.thscode})，发现 ${deltas.length} 项实质变化（最新价 ¥${curPrice ?? '--'}）。`,
    assumptionsChecked: thesis.assumptions,
    deltas,
    evidence,
    userFeedback: null
  };
}

export async function runThesisWatch({ store, thesisId = null, mode = 'watch' }) {
  const baselineRefresh = mode === 'baseline_refresh';
  const mem = store.getMemory();
  const targets = thesisId
    ? mem.theses.filter(t => t.id === thesisId)
    : (mem.theses || []).slice(0, 12);

  if (!targets.length) {
    const err = new Error('自选看板暂无跟踪标的（请先完成一次个股研究并点右上角「加入跟踪」）');
    err.statusCode = 400;
    throw err;
  }

  const thresholdPct = mem.proactivePreferences?.silenceThresholdPct ?? 2.0;
  const entries = await Promise.all(targets.map(th => checkSingleThesis(th, thresholdPct, baselineRefresh)));
  for (const entry of entries) {
    store.appendProactiveLog(entry);
  }
  return entries.length === 1 ? entries[0] : entries;
}
