const $ = id => document.getElementById(id);

let state = {
  health: null,
  threads: [],
  activeThread: null,
  memory: null,
  proactiveLog: [],
  tools: [],
  highlightedEvId: null,
  pollTimer: null
};

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getByokKey() {
  return ($('byokKeyInput')?.value || '').trim();
}

function isRunningStatus(st) {
  return st === 'PLANNING' || st === 'EXECUTING';
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPolling(threadId) {
  stopPolling();
  state.pollTimer = setInterval(async () => {
    try {
      const data = await api(`/api/threads/${encodeURIComponent(threadId)}`);
      state.activeThread = data.thread;
      if (data.threads) state.threads = data.threads;
      renderAll();
      if (!isRunningStatus(data.thread?.status)) {
        stopPolling();
      }
    } catch {
      stopPolling();
    }
  }, 900);
}

function openInspectorTab(tabName) {
  $('workbench').classList.add('inspector-open');
  $('toggleInspectorBtn').textContent = 'Harness Inspector ▸';
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
}

function focusEvidence(evId) {
  if (!evId) return;
  state.highlightedEvId = evId;
  openInspectorTab('evidence');
  renderEvidence();
  const node = document.querySelector(`[data-ev-id="${evId}"]`);
  if (node) node.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function bootstrap() {
  const data = await api('/api/bootstrap');
  state.health = data.health;
  state.threads = data.threads || [];
  state.memory = data.memory;
  state.proactiveLog = data.proactiveLog || [];
  state.tools = data.tools || [];

  if (state.threads.length > 0 && !state.activeThread) {
    await loadThread(state.threads[0].id);
  } else {
    renderAll();
  }
}

async function loadThread(id) {
  stopPolling();
  const data = await api(`/api/threads/${encodeURIComponent(id)}`);
  state.activeThread = data.thread;
  if (data.threads) state.threads = data.threads;
  renderAll();
  if (isRunningStatus(state.activeThread?.status)) {
    startPolling(state.activeThread.id);
  }
}

function renderAll() {
  renderProviders();
  renderThreads();
  renderMemory();
  renderThesisWatch();
  renderRunState();
  renderApproval();
  renderPlan();
  renderArtifact();
  renderInspectorHeader();
  renderEvidence();
  renderContext();
  renderCheckpoints();
  renderTrace();
}

function renderProviders() {
  const p = state.health?.providers || {};
  $('providerPills').innerHTML = `
    <span class="pill ${p.fuyaoConfigured ? 'pill-live' : ''}">扶摇 API: ${p.fuyaoConfigured ? 'LIVE' : 'OFF'}</span>
    <span class="pill ${p.ifindMcpConfigured ? 'pill-live' : ''}">iFinD MCP: ${p.ifindMcpConfigured ? 'LIVE' : 'OFF'}</span>
    <span class="pill ${p.llmConfigured ? 'pill-live' : ''}">LLM: ${p.llmConfigured ? escapeHtml(p.llmModel) : 'OFF'}</span>
  `;
}

function renderRunState() {
  const st = state.activeThread?.status || 'IDLE';
  const running = isRunningStatus(st);
  $('runBtn').disabled = running;
  $('stopBtn').disabled = !['PLANNING', 'EXECUTING', 'AWAITING_APPROVAL'].includes(st);
  $('runningBanner').classList.toggle('hidden', !running);
  if (running) {
    const stepCount = state.activeThread?.telemetry?.steps || 0;
    const lastTrace = state.activeThread?.trace?.[state.activeThread.trace.length - 1]?.message || '正在规划并调用金融工具...';
    $('runningText').textContent = `实时执行中（已完成 ${stepCount} 步工具调用）｜${lastTrace}`;
  }
}

function renderThreads() {
  const box = $('threadList');
  if (!state.threads.length) {
    box.innerHTML = '<div class="hint" style="padding:8px 0;">暂无研究线程</div>';
    return;
  }
  box.innerHTML = state.threads.map(t => `
    <div class="item-box clickable ${state.activeThread?.id === t.id ? 'active' : ''}" data-tid="${t.id}">
      <div style="display:flex;justify-content:space-between;gap:4px;">
        <strong>${escapeHtml(t.title)}</strong>
        <span class="badge ${t.status === 'COMPLETED' ? 'badge-ok' : t.status === 'DEGRADED' || t.status === 'STOPPED' ? 'badge-err' : t.status === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run'}">${t.status}</span>
      </div>
      <div class="hint">${t.evidenceCount} 证据 · ${t.checkpointCount} 检查点</div>
    </div>
  `).join('');
  box.querySelectorAll('[data-tid]').forEach(n => {
    n.onclick = () => loadThread(n.dataset.tid);
  });
}

function renderMemory() {
  const mem = state.memory;
  if (!mem) return;
  $('memoryView').innerHTML = `
    <div class="item-box">
      <div class="hint"><strong>自选标的池</strong></div>
      <div style="font-family:var(--mono);font-size:11px;margin-top:2px;">${escapeHtml((mem.watchlist || []).join(', ')) || '未配置'}</div>
      <div class="hint" style="margin-top:5px;"><strong>偏好口径</strong></div>
      <div style="font-size:11px;margin-top:2px;">${escapeHtml(mem.preferredCaliber || '')}</div>
    </div>
  `;
}

function renderThesisWatch() {
  const mem = state.memory;
  if (!mem) return;
  const thresh = mem.proactivePreferences?.silenceThresholdPct ?? 2.0;
  $('silenceThreshBadge').textContent = `静默阈值 ±${thresh}%`;

  const theses = mem.theses || [];
  $('thesisList').innerHTML = theses.map(th => `
    <div class="item-box">
      <div><strong>${escapeHtml(th.name)} (${escapeHtml(th.thscode)})</strong></div>
      ${th.assumptions.map(a => `<div class="hint">• ${escapeHtml(a)}</div>`).join('')}
      ${th.baseline?.price != null ? `<div class="hint" style="margin-top:3px;">基线价 ¥${th.baseline.price} · PE ${th.baseline.pe_ttm ?? '--'}</div>` : ''}
    </div>
  `).join('') || '<div class="hint">暂无守望假设</div>';

  $('proactiveLogList').innerHTML = (state.proactiveLog || []).slice(0, 5).map(item => `
    <div class="item-box ${item.status === 'SILENT' ? 'silent-card' : 'delta-card'}">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>${item.status === 'SILENT' ? '静默巡检' : 'Thesis Delta 成品卡'}</strong>
        <span class="badge ${item.status === 'SILENT' ? 'badge-muted' : 'badge-warn'}">${item.status}</span>
      </div>
      <div style="margin-top:4px;font-size:11px;">${escapeHtml(item.summary)}</div>
      ${(item.deltas || []).map(d => `<div style="margin-top:3px;font-size:11px;color:#92400E;">▸ ${escapeHtml(d.text)}</div>`).join('')}
      <div class="btn-row" style="margin-top:6px;">
        <button class="btn btn-xs" data-fb-id="${item.id}" data-fb="helpful">有帮助</button>
        <button class="btn btn-xs" data-fb-id="${item.id}" data-fb="too_noisy">太频繁(提高静默阈值)</button>
      </div>
      ${item.userFeedback ? `<div class="hint" style="margin-top:3px;">已记录偏好反馈：${item.userFeedback === 'helpful' ? '有帮助' : '已调高静默阈值'}</div>` : ''}
    </div>
  `).join('');

  document.querySelectorAll('[data-fb-id]').forEach(btn => {
    btn.onclick = async () => {
      const res = await api('/api/proactive/feedback', {
        method: 'POST',
        body: { logId: btn.dataset.fbId, feedback: btn.dataset.fb }
      });
      state.proactiveLog = res.proactiveLog;
      if (state.memory) state.memory.proactivePreferences = res.proactivePreferences;
      renderThesisWatch();
    };
  });
}

function renderApproval() {
  const p = state.activeThread?.pendingApproval;
  const box = $('approvalBanner');
  if (!p) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = `
    <div><strong>需要人工确认（权限门控）</strong></div>
    <div>工具：<code>${escapeHtml(p.toolName)}</code> · 权限：<span class="badge badge-warn">${escapeHtml(p.permissionLabel)}</span> · 预估成本：<code>¥${p.estCostCny}</code></div>
    <div class="hint">入参：<code>${escapeHtml(JSON.stringify(p.args))}</code></div>
    <div class="hint">${escapeHtml(p.reason)}</div>
    <div class="btn-row">
      <button id="btnApprove" class="btn btn-primary">批准执行</button>
      <button id="btnReject" class="btn btn-warn">拒绝并降级跳过</button>
      <button id="btnAbort" class="btn btn-danger">终止任务</button>
    </div>
  `;
  $('btnApprove').onclick = () => sendApproval('approve');
  $('btnReject').onclick = () => sendApproval('reject_fallback');
  $('btnAbort').onclick = () => sendApproval('abort');
}

function renderPlan() {
  const sec = $('planSection');
  const plan = state.activeThread?.plan || [];
  if (!plan.length) {
    sec.classList.add('hidden');
    return;
  }
  sec.classList.remove('hidden');
  const ok = plan.filter(s => s.status === 'completed').length;
  $('planMeta').textContent = `共调用 ${plan.length} 步工具（成功 ${ok}）`;
  $('planSteps').innerHTML = plan.map((s, idx) => `
    <div class="step-pill ${s.status}">
      <div style="display:flex;justify-content:space-between;">
        <strong>#${idx + 1} ${escapeHtml(s.provider)}</strong>
        <span class="badge ${s.status === 'completed' ? 'badge-ok' : s.status === 'degraded' ? 'badge-err' : s.status === 'awaiting_approval' ? 'badge-warn' : 'badge-run'}">${s.status}</span>
      </div>
      <div style="font-family:var(--mono);margin-top:2px;">${escapeHtml(s.tool)} ${s.evidenceId ? `<button class="cite" data-cite="${s.evidenceId}">${s.evidenceId}</button>` : ''}</div>
      ${s.note ? `<div style="color:#B91C1C;margin-top:2px;">${escapeHtml(s.note)}</div>` : ''}
    </div>
  `).join('');
  sec.querySelectorAll('[data-cite]').forEach(b => { b.onclick = () => focusEvidence(b.dataset.cite); });
}

function renderKlineChart(chart) {
  const bars = chart?.bars || [];
  if (!bars.length) return '';
  const w = 640, h = 200, padL = 54, padR = 16, padT = 16, padB = 28;
  const vals = bars.flatMap(b => [b.close, b.ma5]);
  const minV = Math.min(...vals) * 0.985;
  const maxV = Math.max(...vals) * 1.015;
  const span = maxV - minV || 1;
  const xAt = i => padL + (i / Math.max(1, bars.length - 1)) * (w - padL - padR);
  const yAt = v => padT + ((maxV - v) / span) * (h - padT - padB);

  const pts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.close).toFixed(1)}`).join(' ');
  const maPts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.ma5).toFixed(1)}`).join(' ');
  const ticks = [0, 0.5, 1].map(t => {
    const val = minV + span * (1 - t);
    const y = padT + t * (h - padT - padB);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#E2E8F0" stroke-dasharray="3,3"/>
            <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748B" font-family="monospace">${val.toFixed(1)}</text>`;
  }).join('');
  const step = Math.max(1, Math.floor(bars.length / 6));
  const xLabels = bars.map((b, i) => (i % step === 0 || i === bars.length - 1)
    ? `<text x="${xAt(i).toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="10" fill="#64748B" font-family="monospace">${b.date}</text>` : ''
  ).join('');

  return `
    <div class="chart-wrap">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div class="chart-title">${escapeHtml(chart.title)}</div>
        <button class="cite" data-cite="${chart.evidenceId}">溯源 [${chart.evidenceId}]</button>
      </div>
      <svg viewBox="0 0 ${w} ${h}" class="chart-svg">
        ${ticks}
        <polyline points="${maPts}" fill="none" stroke="#D97706" stroke-width="1.6" stroke-dasharray="4,3"/>
        <polyline points="${pts}" fill="none" stroke="#1D4ED8" stroke-width="2.2"/>
        ${xLabels}
      </svg>
      <div class="chart-footnote">
        <div>数据来源：${escapeHtml(chart.source)}（证据 ${chart.evidenceId}）｜ 数据时点：${escapeHtml(chart.asOf)}</div>
        <div>统计口径：${escapeHtml(chart.caliber)}（蓝线为前复权收盘价，橙虚线为 MA5）</div>
      </div>
    </div>
  `;
}

function renderArtifact() {
  const t = state.activeThread;
  const rep = t?.report;
  const box = $('artifactBody');
  $('pinThesisBtn').disabled = !rep?.targetThscode;
  $('exportMdBtn').disabled = !rep;
  $('followupBar').classList.toggle('hidden', !rep || isRunningStatus(t?.status));

  if (!rep) {
    if (t && !isRunningStatus(t.status) && !t.pendingApproval && t.checkpoints?.length) {
      const latestCkpt = t.checkpoints[t.checkpoints.length - 1].id;
      box.innerHTML = `
        <div class="empty-box">
          <div>当前线程停留在检查点（状态：<strong>${escapeHtml(t.status)}</strong>），尚未完成最终合成。</div>
          <div style="margin-top:10px;">
            <button id="resumeCurrentBtn" class="btn btn-primary">按当前故障模式从此检查点继续执行</button>
          </div>
        </div>
      `;
      $('resumeCurrentBtn').onclick = () => restoreCheckpointAction(latestCkpt, true);
      return;
    }
    box.innerHTML = t
      ? '<div class="empty-box">正在实时执行或等待审批，完成后将在此渲染可验证研究产物...</div>'
      : '<div class="empty-box">输入任意 A 股公司名称或代码，点击「启动研究」。系统将调用真实大模型与扶摇 / iFinD 金融工具完成可溯源分析。</div>';
    return;
  }

  const compHtml = rep.complianceNotice
    ? `<div class="alert alert-compliance"><strong>合规边界拦截与改写：</strong>${escapeHtml(rep.complianceNotice)}</div>`
    : `<div class="alert alert-compliance"><strong>合规提示：</strong>本结果严格区分事实、推断与不确定性，不提供任何确定性涨跌预测、收益承诺或直接买卖建议。</div>`;

  const degHtml = rep.degraded
    ? `<div class="alert alert-danger"><strong>数据异常 / 降级告警（禁止静默生成正常结论）：</strong><ul style="margin:4px 0 0 18px;padding:0;">${rep.degradationReasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul></div>`
    : '';

  const kpiHtml = rep.kpis?.length
    ? `<div class="kpi-grid">${rep.kpis.map(k => `
        <div class="kpi-card" data-cite="${k.evidenceId || ''}">
          <div class="hint">${escapeHtml(k.label)} ${k.evidenceId ? `<span class="cite">${k.evidenceId}</span>` : ''}</div>
          <div class="kpi-val">${escapeHtml(k.value)}</div>
          <div class="hint">${escapeHtml(k.sub || '')}</div>
        </div>
      `).join('')}</div>`
    : '';

  const matrixHtml = (rep.bullPoints?.length || rep.bearPoints?.length)
    ? `<div class="matrix-grid">
        <div class="matrix-col matrix-bull">
          <h4>正面支撑事实（Supporting Evidence）</h4>
          <ul>${(rep.bullPoints || []).map(p => `<li>${escapeHtml(p.text)}${(p.evidenceIds || []).map(id => `<button class="cite" data-cite="${id}">[${id}]</button>`).join('')}</li>`).join('') || '<li class="hint">暂无</li>'}</ul>
        </div>
        <div class="matrix-col matrix-bear">
          <h4>反方与风险制约（Counter & Risk Evidence）</h4>
          <ul>${(rep.bearPoints || []).map(p => `<li>${escapeHtml(p.text)}${(p.evidenceIds || []).map(id => `<button class="cite" data-cite="${id}">[${id}]</button>`).join('')}</li>`).join('') || '<li class="hint">暂无</li>'}</ul>
        </div>
      </div>`
    : '';

  const claimsHtml = (rep.claims || []).map(c => {
    const cls = c.kind === 'FACT' ? 'badge-ok' : c.kind === 'INFERENCE' ? 'badge-warn' : 'badge-uncertain';
    const lbl = c.kind === 'FACT' ? '事实 FACT' : c.kind === 'INFERENCE' ? '推断 INFER' : '不确定性 UNCERTAIN';
    const cites = (c.evidenceIds || []).map(id => `<button class="cite" data-cite="${id}">[${id}]</button>`).join('');
    return `<div class="claim-row"><span class="badge ${cls}" style="flex-shrink:0;">${lbl}</span><div>${escapeHtml(c.text)}${cites}</div></div>`;
  }).join('');

  box.innerHTML = `
    ${compHtml}
    ${degHtml}
    <h3 class="report-headline">${escapeHtml(rep.headline)}</h3>
    ${rep.summary ? `<p style="margin:0 0 8px;color:#334155;">${escapeHtml(rep.summary)}</p>` : ''}
    ${kpiHtml}
    ${rep.chart ? renderKlineChart(rep.chart) : ''}
    ${matrixHtml}
    <div style="margin-top:10px;">${claimsHtml}</div>
  `;

  box.querySelectorAll('[data-cite]').forEach(n => {
    n.onclick = () => focusEvidence(n.dataset.cite);
  });
}

function renderInspectorHeader() {
  const t = state.activeThread;
  const st = t?.status || 'IDLE';
  const badge = $('statusBadge');
  badge.textContent = st;
  badge.className = 'badge ' + (
    st === 'COMPLETED' ? 'badge-ok' :
    st === 'DEGRADED' || st === 'STOPPED' ? 'badge-err' :
    st === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run'
  );
  $('mSteps').textContent = `${t?.telemetry?.steps || 0}/${t?.stopRules?.maxSteps || 10}`;
  $('mTokens').textContent = String(t?.telemetry?.totalTokens || 0);
  $('mCost').textContent = `¥${(t?.telemetry?.estCostCny || 0).toFixed(3)}`;
  $('mLatency').textContent = `${t?.telemetry?.latencyMs || 0}ms`;
}

function renderEvidence() {
  const list = state.activeThread?.evidence || [];
  const toolsHtml = `<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:11px;color:#1D4ED8;font-weight:600;">查看已注册工具与四级权限表（${state.tools.length} 项）</summary>
    ${state.tools.map(t => `
      <div class="ev-card ${t.blocked ? 'bad' : ''}" style="margin-top:6px;">
        <div style="display:flex;justify-content:space-between;">
          <code>${t.name}</code>
          <span class="badge ${t.blocked ? 'badge-err' : t.requiresApproval ? 'badge-warn' : 'badge-ok'}">${escapeHtml(t.permissionLabel)}</span>
        </div>
        <div class="hint">${escapeHtml(t.provider)} · ${escapeHtml(t.description)}</div>
      </div>
    `).join('')}
  </details>`;

  if (!list.length) {
    $('tab-evidence').innerHTML = '<div class="hint">暂无证据记录</div>' + toolsHtml;
    return;
  }
  $('tab-evidence').innerHTML = list.map(e => `
    <div class="ev-card ${e.quality !== 'OK' ? 'bad' : ''} ${e.id === state.highlightedEvId ? 'highlight' : ''}" data-ev-id="${e.id}">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>[${e.id}] ${escapeHtml(e.tool)}</strong>
        <span class="badge ${e.quality === 'OK' ? 'badge-ok' : 'badge-err'}">${escapeHtml(e.quality)}</span>
      </div>
      <div class="hint" style="margin:3px 0;">
        来源：${escapeHtml(e.source)}<br/>
        时点：<code>${escapeHtml(e.asOf)}</code> · 单位：${escapeHtml(e.unit)}<br/>
        口径：${escapeHtml(e.caliber)}
      </div>
      ${e.warnings?.length ? `<div style="color:#B91C1C;margin-bottom:4px;">⚠ ${escapeHtml(e.warnings.join('；'))}</div>` : ''}
      <details>
        <summary style="cursor:pointer;color:#1D4ED8;">原始字段 (Raw JSON)</summary>
        <pre class="raw-pre">${escapeHtml(JSON.stringify(e.raw, null, 2))}</pre>
      </details>
    </div>
  `).join('') + toolsHtml;
}

function renderContext() {
  const t = state.activeThread;
  if (!t) {
    $('tab-context').innerHTML = '<div class="hint">运行后展示两级上下文治理统计</div>';
    return;
  }
  const m = t.contextMetrics || { usedTokens: 0, maxTokens: 10000, usageRatio: 0 };
  const pct = Math.min(100, Math.round((m.usageRatio || 0) * 100));
  const cs = t.contextStats || {};
  $('tab-context').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <strong>LLM 窗口占用：${m.usedTokens} / ${m.maxTokens} (${pct}%)</strong>
      <button id="compactBtn" class="btn btn-xs">手动压缩</button>
    </div>
    <div class="meter"><div class="meter-bar" style="width:${pct}%"></div></div>
    <div class="hint" style="margin-bottom:8px;">
      L1 原始载荷清理：${cs.l1ClearedCount || 0} 次 · L2 历史折叠：${cs.compactionCount || 0} 次 · 累计释放：${cs.totalSavedTokens || 0} tokens
    </div>
    ${(t.messagesPreview || []).map(msg => `
      <div class="ev-card">
        <div style="display:flex;justify-content:space-between;">
          <strong>#${msg.index} ${msg.role} ${msg.toolName ? `(${msg.toolName})` : ''}</strong>
          <span class="badge ${msg.cleared ? 'badge-ok' : msg.compactedSummary ? 'badge-warn' : 'badge-muted'}">${msg.cleared ? 'L1 CLEARED' : msg.compactedSummary ? 'L2 SUMMARY' : 'ACTIVE'}</span>
        </div>
        <div class="hint" style="margin-top:3px;word-break:break-all;">${escapeHtml(msg.preview)}</div>
      </div>
    `).join('')}
  `;
  $('compactBtn').onclick = async () => {
    const res = await api(`/api/threads/${encodeURIComponent(t.id)}/compact`, { method: 'POST' });
    state.activeThread = res.thread;
    renderAll();
  };
}

function renderCheckpoints() {
  const list = state.activeThread?.checkpoints || [];
  if (!list.length) {
    $('tab-checkpoints').innerHTML = '<div class="hint">运行后自动保存服务端检查点</div>';
    return;
  }
  $('tab-checkpoints').innerHTML = list.slice().reverse().map(c => `
    <div class="ev-card">
      <div><strong><code>${c.id}</code> ${escapeHtml(c.label)}</strong></div>
      <div class="hint">${c.ts.slice(11, 19)} · ${c.evidence?.length || 0} 证据 · 状态 ${c.status}</div>
      <div class="btn-row" style="margin-top:5px;">
        <button class="btn btn-xs" data-ckpt-view="${c.id}">回滚查看</button>
        <button class="btn btn-xs btn-primary" data-ckpt-resume="${c.id}">回滚并续跑</button>
      </div>
    </div>
  `).join('');
  $('tab-checkpoints').querySelectorAll('[data-ckpt-view]').forEach(b => {
    b.onclick = () => restoreCheckpointAction(b.dataset.ckptView, false);
  });
  $('tab-checkpoints').querySelectorAll('[data-ckpt-resume]').forEach(b => {
    b.onclick = () => restoreCheckpointAction(b.dataset.ckptResume, true);
  });
}

function renderTrace() {
  const list = state.activeThread?.trace || [];
  if (!list.length) {
    $('tab-trace').innerHTML = '<div class="hint">暂无追踪日志</div>';
    return;
  }
  $('tab-trace').innerHTML = list.slice().reverse().map(tr => `
    <div style="padding:5px 0;border-bottom:1px dashed var(--border);font-size:11px;">
      <strong style="color:var(--primary);font-family:var(--mono);">[${tr.type}]</strong>
      <span class="hint">${tr.ts.slice(11, 19)}</span>
      <div>${escapeHtml(tr.message)}</div>
    </div>
  `).join('');
}

async function startResearch(goalText) {
  try {
    const res = await api('/api/threads', {
      method: 'POST',
      body: {
        goal: goalText,
        faultMode: $('faultModeSelect').value,
        apiKeyOverride: getByokKey(),
        stopRules: {
          maxSteps: Number($('ruleMaxSteps').value) || 10,
          maxTokens: Number($('ruleMaxTokens').value) || 32000,
          maxCostCny: Number($('ruleMaxCost').value) || 1.00
        }
      }
    });
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`启动失败：${e.message}`);
  }
}

async function sendFollowUp(question) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/followup`, {
      method: 'POST',
      body: {
        question,
        faultMode: $('faultModeSelect').value,
        apiKeyOverride: getByokKey()
      }
    });
    $('followupInput').value = '';
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`追问失败：${e.message}`);
  }
}

async function sendApproval(decision) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/approve`, {
      method: 'POST',
      body: { decision, apiKeyOverride: getByokKey() }
    });
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`审批处理失败：${e.message}`);
  }
}

async function restoreCheckpointAction(ckptId, resume) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/restore`, {
      method: 'POST',
      body: {
        ckptId,
        resume,
        faultMode: $('faultModeSelect').value,
        apiKeyOverride: getByokKey()
      }
    });
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`检查点恢复失败：${e.message}`);
  }
}

// Event bindings
$('toggleInspectorBtn').onclick = () => {
  const open = $('workbench').classList.toggle('inspector-open');
  $('toggleInspectorBtn').textContent = open ? 'Harness Inspector ▸' : 'Harness Inspector ◂';
};

document.querySelectorAll('.tab').forEach(b => {
  b.onclick = () => openInspectorTab(b.dataset.tab);
});

document.querySelectorAll('.chip').forEach(c => {
  c.onclick = () => {
    $('goalInput').value = c.dataset.goal;
    startResearch(c.dataset.goal);
  };
});

$('runBtn').onclick = () => {
  const g = $('goalInput').value.trim();
  if (!g) return $('goalInput').focus();
  startResearch(g);
};

$('followupBtn').onclick = () => {
  const q = $('followupInput').value.trim();
  if (!q) return $('followupInput').focus();
  sendFollowUp(q);
};

$('stopBtn').onclick = async () => {
  if (!state.activeThread) return;
  const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/stop`, { method: 'POST' });
  stopPolling();
  state.activeThread = res.thread;
  state.threads = res.threads;
  renderAll();
};

$('newThreadBtn').onclick = () => {
  stopPolling();
  state.activeThread = null;
  $('goalInput').value = '';
  renderAll();
  $('goalInput').focus();
};

$('editMemoryBtn').onclick = () => {
  $('memWatchlistInput').value = (state.memory?.watchlist || []).join(', ');
  $('memCaliberInput').value = state.memory?.preferredCaliber || '';
  $('memoryEditor').classList.remove('hidden');
};
$('cancelMemoryBtn').onclick = () => $('memoryEditor').classList.add('hidden');
$('saveMemoryBtn').onclick = async () => {
  const watchlist = $('memWatchlistInput').value.split(/[,，\s]+/).filter(Boolean);
  const preferredCaliber = $('memCaliberInput').value.trim();
  const res = await api('/api/memory', { method: 'PATCH', body: { watchlist, preferredCaliber } });
  state.memory = res.memory;
  $('memoryEditor').classList.add('hidden');
  renderMemory();
};

$('pinThesisBtn').onclick = async () => {
  const rep = state.activeThread?.report;
  if (!rep?.targetThscode) return;
  const assumptions = rep.suggestedTheses?.length
    ? rep.suggestedTheses
    : [`关注 ${rep.targetName} 的估值倍数与最新公告变化`];
  const res = await api('/api/memory/theses', {
    method: 'POST',
    body: {
      thscode: rep.targetThscode,
      name: rep.targetName,
      assumptions,
      baseline: rep.baseline
    }
  });
  state.memory = res.memory;
  renderMemory();
  renderThesisWatch();
  alert(`已将 ${rep.targetName}(${rep.targetThscode}) 的核心研究前提钉选到「假设守望」`);
};

async function triggerWatch(mode) {
  $('runWatchSilentBtn').disabled = true;
  $('runWatchBaselineBtn').disabled = true;
  try {
    const res = await api('/api/proactive/run', { method: 'POST', body: { mode } });
    state.proactiveLog = res.proactiveLog;
    state.memory = res.memory;
    renderThesisWatch();
  } catch (e) {
    alert(e.message);
  } finally {
    $('runWatchSilentBtn').disabled = false;
    $('runWatchBaselineBtn').disabled = false;
  }
}

$('runWatchSilentBtn').onclick = () => triggerWatch('watch');
$('runWatchBaselineBtn').onclick = () => triggerWatch('baseline_refresh');

$('exportMdBtn').onclick = () => {
  const rep = state.activeThread?.report;
  if (!rep) return;
  if (!window.confirm('权限确认（WRITE_EXPORT）：确认将当前可验证研究报告导出为本地 Markdown 文件？')) return;
  const lines = [
    `# ${rep.headline}`,
    `生成时间：${rep.generatedAt}`,
    rep.degraded ? `\n> ⚠ 降级告警：${rep.degradationReasons.join('；')}\n` : '',
    '\n## 核心结论（事实 / 推断 / 不确定性）',
    ...(rep.claims || []).map(c => `- **[${c.kind}]** ${c.text} ${(c.evidenceIds || []).map(id => `[${id}]`).join(' ')}`)
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `invest-x-buddy-${rep.targetThscode || 'report'}.md`;
  a.click();
};

bootstrap();
