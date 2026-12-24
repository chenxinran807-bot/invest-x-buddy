/**
 * Proactive Thesis Watch (Single Bulletproof Proactive Loop)
 * Principle: Save investor attention — execute read-only verification first in the background;
 * stay SILENT when no material thesis delta exists; surface a verified Thesis Delta card
 * with raw evidence citations only when a real threshold or new event hits.
 */

import * as fuyao from '../providers/fuyao.mjs';

export async function runThesisWatch({ store, thesisId = null, mode = 'watch' }) {
  const baselineRefresh = mode === 'baseline_refresh';
  const mem = store.getMemory();
  const thesis = thesisId
    ? mem.theses.find(t => t.id === thesisId)
    : mem.theses[0];

  if (!thesis) {
    throw new Error('长期记忆中暂无已守望的研究假设（请先完成一次个股研究并钉选假设）');
  }

  const thresholdPct = mem.proactivePreferences?.silenceThresholdPct ?? 2.0;
  const evidence = [];
  let quote = null;
  let val = null;
  let notices = null;

  // Step 1: Read-only background cross-verification via live Fuyao API
  try {
    const qRes = await fuyao.getQuoteSnapshot(thesis.thscode);
    evidence.push({ id: 'W1', tool: 'fuyao_quote_snapshot', quality: 'OK', ...qRes });
    quote = qRes.raw?.items?.[0] || null;
  } catch (err) {
    evidence.push({ id: 'W1', tool: 'fuyao_quote_snapshot', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [err.message], raw: null });
  }

  try {
    const vRes = await fuyao.getValuationSnapshot(thesis.thscode);
    evidence.push({ id: 'W2', tool: 'fuyao_valuation_snapshot', quality: 'OK', ...vRes });
    val = vRes.raw?.items?.[0] || null;
  } catch (err) {
    evidence.push({ id: 'W2', tool: 'fuyao_valuation_snapshot', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [err.message], raw: null });
  }

  try {
    const nRes = await fuyao.getNoticeList(thesis.thscode, 3);
    evidence.push({ id: 'W3', tool: 'fuyao_notice_list', quality: 'OK', ...nRes });
    notices = nRes.raw?.items || [];
  } catch (err) {
    evidence.push({ id: 'W3', tool: 'fuyao_notice_list', quality: 'FAILED', source: '扶摇 API', asOf: new Date().toISOString(), unit: '-', caliber: '接口失败', warnings: [err.message], raw: null });
  }

  // Step 2: Evaluate Delta against stored baseline
  const deltas = [];
  const prev = thesis.baseline || {};
  const curPrice = quote?.last_price ?? null;
  const curChgPct = quote?.price_change_ratio_pct ?? null;
  const curPe = val?.pe_ttm ?? null;
  const curPcf = val?.pcf_ttm ?? null;
  const latestNotice = notices?.[0] || null;

  const isFirstScan = prev.price === null && prev.latestNoticeSeq === null;

  if (curPrice !== null && prev.price !== null) {
    const driftPct = ((curPrice - prev.price) / prev.price) * 100;
    if (Math.abs(driftPct) >= thresholdPct) {
      deltas.push({
        type: 'PRICE_THRESHOLD',
        text: `股价相对基线（¥${prev.price}）变动 ${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(2)}%，超过守望静默阈值 ±${thresholdPct}% [W1]`,
        evidenceIds: ['W1']
      });
    }
  } else if (curChgPct !== null && Math.abs(curChgPct) >= thresholdPct) {
    deltas.push({
      type: 'INTRADAY_MOVE',
      text: `最新单日涨跌幅 ${curChgPct >= 0 ? '+' : ''}${Number(curChgPct).toFixed(2)}%（最新价 ¥${curPrice}），超过静默阈值 ±${thresholdPct}% [W1]`,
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

  if (curPcf !== null && Number(curPcf) < 0 && (isFirstScan || baselineRefresh)) {
    deltas.push({
      type: 'VALUATION_CASHFLOW_WATCH',
      text: `实时估值核验显示 PCF_TTM=${Number(curPcf).toFixed(2)}x 为负、PE_TTM=${curPe !== null ? Number(curPe).toFixed(2) + 'x' : 'null'}，触及你守望的「估值与现金流匹配度」前提 [W2]`,
      evidenceIds: ['W2']
    });
  }

  if (baselineRefresh && deltas.length === 0 && latestNotice) {
    deltas.push({
      type: 'VERIFIED_BASELINE_CHECK',
      text: `后台已完成实时只读基线复核：最新价 ¥${curPrice ?? '--'}（${curChgPct !== null ? Number(curChgPct).toFixed(2) + '%' : '--'}），PE_TTM=${curPe !== null ? Number(curPe).toFixed(2) + 'x' : '--'}，最新公告为 ${latestNotice.date}《${latestNotice.title}》[W1][W2][W3]`,
      evidenceIds: ['W1', 'W2', 'W3']
    });
  }

  const failedEv = evidence.filter(e => e.quality !== 'OK');
  if (failedEv.length > 0) {
    deltas.push({
      type: 'DATA_DEGRADED',
      text: `后台核验存在 ${failedEv.length} 项数据源异常（${failedEv.map(f => f.tool).join('、')}），已标记降级，不做正常结论判断`,
      evidenceIds: failedEv.map(f => f.id)
    });
  }

  // Update thesis baseline with verified live snapshot
  thesis.baseline = {
    price: curPrice ?? prev.price ?? null,
    pe_ttm: curPe ?? prev.pe_ttm ?? null,
    latestNoticeSeq: latestNotice?.seq ?? prev.latestNoticeSeq ?? null,
    savedAt: new Date().toISOString()
  };

  const silent = deltas.length === 0;
  const logEntry = {
    id: `pw_${Date.now().toString(36)}`,
    ts: new Date().toISOString(),
    thesisId: thesis.id,
    thscode: thesis.thscode,
    name: thesis.name,
    status: silent ? 'SILENT' : 'DELTA_CARD',
    thresholdPct,
    summary: silent
      ? `已完成 ${thesis.name}(${thesis.thscode}) 实时只读巡检（现价 ¥${curPrice ?? '--'}，涨跌 ${curChgPct !== null ? Number(curChgPct).toFixed(2) + '%' : '--'}，无新公告），未触及守望假设与 ±${thresholdPct}% 阈值 → 保持静默，不打扰注意力。`
      : `已完成 ${thesis.name}(${thesis.thscode}) 后台多源核验，发现 ${deltas.length} 项实质变化，已生成带原始字段溯源的 Thesis Delta 成品卡。`,
    assumptionsChecked: thesis.assumptions,
    deltas,
    evidence,
    userFeedback: null
  };

  store.appendProactiveLog(logEntry);
  return logEntry;
}
