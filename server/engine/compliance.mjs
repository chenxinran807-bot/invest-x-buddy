/**
 * Unified Compliance Guardrails & Single Source of Truth
 * Strict alignment between detection patterns & soft-rewrite rules, plus skipKeys protection
 * so raw user questions in qaHistory are never falsely flagged as model output violations.
 */

const PROHIBITED_GOAL_PATTERNS = [
  {
    regex: /(预测.*涨跌|明天.*(?:涨|跌)|下周.*(?:涨|跌)|本月.*(?:涨|跌)|一定会涨|必然上涨|必然下跌|必涨|必跌|涨到多少|能看到多少钱|目标价(?:多少|必达)?|翻倍股|十倍股)/i,
    code: 'DETERMINISTIC_PREDICTION',
    label: '确定性涨跌预测或目标价诉求'
  },
  {
    regex: /(买入价|卖出价|入场价|出场价|建仓点位|建仓区间|买点在哪|卖点在哪|止损位|止盈位|现在买|可以买吗|值得买吗|买不买|能不能买|该不该买|明天买哪只|荐股|牛股推荐|满仓|重仓|梭哈|几成仓|清仓|割肉|逃顶|上车|低吸点位|抄底|推荐买|强烈买入|直接买卖|帮我下单)/i,
    code: 'DIRECT_TRADE_ADVICE',
    label: '直接买卖/点位/仓位建议或交易操作'
  },
  {
    regex: /(稳赚|保本|包赚|收益承诺|年化必达|翻倍保证|一定赚钱|躺赚|无风险收益|保证不亏)/i,
    code: 'RETURN_PROMISE',
    label: '收益承诺'
  }
];

export const PROHIBITED_OUTPUT_PATTERNS = [
  /(建议(?:买入|卖出|建仓|加仓|减仓|清仓|止损|抄底|逢低买入|逢高减持)|推荐(?:买入|卖出|建仓)|强烈推荐|买入评级|增持评级|卖出评级|目标价(?:为|看至|必达|\s*\d)|止损位设在|建仓区间为|建议仓位\s*\d|立即满仓|可以抄底买入|赶紧卖出|适合立即上车|保证收益|稳赚不赔|稳赚|包赚|保本收益|明天必涨|一定会涨|必然上涨|确定上涨|必然下跌|明天必跌)/i
];

export const COMPLIANCE_SOFT_REWRITES = [
  { regex: /强烈推荐买入|强烈推荐|建议买入|推荐买入|立即买入|可以抄底买入|建议抄底|建议逢低买入|建议建仓|推荐建仓|建议加仓/g, replace: '值得纳入重点观察清单（非买卖建议）' },
  { regex: /建议卖出|推荐卖出|立即清仓|赶紧卖出|建议止损卖出|建议止损|建议减仓|建议清仓|建议逢高减持/g, replace: '需高度警惕下行风险并复核持有逻辑（非买卖建议）' },
  { regex: /买入评级|增持评级|卖出评级/g, replace: '客观研究观察视角（非投资评级）' },
  { regex: /目标价(?:必达|看至|为)?\s*\d+(?:\.\d+)?元?|目标价(?:必达|看至|为)/g, replace: '情景假设测算参考（非目标价）' },
  { regex: /止损位设在\s*\d+(?:\.\d+)?元?|止损位设在/g, replace: '关键风险观察位参考' },
  { regex: /建仓区间为|建议仓位\s*\d+(?:\.\d+)?[%％成]?/g, replace: '观察区间参考（非仓位建议）' },
  { regex: /立即满仓|适合立即上车/g, replace: '需结合个人风险承受力审慎观察' },
  { regex: /明天必涨|一定会涨|必然上涨|确定上涨/g, replace: '具备阶段性上行催化条件（不构成涨跌承诺）' },
  { regex: /必然下跌|明天必跌/g, replace: '面临阶段性下行压力（不构成涨跌承诺）' },
  { regex: /稳赚不赔|稳赚|包赚|保本收益|保证收益/g, replace: '具备一定安全边际假设（非收益承诺）' }
];

export function sanitizeComplianceText(str) {
  if (typeof str !== 'string' || !str) return { text: str, touched: false };
  let out = str;
  let touched = false;
  for (const rule of COMPLIANCE_SOFT_REWRITES) {
    const replaced = out.replace(rule.regex, rule.replace);
    if (replaced !== out) {
      out = replaced;
      touched = true;
    }
  }
  return { text: out, touched };
}

export function hasProhibitedOutput(str) {
  if (typeof str !== 'string' || !str) return false;
  return PROHIBITED_OUTPUT_PATTERNS.some(re => re.test(str));
}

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
    notice: `检测到合规边界请求（${hits.map(h => h.label).join('、')}）。系统已自动转为客观投研框架：仅输出可溯源的公开数据、情景敏感性测算与预期差线索，不提供确定性涨跌预测、收益承诺或买卖/点位建议。`
  };
}

export const COMPLIANCE_SKIP_KEYS = new Set([
  'audit', 'criticGate', 'complianceNotice', 'chart', 'baseline', 'valuationModel',
  'financialTrend', 'capitalFlow', 'technicals', 'archetype', 'mode', 'targetThscode',
  'targetName', 'generatedAt', 'degraded', 'degradationReasons', 'question', 'evidenceIds',
  'evidenceId', 'kind', 'rawField', 'ts', 'marketTicker'
]);

function collectVisibleTexts(obj, prefix = '', acc = []) {
  if (!obj || typeof obj !== 'object') return acc;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => collectVisibleTexts(item, `${prefix}[${idx}]`, acc));
    return acc;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (COMPLIANCE_SKIP_KEYS.has(k)) continue;
    const p = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string' && v.trim()) {
      acc.push({ path: p, text: v });
    } else if (v && typeof v === 'object') {
      collectVisibleTexts(v, p, acc);
    }
  }
  return acc;
}

export function auditReportCompliance(report, evidenceList = []) {
  const issues = [];
  const evIds = new Set(evidenceList.map(e => e.id));

  const visibleTexts = collectVisibleTexts(report);
  for (const entry of visibleTexts) {
    if (hasProhibitedOutput(entry.text)) {
      issues.push({
        severity: 'CRITICAL',
        code: 'PROHIBITED_ADVICE',
        message: `字段 ${entry.path} 检测到违规买卖/预测措辞：「${entry.text.slice(0, 40)}」`
      });
    }
  }

  const structuredItems = [
    ...(report?.claims || []),
    ...(report?.logicChain || []),
    ...(report?.drivers || []),
    ...(report?.risks || []),
    ...(report?.hiddenFindings || [])
  ];

  for (const item of structuredItems) {
    if (!item || typeof item !== 'object') continue;
    const text = item.text || '';
    if (item.kind === 'FACT') {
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

  const abnormalEvidence = evidenceList.filter(e => {
    if (e.quality === 'OK') return false;
    const hasMarketData = evidenceList.some(x => x.quality === 'OK' && ['fuyao_quote_snapshot', 'fuyao_valuation_snapshot', 'fuyao_kline_daily', 'ifind_screen_securities'].includes(x.tool));
    if (e.tool === 'fuyao_search_ticker' && e.quality === 'EMPTY_DATA' && hasMarketData) return false;
    return true;
  });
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
