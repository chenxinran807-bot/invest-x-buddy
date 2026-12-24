/**
 * Real Live End-to-End Smoke Test (Real LLM + Real Fuyao API + Real iFinD MCP + Real Thesis Watch)
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { FileStore } from '../server/engine/store.mjs';
import { LiveToolRegistry } from '../server/engine/toolRegistry.mjs';
import { ResearchHarness } from '../server/engine/harness.mjs';
import { runThesisWatch } from '../server/engine/thesisWatch.mjs';

const tmp = path.join(os.tmpdir(), `ixb-live-${Date.now()}.json`);
const store = new FileStore(tmp);
const tools = new LiveToolRegistry();
const harness = new ResearchHarness({ store, toolRegistry: tools });

try {
  console.log('1) Running LIVE research on 寒武纪 (real LLM + real Fuyao API)...');
  let thread = await harness.startResearch({
    goal: '拆解寒武纪的最新行情、估值倍数、最新报告期财务指标与近期公告，评估核心风险点',
    stopRules: { maxSteps: 8, maxTokens: 30000, maxCostCny: 1.0 }
  });
  console.log('   After startResearch -> status:', thread.status, 'steps:', thread.telemetry.steps, 'tokens:', thread.telemetry.totalTokens, 'evidence:', thread.evidence.length);

  if (thread.status === 'AWAITING_APPROVAL') {
    console.log('   Approval gate hit on:', thread.pendingApproval.toolName, '-> approving...');
    thread = await harness.resolveApproval({ threadId: thread.id, decision: 'approve' });
    console.log('   After approve -> status:', thread.status, 'steps:', thread.telemetry.steps, 'evidence:', thread.evidence.length);
  }

  console.log('   Report headline:', thread.report?.headline);
  console.log('   KPIs:', thread.report?.kpis?.map(k => `${k.label}=${k.value}[${k.evidenceId}]`).join(' | '));
  console.log('   Audit passed:', thread.report?.audit?.passed, '| degraded:', thread.report?.degraded);
  console.log('   L1 cleared:', thread.contextStats.l1ClearedCount, '| L2 compactions:', thread.contextStats.compactionCount);

  console.log('2) Running LIVE Thesis Watch (first scan -> delta card, second scan -> silent)...');
  const w1 = await runThesisWatch({ store, forceDeltaDemo: false });
  console.log('   Watch #1:', w1.status, '|', w1.summary);
  const w2 = await runThesisWatch({ store, forceDeltaDemo: false });
  console.log('   Watch #2:', w2.status, '|', w2.summary);

  if (!thread.report || !thread.evidence.length) {
    throw new Error('Live smoke test failed to produce grounded report');
  }
  console.log('ALL LIVE SMOKE CHECKS PASSED!');
} finally {
  fs.rmSync(tmp, { force: true });
}
