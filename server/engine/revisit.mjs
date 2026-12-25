export function previousStudy(store, id, code) {
  if (!code) return null;
  const hit = store.listThreads().filter(t => t.id !== id && t.status === 'COMPLETED' && t.targetThscode === code)
    .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const report = hit && store.getThread(hit.id)?.report;
  if (!report?.headline || report.degraded || report.audit?.passed === false) return null;
  return { id: hit.id, date: hit.updatedAt.slice(0,10), headline: String(report.headline).slice(0,140),
    risk: String(report.risks?.[0]?.text || '').slice(0,140), pe: report.baseline?.pe_ttm ?? null };
}

export function adaptTracks(plan, preference, anomalies = [], deep = false) {
  const changes = [];
  function add(track, why) {
    if (plan.tracks.has(track)) return;
    plan.tracks.add(track);
    changes.push(why);
  }
  if (preference === 'cash') add('multiFin', '按你的偏好，补看多期财报，核对利润和回款');
  if (preference === 'event') add('notices', '按你的偏好，补查交易所公告');
  if (preference === 'value') {
    add('valuation', '按你的偏好，补查估值倍数');
    add('ifindFund', '核对总市值和盈利基准');
  }
  if (anomalies.length && (deep || anomalies.some(a => a.drillQuery))) {
    add('institutionalResearch', '发现财务异常信号，追加机构调研，核对管理层解释');
  }
  plan.plannedCount = plan.tracks.size;
  return changes;
}

export function applyPreferences(plan, text = '') {
  const changes = [];
  const rules = [
    [/回款|现金流|利润质量|财报质量/, 'multiFin', '多期财报'],
    [/公告|经营风险|减持/, 'notices', '交易所公告'],
    [/估值|市盈率|增长假设/, 'valuation', '估值倍数'],
    [/估值|增长假设/, 'ifindFund', '市值和盈利基准'],
    [/主力|资金流/, 'capitalFlow', '资金流向'],
    [/市场情绪|新闻|催化/, 'recentNews', '近期新闻'],
    [/管理层|机构调研/, 'institutionalResearch', '机构调研']
  ];
  const clauses = text.split(/[，,。；;\n]/).filter(c => !/不看|不用|不要|忽略|无需|不关注|不想|别查|不需要/.test(c));
  for (const [pattern, key, name] of rules) {
    if (plan.tracks.has(key) || !clauses.some(c => pattern.test(c))) continue;
    plan.tracks.add(key);
    changes.push('按你的偏好，补查' + name);
  }
  plan.plannedCount = plan.tracks.size;
  return changes;
}
