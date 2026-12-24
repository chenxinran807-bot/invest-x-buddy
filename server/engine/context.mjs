/**
 * Two-Layer Context Governance:
 * - Raw payloads stay in server-side Evidence Registry (never permanently bloated in LLM window).
 * - L1 Tool Result Clearing: older consumed tool responses are pruned to compact Evidence ID pointers.
 * - L2 Compaction: when window usage crosses threshold, older turns are distilled into a structured summary.
 */

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(8, Math.ceil(String(text).length / 2.6));
}

export function computeContextMetrics(messages = [], maxTokens = 12000) {
  let usedTokens = 0;
  let toolMsgCount = 0;
  let clearedCount = 0;
  for (const m of messages) {
    const contentStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
    const tcStr = m.tool_calls ? JSON.stringify(m.tool_calls) : '';
    usedTokens += estimateTokens(contentStr) + estimateTokens(tcStr) + 12;
    if (m.role === 'tool') {
      toolMsgCount += 1;
      if (m._cleared) clearedCount += 1;
    }
  }
  return {
    usedTokens,
    maxTokens,
    usageRatio: maxTokens > 0 ? Number((usedTokens / maxTokens).toFixed(3)) : 0,
    messageCount: messages.length,
    toolMsgCount,
    clearedCount
  };
}

/**
 * L1: Clear consumed tool outputs that occurred BEFORE the latest assistant turn
 * (never clear fresh tool results from the current turn that the model hasn't read yet!).
 */
export function applyToolResultClearing(messages, keepRecent = 2) {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx <= 0) {
    return { cleared: 0, savedTokens: 0 };
  }

  // Only consider tool messages BEFORE the latest assistant message (already consumed)
  const consumedToolIndices = [];
  for (let i = 0; i < lastAssistantIdx; i++) {
    if (messages[i].role === 'tool' && !messages[i]._cleared) {
      consumedToolIndices.push(i);
    }
  }
  if (consumedToolIndices.length === 0) {
    return { cleared: 0, savedTokens: 0 };
  }

  // Keep at most `keepRecent` total fresh/recent tool outputs; clear consumed ones safely
  const freshToolCount = messages.slice(lastAssistantIdx + 1).filter(m => m.role === 'tool').length;
  const keepFromConsumed = Math.max(0, keepRecent - freshToolCount);
  const toClear = consumedToolIndices.slice(0, Math.max(0, consumedToolIndices.length - keepFromConsumed));
  if (toClear.length === 0) {
    return { cleared: 0, savedTokens: 0 };
  }

  let savedTokens = 0;
  for (const idx of toClear) {
    const msg = messages[idx];
    const before = estimateTokens(msg.content);
    const evId = msg._evidenceId || 'E?';
    const toolName = msg._toolName || 'tool';
    const compact = `[L1 已清理原始载荷] ${toolName} 结果已归档至证据台账 [${evId}]（要点已沉淀，原文可按需回溯）`;
    const after = estimateTokens(compact);
    if (after < before) {
      savedTokens += before - after;
      msg.content = compact;
      msg._cleared = true;
    }
  }
  return { cleared: toClear.length, savedTokens };
}

/**
 * L2: Compact middle turns into a structured state digest when context crosses threshold or on manual trigger.
 */
export function compactMessages(messages, evidenceList = [], reason = 'auto_threshold') {
  const before = computeContextMetrics(messages).usedTokens;
  const l1 = applyToolResultClearing(messages, 1);

  // Preserve pinned system + first user message, and keep the last 2 messages intact
  let middleSaved = 0;
  let compactedTurns = 0;
  if (messages.length > 5) {
    const head = messages.slice(0, 2);
    const tail = messages.slice(-2);
    const middle = messages.slice(2, -2);
    const evDigest = evidenceList.map(e => `[${e.id}] ${e.tool} (${e.quality}, ${e.asOf})`).join('；');
    const summaryMsg = {
      role: 'system',
      content: `[L2 上下文压缩摘要 | 触发原因: ${reason}] 已折叠 ${middle.length} 条历史推理/工具消息。已获取证据索引：${evDigest || '无'}。请继续基于证据索引推进研究，严禁编造未获取的数值。`,
      _compactedSummary: true
    };
    const oldMidTokens = middle.reduce((s, m) => s + estimateTokens(m.content) + estimateTokens(JSON.stringify(m.tool_calls || '')), 0);
    const newMidTokens = estimateTokens(summaryMsg.content);
    if (newMidTokens < oldMidTokens) {
      messages.splice(0, messages.length, ...head, summaryMsg, ...tail);
      middleSaved = oldMidTokens - newMidTokens;
      compactedTurns = middle.length;
    }
  }

  const after = computeContextMetrics(messages).usedTokens;
  const totalSaved = Math.max(0, before - after);
  return {
    compacted: totalSaved > 0 || l1.cleared > 0,
    reason,
    beforeTokens: before,
    afterTokens: after,
    savedTokens: totalSaved,
    l1Cleared: l1.cleared,
    l2FoldedMessages: compactedTurns
  };
}
