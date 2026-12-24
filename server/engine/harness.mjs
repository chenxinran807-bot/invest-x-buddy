import { evaluateGoalCompliance, auditReportCompliance } from './compliance.mjs';
import { computeContextMetrics, applyToolResultClearing, compactMessages } from './context.mjs';
import { callLLM } from './llm.mjs';
import { PERMISSION_TIERS } from './toolRegistry.mjs';

export const DEFAULT_STOP_RULES = {
  maxSteps: 10,
  maxTokens: 36000,
  maxCostCny: 1.20
};

const SYSTEM_PROMPT = `你是「投资 X Buddy」个人买方投研助手。
核心原则：节省投资者注意力，不做流水账式历史财报抄写，直接抓住决定这只股票当下与未来 1–3 年定价的核心矛盾。

严格工作流与效率纪律：
1. 必须高效取数：控制在 1–2 轮并行工具调用内完成核心数据获取，严禁反复调用同类工具浪费步数。
   - 若用户提到中文公司名，先消歧或并行调取：fuyao_search_ticker、fuyao_quote_snapshot、fuyao_valuation_snapshot、fuyao_kline_daily（已自带 MA5/MA10/MA20/量比/RSI14/20日支撑压力位）、fuyao_financial_indicators、fuyao_notice_list、ifind_capital_flow（主力/资金流向）与 ifind_search_trending_news（最新催化新闻）。
   - 如需横向对比同业估值与行业景气度，调用 subagent_peer_and_industry（一次完成）。
   - 如需深度核验财报公告原文细节，调用 ifind_search_notice（需用户确认）。
2. 每轮调用工具时，可用 1 句投资者自然中文写阶段思考（严禁出现任何英文工具名、接口名或代码字段名）。
3. 合规底线：严禁输出确定性涨跌预测、收益承诺或直接买卖操作指令（不得出现“建议买入/卖出/强烈推荐/稳赚/明天必涨”等表述）。
   - 对远期基本面：可以且应当基于核心催化因子（如新业务渗透率、大单放量、产能爬坡）做清晰的「假设情景定量测算」（例如“情景假设：若某业务 3 年后贡献 X% 收入/利润，按当前市值对应远期隐含 PE 约 Y 倍”），并明确标注为情景假设。
   - 对技术与资金面：基于真实均线/量比/RSI/资金流向，明确判断当前是否处于强势/弱势趋势，并给出客观的「趋势延续条件」与「可能掉头向下的关键观察位」。
4. 若任一工具失败、字段缺失、数据过期或口径冲突，必须在报告中显式标注降级，严禁静默输出正常结论。
5. 最终回复请保持推理简洁直接，仅输出一个严格合法的 JSON 对象（不要用额外说明文字包裹），结构如下：
{
  "headline": "直接当结论的一句话大标题（例如：AI制药订单催化重塑远期预期，但短线跌破20日线仍受资金流出压制——严禁写‘XX数据摘要/分析’）",
  "targetThscode": "688256.SH",
  "targetName": "寒武纪",
  "followupAnswer": "若本轮是针对用户的追问，用 2-3 句话直接回答该追问的核心结论；首轮研究留空字符串",
  "primaryRegime": {
    "type": "基本面远期催化主导 | 资金与技术结构主导 | 基本面与技术面背离",
    "reason": "1-2句直接说清：当下看这只票，最重要的是什么（是远期基本面核心因子重估，还是短线主力资金与技术结构）"
  },
  "summary": "2句高信息密度总览，直击当前最关键的矛盾",
  "drivers": [
    { "title": "驱动短标题(4-8字)", "kind": "FACT", "text": "1-2句带数字或最新催化事件的核心驱动", "evidenceIds": ["E2"] }
  ],
  "risks": [
    { "title": "风险短标题(4-8字)", "kind": "UNCERTAINTY", "text": "1-2句核心风险或证伪点", "evidenceIds": ["E3"] }
  ],
  "forwardScenario": {
    "coreFactor": "影响未来1-3年定价的最核心单因子（如：AI湿实验订单放量 / 1.6T光模块渗透率）",
    "quantEstimate": "基于该因子的透明定量情景推演（例如：若未来3年新业务收入占比提升至25%-30%，结合当前市值与参考净利率，远期隐含PE或盈利弹性区间测算；非收益承诺）",
    "keyMilestones": "未来 2-4 个季度用来验证该假设的 1-2 个硬指标",
    "evidenceIds": ["E3", "E5"]
  },
  "technicalView": {
    "trendStatus": "强势多头 | 震荡整理 | 弱势下行 | 放量突破",
    "capitalFlow": "基于真实资金/成交量数据的资金流向与筹码承接判断",
    "keepStrongCondition": "什么条件下维持/转入强势（结合具体均线/量比/压力位）",
    "turnWeakCondition": "什么情况下可能掉头向下（结合具体支撑位/缩量背离条件）",
    "evidenceIds": ["E4"]
  },
  "kpis": [
    { "label": "精选4-6个最关键锚点", "value": "带单位数值", "sub": "时点或口径", "evidenceId": "E2", "rawField": "last_price" }
  ],
  "logicChain": [
    { "stage": "最新催化与行业", "kind": "FACT", "text": "最新事件/行业景气事实", "evidenceIds": ["E6"] },
    { "stage": "核心因子传导", "kind": "INFERENCE", "text": "如何传导至未来1-3年收入/利润与估值重构", "evidenceIds": ["E3", "E5"] },
    { "stage": "量价与资金印证", "kind": "FACT", "text": "当前技术结构与资金流向是否认同该逻辑", "evidenceIds": ["E4"] }
  ],
  "peerTable": {
    "title": "同业估值同口径对比",
    "caliber": "扶摇最新收盘与估值快照",
    "columns": ["标的", "最新价(元)", "日涨跌", "PE_TTM", "PB_MRQ", "PS_TTM"],
    "rows": [],
    "evidenceIds": []
  },
  "eventTimeline": [
    { "date": "2026-12-20", "source": "交易所公告/资讯", "title": "事件标题", "impact": "对核心因子的具体影响", "evidenceId": "E6" }
  ],
  "alphaVerifications": [
    {
      "title": "核心分歧点标题",
      "consensusVsGap": "当前市场共识 vs 待验证的预期差",
      "actionLabel": "简短自然中文动作(如：核验三季报存货与订单，严禁出现英文工具名)",
      "actionPrompt": "自然中文追问指令"
    }
  ],
  "suggestedTheses": [
    "可供加入自选跟踪的核心观察逻辑 1",
    "可供加入自选跟踪的核心观察逻辑 2"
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
    const memText = `用户长期记忆｜自选池: ${mem.watchlist.join(', ')}｜偏好口径: ${mem.preferredCaliber}｜持续跟踪逻辑: ${mem.theses.map(t => `${t.name}(${t.thscode}): ${t.assumptions.join('；')}`).join(' | ')}`;

    thread.messages = [
      { role: 'system', content: `${SYSTEM_PROMPT}\n\n${memText}` },
      {
        role: 'user',
        content: compliance.reframed
          ? `用户原始输入包含违规诉求，已按合规框架改写。请严格基于客观公开数据完成多源逻辑链分析与预期差查证线索（严禁涨跌预测与买卖建议）：${cleanGoal}`
          : cleanGoal
      }
    ];

    thread.status = 'EXECUTING';
    thread.narrative.push({
      type: 'user',
      ts: new Date().toISOString(),
      text: cleanGoal
    });
    this._trace(thread, 'PLANNER', `启动真实 Agent Loop（故障模式: ${faultMode}，步数上限: ${mergedRules.maxSteps}）`);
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

    thread.stopRules = {
      ...(thread.stopRules || DEFAULT_STOP_RULES),
      maxSteps: Math.max((thread.stopRules?.maxSteps || 10), thread.telemetry.steps + 6)
    };

    thread.narrative = thread.narrative || [];
    thread.narrative.push({ type: 'user', ts: new Date().toISOString(), text: `补充查证：${cleanQ}` });
    thread.messages.push({
      role: 'user',
      content: compliance.reframed
        ? `用户补充追问触及合规红线，请严格在客观投研边界内补调工具核验，并按既有 JSON 格式输出更新后的完整报告：${cleanQ}`
        : `基于本线程已有证据，针对以下补充查证问题继续调用必要工具验证，并按既有 JSON 格式输出更新后的完整报告：${cleanQ}`
    });
    thread.status = 'EXECUTING';
    this._trace(thread, 'FOLLOW_UP', `收到线程内补充查证：「${cleanQ.slice(0, 60)}」`);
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
          planStep.note = '用户拒绝高配额调用，降级跳过';
        }
        const evId = `E${thread.evidence.length + 1}`;
        thread.evidence.push({
          id: evId,
          tool: pending.toolName,
          source: 'Approval Gate',
          asOf: new Date().toISOString(),
          unit: '-',
          caliber: '用户拒绝高配额工具，降级跳过',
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
          content: JSON.stringify({ evidenceId: evId, quality: 'SKIPPED_BY_USER', note: '用户拒绝执行高配额检索，请在报告中如实说明缺口，不得编造。' })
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
    let loopToolRounds = 0;

    while (true) {
      if (this.stopSignals.has(thread.id)) {
        this.stopSignals.delete(thread.id);
        thread.status = 'STOPPED';
        this.store.saveThread(thread);
        return thread;
      }
      if (thread.telemetry.steps >= rules.maxSteps) {
        this._trace(thread, 'STOP_RULE', `触及最大步数上限（${rules.maxSteps} 步），停止继续调工具并强制生成最终结论`);
        // Always give LLM one final tool-less synthesis turn if it already gathered evidence (unless maxSteps <= 2 stop-rule test)
        if (thread.evidence.length >= 3 && rules.maxSteps > 2) {
          try {
            const finalSynth = await this.llmCaller({
              messages: [
                ...thread.messages,
                { role: 'user', content: '数据已收集完毕，请停止调用工具，直接基于已有全部证据输出符合系统要求格式的完整 JSON 研究结论（标题必须是直接结论）。' }
              ],
              tools: openAITools,
              toolChoice: 'none',
              apiKeyOverride
            });
            thread.telemetry.llmCalls += 1;
            thread.telemetry.totalTokens += finalSynth.usage?.total_tokens || 0;
            thread.telemetry.estCostCny = Number((thread.telemetry.estCostCny + (finalSynth.estCostCny || 0)).toFixed(4));
            thread.telemetry.latencyMs += finalSynth.latencyMs || 0;
            thread.messages.push(finalSynth.message);
            thread.report = this._buildFinalReport(thread, finalSynth.message?.content || '');
            const hasAbnormal = thread.evidence.some(e => e.quality !== 'OK');
            thread.status = hasAbnormal ? 'DEGRADED' : 'COMPLETED';
            this.store.saveCheckpoint(thread, '步数上限后强制成稿');
            return thread;
          } catch (err) {
            this._trace(thread, 'LLM_ERROR', `收尾合成异常：${err.message}`);
          }
        }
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
        this._trace(thread, 'CONTEXT_L1', `L1 Tool Result Clearing 自动清理 ${l1.cleared} 条已消费历史载荷，释放 ${l1.savedTokens} tokens`);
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

      let llmRes;
      // Allow up to 2 parallel tool rounds per run/follow-up, then pass tool_choice:'none' to force clean synthesis
      const allowTools = thread.telemetry.steps < rules.maxSteps - 1 && loopToolRounds < 2;
      try {
        llmRes = await this.llmCaller({
          messages: thread.messages,
          tools: openAITools,
          toolChoice: allowTools ? 'auto' : 'none',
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

      // Capture investor-friendly intermediate thought into narrative stream (no raw tool names!)
      loopToolRounds += 1;
      thread.narrative = thread.narrative || [];
      const stageNote = (assistantMsg.content || '').trim();
      const HUMAN_STEP = {
        fuyao_search_ticker: '确认公司证券代码',
        fuyao_quote_snapshot: '核对最新行情与成交表现',
        fuyao_kline_daily: '拉取近期走势与量价结构',
        fuyao_valuation_snapshot: '查验最新估值倍数',
        fuyao_financial_indicators: '拆解定期报告盈利与现金流质量',
        fuyao_notice_list: '梳理近期交易所公告',
        subagent_peer_and_industry: '横向对比同业估值并检索行业景气度',
        ifind_search_trending_news: '检索近期行业热点资讯',
        ifind_search_edb: '查阅宏观与行业景气指标',
        ifind_search_notice: '深度检索公告原文细节'
      };
      if (stageNote && !/fuyao_|ifind_|subagent_/.test(stageNote)) {
        thread.narrative.push({ type: 'note', ts: new Date().toISOString(), text: stageNote.slice(0, 260) });
      } else {
        const labels = Array.from(new Set(toolCalls.map(c => HUMAN_STEP[c.function?.name] || '核验市场数据')));
        thread.narrative.push({ type: 'note', ts: new Date().toISOString(), text: `正在${labels.slice(0, 3).join('、')}...` });
      }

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

      this.store.saveCheckpoint(thread, `完成第 ${thread.telemetry.llmCalls} 轮取数`);
    }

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

    if (toolName.startsWith('subagent_')) {
      thread.contextStats.subagentCalls = (thread.contextStats.subagentCalls || 0) + 1;
      thread.contextStats.isolatedTokensSaved = (thread.contextStats.isolatedTokensSaved || 0) + (res.isolatedTokensSaved || 0);
      thread.contextStats.totalSavedTokens = (thread.contextStats.totalSavedTokens || 0) + (res.isolatedTokensSaved || 0);
      this._trace(thread, 'SUBAGENT_ISOLATION', `Sub-Agent 独立窗口完成多源检索，隔离原始载荷节省 ~${res.isolatedTokensSaved || 0} tokens`);
    }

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

    thread.narrative = thread.narrative || [];
    thread.narrative.push({
      type: 'tool',
      ts: new Date().toISOString(),
      tool: toolName,
      provider: res.source,
      evidenceId: evId,
      status: res.ok && res.quality === 'OK' ? 'ok' : 'degraded',
      latencyMs: res.latencyMs,
      note: ev.warnings[0] || ''
    });

    this._trace(
      thread,
      res.quality === 'OK' ? 'TOOL_OK' : 'DATA_ALERT',
      `[${evId}] ${toolName} → ${res.quality}（${res.latencyMs}ms）${ev.warnings.length ? '｜' + ev.warnings[0] : ''}`
    );

    const compactPayload = res.distilledForLead
      ? { evidenceId: evId, tool: toolName, source: res.source, asOf: res.asOf, quality: res.quality, warnings: res.warnings, distilled: res.distilledForLead }
      : summarizeForLLM(ev);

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
    if (!parsed || (!Array.isArray(parsed.logicChain) && !Array.isArray(parsed.claims))) {
      parsed = deterministicFallbackReport(thread, degraded);
    }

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

    // Auto-backfill peerTable from subagent or batch valuation evidence if LLM didn't format one
    let peerTable = parsed.peerTable && Array.isArray(parsed.peerTable.rows) && parsed.peerTable.rows.length > 0
      ? parsed.peerTable
      : null;
    if (!peerTable) {
      const subEv = thread.evidence.find(e => e.tool === 'subagent_peer_and_industry' && e.raw?.peer_comparison?.length > 1);
      if (subEv) {
        peerTable = {
          title: '同业可比标的同口径估值对比',
          caliber: '扶摇最新收盘快照与估值快照（PE_TTM / PB_MRQ / PS_TTM / PCF_TTM）',
          columns: ['标的', '最新价(元)', '日涨跌', 'PE_TTM', 'PB_MRQ', 'PS_TTM'],
          rows: subEv.raw.peer_comparison.map(r => [
            `${r.name} (${r.thscode})`,
            r.last_price != null ? Number(r.last_price).toFixed(2) : '—',
            r.pct_chg != null ? `${r.pct_chg >= 0 ? '+' : ''}${Number(r.pct_chg).toFixed(2)}%` : '—',
            r.pe_ttm != null ? `${Number(r.pe_ttm).toFixed(1)}x` : '—',
            r.pb_mrq != null ? `${Number(r.pb_mrq).toFixed(1)}x` : '—',
            r.ps_ttm != null ? `${Number(r.ps_ttm).toFixed(1)}x` : '—'
          ]),
          evidenceIds: [subEv.id]
        };
      }
    }

    // Auto-backfill eventTimeline from live notice evidence if empty
    let eventTimeline = Array.isArray(parsed.eventTimeline) && parsed.eventTimeline.length > 0
      ? parsed.eventTimeline
      : [];
    const noticeEv = thread.evidence.find(e => e.tool === 'fuyao_notice_list' && e.raw?.items?.length);
    if (eventTimeline.length === 0 && noticeEv) {
      eventTimeline = noticeEv.raw.items.slice(0, 4).map(n => ({
        date: n.date || '近期',
        source: '交易所公告',
        title: n.title,
        impact: '上市公司正式披露文件',
        evidenceId: noticeEv.id
      }));
    }

    const quoteEv = thread.evidence.find(e => e.tool === 'fuyao_quote_snapshot' && e.raw?.items?.[0]);
    const valEv = thread.evidence.find(e => e.tool === 'fuyao_valuation_snapshot' && e.raw?.items?.[0]);
    const targetThscode = parsed.targetThscode || quoteEv?.raw?.items?.[0]?.thscode || valEv?.raw?.items?.[0]?.thscode || null;
    const targetName = parsed.targetName || valEv?.raw?.items?.[0]?.name || targetThscode || '研究标的';

    // Default alpha verification cards if omitted (100% investor language, zero tool jargon!)
    const alphaVerifications = Array.isArray(parsed.alphaVerifications) && parsed.alphaVerifications.length > 0
      ? parsed.alphaVerifications
      : [
          {
            title: '核验最新财报公告原文与订单/存货细节',
            consensusVsGap: '对比账面利润增速与经营现金流/存货变化，查证业绩兑现质量是否存在预期差。',
            actionLabel: '核验公告订单与存货明细',
            actionPrompt: `深度检索 ${targetName}(${targetThscode || ''}) 最新定期报告中的存货、预付款项与客户订单披露，核验增长质量`
          },
          {
            title: '同口径同业估值与行业景气度交叉验证',
            consensusVsGap: '将单只标的放回行业周期与同业估值坐标系，识别估值溢价/折价是否与景气度匹配。',
            actionLabel: '对比同业估值与行业景气度',
            actionPrompt: `横向对比 ${targetName}(${targetThscode || ''}) 与 2-3 家同业核心可比公司的最新估值倍数，并核验所属行业的景气度指标与最新热点`
          }
        ];

    const technicals = klineEv?.raw?.technicals || null;

    const report = {
      headline: parsed.headline || `${targetName}核心定价逻辑与技术结构分析`,
      targetThscode,
      targetName,
      followupAnswer: parsed.followupAnswer || '',
      primaryRegime: parsed.primaryRegime || null,
      forwardScenario: parsed.forwardScenario || null,
      technicalView: parsed.technicalView || null,
      technicals,
      summary: parsed.summary || '',
      generatedAt: new Date().toISOString(),
      degraded,
      degradationReasons,
      complianceNotice: thread.compliance?.notice || null,
      kpis: Array.isArray(parsed.kpis) ? parsed.kpis.slice(0, 6) : [],
      logicChain: Array.isArray(parsed.logicChain) ? parsed.logicChain : [],
      drivers: Array.isArray(parsed.drivers) ? parsed.drivers.slice(0, 3) : (parsed.bullPoints || []).slice(0, 3).map(b => ({ title: '核心支撑', kind: 'FACT', text: b.text, evidenceIds: b.evidenceIds || [] })),
      risks: Array.isArray(parsed.risks) ? parsed.risks.slice(0, 3) : (parsed.bearPoints || []).slice(0, 3).map(b => ({ title: '风险制约', kind: 'UNCERTAINTY', text: b.text, evidenceIds: b.evidenceIds || [] })),
      claims: Array.isArray(parsed.claims) ? parsed.claims : [],
      peerTable,
      eventTimeline,
      alphaVerifications,
      suggestedTheses: Array.isArray(parsed.suggestedTheses) ? parsed.suggestedTheses : [],
      chart,
      baseline: {
        price: quoteEv?.raw?.items?.[0]?.last_price ?? null,
        pe_ttm: valEv?.quality === 'OK' ? (valEv?.raw?.items?.[0]?.pe_ttm ?? null) : null,
        latestNoticeSeq: noticeEv?.raw?.items?.[0]?.seq ?? null,
        savedAt: new Date().toISOString()
      }
    };

    if (degraded && !report.logicChain.some(c => c.kind === 'UNCERTAINTY' && c.text.includes('降级'))) {
      report.risks.unshift({
        title: '数据源异常与降级',
        kind: 'UNCERTAINTY',
        text: `本次研究存在 ${abnormal.length} 项异常/缺失/降级证据（${abnormal.map(a => a.id).join('、')}），系统已阻止基于异常字段生成正常结论。`,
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
    return {
      ...base,
      technicals: ev.raw.technicals || null,
      summary: {
        thscode: ev.raw.thscode,
        bar_count: bars.length,
        first_date: first?.date,
        first_close: first?.close,
        last_date: last?.date,
        last_close: last?.close
      }
    };
  }
  const rawStr = JSON.stringify(ev.raw);
  if (rawStr.length <= 1600) return { ...base, data: ev.raw };
  return { ...base, data_preview: rawStr.slice(0, 1500) + '...(完整字段归档于证据台账)' };
}

function deterministicFallbackReport(thread, degraded) {
  const quoteEv = thread.evidence.find(e => e.tool === 'fuyao_quote_snapshot' && e.raw?.items?.[0]);
  const valEv = thread.evidence.find(e => e.tool === 'fuyao_valuation_snapshot' && e.raw?.items?.[0]);
  const q = quoteEv?.raw?.items?.[0];
  const v = valEv?.raw?.items?.[0];
  const kpis = [];
  const logicChain = [];

  if (q && quoteEv) {
    kpis.push({ label: '最新价', value: `¥${q.last_price}`, sub: `日涨跌 ${q.price_change_ratio_pct?.toFixed?.(2) ?? q.price_change_ratio_pct}%`, evidenceId: quoteEv.id, rawField: 'last_price' });
    logicChain.push({ stage: '行情快照', kind: 'FACT', text: `截至 ${quoteEv.asOf}，${q.thscode} 最新价 ${q.last_price} 元，涨跌幅 ${q.price_change_ratio_pct}%。`, evidenceIds: [quoteEv.id] });
  }
  if (v && valEv) {
    kpis.push({ label: 'PE_TTM / PB_MRQ', value: valEv.quality === 'OK' ? `${v.pe_ttm ?? '—'}x / ${v.pb_mrq ?? '—'}x` : '⚠ 数据异常', sub: valEv.quality === 'OK' ? `PS_TTM ${v.ps_ttm ?? '—'}x` : valEv.warnings?.[0], evidenceId: valEv.id, rawField: 'pe_ttm' });
    if (valEv.quality === 'OK') {
      logicChain.push({ stage: '估值定价', kind: 'FACT', text: `估值快照（${valEv.asOf}）：PE_TTM=${v.pe_ttm ?? 'null'}，PB_MRQ=${v.pb_mrq ?? 'null'}，PS_TTM=${v.ps_ttm ?? 'null'}，PCF_TTM=${v.pcf_ttm ?? 'null'}。`, evidenceIds: [valEv.id] });
    }
  }
  logicChain.push({
    stage: '风险与降级边界',
    kind: 'UNCERTAINTY',
    text: degraded ? '【降级合成】因触发停止规则或上游异常，系统仅保留已核验事实，不对缺失维度做推断。' : '本摘要严格基于工具原始字段生成，不构成任何买卖建议。',
    evidenceIds: []
  });
  const autoHeadline = q && v && valEv?.quality === 'OK'
    ? `${v.name || q.thscode}最新价 ${q.last_price} 元（${q.price_change_ratio_pct >= 0 ? '+' : ''}${Number(q.price_change_ratio_pct).toFixed(2)}%），当前 PE_TTM ${v.pe_ttm != null ? Number(v.pe_ttm).toFixed(1) + 'x' : '空值'}`
    : `${v?.name || q?.thscode || '目标标的'}：部分数据触发降级保护，仅展示已核验事实`;
  return {
    headline: autoHeadline,
    targetThscode: q?.thscode || v?.thscode || null,
    targetName: v?.name || q?.thscode || '目标标的',
    summary: '已汇总实时获取的原始字段数据并保留完整溯源证据。',
    kpis,
    logicChain,
    drivers: [],
    risks: [],
    suggestedTheses: ['持续跟踪核心估值倍数与现金流质量变化']
  };
}
