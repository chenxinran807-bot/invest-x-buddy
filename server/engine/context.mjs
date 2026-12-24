/**
 * Two-Layer Context Governance (Protocol-Safe):
 * - Raw payloads stay in server-side Evidence Registry.
 * - L1 Tool Result Clearing: older consumed tool responses are pruned to compact Evidence ID pointers.
 * - L2 Compaction: folds middle turns along COMPLETE tool-call group boundaries (never splitting an
 *   assistant(tool_calls) from its role='tool' responses!), preserves pinned blackboard context,
 *   and inserts the digest as a user-role summary to stay 100% compatible with OpenAI/Kimi APIs.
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
    const rStr = typeof m.reasoning_content === 'string' ? m.reasoning_content : '';
    usedTokens += estimateTokens(contentStr) + estimateTokens(tcStr) + estimateTokens(rStr) + 12;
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

  const consumedToolIndices = [];
  for (let i = 0; i < lastAssistantIdx; i++) {
    if (messages[i].role === 'tool' && !messages[i]._cleared) {
      consumedToolIndices.push(i);
    }
  }
  if (consumedToolIndices.length === 0) {
    return { cleared: 0, savedTokens: 0 };
  }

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
 * Find safe tail start index so we NEVER orphan role='tool' messages from their preceding assistant(tool_calls).
 */
function findSafeTailStart(messages, minKeep = 2) {
  let idx = Math.max(2, messages.length - minKeep);
  while (idx > 2 && messages[idx]?.role === 'tool') {
    idx -= 1;
  }
  return idx;
}

export function compactMessages(messages, evidenceList = [], reason = 'auto_threshold') {
  const before = computeContextMetrics(messages).usedTokens;
  const l1 = applyToolResultClearing(messages, 1);

  let compactedTurns = 0;
  // Preserve system(0), initial user(1), any pinned blackboard messages, and safe tail
  let headEnd = 2;
  while (headEnd < messages.length && messages[headEnd]?._pinned) {
    headEnd += 1;
  }
  const tailStart = findSafeTailStart(messages, 2);

  if (tailStart - headEnd >= 2) {
    const head = messages.slice(0, headEnd);
    const middle = messages.slice(headEnd, tailStart);
    const tail = messages.slice(tailStart);

    const evDigest = evidenceList.map(e => `[${e.id}] ${e.tool} (${e.quality}, ${e.asOf})`).join('；');
    const summaryMsg = {
      role: 'user',
      content: `[上下文压缩摘要 | 触发原因: ${reason}] 已折叠 ${middle.length} 条历史推理与工具交互。已获取证据索引：${evDigest || '无'}。请继续严格基于证据索引与既有黑板推进研究，严禁编造未获取的数值。`,
      _compactedSummary: true
    };

    const oldMidTokens = middle.reduce((s, m) => s + estimateTokens(m.content) + estimateTokens(JSON.stringify(m.tool_calls || '')), 0);
    const newMidTokens = estimateTokens(summaryMsg.content);
    if (newMidTokens < oldMidTokens) {
      messages.splice(0, messages.length, ...head, summaryMsg, ...tail);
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
