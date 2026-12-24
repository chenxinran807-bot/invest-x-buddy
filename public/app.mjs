const $ = id => document.getElementById(id);

let state = {
  health: null,
  threads: [],
  activeThread: null,
  memory: null,
  proactiveLog: [],
  latestTradeReview: null,
  sampleTrades: [],
  tools: [],
  highlightedEvId: null,
  quotedText: '',
  searchQuery: '',
  watchSubTab: 'watch', // 'watch' | 'review'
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

function fmtNumText(val) {
  return String(val ?? '').replace(/^-/, '−');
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
      if (!isRunningStatus(data.thread?.status)) stopPolling();
    } catch {
      stopPolling();
    }
  }, 900);
}

function setMobileTab(tab) {
  $('appShell').dataset.mobileTab = tab;
  $('navResearch').classList.toggle('active', tab === 'research');
  $('navWatch').classList.toggle('active', tab === 'watch');
  $('navHarness').classList.toggle('active', tab === 'harness');
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function setWatchSubTab(sub) {
  state.watchSubTab = sub;
  $('segWatchBtn').classList.toggle('active', sub === 'watch');
  $('segReviewBtn').classList.toggle('active', sub === 'review');
  $('watchSubView').classList.toggle('hidden', sub !== 'watch');
  $('reviewSubView').classList.toggle('hidden', sub !== 'review');
}

function openInspectorTab(tabName) {
  $('appShell').classList.add('inspector-open');
  $('toggleInspectorBtn')?.classList.add('active');
  if (window.innerWidth < 1024) setMobileTab('harness');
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
  state.latestTradeReview = data.latestTradeReview || null;
  state.sampleTrades = data.sampleTrades || [];
  state.tools = data.tools || [];

  if ($('tradeJsonInput') && state.sampleTrades.length) {
    $('tradeJsonInput').value = JSON.stringify(state.sampleTrades, null, 2);
  }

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
  if (window.innerWidth < 1024) setMobileTab('research');
  if (isRunningStatus(state.activeThread?.status)) {
    startPolling(state.activeThread.id);
  }
}

function renderAll() {
  renderHeader();
  renderThreads();
  renderMemory();
  renderThesisWatch();
  renderTradeReview();
  renderRunState();
  renderApproval();
  renderArtifact();
  renderPlan();
  renderInspectorHeader();
  renderEvidence();
  renderContext();
  renderCheckpoints();
  renderTrace();
}

function renderHeader() {
  const rep = state.activeThread?.report;
  $('headerTarget').textContent = rep?.targetName
    ? `${rep.targetName}${rep.targetThscode ? ` · ${rep.targetThscode}` : ''}`
    : (state.activeThread?.title || '投资 X Buddy');

  const p = state.health?.providers || {};
  const ready = p.fuyaoConfigured && p.ifindMcpConfigured && p.llmConfigured;
  $('liveSummary').innerHTML = `<span class="live-dot ${ready ? '' : 'off'}"></span><span>${ready ? '实时数据已连接' : '部分数据源未配置'}</span>`;
  if ($('providerStatusLine')) {
    $('providerStatusLine').textContent = `数据源：扶摇 ${p.fuyaoConfigured ? 'LIVE' : 'OFF'} · iFinD MCP ${p.ifindMcpConfigured ? 'LIVE' : 'OFF'} · 模型 ${p.llmModel || 'OFF'}`;
  }

  $('goalInput').placeholder = state.quotedText
    ? '针对已引用内容输入你的追问...'
    : rep?.targetName
      ? `划选上方文字可引用追问 ${rep.targetName}，或直接提问...`
      : '输入任意 A 股公司名、代码或行业问题...';

  renderComposerAssist();
}

function renderComposerAssist() {
  // 1. Selection-to-Quote bar
  const qBar = $('quoteBar');
  if (state.quotedText) {
    qBar.classList.remove('hidden');
    $('quoteText').textContent = `❝ 引用：「${state.quotedText}」`;
  } else {
    qBar.classList.add('hidden');
    $('quoteText').textContent = '';
  }

  // 2. Predicted Next Prompts strip right above the input (NOT embedded inside report body!)
  const strip = $('predictStrip');
  const rep = state.activeThread?.report;
  const running = isRunningStatus(state.activeThread?.status);

  if (running) {
    strip.classList.add('hidden');
    return;
  }

  let predictions = [];
  if (rep?.alphaVerifications?.length) {
    predictions = rep.alphaVerifications.slice(0, 3).map(a => ({
      label: a.actionLabel || a.title,
      prompt: a.actionPrompt || `请进一步核验：${a.title}`,
      isFollowup: true
    }));
  } else if (!state.activeThread) {
    predictions = [
      { label: '寒武纪与国产算力同业对比', prompt: '分析寒武纪(688256.SH)的行业现状、财务兑现、同业估值对比与未来核心分歧点', isFollowup: false },
      { label: '新易盛与光模块景气度', prompt: '分析新易盛(300502.SZ)及光模块同业的估值反差、行业热点与最新公告', isFollowup: false },
      { label: '同花顺三季报盈利质量', prompt: '分析同花顺(300033.SZ)最新行情走势、财务盈利质量与三季报核心驱动', isFollowup: false }
    ];
  }

  if (!predictions.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }

  strip.classList.remove('hidden');
  strip.innerHTML = predictions.map((p, i) => `
    <button class="predict-pill" data-pred-idx="${i}">↳ ${escapeHtml(p.label)}</button>
  `).join('');
  strip.querySelectorAll('[data-pred-idx]').forEach(btn => {
    btn.onclick = () => {
      const item = predictions[Number(btn.dataset.predIdx)];
      if (!item) return;
      if (item.isFollowup && state.activeThread?.report) {
        sendFollowUp(item.prompt);
      } else {
        startResearch(item.prompt);
      }
    };
  });
}

const HUMAN_TOOL_LABELS = {
  fuyao_search_ticker: '确认公司证券代码',
  fuyao_quote_snapshot: '核对最新行情与成交表现',
  fuyao_kline_daily: '拉取近期走势与量价结构',
  fuyao_valuation_snapshot: '查验市盈率、市净率与现金流估值',
  fuyao_financial_indicators: '拆解最新定期报告盈利与现金流质量',
  fuyao_notice_list: '梳理近期交易所正式公告',
  subagent_peer_and_industry: '横向对比同业估值与行业景气度',
  ifind_capital_flow: '查询近期主力资金流向与换手活跃度',
  ifind_search_trending_news: '检索近期行业热点与市场舆情',
  ifind_search_edb: '查阅宏观与行业景气指标',
  ifind_search_notice: '深度检索公司公告原文细节'
};

function humanToolLabel(name) {
  return HUMAN_TOOL_LABELS[name] || '核验公开市场数据';
}

function renderRunState() {
  const st = state.activeThread?.status || 'IDLE';
  const running = isRunningStatus(st);
  const stoppable = ['PLANNING', 'EXECUTING', 'AWAITING_APPROVAL'].includes(st);
  $('runBtn').disabled = running;
  $('stopBtn').disabled = !stoppable;
  $('stopBtn').classList.toggle('hidden', !stoppable);
  $('runningBanner').classList.toggle('hidden', !running);
  if (running) {
    const plan = state.activeThread?.plan || [];
    const lastStep = plan[plan.length - 1];
    const lastNote = (state.activeThread?.narrative || []).filter(n => n.type === 'note').at(-1)?.text;
    const msg = lastStep
      ? `正在${humanToolLabel(lastStep.tool)}...`
      : (lastNote || '正在梳理研究思路并查验公开数据...');
    $('runningText').textContent = msg;
  }
}

function renderThreads() {
  const q = state.searchQuery.toLowerCase();
  const filtered = !q
    ? state.threads
    : state.threads.filter(t => `${t.title} ${t.goal}`.toLowerCase().includes(q));

  const renderList = list => !list.length
    ? `<div class="micro" style="padding:4px 0;">${q ? '没有匹配的历史研究' : '暂无历史研究'}</div>`
    : list.map(t => `
      <div class="item-box clickable ${state.activeThread?.id === t.id ? 'active' : ''}" data-tid="${t.id}">
        <div class="item-meta-row" style="margin-bottom:2px;">
          <strong style="font-weight:500;line-height:1.4;font-size:12.5px;">${escapeHtml(t.title)}</strong>
          <span class="badge ${t.status === 'COMPLETED' ? 'badge-ok' : t.status === 'DEGRADED' || t.status === 'STOPPED' ? 'badge-err' : t.status === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run'}">${t.status === 'COMPLETED' ? '已完成' : t.status === 'AWAITING_APPROVAL' ? '待确认' : t.status === 'DEGRADED' ? '已降级' : t.status === 'STOPPED' ? '已停止' : '研究中'}</span>
        </div>
        <div class="micro">${t.evidenceCount} 条数据出处</div>
      </div>
    `).join('');

  const box = $('threadList');
  if (box) {
    box.innerHTML = renderList(filtered);
    box.querySelectorAll('[data-tid]').forEach(n => { n.onclick = () => loadThread(n.dataset.tid); });
  }
  const mBox = $('mobileHistoryList');
  if (mBox) {
    mBox.innerHTML = renderList(state.threads);
    mBox.querySelectorAll('[data-tid]').forEach(n => {
      n.onclick = () => {
        $('historyDrawer').classList.add('hidden');
        loadThread(n.dataset.tid);
      };
    });
  }
}

function renderMemory() {
  const mem = state.memory;
  if (!mem) return;
  $('memoryView').innerHTML = `
    <div class="item-box">
      <div class="micro">自选股</div>
      <div style="font-family:var(--mono);font-size:11.5px;margin-top:2px;color:var(--ink);">${escapeHtml((mem.watchlist || []).join(' · ')) || '未配置'}</div>
      <div class="micro" style="margin-top:6px;">看重指标</div>
      <div style="font-size:12px;margin-top:2px;color:var(--ink-2);">${escapeHtml(mem.preferredCaliber || '')}</div>
    </div>
  `;
}

function renderThesisWatch() {
  const mem = state.memory;
  if (!mem) return;
  const thresh = mem.proactivePreferences?.silenceThresholdPct ?? 2.0;
  $('silenceThreshBadge').textContent = `波动阈值 ±${thresh}%`;

  const q = state.searchQuery.toLowerCase();
  const quickBox = $('quickSearchAction');
  $('clearSearchBtn')?.classList.toggle('hidden', !q);
  if (q && quickBox) {
    quickBox.classList.remove('hidden');
    quickBox.innerHTML = `<div class="quick-research-row" id="goSearchResearch"><span>↳ 直接研究「<strong>${escapeHtml(state.searchQuery)}</strong>」</span><span class="micro">立即分析 →</span></div>`;
    $('goSearchResearch').onclick = () => startResearch(`全面分析 ${state.searchQuery} 的最新行情、估值、财务兑现与核心分歧点`);
  } else if (quickBox) {
    quickBox.classList.add('hidden');
    quickBox.innerHTML = '';
  }

  const latestByCode = new Map();
  for (const log of state.proactiveLog || []) {
    if (!latestByCode.has(log.thscode)) latestByCode.set(log.thscode, log);
  }

  const theses = (mem.theses || []).filter(th =>
    !q || `${th.name} ${th.thscode} ${(th.assumptions || []).join(' ')}`.toLowerCase().includes(q)
  );

  $('thesisList').innerHTML = theses.map(th => {
    const log = latestByCode.get(th.thscode);
    const hasDelta = log?.status === 'DELTA_CARD';
    const statusLabel = !log ? '已跟踪' : hasDelta ? '有新变化' : '平静';
    const statusCls = !log ? 'badge-muted' : hasDelta ? 'badge-warn' : 'badge-ok';
    return `
      <div class="board-card ${hasDelta ? 'has-delta' : ''}">
        <div class="board-head">
          <div>
            <strong style="font-size:13.5px;">${escapeHtml(th.name)}</strong>
            <span class="micro" style="font-family:var(--mono);margin-left:4px;">${escapeHtml(th.thscode)}</span>
          </div>
          <span class="badge ${statusCls}">${statusLabel}</span>
        </div>
        <div class="board-metrics">
          <div><span>参考价</span>${th.baseline?.price != null ? `¥${th.baseline.price}` : '待核验'}</div>
          <div><span>PE</span>${th.baseline?.pe_ttm != null ? `${Number(th.baseline.pe_ttm).toFixed(1)}x` : '—'}</div>
        </div>
        <ul class="board-points">
          ${(th.assumptions || []).slice(0, 2).map(a => `<li>${escapeHtml(a)}</li>`).join('')}
        </ul>
      </div>
    `;
  }).join('') || `<div class="micro">${q ? '看板中无匹配标的，可点上方直接研究' : '暂无跟踪标的'}</div>`;

  $('proactiveLogList').innerHTML = (state.proactiveLog || []).slice(0, 2).map(item => `
    <div class="item-box ${item.status === 'SILENT' ? 'silent-card' : 'delta-card'}">
      <div class="item-meta-row" style="margin-bottom:2px;">
        <strong style="font-size:11.5px;">${item.status === 'SILENT' ? '无实质变化（已静默）' : `${escapeHtml(item.name || '')} · 发现新变化`}</strong>
        <span class="micro">${item.ts.slice(11, 16)}</span>
      </div>
      <div class="micro" style="color:var(--ink-2);line-height:1.45;">${escapeHtml(item.summary)}</div>
      ${(item.deltas || []).map(d => `<div class="micro" style="margin-top:4px;color:var(--warn-text);">• ${escapeHtml(d.text)}</div>`).join('')}
      <div class="btn-row" style="margin-top:6px;">
        <button class="btn btn-xs" data-fb-id="${item.id}" data-fb="helpful">有用</button>
        <button class="btn btn-xs" data-fb-id="${item.id}" data-fb="too_noisy">太频繁</button>
      </div>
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

function renderTradeReview() {
  const box = $('tradeReviewBody');
  if (!box) return;
  const rev = state.latestTradeReview;
  if (!rev) {
    box.innerHTML = '<div class="micro" style="padding:6px 0;">暂无复盘记录。可在下方粘贴自己的成交记录，或直接点击「开始交易复盘」使用匿名构造样本体验。</div>';
    return;
  }
  const m = rev.metrics || {};
  const ts = m.tSummary || {};
  const pnl = ts.netPnlYuan ?? 0;
  const pnlCls = pnl > 0 ? 'is-up' : pnl < 0 ? 'is-down' : '';

  box.innerHTML = `
    <div class="review-kpi">
      <div class="review-kpi-box">
        <div class="micro">追涨 / 杀跌</div>
        <div class="review-kpi-val">${m.chasingCount || 0} / ${m.panicSellCount || 0} 次</div>
      </div>
      <div class="review-kpi-box">
        <div class="micro">做 T 胜率</div>
        <div class="review-kpi-val">${ts.winRatePct != null ? `${ts.winRatePct}%` : '—'}</div>
      </div>
      <div class="review-kpi-box">
        <div class="micro">做 T 净增厚</div>
        <div class="review-kpi-val ${pnlCls}">${pnl >= 0 ? `+¥${pnl}` : `−¥${Math.abs(pnl)}`}</div>
      </div>
    </div>

    ${ts.pairs?.length ? `
      <div class="micro" style="font-weight:600;color:var(--ink);margin:8px 0 4px;">做 T 效果核算（对比持股不动）</div>
      <div class="stack-list" style="margin-bottom:10px;">
        ${ts.pairs.map(p => `
          <div class="item-box">
            <div style="display:flex;justify-content:space-between;">
              <strong>${escapeHtml(p.name)} · ${escapeHtml(p.kind)}</strong>
              <span class="badge ${p.success ? 'badge-ok' : 'badge-err'}">${p.success ? '做对了' : '做飞了'}</span>
            </div>
            <div class="micro" style="margin-top:3px;color:var(--ink-2);">${escapeHtml(fmtNumText(p.summary))}</div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <div class="micro" style="font-weight:600;color:var(--ink);margin:8px 0 4px;">逐笔位置诊断（对照近 20 日真实区间）</div>
    <div style="margin-bottom:10px;">
      ${(m.tradeDiagnostics || []).map(d => `
        <div class="trade-row">
          <div>
            <strong>${escapeHtml(d.name)} ${d.side === 'BUY' ? '买' : '卖'} ¥${d.effectivePrice ?? d.price}</strong>
            <span class="micro"> (${escapeHtml(d.date)})</span>
            <div class="micro" style="color:var(--ink-2);">${escapeHtml(fmtNumText(d.verdict))}</div>
          </div>
          <span class="badge ${d.tag.includes('追涨') || d.tag.includes('杀跌') ? 'badge-err' : d.tag.includes('低位') || d.tag.includes('高位') ? 'badge-ok' : 'badge-muted'}">${escapeHtml(d.tag)}</span>
        </div>
      `).join('')}
    </div>

    ${rev.disciplineAdvice?.length ? `
      <div class="micro" style="font-weight:600;color:var(--ink);margin:8px 0 4px;">交易纪律改进建议</div>
      <div class="stack-list">
        ${rev.disciplineAdvice.map(a => `
          <div class="item-box">
            <strong>${escapeHtml(a.title)}</strong>
            <div class="micro" style="margin-top:2px;color:var(--ink-2);">${escapeHtml(a.detail)}</div>
          </div>
        `).join('')}
      </div>
    ` : ''}
    <div class="micro" style="margin-top:8px;">说明：基于匿名构造示例记录与扶摇真实历史 K 线核算，仅用于交易习惯复盘，不构成具体买卖建议。</div>
  `;
}

function renderApproval() {
  const p = state.activeThread?.pendingApproval;
  const box = $('approvalBanner');
  if (!p) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="approval-title">需要你确认后再继续</div>
    <div style="font-size:13px;color:var(--ink);">下一步将<strong>${escapeHtml(humanToolLabel(p.toolName))}</strong>（涉及深度公告检索，预估查询成本 ¥${p.estCostCny}）</div>
    <div class="micro">你可以同意继续核验原文细节，或跳过此步仅基于已核验数据生成简报。</div>
    <div class="btn-row" style="margin-top:4px;">
      <button id="btnApprove" class="btn btn-primary btn-xs">同意继续</button>
      <button id="btnReject" class="btn btn-warn btn-xs">跳过这项</button>
      <button id="btnAbort" class="btn btn-danger btn-xs">停止研究</button>
    </div>
  `;
  $('btnApprove').onclick = () => sendApproval('approve');
  $('btnReject').onclick = () => sendApproval('reject_fallback');
  $('btnAbort').onclick = () => sendApproval('abort');
}

function renderPlan() {
  const sec = $('planSection');
  const t = state.activeThread;
  const narrative = t?.narrative || [];
  const plan = t?.plan || [];
  if (!narrative.length && !plan.length) { sec.classList.add('hidden'); return; }
  sec.classList.remove('hidden');
  const ok = plan.filter(s => s.status === 'completed').length;
  $('planMeta').textContent = `已完成 ${ok} 项公开数据核验`;

  // Keep collapsed by default once finished; while running show clean human thought steps only
  const det = $('narrativeDetails');
  if (det) det.open = isRunningStatus(t?.status) && !t?.report;

  // Deduplicate consecutive identical notes and display human-readable thought steps (NO raw tool/field codes)
  const items = [];
  for (const item of narrative) {
    if (item.type === 'user') {
      items.push(`<div class="narr-user">研究问题：${escapeHtml(item.text)}</div>`);
    } else if (item.type === 'note') {
      items.push(`<div class="narr-note">${escapeHtml(item.text)}</div>`);
    } else if (item.type === 'tool') {
      const isBad = item.status !== 'ok';
      items.push(`<div class="tool-row ${isBad ? 'degraded' : ''}">
        <div class="tool-row-left">
          <span>${isBad ? '⚠' : '✓'}</span>
          <span style="color:var(--ink);font-size:12px;">${escapeHtml(humanToolLabel(item.tool))}</span>
        </div>
        ${item.evidenceId ? `<button class="eye-btn" data-cite="${item.evidenceId}">原文 ${item.evidenceId}</button>` : ''}
      </div>`);
    }
  }
  $('planSteps').innerHTML = items.join('');
  sec.querySelectorAll('[data-cite]').forEach(b => { b.onclick = () => focusEvidence(b.dataset.cite); });
}

function renderKlineChart(chart) {
  const bars = chart?.bars || [];
  if (!bars.length) return '';

  const w = 660, priceTop = 16, priceBot = 156, volTop = 172, volBot = 216, padL = 50, padR = 54;
  const vals = bars.flatMap(b => [b.close, b.ma5]);
  const minV = Math.min(...vals) * 0.985, maxV = Math.max(...vals) * 1.015, span = maxV - minV || 1;
  const maxVol = Math.max(...bars.map(b => Number(b.volume || 0)), 1);
  const xAt = i => padL + (i / Math.max(1, bars.length - 1)) * (w - padL - padR);
  const yAt = v => priceTop + ((maxV - v) / span) * (priceBot - priceTop);

  const pts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.close).toFixed(1)}`).join(' ');
  const maPts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.ma5).toFixed(1)}`).join(' ');
  const areaPts = `${xAt(0).toFixed(1)},${priceBot} ${pts} ${xAt(bars.length - 1).toFixed(1)},${priceBot}`;

  const ticks = [0, 0.5, 1].map(t => {
    const val = minV + span * (1 - t);
    const y = priceTop + t * (priceBot - priceTop);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#ECEAE6"/>
            <text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#73716B">${val.toFixed(1)}</text>`;
  }).join('');

  const barW = Math.max(4, Math.min(13, ((w - padL - padR) / Math.max(bars.length, 1)) * 0.56));
  const volBars = bars.map((b, i) => {
    const vh = (Number(b.volume || 0) / maxVol) * (volBot - volTop);
    const isUp = Number(b.close) >= Number(b.open ?? b.close);
    return `<rect x="${(xAt(i) - barW / 2).toFixed(1)}" y="${(volBot - vh).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, vh).toFixed(1)}" fill="${isUp ? '#C0605A' : '#5A9470'}" opacity="0.55"/>`;
  }).join('');

  const step = Math.max(1, Math.floor(bars.length / 4));
  const xLabels = bars.map((b, i) => (i % step === 0 || i === bars.length - 1)
    ? `<text x="${xAt(i).toFixed(1)}" y="234" text-anchor="middle" font-size="10.5" fill="#73716B">${b.date}</text>` : ''
  ).join('');

  const last = bars[bars.length - 1];
  const lx = xAt(bars.length - 1), ly = yAt(last.close);

  return `
    <div class="chart-wrap">
      <div class="chart-head">
        <div class="chart-title">${escapeHtml(chart.title)}</div>
        <div class="chart-unit">日线 · ${bars.length}日 · 前复权 · CNY <button class="cite" data-cite="${chart.evidenceId}">[${chart.evidenceId}]</button></div>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><i class="legend-line" style="background:#1A1A19;"></i>前复权收盘</span>
        <span class="legend-item"><i class="legend-line" style="border-top:1.5px dashed #8A5A12;height:0;"></i>MA5</span>
        <span class="legend-item"><i class="legend-line" style="background:#C0605A;height:6px;width:8px;opacity:.6;"></i>成交量</span>
      </div>
      <svg viewBox="0 0 ${w} 242" class="chart-svg">
        <defs><linearGradient id="quietArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1A1A19" stop-opacity="0.08"/><stop offset="100%" stop-color="#1A1A19" stop-opacity="0"/></linearGradient></defs>
        ${ticks}
        <polygon points="${areaPts}" fill="url(#quietArea)"/>
        <polyline points="${maPts}" fill="none" stroke="#8A5A12" stroke-width="1.35" stroke-dasharray="4,3"/>
        <polyline points="${pts}" fill="none" stroke="#1A1A19" stroke-width="1.9"/>
        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="3.2" fill="#0A7AFF"/>
        <rect x="${(lx + 5).toFixed(1)}" y="${(ly - 9).toFixed(1)}" width="46" height="18" rx="4" fill="#0A7AFF"/>
        <text x="${(lx + 28).toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="#FFFFFF">${last.close.toFixed(1)}</text>
        <line x1="${padL}" y1="${volBot}" x2="${w - padR}" y2="${volBot}" stroke="#ECEAE6"/>
        ${volBars}
        ${xLabels}
      </svg>
      <div class="chart-footnote">
        <div>来源：${escapeHtml(chart.source)}（${chart.evidenceId}）｜ 时点：${escapeHtml(chart.asOf)}</div>
        <div>口径：${escapeHtml(chart.caliber)}（量能副图零基线）</div>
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

  if (!rep) {
    if (t && !isRunningStatus(t.status) && !t.pendingApproval && t.checkpoints?.length) {
      const latestCkpt = t.checkpoints[t.checkpoints.length - 1].id;
      box.innerHTML = `<div class="empty-box">
        <div>当前研究停在历史节点（${escapeHtml(t.status)}），尚未生成简报。</div>
        <div style="margin-top:12px;"><button id="resumeCurrentBtn" class="btn btn-primary">继续完成研究</button></div>
      </div>`;
      $('resumeCurrentBtn').onclick = () => restoreCheckpointAction(latestCkpt, true);
      return;
    }
    if (t) {
      box.innerHTML = '<div class="empty-box">正在汇总最新行情、财报与公告，稍候自动呈现简报...</div>';
      return;
    }
    box.innerHTML = `
      <div class="empty-box">
        <div style="font-size:17px;font-weight:600;color:var(--ink);margin-bottom:6px;font-family:var(--serif);">今天想研究哪家公司或哪个行业？</div>
        <div class="micro" style="line-height:1.6;">输入任意 A 股名称、代码或投资问题，我会实时整合行情、估值、财报、公告与同业数据，整理出可核验的逻辑简报。</div>
        <div class="welcome-chips">
          <button class="chip" data-sample="分析寒武纪(688256.SH)的行业现状、财务兑现、同业估值对比与未来核心分歧点">寒武纪 · 同业估值对比</button>
          <button class="chip" data-sample="分析新易盛(300502.SZ)及光模块同业的估值反差、行业热点与最新公告">新易盛 · 光模块景气度</button>
          <button class="chip" data-sample="分析同花顺(300033.SZ)最新行情走势、财务盈利质量与三季报核心驱动">同花顺 · 盈利质量拆解</button>
        </div>
      </div>
    `;
    box.querySelectorAll('[data-sample]').forEach(btn => {
      btn.onclick = () => startResearch(btn.dataset.sample);
    });
    return;
  }

  const kindTagHtml = kind => {
    const cls = kind === 'FACT' ? 'kind-fact' : kind === 'INFERENCE' ? 'kind-infer' : 'kind-uncertain';
    const lbl = kind === 'FACT' ? '事实' : kind === 'INFERENCE' ? '推断' : '不确定';
    return `<span class="kind-tag ${cls}">${lbl}</span>`;
  };
  const citesHtml = ids => (ids || []).map(id => `<button class="cite" data-cite="${id}">[${id}]</button>`).join('');

  const compHtml = rep.complianceNotice ? `<div class="alert alert-compliance"><strong>边界提示：</strong>${escapeHtml(rep.complianceNotice)}</div>` : '';
  const degHtml = rep.degraded ? `<div class="alert alert-danger"><strong>数据异常提示：</strong><ul style="margin:4px 0 0 18px;padding:0;">${rep.degradationReasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul></div>` : '';

  const drivers = rep.drivers?.length ? rep.drivers : (rep.bullPoints || []).map(p => ({ title: '核心支撑', kind: 'FACT', text: p.text, evidenceIds: p.evidenceIds }));
  const risks = rep.risks?.length ? rep.risks : (rep.bearPoints || []).map(p => ({ title: '风险制约', kind: 'UNCERTAINTY', text: p.text, evidenceIds: p.evidenceIds }));
  const renderBlufCard = item => `
    <li class="bluf-item">
      <div class="item-meta-row">
        <div class="item-meta-left">
          <strong>${escapeHtml(item.title || '要点')}</strong>
          ${kindTagHtml(item.kind)}
        </div>
        <div class="item-meta-right">${citesHtml(item.evidenceIds)}</div>
      </div>
      <div class="item-body-text">${escapeHtml(item.text)}</div>
    </li>
  `;
  const blufHtml = (drivers.length || risks.length)
    ? `<div class="bluf-grid">
        <div class="bluf-box">
          <h4><span class="dot-bull"></span>核心驱动逻辑</h4>
          <ul class="bluf-list">${drivers.map(renderBlufCard).join('') || '<li class="micro">暂无</li>'}</ul>
        </div>
        <div class="bluf-box">
          <h4><span class="dot-bear"></span>风险预警</h4>
          <ul class="bluf-list">${risks.map(renderBlufCard).join('') || '<li class="micro">暂无</li>'}</ul>
        </div>
      </div>`
    : '';

  // Pure editorial gaps (NO buttons embedded inside the report; actions live in predicted prompt bar above composer!)
  const alphaHtml = rep.alphaVerifications?.length
    ? `<div class="section-label">核心分歧点</div>
       <div class="gap-list">
         ${rep.alphaVerifications.slice(0, 3).map(a => `
           <div class="gap-item">
             <div class="alpha-title">${escapeHtml(a.title)}</div>
             <div class="alpha-gap" style="margin-top:3px;">${escapeHtml(a.consensusVsGap)}</div>
           </div>
         `).join('')}
       </div>`
    : '';

  const kpiHtml = rep.kpis?.length
    ? `<div class="kpi-grid">${rep.kpis.slice(0, 6).map(k => {
        const valStr = fmtNumText(k.value);
        const cls = /^\+/.test(valStr) ? 'is-up' : /^−/.test(valStr) && /%|PCF/i.test(k.label + valStr) ? 'is-down' : '';
        return `<div class="kpi-card" data-cite="${k.evidenceId || ''}">
          <div class="kpi-label"><span>${escapeHtml(k.label)}</span>${k.evidenceId ? `<span class="cite">${k.evidenceId}</span>` : ''}</div>
          <div class="kpi-val ${cls}">${escapeHtml(valStr)}</div>
          <div class="kpi-sub">${escapeHtml(fmtNumText(k.sub || ''))}</div>
        </div>`;
      }).join('')}</div>`
    : '';

  const logicHtml = rep.logicChain?.length
    ? `<div class="section-label">核心逻辑推演（现在 → 未来）</div>
       <div class="logic-chain">
         ${rep.logicChain.map(step => `<div class="logic-step">
           <div class="item-meta-row">
             <div class="item-meta-left">
               <strong>${escapeHtml(step.stage || '逻辑环节')}</strong>
               ${kindTagHtml(step.kind)}
             </div>
             <div class="item-meta-right">${citesHtml(step.evidenceIds)}</div>
           </div>
           <div class="item-body-text">${escapeHtml(step.text)}</div>
         </div>`).join('')}
       </div>`
    : '';

  const peerHtml = rep.peerTable?.rows?.length
    ? `<div class="table-wrap">
        <div class="table-head">
          <strong style="font-size:12.5px;">${escapeHtml(rep.peerTable.title || '同业估值对比')}</strong>
          <div class="btn-row">${citesHtml(rep.peerTable.evidenceIds)}<button id="copyPeerTableBtn" class="btn btn-xs">复制</button></div>
        </div>
        <div class="table-scroll">
          <table class="fin-table">
            <thead><tr>${(rep.peerTable.columns || []).map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
            <tbody>${rep.peerTable.rows.map(row => `<tr>${row.map(cell => `<td>${escapeHtml(fmtNumText(cell))}</td>`).join('')}</tr>`).join('')}</tbody>
          </table>
        </div>
        <div class="table-foot">统计口径：${escapeHtml(rep.peerTable.caliber || '同口径实时快照')}</div>
      </div>`
    : '';

  const timelineHtml = rep.eventTimeline?.length
    ? `<div class="section-label">近期关键事件</div>
       <div class="timeline">
         ${rep.eventTimeline.slice(0, 5).map(ev => `<div class="tl-item">
           <div class="item-meta-row" style="margin-bottom:2px;">
             <span class="tl-meta">${escapeHtml(ev.date || '')} · ${escapeHtml(ev.source || '公告')}</span>
             <span class="item-meta-right">${ev.evidenceId ? `<button class="cite" data-cite="${ev.evidenceId}">[${ev.evidenceId}]</button>` : ''}</span>
           </div>
           <div class="tl-title">${escapeHtml(ev.title || '')}</div>
           ${ev.impact ? `<div class="micro" style="color:var(--ink-2);">${escapeHtml(ev.impact)}</div>` : ''}
         </div>`).join('')}
       </div>`
    : '';

  const followupHtml = rep.followupAnswer
    ? `<div class="followup-box">
        <div class="followup-title">针对最新追问的直接结论（简报已同步更新）</div>
        <div class="item-body-text" style="color:var(--ink);">${escapeHtml(rep.followupAnswer)}</div>
      </div>`
    : '';

  const regimeHtml = rep.primaryRegime?.type
    ? `<div class="regime-bar">
        <span class="regime-badge">当前主导：${escapeHtml(rep.primaryRegime.type)}</span>
        <div class="item-body-text" style="color:var(--ink);">${escapeHtml(rep.primaryRegime.reason || '')}</div>
      </div>`
    : '';

  const tech = rep.technicals;
  const techStripHtml = tech
    ? `<div class="tech-strip">
        <span class="tech-pill">${escapeHtml(tech.ma_alignment)}</span>
        <span class="tech-pill">MA20 偏离 ${fmtNumText(tech.pct_vs_ma20 >= 0 ? `+${tech.pct_vs_ma20}%` : `${tech.pct_vs_ma20}%`)}</span>
        <span class="tech-pill">量比 ${tech.vol_ratio_5_vs_20}</span>
        <span class="tech-pill">RSI14 ${tech.rsi14}</span>
        <span class="tech-pill">20日区间 ${tech.support_20d_low}–${tech.resistance_20d_high}</span>
      </div>`
    : '';

  const dualAnalysisHtml = (rep.forwardScenario || rep.technicalView)
    ? `<div class="dual-cards">
        ${rep.forwardScenario ? `<div class="analysis-card">
          <div class="item-meta-row" style="margin-bottom:2px;">
            <div class="item-meta-left"><strong>远期基本面 · 情景测算</strong> ${kindTagHtml('INFERENCE')}</div>
            <div class="item-meta-right">${citesHtml(rep.forwardScenario.evidenceIds)}</div>
          </div>
          <div class="analysis-row"><strong>核心因子：</strong>${escapeHtml(rep.forwardScenario.coreFactor || '')}</div>
          <div class="analysis-row"><strong>定量情景：</strong>${escapeHtml(rep.forwardScenario.quantEstimate || '')}</div>
          ${rep.forwardScenario.keyMilestones ? `<div class="analysis-row"><strong>验证节点：</strong>${escapeHtml(rep.forwardScenario.keyMilestones)}</div>` : ''}
        </div>` : ''}
        ${rep.technicalView ? `<div class="analysis-card">
          <div class="item-meta-row" style="margin-bottom:2px;">
            <div class="item-meta-left"><strong>技术面与资金结构</strong> <span class="badge badge-muted">${escapeHtml(rep.technicalView.trendStatus || '观察')}</span></div>
            <div class="item-meta-right">${citesHtml(rep.technicalView.evidenceIds)}</div>
          </div>
          <div class="analysis-row"><strong>资金流向：</strong>${escapeHtml(rep.technicalView.capitalFlow || '')}</div>
          <div class="analysis-row"><strong>延续强势：</strong>${escapeHtml(rep.technicalView.keepStrongCondition || '')}</div>
          <div class="analysis-row"><strong>转弱警惕：</strong>${escapeHtml(rep.technicalView.turnWeakCondition || '')}</div>
          ${techStripHtml}
        </div>` : ''}
      </div>`
    : (techStripHtml ? `<div style="margin:8px 0 12px;">${techStripHtml}</div>` : '');

  // Adaptive block order: if peer comparison is primary, elevate peerTable right after drivers/risks & KPIs
  const hasPeers = Boolean(rep.peerTable?.rows?.length);
  const mainVisualBlocks = hasPeers
    ? `${kpiHtml}${peerHtml}${rep.chart ? renderKlineChart(rep.chart) : ''}`
    : `${kpiHtml}${rep.chart ? renderKlineChart(rep.chart) : ''}${peerHtml}`;

  box.innerHTML = `
    ${followupHtml}
    ${compHtml}
    ${degHtml}
    <h3 class="report-headline">${escapeHtml(rep.headline)}</h3>
    ${regimeHtml}
    ${rep.summary ? `<p class="report-summary">${escapeHtml(rep.summary)}</p>` : ''}
    ${blufHtml}
    ${dualAnalysisHtml}
    ${alphaHtml}
    ${mainVisualBlocks}
    ${logicHtml}
    ${timelineHtml}
    <div class="memo-footer-note">风险提示：划选上方任意文字可自动引用追问；远期情景测算与技术观察位仅为客观分析，不构成确定性涨跌预测、收益承诺或买卖建议。</div>
  `;

  box.querySelectorAll('[data-cite]').forEach(n => { n.onclick = () => focusEvidence(n.dataset.cite); });

  const copyBtn = $('copyPeerTableBtn');
  if (copyBtn && rep.peerTable) {
    copyBtn.onclick = async () => {
      const cols = rep.peerTable.columns || [];
      const md = [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`, ...(rep.peerTable.rows || []).map(r => `| ${r.join(' | ')} |`)].join('\n');
      try { await navigator.clipboard.writeText(md); copyBtn.textContent = '已复制'; setTimeout(() => { copyBtn.textContent = '复制'; }, 1500); } catch { alert(md); }
    };
  }
}

function renderInspectorHeader() {
  const t = state.activeThread;
  const st = t?.status || 'IDLE';
  const badge = $('statusBadge');
  badge.textContent = st;
  badge.className = 'badge ' + (st === 'COMPLETED' ? 'badge-ok' : st === 'DEGRADED' || st === 'STOPPED' ? 'badge-err' : st === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run');
  $('mSteps').textContent = `${t?.telemetry?.steps || 0}/${t?.stopRules?.maxSteps || 10}`;
  $('mTokens').textContent = String(t?.telemetry?.totalTokens || 0);
  $('mCost').textContent = `¥${(t?.telemetry?.estCostCny || 0).toFixed(3)}`;
  $('mLatency').textContent = `${t?.telemetry?.latencyMs || 0}ms`;
}

function renderEvidence() {
  const list = state.activeThread?.evidence || [];
  const toolsHtml = `<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:11px;color:var(--ink-2);font-weight:600;">已注册工具与四级权限表（${state.tools.length}）</summary>
    ${state.tools.map(t => `<div class="ev-card ${t.blocked ? 'bad' : ''}" style="margin-top:6px;">
      <div style="display:flex;justify-content:space-between;gap:4px;"><code>${t.name}</code><span class="badge ${t.blocked ? 'badge-err' : t.requiresApproval ? 'badge-warn' : 'badge-ok'}">${escapeHtml(t.permissionLabel)}</span></div>
      <div class="micro" style="margin-top:2px;">${escapeHtml(t.provider)} · ${escapeHtml(t.description)}</div>
    </div>`).join('')}
  </details>`;

  if (!list.length) { $('tab-evidence').innerHTML = '<div class="micro">暂无证据记录</div>' + toolsHtml; return; }
  $('tab-evidence').innerHTML = list.map(e => `
    <div class="ev-card ${e.quality !== 'OK' ? 'bad' : ''} ${e.id === state.highlightedEvId ? 'highlight' : ''}" data-ev-id="${e.id}">
      <div style="display:flex;justify-content:space-between;align-items:center;"><strong>[${e.id}] ${escapeHtml(e.tool)}</strong><span class="badge ${e.quality === 'OK' ? 'badge-ok' : 'badge-err'}">${escapeHtml(e.quality)}</span></div>
      <div class="micro" style="margin:4px 0;line-height:1.45;">来源：${escapeHtml(e.source)}<br/>时点：<code>${escapeHtml(e.asOf)}</code> · 单位：${escapeHtml(e.unit)}<br/>口径：${escapeHtml(e.caliber)}</div>
      ${e.warnings?.length ? `<div style="color:var(--err-text);margin-bottom:4px;">⚠ ${escapeHtml(e.warnings.join('；'))}</div>` : ''}
      <details><summary style="cursor:pointer;color:var(--accent);">查看原始字段 (Raw JSON)</summary><pre class="raw-pre">${escapeHtml(JSON.stringify(e.raw, null, 2))}</pre></details>
    </div>
  `).join('') + toolsHtml;
}

function renderContext() {
  const t = state.activeThread;
  if (!t) { $('tab-context').innerHTML = '<div class="micro">运行后展示上下文治理统计</div>'; return; }
  const m = t.contextMetrics || { usedTokens: 0, maxTokens: 10000, usageRatio: 0 };
  const pct = Math.min(100, Math.round((m.usageRatio || 0) * 100));
  const cs = t.contextStats || {};
  $('tab-context').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <strong style="font-size:12px;">窗口占用 ${m.usedTokens}/${m.maxTokens} (${pct}%)</strong>
      <button id="compactBtn" class="btn btn-xs">手动压缩</button>
    </div>
    <div class="meter"><div class="meter-bar" style="width:${pct}%"></div></div>
    <div class="micro" style="margin-bottom:8px;">
      L1 清理 ${cs.l1ClearedCount || 0} 次 · L2 折叠 ${cs.compactionCount || 0} 次 · Sub-Agent 隔离 ${cs.subagentCalls || 0} 次（省 ${cs.isolatedTokensSaved || 0}t）· 累计释放 ${cs.totalSavedTokens || 0} tokens
    </div>
    ${(t.messagesPreview || []).map(msg => `<div class="ev-card">
      <div style="display:flex;justify-content:space-between;"><strong>#${msg.index} ${msg.role} ${msg.toolName ? `(${msg.toolName})` : ''}</strong><span class="badge ${msg.cleared ? 'badge-ok' : msg.compactedSummary ? 'badge-warn' : 'badge-muted'}">${msg.cleared ? 'L1 CLEARED' : msg.compactedSummary ? 'L2 SUMMARY' : 'ACTIVE'}</span></div>
      <div class="micro" style="margin-top:3px;word-break:break-all;">${escapeHtml(msg.preview)}</div>
    </div>`).join('')}
  `;
  $('compactBtn').onclick = async () => {
    const res = await api(`/api/threads/${encodeURIComponent(t.id)}/compact`, { method: 'POST' });
    state.activeThread = res.thread;
    renderAll();
  };
}

function renderCheckpoints() {
  const list = state.activeThread?.checkpoints || [];
  if (!list.length) { $('tab-checkpoints').innerHTML = '<div class="micro">运行后自动保存检查点</div>'; return; }
  $('tab-checkpoints').innerHTML = list.slice().reverse().map(c => `<div class="ev-card">
    <div><strong><code>${c.id}</code> ${escapeHtml(c.label)}</strong></div>
    <div class="micro">${c.ts.slice(11, 19)} · ${c.evidence?.length || 0} 证据 · ${c.status}</div>
    <div class="btn-row" style="margin-top:6px;">
      <button class="btn btn-xs" data-ckpt-view="${c.id}">回滚查看</button>
      <button class="btn btn-xs btn-primary" data-ckpt-resume="${c.id}">回滚并续跑</button>
    </div>
  </div>`).join('');
  $('tab-checkpoints').querySelectorAll('[data-ckpt-view]').forEach(b => { b.onclick = () => restoreCheckpointAction(b.dataset.ckptView, false); });
  $('tab-checkpoints').querySelectorAll('[data-ckpt-resume]').forEach(b => { b.onclick = () => restoreCheckpointAction(b.dataset.ckptResume, true); });
}

function renderTrace() {
  const list = state.activeThread?.trace || [];
  if (!list.length) { $('tab-trace').innerHTML = '<div class="micro">暂无追踪日志</div>'; return; }
  $('tab-trace').innerHTML = list.slice().reverse().map(tr => `<div style="padding:6px 0;border-bottom:1px solid var(--line);font-size:11px;">
    <strong style="font-family:var(--mono);">[${tr.type}]</strong> <span class="micro">${tr.ts.slice(11, 19)}</span>
    <div style="color:var(--ink-2);margin-top:2px;">${escapeHtml(tr.message)}</div>
  </div>`).join('');
}

async function startResearch(goalText) {
  try {
    if (window.innerWidth < 1024) setMobileTab('research');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const res = await api('/api/threads', {
      method: 'POST',
      body: {
        goal: goalText,
        faultMode: $('faultModeSelect').value,
        apiKeyOverride: getByokKey(),
        stopRules: {
          maxSteps: Number($('ruleMaxSteps').value) || 10,
          maxTokens: Number($('ruleMaxTokens').value) || 36000,
          maxCostCny: Number($('ruleMaxCost').value) || 1.20
        }
      }
    });
    $('goalInput').value = '';
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`启动失败：${e.message}`);
  }
}

async function sendFollowUp(question) {
  if (!state.activeThread) return startResearch(question);
  try {
    if (window.innerWidth < 1024) setMobileTab('research');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/followup`, {
      method: 'POST',
      body: { question, faultMode: $('faultModeSelect').value, apiKeyOverride: getByokKey() }
    });
    $('goalInput').value = '';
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
    alert(`确认失败：${e.message}`);
  }
}

async function restoreCheckpointAction(ckptId, resume) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/restore`, {
      method: 'POST',
      body: { ckptId, resume, faultMode: $('faultModeSelect').value, apiKeyOverride: getByokKey() }
    });
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (window.innerWidth < 1024 && resume) setMobileTab('research');
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    alert(`恢复失败：${e.message}`);
  }
}

// Event bindings
$('navResearch').onclick = () => setMobileTab('research');
$('navWatch').onclick = () => setMobileTab('watch');
$('navHarness').onclick = () => setMobileTab('harness');
$('backToMemoBtn').onclick = () => setMobileTab('research');

$('openHistoryBtn').onclick = () => $('historyDrawer').classList.remove('hidden');
$('closeHistoryBtn').onclick = () => $('historyDrawer').classList.add('hidden');
$('historyDrawer').onclick = e => { if (e.target === $('historyDrawer')) $('historyDrawer').classList.add('hidden'); };

$('segWatchBtn').onclick = () => setWatchSubTab('watch');
$('segReviewBtn').onclick = () => setWatchSubTab('review');

$('watchSearchInput').oninput = e => {
  state.searchQuery = e.target.value.trim();
  renderThesisWatch();
  renderThreads();
};
$('clearSearchBtn').onclick = () => {
  state.searchQuery = '';
  $('watchSearchInput').value = '';
  renderThesisWatch();
  renderThreads();
};

$('toggleInspectorBtn').onclick = () => {
  const open = $('appShell').classList.toggle('inspector-open');
  $('toggleInspectorBtn').classList.toggle('active', open);
};

document.querySelectorAll('.tab').forEach(b => { b.onclick = () => openInspectorTab(b.dataset.tab); });

// Fix iOS auto-zoom: DO NOT auto-focus input on mobile!
$('newThreadTopBtn').onclick = () => {
  stopPolling();
  state.activeThread = null;
  $('goalInput').value = '';
  renderAll();
  if (window.innerWidth < 1024) {
    setMobileTab('research');
  } else {
    $('goalInput').focus();
  }
};

$('runBtn').onclick = () => {
  const txt = $('goalInput').value.trim();
  if (!txt) return;
  const fullPrompt = state.quotedText
    ? `关于引用片段「${state.quotedText}」，请进一步分析：${txt}`
    : txt;
  state.quotedText = '';
  renderComposerAssist();
  if (state.activeThread?.report) {
    sendFollowUp(fullPrompt);
  } else {
    startResearch(fullPrompt);
  }
};
$('goalInput').onkeydown = e => { if (e.key === 'Enter') $('runBtn').click(); };

$('clearQuoteBtn').onclick = () => {
  state.quotedText = '';
  renderHeader();
};

// Selection-to-Quote listener (works on mobile long-press selection & desktop drag selection)
let selTimer = null;
document.addEventListener('selectionchange', () => {
  clearTimeout(selTimer);
  selTimer = setTimeout(() => {
    const sel = window.getSelection();
    const raw = (sel ? sel.toString() : '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length < 4) return;
    const anchor = sel?.anchorNode;
    const bodyEl = $('artifactBody');
    if (bodyEl && anchor && bodyEl.contains(anchor)) {
      state.quotedText = raw.slice(0, 140);
      renderHeader();
    }
  }, 220);
});

$('stopBtn').onclick = async () => {
  if (!state.activeThread) return;
  const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/stop`, { method: 'POST' });
  stopPolling();
  state.activeThread = res.thread;
  state.threads = res.threads;
  renderAll();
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
  const assumptions = rep.suggestedTheses?.length ? rep.suggestedTheses : [`关注 ${rep.targetName} 的估值倍数与最新公告变化`];
  const res = await api('/api/memory/theses', {
    method: 'POST',
    body: { thscode: rep.targetThscode, name: rep.targetName, assumptions, baseline: rep.baseline }
  });
  state.memory = res.memory;
  renderMemory();
  renderThesisWatch();
  alert(`已将 ${rep.targetName} 加入「自选跟踪」`);
};

$('runWatchSilentBtn').onclick = async () => {
  $('runWatchSilentBtn').disabled = true;
  try {
    const res = await api('/api/proactive/run', { method: 'POST', body: { mode: 'watch' } });
    state.proactiveLog = res.proactiveLog;
    state.memory = res.memory;
    renderThesisWatch();
  } catch (e) {
    alert(e.message);
  } finally {
    $('runWatchSilentBtn').disabled = false;
  }
};

$('runTradeReviewBtn').onclick = async () => {
  $('runTradeReviewBtn').disabled = true;
  $('runTradeReviewBtn').textContent = '正在对照历史行情复盘...';
  try {
    let trades = state.sampleTrades;
    const rawTxt = ($('tradeJsonInput')?.value || '').trim();
    if (rawTxt) trades = JSON.parse(rawTxt);
    const res = await api('/api/trades/review', {
      method: 'POST',
      body: { trades, apiKeyOverride: getByokKey() }
    });
    state.latestTradeReview = res.review;
    renderTradeReview();
  } catch (e) {
    alert(`复盘失败：${e.message}`);
  } finally {
    $('runTradeReviewBtn').disabled = false;
    $('runTradeReviewBtn').textContent = '结合真实行情重新复盘';
  }
};

$('exportMdBtn').onclick = () => {
  const rep = state.activeThread?.report;
  if (!rep) return;
  if (!window.confirm('确认将当前投研简报导出为 Markdown 文件？')) return;
  const lines = [
    `# ${rep.headline}`,
    `生成时间：${rep.generatedAt}`,
    rep.degraded ? `\n> ⚠ 数据异常提示：${rep.degradationReasons.join('；')}\n` : '',
    '\n## 核心驱动逻辑',
    ...(rep.drivers || []).map(d => `- **${d.title}**：${d.text} ${(d.evidenceIds || []).map(id => `[${id}]`).join(' ')}`),
    '\n## 风险预警',
    ...(rep.risks || []).map(r => `- **${r.title}**：${r.text} ${(r.evidenceIds || []).map(id => `[${id}]`).join(' ')}`)
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `invest-x-buddy-${rep.targetThscode || 'report'}.md`;
  a.click();
};

bootstrap();
