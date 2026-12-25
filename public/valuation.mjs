export function usableModel(m) {
  const i = m?.inputs;
  return !!(m?.available && i && [i.marketCapYi, i.baseRevTtmYi, i.targetPe, i.targetNetMarginPct]
    .every(v => Number.isFinite(v) && v > 0) && Number.isFinite(i.growth3YPct) &&
    i.growth3YPct > -100 && Number.isFinite(m.scenarios?.[1]?.upsidePct));
}

export function getActiveValuationModels(rep) {
  if (rep?.valuationPlan && rep.valuationPlan.mode !== 'worksheet') return [];
  const list = rep?.valuationModels;
  return (Array.isArray(list) && list.length ? list : [rep?.valuationModel]).filter(usableModel);
}

export function valuationTitle(rep) {
  return getActiveValuationModels(rep).length ? '可编辑估值与敏感性工作表（支持导出 Excel）' : '未来 1–3 年情景推演';
}
