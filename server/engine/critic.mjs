/**
 * Phase 4: Independent Critic & Verifier Gate
 * 1. Full-tree compliance sanitization (soft rewrite + hard block fallback for any residual prohibited advice).
 * 2. Skips user's own `question` text in qaHistory so user questions are never falsely mutated/flagged.
 * 3. Strict evidence ID whitelist validation across all report sections.
 */

import { auditReportCompliance, sanitizeComplianceText, hasProhibitedOutput, COMPLIANCE_SKIP_KEYS } from './compliance.mjs';

const VALID_EVID_RE = /^[ERW]\d+$/;
const HARD_BLOCK_FALLBACK = '【已触发合规保护】该段内容涉及非客观买卖或收益承诺措辞，系统已拦截，请仅参考下方已核验公开数据与敏感性情景分析。';

function sanitizeObjectTree(obj, fixes, path = '') {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      if (typeof obj[i] === 'string') {
        const res = sanitizeComplianceText(obj[i]);
        if (res.touched) {
          obj[i] = res.text;
          fixes.push(`合规审校已软化 ${path}[${i}] 中的指令性措辞`);
        }
        if (hasProhibitedOutput(obj[i])) {
          obj[i] = HARD_BLOCK_FALLBACK;
          fixes.push(`合规审校硬阻断了 ${path}[${i}] 中的残余违规措辞`);
        }
      } else if (obj[i] && typeof obj[i] === 'object') {
        sanitizeObjectTree(obj[i], fixes, `${path}[${i}]`);
      }
    }
    return;
  }

  for (const [k, v] of Object.entries(obj)) {
    if (COMPLIANCE_SKIP_KEYS.has(k)) continue;
    const nextPath = path ? `${path}.${k}` : k;
    if (typeof v === 'string') {
      const res = sanitizeComplianceText(v);
      if (res.touched) {
        obj[k] = res.text;
        fixes.push(`合规审校已软化 ${nextPath} 中的指令性措辞`);
      }
      if (hasProhibitedOutput(obj[k])) {
        obj[k] = HARD_BLOCK_FALLBACK;
        fixes.push(`合规审校硬阻断了 ${nextPath} 中的残余违规措辞`);
      }
    } else if (v && typeof v === 'object') {
      sanitizeObjectTree(v, fixes, nextPath);
    }
  }
}

function cleanEvIdList(list, validEvIds, fixes, label) {
  if (!Array.isArray(list)) return [];
  const cleaned = list.filter(id => typeof id === 'string' && VALID_EVID_RE.test(id) && validEvIds.has(id));
  if (cleaned.length !== list.length) {
    fixes.push(`清理了 ${label} 中无效或越界证据编号`);
  }
  return cleaned;
}

export function runCriticVerification(report, evidenceList = [], blackboard = null) {
  const validEvIds = new Set(evidenceList.map(e => e.id));
  const fixes = [];

  // 1. Full-tree compliance sanitization + hard block
  sanitizeObjectTree(report, fixes);

  // 2. Verify Evidence IDs across ALL structured arrays & nested sections
  for (const key of ['drivers', 'risks', 'logicChain', 'claims', 'hiddenFindings']) {
    const arr = report[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      item.evidenceIds = cleanEvIdList(item.evidenceIds, validEvIds, fixes, key);
      if (item.kind === 'FACT' && item.evidenceIds.length === 0) {
        item.kind = 'INFERENCE';
        fixes.push(`无直接证据编号的陈述已由「事实」降级标注为「推断」`);
      }
    }
  }

  if (report.marketStory && typeof report.marketStory === 'object') {
    report.marketStory.evidenceIds = cleanEvIdList(report.marketStory.evidenceIds, validEvIds, fixes, 'marketStory');
  }
  if (report.forwardScenario && typeof report.forwardScenario === 'object') {
    report.forwardScenario.evidenceIds = cleanEvIdList(report.forwardScenario.evidenceIds, validEvIds, fixes, 'forwardScenario');
  }
  if (report.technicalView && typeof report.technicalView === 'object') {
    report.technicalView.evidenceIds = cleanEvIdList(report.technicalView.evidenceIds, validEvIds, fixes, 'technicalView');
  }
  if (report.peerTable && typeof report.peerTable === 'object') {
    report.peerTable.evidenceIds = cleanEvIdList(report.peerTable.evidenceIds, validEvIds, fixes, 'peerTable');
  }
  if (Array.isArray(report.eventTimeline)) {
    for (const ev of report.eventTimeline) {
      if (ev && ev.evidenceId && (!VALID_EVID_RE.test(ev.evidenceId) || !validEvIds.has(ev.evidenceId))) {
        ev.evidenceId = null;
        fixes.push('移除了事件时间线中的无效证据编号');
      }
    }
  }
  if (Array.isArray(report.kpis)) {
    for (const k of report.kpis) {
      if (k && k.evidenceId && (!VALID_EVID_RE.test(k.evidenceId) || !validEvIds.has(k.evidenceId))) {
        k.evidenceId = null;
        fixes.push('清除了无法核对原始字段的 KPI 证据编号');
      }
    }
  }

  const audit = auditReportCompliance(report, evidenceList);

  const okCount = evidenceList.filter(e => e.quality === 'OK').length;
  const totalCount = evidenceList.length;
  const coveragePct = totalCount > 0 ? Math.round((okCount / totalCount) * 100) : 0;

  const fullyClean = audit.passed && !report.degraded;
  const criticGate = {
    passed: audit.passed,
    fullyClean,
    mathLocked: Boolean(blackboard?.valuationModel?.available),
    anomaliesDetected: blackboard?.anomalies?.length || 0,
    evidenceOkCount: okCount,
    evidenceTotalCount: totalCount,
    coveragePct,
    fixesApplied: Array.from(new Set(fixes)),
    summary: fullyClean
      ? `已通过独立审校：${okCount}/${totalCount} 项数据源完整核验${blackboard?.valuationModel?.available ? ' · 估值由确定性引擎锁算' : ''} · 合规红线零违规`
      : report.degraded
        ? `降级提示：${okCount}/${totalCount} 项数据源可用，已阻断基于异常数据的正常结论`
        : `审校发现 ${audit.issues.length} 项待关注项，已显式标注`
  };

  report.audit = audit;
  report.criticGate = criticGate;
  return { report, criticGate };
}
