/**
 * Isolated Sub-Agent Retrieval Module (Context Isolation Pattern)
 * Executes heavy multi-source retrieval (peer batch quotes/valuations, trending industry news,
 * and macro/industry EDB search) in an isolated scratchpad so verbose raw payloads never
 * pollute the lead agent's context window. Raw payloads are archived to the shared Evidence
 * Registry while only a compact distilled digest returns to the lead agent.
 */

import * as fuyao from '../providers/fuyao.mjs';
import * as ifind from '../providers/ifind.mjs';
import { estimateTokens } from './context.mjs';

export async function runPeerAndIndustrySubagent({
  primaryThscode,
  peerThscodes = [],
  industryQuery = '',
  faultMode = 'normal'
}) {
  const t0 = Date.now();
  const subResults = [];
  let rawBytes = 0;

  const allCodes = Array.from(new Set([primaryThscode, ...peerThscodes].filter(Boolean)));
  const codeCsv = allCodes.join(',');

  // 1. Batch peer quotes & valuations via Fuyao native batch API
  if (codeCsv) {
    try {
      const qRes = await fuyao.getQuoteSnapshot(codeCsv);
      rawBytes += JSON.stringify(qRes.raw || {}).length;
      subResults.push({ step: 'fuyao_batch_quotes', ok: true, data: qRes });
    } catch (err) {
      subResults.push({ step: 'fuyao_batch_quotes', ok: false, error: err.message });
    }

    try {
      if (faultMode === 'tool_failure') {
        throw new Error('503 Service Unavailable: 批量估值上游超时（故障注入）');
      }
      const vRes = await fuyao.getValuationSnapshot(codeCsv);
      rawBytes += JSON.stringify(vRes.raw || {}).length;
      subResults.push({ step: 'fuyao_batch_valuations', ok: true, data: vRes });
    } catch (err) {
      subResults.push({ step: 'fuyao_batch_valuations', ok: false, error: err.message });
    }
  }

  // 2. Industry & macro EDB indicator search + trending news via iFinD MCP
  if (industryQuery) {
    try {
      const edbRes = await ifind.callIfindTool('search_edb', { query: industryQuery });
      rawBytes += JSON.stringify(edbRes.raw || {}).length;
      subResults.push({ step: 'ifind_search_edb', ok: true, data: edbRes });
    } catch (err) {
      subResults.push({ step: 'ifind_search_edb', ok: false, error: err.message });
    }

    try {
      const newsRes = await ifind.callIfindTool('search_trending_news', { query: industryQuery });
      rawBytes += JSON.stringify(newsRes.raw || {}).length;
      subResults.push({ step: 'ifind_trending_news', ok: true, data: newsRes });
    } catch (err) {
      subResults.push({ step: 'ifind_trending_news', ok: false, error: err.message });
    }
  }

  // Build compact peer comparison matrix in isolated context
  const quoteItems = subResults.find(r => r.step === 'fuyao_batch_quotes' && r.ok)?.data?.raw?.items || [];
  const valItems = subResults.find(r => r.step === 'fuyao_batch_valuations' && r.ok)?.data?.raw?.items || [];
  const qMap = new Map(quoteItems.map(i => [i.thscode, i]));
  const vMap = new Map(valItems.map(i => [i.thscode, i]));

  const peerRows = allCodes.map(code => {
    const q = qMap.get(code);
    const v = vMap.get(code);
    return {
      thscode: code,
      name: v?.name || code,
      last_price: q?.last_price ?? null,
      pct_chg: q?.price_change_ratio_pct ?? null,
      pe_ttm: v?.pe_ttm ?? null,
      pb_mrq: v?.pb_mrq ?? null,
      ps_ttm: v?.ps_ttm ?? null,
      pcf_ttm: v?.pcf_ttm ?? null
    };
  });

  const edbEntry = subResults.find(r => r.step === 'ifind_search_edb' && r.ok)?.data;
  const newsEntry = subResults.find(r => r.step === 'ifind_trending_news' && r.ok)?.data;
  const edbPreview = edbEntry ? JSON.stringify(edbEntry.raw?.payload || {}).slice(0, 480) : null;
  const newsPreview = newsEntry ? JSON.stringify(newsEntry.raw?.payload || {}).slice(0, 480) : null;

  const failedSteps = subResults.filter(r => !r.ok);
  const distilled = {
    peer_comparison: peerRows,
    industry_query: industryQuery,
    edb_summary: edbPreview,
    trending_news_summary: newsPreview,
    failed_substeps: failedSteps.map(f => `${f.step}: ${f.error}`)
  };

  const rawTokens = estimateTokens('x'.repeat(rawBytes));
  const distilledTokens = estimateTokens(JSON.stringify(distilled));
  const isolatedTokensSaved = Math.max(0, rawTokens - distilledTokens);

  return {
    source: 'Sub-Agent 多源隔离检索（扶摇批量 + iFinD EDB/热点）',
    endpoint: 'subagent://peer_and_industry_scan',
    asOf: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-') + ' +08:00',
    unit: 'CNY / % / 倍(x) / 行业指标',
    caliber: '子 Agent 独立窗口批量拉取同业行情估值与 iFinD 行业 EDB/热点并提炼摘要，原始载荷归档至证据台账',
    quality: failedSteps.length > 0 ? 'PARTIAL_DEGRADED' : 'OK',
    warnings: failedSteps.map(f => `子检索 ${f.step} 失败：${f.error}`),
    raw: {
      peer_comparison: peerRows,
      industry_query: industryQuery,
      edb_raw: edbEntry?.raw || null,
      trending_news_raw: newsEntry?.raw || null,
      substeps: subResults.map(r => ({ step: r.step, ok: r.ok, error: r.error || null })),
      isolation_stats: {
        rawTokens,
        distilledTokens,
        isolatedTokensSaved
      }
    },
    distilledForLead: distilled,
    isolatedTokensSaved,
    latencyMs: Date.now() - t0
  };
}
