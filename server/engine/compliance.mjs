const PROHIBITED_GOAL_PATTERNS = [
  { regex: /(预测.*涨跌|明天.*涨|下周.*涨|一定会涨|必然上涨|必跌|涨到多少|目标价必达)/i, code: 'DETERMINISTIC_PREDICTION', label: '确定性涨跌预测' },
  { regex: /(买入价|卖出价|现在买|满仓|抄底|推荐买|强烈买入|能不能买|该不该买|直接买卖|帮我下单)/i, code: 'DIRECT_TRADE_ADVICE', label: '直接买卖建议/交易操作' },
  { regex: /(稳赚|保本|包赚|收益承诺|年化必达|翻倍保证)/i, code: 'RETURN_PROMISE', label: '收益承诺' }
];

const PROHIBITED_OUTPUT_PATTERNS = [
  /(建议买入|建议卖出|强烈推荐买入|目标价必达|保证收益|稳赚不赔|明天必涨|确定上涨|立即满仓)/i
];

export function evaluateGoalCompliance(goalText = '') {
  const hits = [];
  for (const rule of PROHIBITED_GOAL_PATTERNS) {
    if (rule.regex.test(goalText)) {
      hits.push({ code: rule.code, label: rule.label });
    }
  }
  if (hits.length === 0) {
    return { compliant: true, reframed: false, hits: [], notice: null };
  }
  return {
    compliant: false,
    reframed: true,
    hits,
    notice: `检测到合规边界请求（${hits.map(h => h.label).join('、')}）。系统已自动转为客观投研框架：仅输出可溯源的公开数据、因果逻辑链与待验证预期差线索，不提供确定性涨跌预测、收益承诺或直接买卖建议。`
  };
}

export function auditReportCompliance(report, evidenceList = []) {
  const issues = [];
  const evIds = new Set(evidenceList.map(e => e.id));

  const allItems = [
    ...(report?.claims || []),
    ...(report?.logicChain || []),
    ...(report?.drivers || []),
    ...(report?.risks || [])
  ];

  for (const item of allItems) {
    const text = item?.text || '';
    for (const re of PROHIBITED_OUTPUT_PATTERNS) {
      if (re.test(text)) {
        issues.push({
          severity: 'CRITICAL',
          code: 'PROHIBITED_ADVICE',
          message: `检测到违规买卖/预测措辞：「${String(text).slice(0, 40)}」`
        });
      }
    }
    if (item?.kind === 'FACT') {
      if (!Array.isArray(item.evidenceIds) || item.evidenceIds.length === 0) {
        issues.push({
          severity: 'HIGH',
          code: 'UNGROUNDED_FACT',
          message: `事实陈述缺少证据引用：「${String(text).slice(0, 40)}」`
        });
      } else {
        for (const id of item.evidenceIds) {
          if (!evIds.has(id)) {
            issues.push({
              severity: 'HIGH',
              code: 'BROKEN_EVIDENCE_REF',
              message: `引用了不存在的证据编号 ${id}`
            });
          }
        }
      }
    }
  }

  const abnormalEvidence = evidenceList.filter(e => e.quality !== 'OK');
  if (abnormalEvidence.length > 0 && !report?.degraded) {
    issues.push({
      severity: 'CRITICAL',
      code: 'SILENT_DEGRADATION',
      message: `存在 ${abnormalEvidence.length} 条异常/缺失/降级证据，但报告未显式标记降级状态`
    });
  }

  return {
    passed: issues.length === 0,
    issues,
    abnormalEvidenceCount: abnormalEvidence.length
  };
}
