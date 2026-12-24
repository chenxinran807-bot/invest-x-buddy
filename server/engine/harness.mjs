import { evaluateGoalCompliance, auditReportCompliance } from './compliance.mjs';
import { computeContextMetrics, applyToolResultClearing, compactMessages } from './context.mjs';
import { callLLM } from './llm.mjs';
import { PERMISSION_TIERS } from './toolRegistry.mjs';

export const DEFAULT_STOP_RULES = {
  maxSteps: 10,
  maxTokens: 32000,
  maxCostCny: 1.00
};

const SYSTEM_PROMPT = `你是「投资 X Buddy」个人投研 Agent。
核心产品原则：帮助投资者节省注意力、提高注意力使用效率、降低决策数量、提高决策质量。

严格工作流与合规铁律：
1. 若用户提到中文公司名/简称，必须先调用 fuyao_search_ticker 确认准确 thscode，禁止凭记忆猜代码。
2. 对单只 A 股研究，优先调用 fuyao_quote_snapshot、fuyao_valuation_snapshot、fuyao_kline_daily、fuyao_financial_indicators、fuyao_notice_list 获取可溯源事实；如需公告原文深度核验，调用 ifind_search_notice（会触发用户审批确认）或 ifind_search_news。
3. 严禁输出确定性涨跌预测、收益承诺或任何直接买卖建议（不得出现“建议买入/卖出/强烈推荐/稳赚/明天必涨”等表述）。
4. 若任一工具调用失败、字段缺失（null）、数据过期或口径冲突，必须在报告中显式说明缺口与降级状态，绝不允许静默生成看似正常的结论。
5. 所有数据调用完成后，最终回复必须输出一个严格合法的 JSON 对象（不要用 markdown 代码块包裹之外的多余解释），格式如下：
{
  "headline": "一句结论式客观标题（不含买卖建议）",
  "targetThscode": "688256.SH",
  "targetName": "寒武纪",
  "summary": "2-3句高信息密度摘要",
  "kpis": [
    { "label": "指标名", "value": "带单位数值", "sub": "时点或口径补充", "evidenceId": "E2", "rawField": "last_price" }
  ],
  "bullPoints": [
    { "text": "支持面/积极信号事实", "evidenceIds": ["E2"] }
  ],
  "bearPoints": [
    { "text": "风险面/制约因素事实", "evidenceIds": ["E3"] }
  ],
  "claims": [
    { "kind": "FACT", "text": "可溯源客观事实（必须带来源数值与口径）", "evidenceIds": ["E2"] },
    { "kind": "INFERENCE", "text": "基于上述事实的审慎推断（非买卖建议）", "evidenceIds": ["E2", "E3"] },
    { "kind": "UNCERTAINTY", "text": "关键不确定性、风险点或数据缺口", "evidenceIds": [] }
  ],
  "suggestedTheses": [
    "可供用户钉选到假设守望(Thesis Watch)的可跟踪前提 1",
    "可供用户钉选到假设守望(Thesis Watch)的可跟踪前提 2"
  ]
}`;

export class ResearchHarness {
  constructor({ store, toolRegistry, llmCaller = callLLM }) {
    this.store = store;
    this.tools = toolRegistry;
    this.llmCaller = llmCaller;
    this.stopSignals = new Set();
  }

  requestStop(threadId) {
    this.stopSignals.add(threadId);
    const thread = this.store.getThread(threadId);
    if (thread && ['PLANNING', 'EXECUTING', 'AWAITING_APPROVAL'].includes(thread.status)) {
      thread.status = 'STOPPED';
      thread.pendingApproval = null;
      this._trace(thread, 'STOP_RULE', '用户手动触发停止规则，已安全中止并保留检查点');
      this.store.saveCheckpoint(thread, '手动停止快照');
    }
    return thread;
  }

  async startResearch({ goal, stopRules = {}, faultMode = 'normal', apiKeyOverride = '', asyncRun = false }) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new Error('研究目标不能为空');

    this.tools.resetCircuits();
    const mergedRules = { ...DEFAULT_STOP_RULES, ...stopRules };
    const thread = this.store.createThread({ goal: cleanGoal, stopRules: mergedRules, faultMode });

    const compliance = evaluateGoalCompliance(cleanGoal);
    thread.compliance = compliance;
    this._trace(
      thread,
      'COMPLIANCE_GUARD',
      compliance.reframed ? compliance.notice : '研究目标通过合规前置检查'
    );

    const mem = this.store.getMemory();
    const memText = `用户长期记忆｜自选池: ${mem.watchlist.join(', ')}｜偏好口径: ${mem.preferredCaliber}｜已守望假设: ${mem.theses.map(t => `${t.name}(${t.thscode}): ${t.assumptions.join('；')}`).join(' | ')}`;

    thread.messages = [
      { role: 'system', content: `${SYSTEM_PROMPT}\n\n${memText}` },
      {
        role: 'user',
        content: compliance.reframed
          ? `用户原始输入包含违规诉求，已按合规框架改写。请严格基于客观公开数据完成多维投研（严禁涨跌预测与买卖建议）：${cleanGoal}`
          : cleanGoal
      }
    ];

    thread.status = 'EXECUTING';
    this._trace(thread, 'PLANNER', `启动真实 Agent Loop（故障注入模式: ${faultMode}，步数上限: ${mergedRules.maxSteps}）`);
    this.store.saveCheckpoint(thread, '初始化与记忆注入完成');

    if (asyncRun) {
      this._runLoop(thread, { apiKeyOverride }).catch(err => {
        thread.status = 'DEGRADED';
        this._trace(thread, 'RUNTIME_ERROR', `后台执行异常：${err.message}`);
        this.store.saveThread(thread);
      });
      return thread;
    }
    return await this._runLoop(thread, { apiKeyOverride });
  }

  async followUp({ threadId, question, faultMode, apiKeyOverride = '', asyncRun = false }) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('未找到研究线程');
    const cleanQ = String(question || '').trim();
    if (!cleanQ) throw new Error('追问内容不能为空');

    if (faultMode) thread.faultMode = faultMode;
    this.stopSignals.delete(threadId);
    thread.pendingApproval = null;

    const compliance = evaluateGoalCompliance(cleanQ);
    if (compliance.reframed) {
      thread.compliance = compliance;
      this._trace(thread, 'COMPLIANCE_GUARD', `线程追问触发合规改写：${compliance.notice}`);
    }

    // Allow additional steps for the follow-up turn
    thread.stopRules = {
      ...(thread.stopRules || DEFAULT_STOP_RULES),
      maxSteps: Math.max((thread.stopRules?.maxSteps || 10), thread.telemetry.steps + 6)
    };

    thread.messages.push({
      role: 'user',
      content: compliance.reframed
        ? `用户追问触及合规红线，请严格在客观投研边界内回应（严禁涨跌预测与买卖建议），并按既有 JSON 格式输出更新后的完整报告：${cleanQ}`
        : `基于本线程已有证据与最新工具查询，回答以下追问，并按既有 JSON 格式输出更新后的完整报告：${cleanQ}`
    });
    thread.status = 'EXECUTING';
    this._trace(thread, 'FOLLOW_UP', `收到线程内追问：「${cleanQ.slice(0, 60)}」`);
    this.store.saveCheckpoint(thread, `追问起点: ${cleanQ.slice(0, 14)}`);

    if (asyncRun) {
      this._runLoop(thread, { apiKeyOverride }).catch(err => {
        thread.status = 'DEGRADED';
        this._trace(thread, 'RUNTIME_ERROR', `追问执行异常：${err.message}`);
        this.store.saveThread(thread);
      });
      return thread;
    }
    return await this._runLoop(thread, { apiKeyOverride });
  }

  async resolveApproval({ threadId, decision, apiKeyOverride = '', asyncRun = false }) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('未找到研究线程');
    const pending = thread.pendingApproval;
    if (!pending) return thread;

    thread.pendingApproval = null;
    const planStep = thread.plan.find(p => p.callId === pending.callId);

    if (decision === 'abort') {
      thread.status = 'STOPPED';
      if (planStep) planStep.status = 'skipped';
      this._trace(thread, 'APPROVAL', `用户拒绝并终止任务（${pending.toolName}）`);
      this.store.saveCheckpoint(thread, '审批终止快照');
      return thread;
    }

    const continueWork = async () => {
      if (decision === 'reject_fallback') {
        if (planStep) {
          planStep.status = 'skipped';
          planStep.note = '用户拒绝高成本调用，降级跳过';
        }
        const evId = `E${thread.evidence.length + 1}`;
        thread.evidence.push({
          id: evId,
          tool: pending.toolName,
          source: 'Approval Gate',
          asOf: new Date().toISOString(),
          unit: '-',
          caliber: '用户拒绝高成本工具，降级跳过',
          quality: 'SKIPPED_BY_USER',
          warnings: [`用户未批准调用 ${pending.toolName}，该维度分析留空并在报告中显式标注`],
          raw: null
        });
        thread.messages.push({
          role: 'tool',
          tool_call_id: pending.callId,
          name: pending.toolName,
          _evidenceId: evId,
          _toolName: pending.toolName,
          content: JSON.stringify({ evidenceId: evId, quality: 'SKIPPED_BY_USER', note: '用户拒绝执行高成本检索，请在报告中如实说明缺口，不得编造。' })
        });
        this._trace(thread, 'APPROVAL', `用户拒绝 ${pending.toolName}，已记录 [${evId}] 降级跳过并继续`);
        await this._drainRemainingToolCalls(thread, pending.remainingCalls || []);
        this.store.saveCheckpoint(thread, `审批拒绝降级: ${pending.toolName}`);
      } else {
        this._trace(thread, 'APPROVAL', `用户已批准调用 ${pending.toolName}，继续执行`);
        await this._executeToolCall(thread, {
          id: pending.callId,
          function: { name: pending.toolName, arguments: JSON.stringify(pending.args) }
        });
        await this._drainRemainingToolCalls(thread, pending.remainingCalls || []);
        this.store.saveCheckpoint(thread, `审批执行完成: ${pending.toolName}`);
      }
      return await this._runLoop(thread, { apiKeyOverride });
    };

    thread.status = 'EXECUTING';
    this.store.saveThread(thread);
    if (asyncRun) {
      continueWork().catch(err => {
        thread.status = 'DEGRADED';
        this._trace(thread, 'RUNTIME_ERROR', `审批续跑异常：${err.message}`);
        this.store.saveThread(thread);
      });
      return thread;
    }
    return await continueWork();
  }

  async restoreCheckpoint({ threadId, ckptId, resume = false, faultMode = null, apiKeyOverride = '', asyncRun = false }) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('未找到研究线程');
    const ckpt = this.store.restoreCheckpoint(thread, ckptId);
    if (!ckpt) throw new Error(`未找到检查点 ${ckptId}`);
    if (faultMode) {
      thread.faultMode = faultMode;
      this.tools.resetCircuits();
    }
    this.stopSignals.delete(threadId);
    this._trace(thread, 'CHECKPOINT', `已从服务端检查点 ${ckpt.id}（${ckpt.label}）回滚状态${faultMode ? `（故障模式切为 ${faultMode}）` : ''}`);
    this.store.saveThread(thread);
    if (resume && thread.status !== 'COMPLETED' && !thread.pendingApproval) {
      thread.status = 'EXECUTING';
      this.store.saveThread(thread);
      if (asyncRun) {
        this._runLoop(thread, { apiKeyOverride }).catch(err => {
          thread.status = 'DEGRADED';
          this._trace(thread, 'RUNTIME_ERROR', `检查点续跑异常：${err.message}`);
          this.store.saveThread(thread);
        });
        return thread;
      }
      return await this._runLoop(thread, { apiKeyOverride });
    }
    return thread;
  }

  manualCompact(threadId) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('未找到研究线程');
    const res = compactMessages(thread.messages, thread.evidence, 'manual_user');
    if (res.compacted) {
      thread.contextStats.compactionCount += 1;
      thread.contextStats.l1ClearedCount += res.l1Cleared;
      thread.contextStats.totalSavedTokens += res.savedTokens;
    }
    this._trace(
      thread,
      'CONTEXT_GOVERNANCE',
      res.compacted
        ? `手动上下文治理完成：释放 ${res.savedTokens} tokens（${res.beforeTokens} → ${res.afterTokens}，L1 清理 ${res.l1Cleared} 条，L2 折叠 ${res.l2FoldedMessages} 条）`
        : '当前上下文已精简，无需额外压缩'
    );
    this.store.saveThread(thread);
    return { thread, compaction: res };
  }

  async _runLoop(thread, { apiKeyOverride = '' } = {}) {
    const rules = thread.stopRules || DEFAULT_STOP_RULES;
    const openAITools = this.tools.toOpenAITools();

    while (true) {
      if (this.stopSignals.has(thread.id)) {
        this.stopSignals.delete(thread.id);
        thread.status = 'STOPPED';
        this.store.saveThread(thread);
        return thread;
      }
      if (thread.telemetry.steps >= rules.maxSteps) {
        this._trace(thread, 'STOP_RULE', `触及最大步数上限（${rules.maxSteps} 步），进入降级收尾合成`);
        break;
      }
      if (thread.telemetry.totalTokens >= rules.maxTokens) {
        this._trace(thread, 'STOP_RULE', `触及 Token 上限（${rules.maxTokens}），自动停止并合成已有证据`);
        break;
      }
      if (thread.telemetry.estCostCny >= rules.maxCostCny) {
        this._trace(thread, 'STOP_RULE', `触及成本上限（¥${rules.maxCostCny}），自动停止并合成已有证据`);
        break;
      }

      // Context Governance: L1 clearing + L2 auto-compaction before LLM call
      const l1 = applyToolResultClearing(thread.messages, 2);
      if (l1.cleared > 0) {
        thread.contextStats.l1ClearedCount += l1.cleared;
        thread.contextStats.totalSavedTokens += l1.savedTokens;
        this._trace(thread, 'CONTEXT_L1', `L1 Tool Result Clearing 自动清理 ${l1.cleared} 条历史原始工具载荷，释放 ${l1.savedTokens} tokens`);
      }
      const ctxMetrics = computeContextMetrics(thread.messages, 10000);
      if (ctxMetrics.usageRatio >= 0.65) {
        const comp = compactMessages(thread.messages, thread.evidence, 'auto_threshold');
        if (comp.compacted) {
          thread.contextStats.compactionCount += 1;
          thread.contextStats.totalSavedTokens += comp.savedTokens;
          this._trace(thread, 'CONTEXT_L2', `L2 Compaction 触发：释放 ${comp.savedTokens} tokens（${comp.beforeTokens} → ${comp.afterTokens}）`);
        }
      }

      // Real LLM inference turn
      let llmRes;
      try {
        llmRes = await this.llmCaller({
          messages: thread.messages,
          tools: thread.telemetry.steps < rules.maxSteps - 1 ? openAITools : null,
          apiKeyOverride
        });
      } catch (err) {
        this._trace(thread, 'LLM_ERROR', `模型调用失败，触发确定性降级合成：${err.message}`);
        thread.evidence.push({
          id: `E${thread.evidence.length + 1}`,
          tool: 'llm_inference',
          source: 'LLM Runtime',
          asOf: new Date().toISOString(),
          unit: '-',
          caliber: '模型调用降级',
          quality: 'FAILED',
          warnings: [err.message],
          raw: null
        });
        break;
      }

      thread.telemetry.llmCalls += 1;
      thread.telemetry.promptTokens += llmRes.usage?.prompt_tokens || 0;
      thread.telemetry.completionTokens += llmRes.usage?.completion_tokens || 0;
      thread.telemetry.totalTokens += llmRes.usage?.total_tokens || 0;
      thread.telemetry.estCostCny = Number((thread.telemetry.estCostCny + (llmRes.estCostCny || 0)).toFixed(4));
      thread.telemetry.latencyMs += llmRes.latencyMs || 0;

      const assistantMsg = llmRes.message;
      thread.messages.push(assistantMsg);

      const toolCalls = assistantMsg.tool_calls || [];
      if (toolCalls.length === 0) {
        // Model returned final synthesis!
        thread.report = this._buildFinalReport(thread, assistantMsg.content || '');
        const hasAbnormal = thread.evidence.some(e => e.quality !== 'OK');
        thread.status = hasAbnormal ? 'DEGRADED' : 'COMPLETED';
        this._trace(
          thread,
          'SYNTHESIS',
          `可验证研报生成完毕（合规核验: ${thread.report.audit.passed ? '通过' : '告警'}，降级: ${thread.report.degraded ? '是' : '否'}）`
        );
        this.store.saveCheckpoint(thread, '研究产物生成完毕');
        return thread;
      }

      // Process tool calls (checking permission gate before each)
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const toolName = tc.function?.name;
        const args = safeParseJson(tc.function?.arguments);
        const toolDef = this.tools.getTool(toolName);
        const tier = PERMISSION_TIERS[toolDef?.permission];

        thread.plan.push({
          callId: tc.id,
          tool: toolName,
          provider: toolDef?.provider || 'unknown',
          args,
          status: tier?.requiresApproval ? 'awaiting_approval' : 'running'
        });

        if (tier?.requiresApproval) {
          thread.status = 'AWAITING_APPROVAL';
          thread.pendingApproval = {
            callId: tc.id,
            toolName,
            permission: toolDef.permission,
            permissionLabel: tier.label,
            estCostCny: toolDef.estCostCny,
            args,
            reason: `${toolDef.description}`,
            remainingCalls: toolCalls.slice(i + 1)
          };
          this._trace(thread, 'APPROVAL_GATE', `挂起等待用户审批：${toolName}（权限: ${tier.label}，预估 ¥${toolDef.estCostCny}）`);
          this.store.saveCheckpoint(thread, `等待审批: ${toolName}`);
          return thread;
        }

        await this._executeToolCall(thread, tc);
      }

      this.store.saveCheckpoint(thread, `完成第 ${thread.telemetry.llmCalls} 轮工具取数`);
    }

    // Fallback synthesis if stopped by stop rule or LLM failure
    thread.report = this._buildFinalReport(thread, '');
    const hasAbnormal = thread.evidence.some(e => e.quality !== 'OK');
    thread.status = thread.telemetry.steps >= rules.maxSteps ? 'STOPPED' : (hasAbnormal ? 'DEGRADED' : 'COMPLETED');
    this.store.saveCheckpoint(thread, '停止/降级收尾快照');
    return thread;
  }

  async _drainRemainingToolCalls(thread, remainingCalls) {
    for (const tc of remainingCalls) {
      const toolName = tc.function?.name;
      const args = safeParseJson(tc.function?.arguments);
      const toolDef = this.tools.getTool(toolName);
      thread.plan.push({
        callId: tc.id,
        tool: toolName,
        provider: toolDef?.provider || 'unknown',
        args,
        status: 'running'
      });
      await this._executeToolCall(thread, tc);
    }
  }

  async _executeToolCall(thread, tc) {
    const toolName = tc.function?.name;
    const args = safeParseJson(tc.function?.arguments);
    const planStep = thread.plan.find(p => p.callId === tc.id);

    let res = await this.tools.execute(toolName, args, thread.faultMode);
    if (!res.ok && res.quality !== 'CIRCUIT_OPEN') {
      this._trace(thread, 'RETRY', `工具 ${toolName} 首次失败（${res.warnings?.[0]}），执行自动重试 1/1`);
      res = await this.tools.execute(toolName, args, thread.faultMode);
    }

    thread.telemetry.steps += 1;
    thread.telemetry.estCostCny = Number((thread.telemetry.estCostCny + (res.costCny || 0)).toFixed(4));
    thread.telemetry.latencyMs += res.latencyMs || 0;

    const evId = `E${thread.evidence.length + 1}`;
    const ev = {
      id: evId,
      tool: toolName,
      args,
      source: res.source,
      endpoint: res.endpoint || toolName,
      requestId: res.requestId || null,
      asOf: res.asOf,
      unit: res.unit,
      caliber: res.caliber,
      quality: res.quality,
      warnings: res.warnings || [],
      raw: res.raw
    };
    thread.evidence.push(ev);

    if (planStep) {
      planStep.status = res.ok && res.quality === 'OK' ? 'completed' : 'degraded';
      planStep.evidenceId = evId;
      planStep.latencyMs = res.latencyMs;
      if (ev.warnings.length) planStep.note = ev.warnings.join('；');
    }

    this._trace(
      thread,
      res.quality === 'OK' ? 'TOOL_OK' : 'DATA_ALERT',
      `[${evId}] ${toolName} → ${res.quality}（${res.latencyMs}ms）${ev.warnings.length ? '｜' + ev.warnings[0] : ''}`
    );

    // Compact summary fed to LLM (full raw payload stays in Evidence Registry!)
    const compactPayload = summarizeForLLM(ev);
    thread.messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      name: toolName,
      _evidenceId: evId,
      _toolName: toolName,
      content: JSON.stringify(compactPayload)
    });
  }

  _buildFinalReport(thread, rawText) {
    const abnormal = thread.evidence.filter(e => e.quality !== 'OK');
    const degraded = abnormal.length > 0;
    const degradationReasons = abnormal.map(e => `[${e.id}] ${e.tool} (${e.quality}): ${(e.warnings || []).join('；')}`);

    let parsed = extractJsonObject(rawText);
    if (!parsed || !Array.isArray(parsed.claims)) {
      parsed = deterministicFallbackReport(thread, degraded);
    }

    // Extract real K-line chart if present in evidence
    const klineEv = thread.evidence.find(e => e.tool === 'fuyao_kline_daily' && e.raw?.bars?.length);
    const chart = klineEv
      ? {
          type: 'kline',
          evidenceId: klineEv.id,
          source: klineEv.source,
          caliber: klineEv.caliber,
          asOf: klineEv.asOf,
          title: `${parsed.targetName || klineEv.raw.thscode}（${klineEv.raw.thscode}）近 ${klineEv.raw.bars.length} 个交易日前复权走势`,
          bars: klineEv.raw.bars
        }
      : null;

    // Extract baseline numbers for Thesis Watch one-click pinning
    const quoteEv = thread.evidence.find(e => e.tool === 'fuyao_quote_snapshot' && e.raw?.items?.[0]);
    const valEv = thread.evidence.find(e => e.tool === 'fuyao_valuation_snapshot' && e.raw?.items?.[0]);
    const noticeEv = thread.evidence.find(e => e.tool === 'fuyao_notice_list' && e.raw?.items?.[0]);

    const targetThscode = parsed.targetThscode || quoteEv?.raw?.items?.[0]?.thscode || valEv?.raw?.items?.[0]?.thscode || null;
    const targetName = parsed.targetName || valEv?.raw?.items?.[0]?.name || targetThscode || '研究标的';

    const report = {
      headline: parsed.headline || `${targetName} 可验证投研摘要`,
      targetThscode,
      targetName,
      summary: parsed.summary || '',
      generatedAt: new Date().toISOString(),
      degraded,
      degradationReasons,
      complianceNotice: thread.compliance?.notice || null,
      kpis: Array.isArray(parsed.kpis) ? parsed.kpis : [],
      bullPoints: Array.isArray(parsed.bullPoints) ? parsed.bullPoints : [],
      bearPoints: Array.isArray(parsed.bearPoints) ? parsed.bearPoints : [],
      claims: Array.isArray(parsed.claims) ? parsed.claims : [],
      suggestedTheses: Array.isArray(parsed.suggestedTheses) ? parsed.suggestedTheses : [],
      chart,
      baseline: {
        price: quoteEv?.raw?.items?.[0]?.last_price ?? null,
        pe_ttm: valEv?.quality === 'OK' ? (valEv?.raw?.items?.[0]?.pe_ttm ?? null) : null,
        latestNoticeSeq: noticeEv?.raw?.items?.[0]?.seq ?? null,
        savedAt: new Date().toISOString()
      }
    };

    // Enforce degradation notice inside claims if abnormal data occurred
    if (degraded && !report.claims.some(c => c.kind === 'UNCERTAINTY' && c.text.includes('降级'))) {
      report.claims.push({
        kind: 'UNCERTAINTY',
        text: `【数据降级提示】本次研究存在 ${abnormal.length} 项异常/缺失/降级证据（${abnormal.map(a => a.id).join('、')}），系统已阻止基于异常字段生成正常结论。`,
        evidenceIds: abnormal.map(a => a.id)
      });
    }

    report.audit = auditReportCompliance(report, thread.evidence);
    return report;
  }

  _trace(thread, type, message) {
    thread.trace.push({
      id: `tr_${thread.trace.length + 1}`,
      ts: new Date().toISOString(),
      type,
      message
    });
  }
}

function safeParseJson(str) {
  if (!str) return {};
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str);
  } catch {
    return {};
  }
}

function extractJsonObject(text) {
  if (!text) return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function summarizeForLLM(ev) {
  const base = {
    evidenceId: ev.id,
    tool: ev.tool,
    source: ev.source,
    asOf: ev.asOf,
    unit: ev.unit,
    caliber: ev.caliber,
    quality: ev.quality,
    warnings: ev.warnings
  };
  if (!ev.raw) return base;
  if (ev.tool === 'fuyao_kline_daily' && Array.isArray(ev.raw.bars)) {
    const bars = ev.raw.bars;
    const first = bars[0];
    const last = bars[bars.length - 1];
    const high = Math.max(...bars.map(b => b.high));
    const low = Math.min(...bars.map(b => b.low));
    return {
      ...base,
      summary: {
        thscode: ev.raw.thscode,
        bar_count: bars.length,
        first_date: first?.date,
        first_close: first?.close,
        last_date: last?.date,
        last_close: last?.close,
        period_high: high,
        period_low: low,
        period_pct_chg: first?.close ? Number((((last.close / first.close) - 1) * 100).toFixed(2)) : null
      }
    };
  }
  const rawStr = JSON.stringify(ev.raw);
  if (rawStr.length <= 1600) {
    return { ...base, data: ev.raw };
  }
  return { ...base, data_preview: rawStr.slice(0, 1500) + '...(已截断，完整字段存证据台账)' };
}

function deterministicFallbackReport(thread, degraded) {
  const quoteEv = thread.evidence.find(e => e.tool === 'fuyao_quote_snapshot' && e.raw?.items?.[0]);
  const valEv = thread.evidence.find(e => e.tool === 'fuyao_valuation_snapshot' && e.raw?.items?.[0]);
  const q = quoteEv?.raw?.items?.[0];
  const v = valEv?.raw?.items?.[0];
  const kpis = [];
  const claims = [];

  if (q && quoteEv) {
    kpis.push({ label: '最新价', value: `¥${q.last_price}`, sub: `涨跌幅 ${q.price_change_ratio_pct?.toFixed?.(2) ?? q.price_change_ratio_pct}%`, evidenceId: quoteEv.id, rawField: 'last_price' });
    claims.push({ kind: 'FACT', text: `截至 ${quoteEv.asOf}，${q.thscode} 最新价 ${q.last_price} 元，涨跌幅 ${q.price_change_ratio_pct}%。`, evidenceIds: [quoteEv.id] });
  }
  if (v && valEv) {
    kpis.push({ label: 'PE_TTM / PB_MRQ', value: valEv.quality === 'OK' ? `${v.pe_ttm ?? '--'}x / ${v.pb_mrq ?? '--'}x` : '⚠ 数据异常', sub: valEv.quality === 'OK' ? `PS_TTM ${v.ps_ttm ?? '--'}x` : valEv.warnings?.[0], evidenceId: valEv.id, rawField: 'pe_ttm' });
    if (valEv.quality === 'OK') {
      claims.push({ kind: 'FACT', text: `估值快照（${valEv.asOf}）：PE_TTM=${v.pe_ttm ?? 'null'}，PB_MRQ=${v.pb_mrq ?? 'null'}，PS_TTM=${v.ps_ttm ?? 'null'}，PCF_TTM=${v.pcf_ttm ?? 'null'}。`, evidenceIds: [valEv.id] });
    }
  }
  claims.push({
    kind: 'UNCERTAINTY',
    text: degraded
      ? '【降级合成】因触发停止规则或上游异常，系统已基于已核验字段生成保守摘要，不对缺失维度做推断。'
      : '本报告基于实时工具原始字段生成，不构成任何收益承诺或买卖建议。',
    evidenceIds: []
  });
  return {
    headline: `${v?.name || q?.thscode || '标的'} 可验证数据核验摘要`,
    targetThscode: q?.thscode || v?.thscode || null,
    targetName: v?.name || q?.thscode || '目标标的',
    summary: '已汇总实时获取的原始字段数据并保留完整溯源证据。',
    kpis,
    bullPoints: [],
    bearPoints: [],
    claims,
    suggestedTheses: ['持续跟踪最新估值倍数变化与定期报告现金流质量']
  };
}
