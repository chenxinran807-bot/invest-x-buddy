const $ = id => document.getElementById(id);

let overview = null;
let selectedTenantId = null;
let activeTab = 'threads';
let timer = null;

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
}

function fmtSec(ms) {
  const n = Number(ms || 0);
  if (!n) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`;
}

function fmtTok(n) {
  const v = Number(n || 0);
  if (v >= 10000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { credentials: 'same-origin', ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showGate(msg = '') {
  $('dashboardSection').classList.add('hidden');
  $('gateSection').classList.remove('hidden');
  stopAutoRefresh();
  if (msg) {
    $('gateErr').textContent = msg;
    $('gateErr').classList.remove('hidden');
  } else {
    $('gateErr').classList.add('hidden');
  }
}

function showDashboard() {
  $('gateSection').classList.add('hidden');
  $('dashboardSection').classList.remove('hidden');
}

function stopAutoRefresh() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function syncAutoRefresh() {
  stopAutoRefresh();
  if ($('autoRefreshChk').checked && !$('dashboardSection').classList.contains('hidden')) {
    timer = setInterval(() => loadOverview({ silent: true }), 15000);
  }
}

function renderKpis() {
  const s = overview.summary || {};
  const q = overview.hostedQuota || {};
  const pct = q.totalMaxCostCny > 0 ? Math.min(100, Math.round((q.totalCostCny / q.totalMaxCostCny) * 100)) : 0;

  $('kpiGrid').innerHTML = `
    <div class="admin-kpi">
      <div class="admin-kpi-label">总租户（注册 / 游客）</div>
      <div class="admin-kpi-val">${s.totalTenants ?? 0}</div>
      <div class="admin-kpi-sub">注册 ${s.registeredCount ?? 0} · 游客 ${s.guestCount ?? 0} · 已提问 ${s.activeTenantCount ?? 0}</div>
    </div>
    <div class="admin-kpi">
      <div class="admin-kpi-label">总研究任务</div>
      <div class="admin-kpi-val">${s.totalThreads ?? 0}</div>
      <div class="admin-kpi-sub">完成 ${s.completedThreads ?? 0} · 进行中 ${s.runningThreads ?? 0} · 异常/降级 ${s.degradedThreads ?? 0}</div>
    </div>
    <div class="admin-kpi">
      <div class="admin-kpi-label">云端托管总预算（硬封顶）</div>
      <div class="admin-kpi-val">¥${Number(q.totalCostCny || 0).toFixed(2)} <span class="micro">/ ¥${q.totalMaxCostCny ?? 10}</span></div>
      <div class="meter" style="margin:6px 0 4px;"><div class="meter-bar" style="width:${pct}%"></div></div>
      <div class="admin-kpi-sub">剩余 ¥${Number(q.remainingCostCny ?? 0).toFixed(2)} · 累计托管 ${q.totalRuns ?? 0} 次</div>
    </div>
    <div class="admin-kpi">
      <div class="admin-kpi-label">总 Token & 平均耗时</div>
      <div class="admin-kpi-val">${fmtTok(s.totalTokens)}</div>
      <div class="admin-kpi-sub">估算成本 ¥${Number(s.totalEstCostCny || 0).toFixed(3)} · 均耗 ${fmtSec(s.avgLatencyMs)}</div>
    </div>
  `;
}

function renderTopStocks() {
  const list = overview.topStocks || [];
  if (!list.length) {
    $('topStocksCard').classList.add('hidden');
    return;
  }
  $('topStocksCard').classList.remove('hidden');
  $('topStocksChips').innerHTML = list.map(st => `
    <button type="button" class="admin-chip" data-stock-filter="${esc(st.name || st.thscode)}">
      <span>${esc(st.name || st.thscode)}</span>
      <span class="micro">${st.count}次</span>
    </button>
  `).join('');
  $('topStocksChips').querySelectorAll('[data-stock-filter]').forEach(btn => {
    btn.onclick = () => {
      $('searchInput').value = btn.dataset.stockFilter;
      switchTab('threads');
      renderThreads();
    };
  });
}

function statusBadge(item) {
  if (item.degraded) return '<span class="badge badge-err">降级/异常</span>';
  if (item.status === 'COMPLETED') return '<span class="badge badge-ok">已完成</span>';
  if (item.status === 'PLANNING' || item.status === 'EXECUTING') return '<span class="badge badge-run">运行中</span>';
  if (item.status === 'STOPPED') return '<span class="badge badge-warn">已停止</span>';
  return `<span class="badge badge-muted">${esc(item.status)}</span>`;
}

function renderThreads() {
  const kw = $('searchInput').value.trim().toLowerCase();
  const onlyErr = $('onlyErrChk').checked;
  let rows = overview.recentThreads || [];

  if (selectedTenantId) {
    rows = rows.filter(r => r.tenantId === selectedTenantId);
  }
  if (onlyErr) {
    rows = rows.filter(r => r.degraded || r.status === 'STOPPED' || r.status === 'FAILED');
  }
  if (kw) {
    rows = rows.filter(r =>
      `${r.username} ${r.tenantId} ${r.goal} ${r.targetName || ''} ${r.targetThscode || ''} ${r.headline || ''}`.toLowerCase().includes(kw)
    );
  }

  const hasFilter = Boolean(selectedTenantId || kw || onlyErr);
  $('clearFilterBtn').classList.toggle('hidden', !hasFilter);
  const selectedName = selectedTenantId
    ? (overview.tenants.find(t => t.tenantId === selectedTenantId)?.username || selectedTenantId)
    : '';
  $('threadsHeading').textContent = selectedTenantId
    ? `用户「${selectedName}」的研究记录（${rows.length} 条）`
    : `最近用户研究记录（${rows.length} 条）`;

  if (!rows.length) {
    $('threadsTbody').innerHTML = '<tr><td colspan="7" class="micro" style="padding:20px;text-align:center;">暂无符合条件的研究记录</td></tr>';
    return;
  }

  $('threadsTbody').innerHTML = rows.map(r => `
    <tr class="clickable-row" data-tid="${esc(r.tenantId)}" data-thrid="${esc(r.threadId)}">
      <td>
        <div><strong>${esc(r.username)}</strong></div>
        <div class="admin-sub">${r.isGuest ? '<span class="pill-guest">游客</span>' : '<span class="pill-reg">注册</span>'}</div>
      </td>
      <td>
        <div class="admin-goal">${esc(r.goal)}</div>
        ${r.headline ? `<div class="admin-sub">${esc(r.headline.slice(0, 56))}</div>` : ''}
        ${r.qaCount > 0 ? `<div class="admin-sub">含 ${r.qaCount} 轮追问</div>` : ''}
      </td>
      <td>
        <div>${esc(r.targetName || '—')}</div>
        <div class="admin-sub">${esc(r.targetThscode || '')} · ${r.mode === 'deep' ? '深研' : '快研'}</div>
      </td>
      <td>${statusBadge(r)}</td>
      <td>
        <div>${fmtTok(r.totalTokens)} tok</div>
        <div class="admin-sub">¥${Number(r.estCostCny || 0).toFixed(3)} · ${r.evidenceCount}证据</div>
      </td>
      <td>${fmtSec(r.latencyMs)}</td>
      <td style="white-space:nowrap;">${esc(fmtTime(r.updatedAt))}</td>
    </tr>
  `).join('');

  $('threadsTbody').querySelectorAll('tr.clickable-row').forEach(tr => {
    tr.onclick = () => openThreadDetail(tr.dataset.tid, tr.dataset.thrid);
  });
}

function renderTenants() {
  const rows = overview.tenants || [];
  if (!rows.length) {
    $('tenantsTbody').innerHTML = '<tr><td colspan="7" class="micro" style="padding:20px;text-align:center;">暂无用户访问记录</td></tr>';
    return;
  }
  $('tenantsTbody').innerHTML = rows.map(t => `
    <tr class="clickable-row" data-filter-tenant="${esc(t.tenantId)}">
      <td>
        <div><strong>${esc(t.username)}</strong></div>
        <div class="admin-sub" style="font-family:var(--mono);">${esc(t.tenantId)}</div>
      </td>
      <td>${t.isGuest ? '<span class="pill-guest">游客</span>' : '<span class="pill-reg">注册用户</span>'}</td>
      <td><strong>${t.threadCount}</strong>${t.hasTradeReview ? ' <span class="micro">+复盘</span>' : ''}</td>
      <td>自选 ${t.watchlistCount} · 跟踪 ${t.thesisCount}</td>
      <td>
        <div>${fmtTok(t.totalTokens)} tok</div>
        <div class="admin-sub">¥${Number(t.totalCostCny || 0).toFixed(3)}</div>
      </td>
      <td><div class="admin-goal" style="max-width:260px;">${esc(t.latestGoal || '尚未提问')}</div></td>
      <td style="white-space:nowrap;">${esc(fmtTime(t.lastActiveAt || t.createdAt))}</td>
    </tr>
  `).join('');

  $('tenantsTbody').querySelectorAll('tr.clickable-row').forEach(tr => {
    tr.onclick = () => {
      selectedTenantId = tr.dataset.filterTenant;
      switchTab('threads');
      renderThreads();
    };
  });
}

async function openThreadDetail(tenantId, threadId) {
  $('detailTitle').textContent = '加载研究详情...';
  $('detailBody').innerHTML = '<div class="micro">正在读取该条记录的完整 Trace 与追问...</div>';
  $('detailModalBg').classList.add('open');

  try {
    const data = await api(`/api/admin/tenants/${encodeURIComponent(tenantId)}/threads/${encodeURIComponent(threadId)}`);
    const { tenant, thread } = data;
    const rep = thread.report || {};
    const vm = rep.valuationModelInputs;
    $('detailTitle').textContent = `${tenant.username} · ${rep.targetName || thread.goal.slice(0, 22)}`;

    const qaHtml = (rep.qaHistory || []).length
      ? `<div class="admin-card" style="box-shadow:none;margin-bottom:10px;">
          <div style="font-weight:700;margin-bottom:6px;">追问对话记录（${rep.qaHistory.length} 轮）</div>
          ${rep.qaHistory.map(q => `
            <div style="padding:8px 10px;border-radius:8px;background:var(--fill-soft);border:1px solid var(--line);margin-bottom:6px;">
              <div style="font-weight:600;font-size:12.5px;">问：${esc(q.question)}</div>
              <div style="font-size:12px;color:var(--ink-2);margin-top:4px;white-space:pre-wrap;">答：${esc(q.answer)}</div>
            </div>
          `).join('')}
        </div>`
      : '';

    const vmHtml = vm
      ? `<div class="admin-card" style="box-shadow:none;margin-bottom:10px;">
          <div style="font-weight:700;margin-bottom:4px;">估值沙盘基准参数核查</div>
          <div class="micro" style="color:var(--ink-2);">
            总市值 ¥${vm.marketCapYi}亿 · TTM营收 ¥${vm.baseRevTtmYi}亿 · TTM净利 ¥${vm.baseProfitTtmYi ?? '—'}亿 · 默认增速 ${vm.growth3YPct}% · 稳态净利率 ${vm.targetNetMarginPct}% · 目标PE ${vm.targetPe}x
          </div>
        </div>`
      : '';

    const evHtml = (thread.evidence || []).map(e => `
      <div class="ev-card ${e.quality !== 'OK' ? 'bad' : ''}">
        <div><strong>[${esc(e.id)}] ${esc(e.tool)}</strong> · ${esc(e.source)} · <span class="badge ${e.quality === 'OK' ? 'badge-ok' : 'badge-err'}">${esc(e.quality)}</span></div>
        ${e.warnings?.length ? `<div style="color:var(--err-text);margin-top:3px;">${esc(e.warnings.join('；'))}</div>` : ''}
      </div>
    `).join('') || '<div class="micro">无工具调用记录</div>';

    $('detailBody').innerHTML = `
      <div class="admin-card" style="box-shadow:none;margin-bottom:10px;">
        <div><strong>原始提问：</strong>${esc(thread.goal)}</div>
        <div class="micro" style="margin-top:4px;">
          租户：${esc(tenant.username)} (${esc(tenant.tenantId)}) · 状态：${esc(thread.status)} · 耗时：${fmtSec(thread.telemetry?.latencyMs)} · Token：${fmtTok(thread.telemetry?.totalTokens)} · 费用：¥${Number(thread.telemetry?.estCostCny || 0).toFixed(4)}
        </div>
        ${rep.headline ? `<div style="margin-top:8px;"><strong>研报结论：</strong>${esc(rep.headline)}</div>` : ''}
        ${rep.degradationReasons?.length ? `<div style="color:var(--err-text);margin-top:6px;"><strong>降级/异常原因：</strong>${esc(rep.degradationReasons.join('；'))}</div>` : ''}
      </div>
      ${qaHtml}
      ${vmHtml}
      <div style="font-weight:700;font-size:13px;margin:10px 0 6px;">工具调用证据链（${(thread.evidence || []).length} 项）</div>
      ${evHtml}
    `;
  } catch (err) {
    $('detailBody').innerHTML = `<div class="admin-err">${esc(err.message)}</div>`;
  }
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.admin-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('threadsPanel').classList.toggle('hidden', tab !== 'threads');
  $('tenantsPanel').classList.toggle('hidden', tab !== 'tenants');
}

async function loadOverview({ silent = false } = {}) {
  try {
    overview = await api('/api/admin/overview');
    showDashboard();
    $('lastSyncBadge').textContent = `更新于 ${fmtTime(overview.generatedAt)}`;
    renderKpis();
    renderTopStocks();
    renderThreads();
    renderTenants();
    syncAutoRefresh();
  } catch (err) {
    if (err.status === 401 || err.status === 503) {
      showGate(silent ? '' : err.message);
    } else if (!silent) {
      alert(err.message);
    }
  }
}

async function boot() {
  try {
    const me = await api('/api/admin/me');
    if (!me.configured) {
      showGate('服务端尚未配置 ADMIN_MONITOR_KEY 环境变量，监控入口已安全锁定。');
      return;
    }
    if (me.authenticated) {
      await loadOverview();
    } else {
      showGate();
    }
  } catch (err) {
    showGate(err.message);
  }
}

$('gateForm').onsubmit = async (e) => {
  e.preventDefault();
  const key = $('adminKeyInput').value.trim();
  if (!key) return;
  $('gateSubmitBtn').disabled = true;
  $('gateErr').classList.add('hidden');
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ key }) });
    $('adminKeyInput').value = '';
    await loadOverview();
  } catch (err) {
    $('gateErr').textContent = err.message;
    $('gateErr').classList.remove('hidden');
  } finally {
    $('gateSubmitBtn').disabled = false;
  }
};

$('logoutBtn').onclick = async () => {
  try { await api('/api/admin/logout', { method: 'POST', body: '{}' }); } catch {}
  showGate();
};

$('refreshBtn').onclick = () => loadOverview();
$('autoRefreshChk').onchange = () => syncAutoRefresh();
$('searchInput').oninput = () => overview && renderThreads();
$('onlyErrChk').onchange = () => overview && renderThreads();
$('clearFilterBtn').onclick = () => {
  selectedTenantId = null;
  $('searchInput').value = '';
  $('onlyErrChk').checked = false;
  renderThreads();
};
document.querySelectorAll('.admin-tab').forEach(btn => {
  btn.onclick = () => switchTab(btn.dataset.tab);
});
$('closeDetailBtn').onclick = () => $('detailModalBg').classList.remove('open');
$('detailModalBg').onclick = (e) => {
  if (e.target === $('detailModalBg')) $('detailModalBg').classList.remove('open');
};

boot();
