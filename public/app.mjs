import { clarify, preferenceText, preferenceSuggestion, nextStep } from './research.mjs';
import { getActiveValuationModels, valuationTitle } from './valuation.mjs';
const $ = id => document.getElementById(id);

const MODEL_PREF_KEY = 'invest_x_buddy_model_pref_v1';
const MODEL_PRESETS = {
  kimi: { model: 'k3.2-flash', baseUrl: 'https://api.kimi.com/coding/v1' },
  deepseek: { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' },
  openai: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
  openrouter: { model: 'anthropic/claude-sonnet-4.5', baseUrl: 'https://openrouter.ai/api/v1' }
};

function loadModelPref() {
  try {
    const raw = localStorage.getItem(MODEL_PREF_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        mode: p.mode === 'custom' ? 'custom' : 'default',
        model: String(p.model || '').trim(),
        baseUrl: String(p.baseUrl || '').trim(),
        apiKey: String(p.apiKey || '').trim()
      };
    }
  } catch {}
  return { mode: 'default', model: '', baseUrl: '', apiKey: '' };
}

function saveModelPref(pref) {
  state.modelPref = pref;
  try { localStorage.setItem(MODEL_PREF_KEY, JSON.stringify(pref)); } catch {}
}

let state = {
  user: null,
  health: null,
  hostedQuota: null,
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
  watchSubTab: 'watch',
  researchMode: 'fast',
  chartRange: '60d',
  sandboxOverrides: {},
  cotExpandedThreadId: null,
  cotAutoCollapsedFor: null,
  modelPref: loadModelPref(),
  isRecording: false,
  pollTimer: null
};

function showToast(msg, type = 'info') {
  const root = $('toastRoot');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast-item ${type === 'err' ? 'err' : ''}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.remove(); }, 2800);
}

function getLlmHeaders() {
  const headers = {};
  const pref = state.modelPref || { mode: 'default' };
  const inspectorKey = ($('byokKeyInput')?.value || '').trim();
  if (pref.mode === 'custom') {
    if (pref.apiKey) headers['X-LLM-API-Key'] = pref.apiKey;
    if (pref.model) headers['X-LLM-Model'] = pref.model;
    if (pref.baseUrl) headers['X-LLM-Base-URL'] = pref.baseUrl;
  } else if (inspectorKey) {
    headers['X-LLM-API-Key'] = inspectorKey;
  }
  return headers;
}

async function api(url, opts = {}) {
  const { withByok = false, ...fetchOpts } = opts;
  const headers = { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) };
  if (withByok) {
    Object.assign(headers, getLlmHeaders());
  }
  const res = await fetch(url, {
    ...fetchOpts,
    headers,
    body: fetchOpts.body ? JSON.stringify(fetchOpts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    if (data.code) err.code = data.code;
    if (data.quota) {
      state.hostedQuota = data.quota;
      renderHeader();
    }
    if (res.status === 401 && data.code === 'AUTH_REQUIRED') {
      showAuthGate();
    }
    if (data.code === 'HOSTED_QUOTA_EXCEEDED') {
      openSettingsModal('custom');
    }
    throw err;
  }
  return data;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNumText(val) {
  return String(val ?? '').replace(/^-/, '−');
}

function dirClass(val) {
  const n = Number(String(val ?? '').replace(/[,%亿万元倍+\s]/g, '').replace(/^−/, '-'));
  if (!Number.isFinite(n) || n === 0) return '';
  return n > 0 ? 'is-up' : 'is-down';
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
        // One-shot refresh after 2.6s to pick up async lightweight next-prompt prediction
        setTimeout(async () => {
          if (state.activeThread?.id !== threadId) return;
          try {
            const fresh = await api(`/api/threads/${encodeURIComponent(threadId)}`);
            if (state.activeThread?.id === threadId && fresh.thread?.report?.predictedNextPrompt) {
              state.activeThread.report.predictedNextPrompt = fresh.thread.report.predictedNextPrompt;
              renderHeader();
            }
          } catch {}
        }, 2600);
      }
    } catch {
      stopPolling();
    }
  }, 900);
}

function setMobileTab(tab) {
  $('appShell').dataset.mobileTab = tab;
  $('navResearch')?.classList.toggle('active', tab === 'research');
  $('navWatch')?.classList.toggle('active', tab === 'watch');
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
  document.body.classList.add('inspector-open');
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
  const cards = document.querySelectorAll('[data-ev-id]');
  for (const node of cards) {
    if (node.dataset.evId === evId) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      break;
    }
  }
}

/**
 * 100% synchronized client mirror of backend quantEngine.computeValuationModel
 * (respects useRevenueMode / isLossMaking / isHighMarginDistorted identically).
 */
function calcLocalValuation(baseInputs, growth3YPct, targetNetMarginPct, targetPe) {
  const r = (n, d = 1) => Math.round(n * (10 ** d)) / (10 ** d);
  const mcap = Number(baseInputs.marketCapYi);
  const baseRev = Number(baseInputs.baseRevTtmYi);
  const effectiveBaseProf = baseInputs.effectiveBaseProfitYi != null ? Number(baseInputs.effectiveBaseProfitYi) : null;
  const useRevMode = Boolean(baseInputs.useRevenueMode);
  const g0 = Number(growth3YPct);
  const m0 = Number(targetNetMarginPct);
  const pe0 = Number(targetPe);

  const mk = (name, dg, dm, dpe, isBase = false) => {
    const g = Math.max(-20, g0 + dg);
    const m = Math.max(1, Math.min(65, m0 + dm));
    const exitPe = Math.max(5, pe0 + dpe);
    const rev3y = r(baseRev * ((1 + g / 100) ** 3), 2);
    const profit3y = r(rev3y * (m / 100), 2);
    const impliedPe3y = profit3y > 0 ? r(mcap / profit3y, 1) : null;
    const estMcap3y = r(profit3y * exitPe, 1);
    const upsidePct = mcap > 0 ? r(((estMcap3y / mcap) - 1) * 100, 1) : null;
    return { name, isBase, growth3YPct: r(g, 1), netMarginPct: r(m, 1), exitPe: r(exitPe, 1), rev3yYi: rev3y, profit3yYi: profit3y, impliedPe3y, estMcap3yYi: estMcap3y, upsidePct };
  };

  const scenarios = [
    mk('保守', -Math.max(5, Math.round(Math.abs(g0) * 0.4)), -3, -Math.max(3, Math.round(pe0 * 0.2))),
    mk('中性', 0, 0, 0, true),
    mk('乐观', Math.max(6, Math.round(Math.abs(g0) * 0.45)), 3, Math.max(3, Math.round(pe0 * 0.2)))
  ];

  const priceInProfitYi = r(mcap / pe0, 2);
  const priceInRevNeedYi = r(priceInProfitYi / (m0 / 100), 2);
  const priceInRevCagr = (baseRev > 0 && priceInRevNeedYi > 0)
    ? r((((priceInRevNeedYi / baseRev) ** (1 / 3)) - 1) * 100, 1)
    : null;
  const rawProfitCagr = (!useRevMode && effectiveBaseProf && effectiveBaseProf > 0 && priceInProfitYi > 0)
    ? r((((priceInProfitYi / effectiveBaseProf) ** (1 / 3)) - 1) * 100, 1)
    : null;
  const priceInCagr = rawProfitCagr != null && rawProfitCagr <= 250 ? rawProfitCagr : null;

  let priceInLine = '';
  if (useRevMode || priceInCagr == null) {
    priceInLine = `按 ${pe0}x 稳态估值与 ${m0}% 净利率倒推，当前 ¥${mcap} 亿市值已计入 3 年后需实现营收 ¥${priceInRevNeedYi} 亿（年化增速 ${fmtNumText(priceInRevCagr)}%）、主业净利 ¥${priceInProfitYi} 亿。`;
  } else {
    priceInLine = `按 ${pe0}x 稳态估值倒推，当前 ¥${mcap} 亿市值已提前计价未来 3 年利润需达 ¥${priceInProfitYi} 亿（年化复合增速 ${fmtNumText(priceInCagr)}%）。`;
  }

  return { scenarios, priceInProfitYi, priceInCagr, priceInRevNeedYi, priceInRevCagr, priceInLine };
}

function calcSensitivityMatrixLocal(baseInputs, growth3YPct, margins, exitPes) {
  const r = (n, d = 1) => Math.round(n * (10 ** d)) / (10 ** d);
  const mcap = Number(baseInputs.marketCapYi);
  const baseRev = Number(baseInputs.baseRevTtmYi);
  const g = Number(growth3YPct);
  const rev3yYi = r(baseRev * ((1 + g / 100) ** 3), 2);
  const rows = margins.map(m => {
    const cleanM = Math.max(0.5, Math.min(85, Number(m) || 1));
    const profit3yYi = r(rev3yYi * (cleanM / 100), 2);
    const impliedPe3y = profit3yYi > 0 ? r(mcap / profit3yYi, 1) : null;
    const cells = exitPes.map(pe => {
      const cleanPe = Math.max(3, Math.min(150, Number(pe) || 10));
      const estMcap3yYi = r(profit3yYi * cleanPe, 1);
      const upsidePct = mcap > 0 ? r(((estMcap3yYi / mcap) - 1) * 100, 1) : null;
      return { netMarginPct: cleanM, exitPe: cleanPe, estMcap3yYi, upsidePct, impliedPe3y };
    });
    return { netMarginPct: cleanM, profit3yYi, impliedPe3y, cells };
  });
  return { rev3yYi, rows };
}

function xmlEsc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildLiveExcelXml(models = [], overridesByKey = {}) {
  const sheets = models.filter(m => m?.available && m.inputs).map((vm, idx) => {
    const key = vm.targetThscode || vm.targetName || `s${idx}`;
    const ov = overridesByKey[key] || {};
    const mcap = Number(vm.inputs.marketCapYi);
    const baseRev = Number(vm.inputs.baseRevTtmYi);
    const baseProf = vm.inputs.baseProfitTtmYi != null ? Number(vm.inputs.baseProfitTtmYi) : '';
    const g = ov.growth3YPct ?? vm.inputs.growth3YPct;
    const mMid = ov.targetNetMarginPct ?? vm.inputs.targetNetMarginPct;
    const peMid = ov.targetPe ?? vm.inputs.targetPe;
    const mStep = mMid >= 20 ? 3 : 2;
    const peStep = Math.max(3, Math.round(peMid * 0.2));
    const margins = ov.margins || [Math.max(1, mMid - mStep), mMid, Math.min(65, mMid + mStep)];
    const exitPes = ov.exitPes || [Math.max(5, peMid - peStep), peMid, peMid + peStep];
    const sheetTitle = String(vm.targetName || vm.targetThscode || `标的${idx + 1}`).replace(/[\\/*?:\[\]]/g, '').slice(0, 28) || `Sheet${idx + 1}`;

    return `
  <Worksheet ss:Name="${xmlEsc(sheetTitle)}">
    <Table>
      <Column ss:Width="170"/>
      <Column ss:Width="115"/>
      <Column ss:Width="115"/>
      <Column ss:Width="115"/>
      <Column ss:Width="115"/>
      <Row><Cell ss:StyleID="title"><Data ss:Type="String">${xmlEsc(`${vm.targetName || ''} (${vm.targetThscode || ''}) 估值敏感性联动模型（蓝字可直接修改，黑字公式自动重算）`)}</Data></Cell></Row>
      <Row/>
      <Row><Cell ss:StyleID="hdr"><Data ss:Type="String">核心假设参数</Data></Cell><Cell ss:StyleID="hdr"><Data ss:Type="String">数值</Data></Cell><Cell ss:StyleID="hdr"><Data ss:Type="String">单位 / 说明</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">当前总市值</Data></Cell><Cell ss:StyleID="input"><Data ss:Type="Number">${mcap}</Data></Cell><Cell><Data ss:Type="String">亿元（基准输入）</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">基准 TTM 营收</Data></Cell><Cell ss:StyleID="input"><Data ss:Type="Number">${baseRev}</Data></Cell><Cell><Data ss:Type="String">亿元（基准输入）</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">基准 TTM 净利润</Data></Cell><Cell ss:StyleID="input">${baseProf !== '' ? `<Data ss:Type="Number">${baseProf}</Data>` : `<Data ss:Type="String">—</Data>`}</Cell><Cell><Data ss:Type="String">亿元（参考基准）</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">3年营收年化增速 (%)</Data></Cell><Cell ss:StyleID="input"><Data ss:Type="Number">${g}</Data></Cell><Cell><Data ss:Type="String">可修改，例如 15 表示 15%</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">3年后预计营收（公式）</Data></Cell><Cell ss:StyleID="calc" ss:Formula="=R5C2*(1+R7C2/100)^3"><Data ss:Type="Number">0</Data></Cell><Cell><Data ss:Type="String">亿元（自动联动 =R5C2*(1+R7C2/100)^3）</Data></Cell></Row>
      <Row/>
      <Row><Cell ss:StyleID="hdr"><Data ss:Type="String">敏感性矩阵①：3年后预计市值（亿元）</Data></Cell></Row>
      <Row>
        <Cell ss:StyleID="hdr"><Data ss:Type="String">净利率(%) \\ 退出PE(x)</Data></Cell>
        <Cell ss:StyleID="inputHdr"><Data ss:Type="Number">${exitPes[0]}</Data></Cell>
        <Cell ss:StyleID="inputHdr"><Data ss:Type="Number">${exitPes[1]}</Data></Cell>
        <Cell ss:StyleID="inputHdr"><Data ss:Type="Number">${exitPes[2]}</Data></Cell>
        <Cell ss:StyleID="hdr"><Data ss:Type="String">3年后预计净利(亿)</Data></Cell>
      </Row>
      ${margins.map((m, rIdx) => {
        const rowNum = 12 + rIdx;
        return `<Row>
        <Cell ss:StyleID="inputHdr"><Data ss:Type="Number">${m}</Data></Cell>
        <Cell ss:StyleID="calc" ss:Formula="=R8C2*(RC1/100)*R11C2"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="calc" ss:Formula="=R8C2*(RC1/100)*R11C3"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="calc" ss:Formula="=R8C2*(RC1/100)*R11C4"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="calc" ss:Formula="=R8C2*(R${rowNum}C1/100)"><Data ss:Type="Number">0</Data></Cell>
      </Row>`;
      }).join('\n      ')}
      <Row/>
      <Row><Cell ss:StyleID="hdr"><Data ss:Type="String">敏感性矩阵②：较当前总市值情景偏离度（%）</Data></Cell></Row>
      <Row>
        <Cell ss:StyleID="hdr"><Data ss:Type="String">净利率(%) \\ 退出PE(x)</Data></Cell>
        <Cell ss:StyleID="hdr" ss:Formula="=R11C2"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="hdr" ss:Formula="=R11C3"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="hdr" ss:Formula="=R11C4"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="hdr"><Data ss:Type="String">隐含3年远期PE</Data></Cell>
      </Row>
      ${margins.map((_, rIdx) => {
        const srcRow = 12 + rIdx;
        return `<Row>
        <Cell ss:StyleID="hdr" ss:Formula="=R${srcRow}C1"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="pct" ss:Formula="=(R${srcRow}C2-R4C2)/R4C2"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="pct" ss:Formula="=(R${srcRow}C3-R4C2)/R4C2"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="pct" ss:Formula="=(R${srcRow}C4-R4C2)/R4C2"><Data ss:Type="Number">0</Data></Cell>
        <Cell ss:StyleID="calc" ss:Formula="=IF(R${srcRow}C5&gt;0,R4C2/R${srcRow}C5,0)"><Data ss:Type="Number">0</Data></Cell>
      </Row>`;
      }).join('\n      ')}
      <Row/>
      <Row><Cell><Data ss:Type="String">免责声明：纯敏感性情景测算模型，不构成目标价、涨跌预测或收益承诺。由 投资 X Buddy 导出。</Data></Cell></Row>
    </Table>
  </Worksheet>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles>
    <Style ss:ID="title"><Font ss:Bold="1" ss:Size="12"/></Style>
    <Style ss:ID="hdr"><Font ss:Bold="1"/><Interior ss:Color="#F4F0EC" ss:Pattern="Solid"/></Style>
    <Style ss:ID="input"><Font ss:Bold="1" ss:Color="#1D4ED8"/><Interior ss:Color="#EFF6FF" ss:Pattern="Solid"/><NumberFormat ss:Format="0.00"/></Style>
    <Style ss:ID="inputHdr"><Font ss:Bold="1" ss:Color="#1D4ED8"/><Interior ss:Color="#EFF6FF" ss:Pattern="Solid"/><NumberFormat ss:Format="0.0"/></Style>
    <Style ss:ID="calc"><NumberFormat ss:Format="0.00"/></Style>
    <Style ss:ID="pct"><NumberFormat ss:Format="+0.0%;-0.0%;0.0%"/></Style>
  </Styles>
  ${sheets}
</Workbook>`;
}

function renderRichInlineAnswer(rawText = '') {
  const text = String(rawText || '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
      const headers = line.split('|').slice(1, -1).map(s => s.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(lines[i].trim().split('|').slice(1, -1).map(s => s.trim()));
        i += 1;
      }
      blocks.push(`<div class="table-scroll" style="margin:8px 0;"><table class="fin-table"><thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(fmtNumText(c))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (line) {
      blocks.push(`<p class="qa-para">${escapeHtml(fmtNumText(line))}</p>`);
    }
    i += 1;
  }
  return blocks.join('');
}

function renderStageMeterHtml(stage = '') {
  if (!stage) return '';
  const stages = ['低位磨底', '催化刚起', '主升走强', '高位等兑现', '回调消化'];
  const idx = stages.indexOf(stage);
  if (idx < 0) return '';
  return `
    <div class="stage-meter" aria-label="行情阶段温度条">
      ${stages.map((s, i) => `
        <div class="stage-step ${i === idx ? 'is-current' : i < idx ? 'is-passed' : ''}">
          <span class="stage-bar"></span>
          <span class="stage-label">${escapeHtml(s)}</span>
        </div>
      `).join('')}
    </div>
  `;
}

/**
 * Conservative new-stock detection:
 * NEVER misfires on short follow-ups ("毛利率怎么样" / "看看现金流" / "查一下公告" / "机构调研").
 * Only switches to a fresh research thread when user supplies an explicit DIFFERENT 6-digit code,
 * or explicitly asks to compare two other stocks ("对比茅台和五粮液") that don't mention current stock.
 */
function looksLikeNewStockSwitch(inputText, activeReport) {
  if (!activeReport?.targetName || state.quotedText) return false;
  const txt = inputText.trim();
  const curName = activeReport.targetName.replace(/\*?ST/i, '');
  const mentionsCurrent = txt.includes(curName) || (activeReport.targetThscode && txt.includes(activeReport.targetThscode.slice(0, 6)));
  if (mentionsCurrent) return false;

  // 1. Explicit different 6-digit A-share code
  const codeMatch = txt.match(/\b(\d{6})\b/);
  if (codeMatch && activeReport.targetThscode && !activeReport.targetThscode.startsWith(codeMatch[1])) {
    return true;
  }
  // 2. Explicit head-to-head comparison of two OTHER companies (e.g. "对比茅台和五粮液")
  if (/^(?:对比|比较)/.test(txt) && /(?:和|与|vs|PK)/i.test(txt)) {
    return true;
  }
  return false;
}

let authMode = 'login';

function showAuthGate() {
  stopPolling();
  state.user = null;
  state.activeThread = null;
  state.threads = [];
  $('authGate')?.classList.remove('hidden');
}

function hideAuthGate() {
  $('authGate')?.classList.add('hidden');
}

function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  $('authTabLogin')?.classList.toggle('active', authMode === 'login');
  $('authTabRegister')?.classList.toggle('active', authMode === 'register');
  $('authConfirmWrap')?.classList.toggle('hidden', authMode !== 'register');
  if ($('authSubmitBtn')) {
    $('authSubmitBtn').textContent = authMode === 'register' ? '注册并进入工作台' : '登录进入工作台';
  }
  if ($('authError')) {
    $('authError').textContent = '';
    $('authError').classList.add('hidden');
  }
}

async function bootstrap() {
  if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
    $('voiceBtn')?.classList.add('hidden');
  }
  try {
    const me = await api('/api/auth/me');
    if (!me.authenticated) {
      showAuthGate();
      return;
    }
    state.user = me.user;
    hideAuthGate();
  } catch {
    showAuthGate();
    return;
  }

  const data = await api('/api/bootstrap');
  state.user = data.user || state.user;
  state.health = data.health;
  state.hostedQuota = data.hostedQuota || null;
  state.threads = data.threads || [];
  state.memory = data.memory;
  state.proactiveLog = data.proactiveLog || [];
  state.latestTradeReview = data.latestTradeReview || null;
  state.sampleTrades = data.sampleTrades || [];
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
  if (window.innerWidth < 1024) setMobileTab('research');
  if (isRunningStatus(state.activeThread?.status)) {
    startPolling(state.activeThread.id);
  }
}

function renderAll() {
  renderHeader();
  renderThreads();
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

function getGhostPrompt() {
  const rep = state.activeThread?.report;
  if (!rep || state.quotedText || isRunningStatus(state.activeThread?.status)) return '';
  return String(rep.predictedNextPrompt || rep.alphaVerifications?.[0]?.actionPrompt || '').trim();
}

function renderHeader() {
  const rep = state.activeThread?.report;
  $('headerTarget').textContent = rep?.targetName
    ? `${rep.targetName}${rep.targetThscode ? ` · ${rep.targetThscode}` : ''}`
    : (state.activeThread?.title || '投资 X Buddy');

  const p = state.health?.providers || {};
  const ready = p.fuyaoConfigured && p.ifindMcpConfigured && (p.llmConfigured || (state.modelPref?.mode === 'custom' && state.modelPref?.apiKey));
  const activeModelName = state.modelPref?.mode === 'custom' && state.modelPref?.model
    ? state.modelPref.model
    : (p.llmModel || 'k3.2-flash');
  $('liveSummary').innerHTML = `<span class="live-dot ${ready ? '' : 'off'}"></span><span>${ready ? `实时数据 · ${escapeHtml(activeModelName)}` : '部分数据源未配置'}</span>`;
  $('openSettingsBtn')?.classList.toggle('active', state.modelPref?.mode === 'custom');
  if ($('defaultModelName')) {
    $('defaultModelName').textContent = `${p.llmModel || 'k3.2-flash'}（云端默认）`;
  }
  if ($('hostedQuotaNote') && state.hostedQuota) {
    const q = state.hostedQuota;
    $('hostedQuotaNote').textContent = q.ok
      ? `使用云端体验配置，免填即用（当前剩余体验预算 ¥${q.remainingCostCny.toFixed(2)} / ¥${q.totalMaxCostCny}；用尽后可切至右侧填入自有 Key 无限续用）。`
      : `云端体验预算（¥${q.totalMaxCostCny}）已用完，请切换至右侧「自定义模型」填入自有 API Key 继续使用。`;
  }
  if ($('accountNameLabel')) {
    $('accountNameLabel').textContent = state.user ? `当前账号：${state.user.username}` : '当前未登录';
  }
  if ($('accountRoleLabel')) {
    $('accountRoleLabel').textContent = state.user?.isGuest
      ? '免注册临时独立空间（退出后新建会话）'
      : '已注册专属账号 · 隐私空间隔离';
  }
  if ($('providerStatusLine')) {
    $('providerStatusLine').textContent = `数据源：扶摇 ${p.fuyaoConfigured ? 'LIVE' : 'OFF'} · iFinD MCP ${p.ifindMcpConfigured ? 'LIVE' : 'OFF'} · 当前模型 ${activeModelName}`;
  }

  const speedBtn = $('speedModeBtn');
  if (speedBtn) {
    const isDeep = state.researchMode === 'deep';
    speedBtn.textContent = isDeep ? '深研' : '快研';
    speedBtn.classList.toggle('deep', isDeep);
  }

  // ChatGPT-style inline ghost next-prompt inside the 2-row composer card!
  const ghost = getGhostPrompt();
  const inputEl = $('goalInput');
  const boxEl = inputEl?.closest('.composer-box');
  const hasDraft = Boolean((inputEl?.value || '').trim());
  const showingGhost = Boolean(ghost && !hasDraft);
  if (inputEl) {
    inputEl.placeholder = state.quotedText
      ? '针对已引用内容追问...'
      : ghost
        ? ghost
        : state.researchMode === 'deep'
          ? '深度研报：输入任意 A 股或两只对比...'
          : '输入任意 A 股、两只对比或自然语言选股...';
    boxEl?.classList.toggle('has-ghost', showingGhost);
  }
  const adoptBtn = $('adoptGhostBtn');
  if (adoptBtn) {
    adoptBtn.classList.toggle('hidden', !showingGhost);
    adoptBtn.textContent = window.innerWidth >= 1024 ? '采纳预测 · Tab' : '采纳预测';
  }

  renderComposerAssist();
}

function renderComposerAssist() {
  const qBar = $('quoteBar');
  if (state.quotedText) {
    qBar.classList.remove('hidden');
    $('quoteText').textContent = `❝ 引用：「${state.quotedText}」`;
  } else {
    qBar.classList.add('hidden');
    $('quoteText').textContent = '';
  }

  const strip = $('predictStrip');
  const rep = state.activeThread?.report;
  const running = isRunningStatus(state.activeThread?.status);

  // Once inline ghost next-prompt is active (or while running), hide top pill strip for maximum cleanliness!
  if (running || getGhostPrompt()) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }

  let predictions = [];
  if (rep?.alphaVerifications?.length) {
    predictions = rep.alphaVerifications.slice(0, 2).map(a => ({
      label: a.actionLabel || a.title,
      prompt: a.actionPrompt || `请进一步核验：${a.title}`,
      isFollowup: true
    }));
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
      if (item.isFollowup && state.activeThread?.report) sendFollowUp(item.prompt);
      else startResearch(item.prompt);
    };
  });
}

const HUMAN_TOOL_LABELS = {
  fuyao_search_ticker: '确认公司证券代码',
  fuyao_quote_snapshot: '核对最新行情与成交表现',
  fuyao_kline_daily: '测算近 1 年（250日）走势与均线结构',
  fuyao_valuation_snapshot: '查验市盈率、市净率与现金流估值',
  fuyao_financial_indicators: '拆解近 4 期财报盈利质量与扣非剪刀差',
  fuyao_notice_list: '梳理近期交易所正式公告',
  quant_valuation_model: '运行确定性三档情景估值模型',
  subagent_peer_and_industry: '横向对比同业估值与行业景气度',
  ifind_valuation_inputs: '补查总市值和近一年营收',
  ifind_core_financials: '核对总市值与最新营收/归母/扣非净利润',
  ifind_capital_flow: '核查近 5 日主力资金净流入与融资变化',
  ifind_institutional_research: '查阅上市公司最新机构调研纪要',
  ifind_screen_securities: '按条件筛选全市场 A 股候选标的',
  ifind_search_news: '检索近 30 天公司与行业权威新闻',
  ifind_search_trending_news: '检索近期行业热点与市场催化',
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
  const hasDraft = Boolean(($('goalInput')?.value || '').trim());
  // Native Steer UX: while running, empty input shows Stop; typing text immediately reveals Send (↑) to steer mid-run!
  const showSend = !stoppable || hasDraft;
  $('runBtn').disabled = false;
  $('runBtn').classList.toggle('hidden', !showSend);
  $('runBtn').title = stoppable ? '实时插话引导（Steer）' : '发送';
  $('stopBtn').disabled = !stoppable;
  $('stopBtn').classList.toggle('hidden', showSend);
}

function renderThreads() {
  const q = state.searchQuery.toLowerCase();
  const filtered = !q
    ? state.threads
    : state.threads.filter(t => `${t.title} ${t.goal} ${t.targetName || ''} ${t.targetThscode || ''}`.toLowerCase().includes(q));

  const renderList = list => !list.length
    ? `<div class="micro" style="padding:4px 0;">${q ? '没有匹配的历史研究' : '暂无历史研究'}</div>`
    : list.map(t => `
      <div class="item-box clickable ${state.activeThread?.id === t.id ? 'active' : ''}" data-tid="${escapeHtml(t.id)}">
        <div class="item-meta-row" style="margin-bottom:3px;align-items:flex-start;gap:8px;">
          <strong class="thread-title-clamp">${escapeHtml(t.title)}</strong>
          <span class="badge ${t.status === 'COMPLETED' ? 'badge-ok' : t.status === 'DEGRADED' || t.status === 'STOPPED' ? 'badge-err' : t.status === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run'}">${t.status === 'COMPLETED' ? '已完成' : t.status === 'AWAITING_APPROVAL' ? '待确认' : t.status === 'DEGRADED' ? '已降级' : t.status === 'STOPPED' ? '已停止' : '研究中'}</span>
        </div>
        <div class="micro">${t.mode === 'deep' ? '深研 · ' : ''}${Number(t.evidenceCount) || 0} 条数据出处</div>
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

function renderThesisWatch() {
  const mem = state.memory;
  if (!mem) return;
  const thresh = mem.proactivePreferences?.silenceThresholdPct ?? 2.0;
  $('silenceThreshBadge').textContent = `±${thresh}%`;
  if ($('memorySummaryLine')) {
    $('memorySummaryLine').textContent = '';
    $('memorySummaryLine').classList.add('hidden');
  }

  const q = state.searchQuery.toLowerCase();
  const quickBox = $('quickSearchAction');
  $('clearSearchBtn')?.classList.toggle('hidden', !q);
  if (q && quickBox) {
    quickBox.classList.remove('hidden');
    quickBox.innerHTML = `<div class="quick-research-row" id="goSearchResearch"><span>↳ 直接研究「<strong>${escapeHtml(state.searchQuery)}</strong>」</span><span class="micro">立即分析 →</span></div>`;
    $('goSearchResearch').onclick = () => startResearch(`全面分析 ${state.searchQuery} 的商业模式、当前市值已计价预期、多期财报异动与资金走势`);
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
    const priceNum = th.baseline?.price != null && Number.isFinite(Number(th.baseline.price)) ? Number(th.baseline.price).toFixed(2) : null;
    const chgNum = th.baseline?.pctChg != null && Number.isFinite(Number(th.baseline.pctChg)) ? Number(th.baseline.pctChg) : null;
    const peNum = th.baseline?.pe_ttm != null && Number.isFinite(Number(th.baseline.pe_ttm)) ? Number(th.baseline.pe_ttm).toFixed(1) : null;

    return `
      <div class="board-card ${hasDelta ? 'has-delta' : ''}" data-watch-code="${escapeHtml(th.thscode)}" data-watch-name="${escapeHtml(th.name)}">
        <div class="board-head">
          <div>
            <strong style="font-size:13.5px;">${escapeHtml(th.name)}</strong>
            <span class="micro" style="font-family:var(--mono);margin-left:4px;">${escapeHtml(th.thscode)}</span>
          </div>
          <div class="btn-row" style="gap:4px;">
            <span class="badge ${statusCls}">${statusLabel}</span>
            <button class="del-thesis-btn" data-del-thesis="${escapeHtml(th.id)}" title="移出跟踪" aria-label="移出跟踪">✕</button>
          </div>
        </div>
        <div class="board-metrics">
          <div><span>最新价</span>${priceNum ? `¥${escapeHtml(priceNum)}` : '待核验'}${chgNum != null ? ` <em class="${dirClass(chgNum)}" style="font-style:normal;">${chgNum >= 0 ? `+${chgNum.toFixed(2)}%` : `−${Math.abs(chgNum).toFixed(2)}%`}</em>` : ''}</div>
          <div><span>市盈率</span>${peNum ? `${escapeHtml(peNum)}x` : '—'}</div>
        </div>
        <ul class="board-points">
          ${(th.assumptions || []).slice(0, 2).map(a => `<li>${escapeHtml(a)}</li>`).join('')}
        </ul>
      </div>
    `;
  }).join('') || `<div class="micro">${q ? '看板中无匹配标的，可点上方直接研究' : '暂无跟踪标的（在简报右上角点「加入跟踪」即可加入）'}</div>`;

  // Delete button handler (stopPropagation so it doesn't open research)
  $('thesisList').querySelectorAll('[data-del-thesis]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      try {
        const res = await api(`/api/memory/theses/${encodeURIComponent(btn.dataset.delThesis)}`, { method: 'DELETE' });
        state.memory = res.memory;
        renderThesisWatch();
        showToast('已移出自选跟踪');
      } catch (err) {
        showToast(`移除失败：${err.message}`, 'err');
      }
    };
  });

  // Card click: open existing latest research thread first; only run new research if none exists!
  $('thesisList').querySelectorAll('[data-watch-code]').forEach(card => {
    card.onclick = () => {
      const code = card.dataset.watchCode;
      const name = card.dataset.watchName;
      const existing = state.threads.find(t => t.targetThscode === code || (t.title || '').includes(name));
      if (existing) {
        loadThread(existing.id);
        showToast(`已打开 ${name} 最近简报`);
      } else {
        startResearch(`全面分析 ${name}(${code}) 的商业模式、当前市值已计价预期、多期财报异动与资金走势`);
      }
    };
  });

  $('proactiveLogList').innerHTML = (state.proactiveLog || []).slice(0, 3).map(item => `
    <div class="item-box ${item.status === 'SILENT' ? 'silent-card' : 'delta-card'}">
      <div class="item-meta-row" style="margin-bottom:2px;">
        <strong style="font-size:11.5px;">${item.status === 'SILENT' ? `${escapeHtml(item.name || '')} · 无实质变化` : `${escapeHtml(item.name || '')} · 发现新变化`}</strong>
        <span class="micro">${escapeHtml((item.ts || '').slice(11, 16))}</span>
      </div>
      <div class="micro" style="color:var(--ink-2);line-height:1.45;">${escapeHtml(item.summary)}</div>
      ${(item.deltas || []).map(d => `<div class="micro" style="margin-top:4px;color:var(--warn-text);">• ${escapeHtml(d.text)}</div>`).join('')}
      <div class="btn-row" style="margin-top:6px;">
        <button class="btn btn-xs" data-fb-id="${escapeHtml(item.id)}" data-fb="helpful">有用</button>
        <button class="btn btn-xs" data-fb-id="${escapeHtml(item.id)}" data-fb="too_noisy">太频繁</button>
      </div>
    </div>
  `).join('');

  document.querySelectorAll('[data-fb-id]').forEach(btn => {
    btn.onclick = async () => {
      try {
        const res = await api('/api/proactive/feedback', {
          method: 'POST',
          body: { logId: btn.dataset.fbId, feedback: btn.dataset.fb }
        });
        state.proactiveLog = res.proactiveLog;
        if (state.memory) state.memory.proactivePreferences = res.proactivePreferences;
        renderThesisWatch();
        showToast(btn.dataset.fb === 'too_noisy' ? '已调高提醒阈值，减少打扰' : '已记录反馈');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  });
}

function renderTradeReview() {
  const box = $('tradeReviewBody');
  if (!box) return;
  const rev = state.latestTradeReview;
  if (!rev) {
    box.innerHTML = '<div class="micro" style="padding:4px 0;">粘贴你的成交明细，或点右上角「填入示例」体验真实 K 线行为复盘。</div>';
    return;
  }
  const m = rev.metrics || {};
  const ts = m.tSummary || {};
  const pnl = Number(ts.netPnlYuan ?? 0);
  const pnlCls = dirClass(pnl);

  const degradedHtml = rev.degraded
    ? `<div class="alert alert-danger"><strong>行情拉取异常（已降级）：</strong>${escapeHtml((rev.degradationReasons || ['历史行情缺失']).join('；'))}</div>`
    : '';

  box.innerHTML = `
    ${degradedHtml}
    <div class="review-kpi">
      <div class="review-kpi-box">
        <div class="micro">追涨 / 杀跌</div>
        <div class="review-kpi-val">${Number(m.chasingCount) || 0} / ${Number(m.panicSellCount) || 0} 次</div>
      </div>
      <div class="review-kpi-box">
        <div class="micro">做 T 胜率</div>
        <div class="review-kpi-val">${ts.winRatePct != null ? `${Number(ts.winRatePct)}%` : '—'}</div>
      </div>
      <div class="review-kpi-box">
        <div class="micro">做 T 净增厚</div>
        <div class="review-kpi-val ${pnlCls}">${pnl >= 0 ? `+¥${pnl}` : `−¥${Math.abs(pnl)}`}</div>
      </div>
    </div>

    ${ts.pairs?.length ? `
      <div class="micro" style="font-weight:600;color:var(--ink);margin:8px 0 4px;">做 T 效果核算（共 ${ts.pairCount} 笔：正T ${ts.positiveTCount || 0} / 反T ${ts.reverseTCount || 0}）</div>
      <div class="stack-list" style="margin-bottom:10px;">
        ${ts.pairs.map(p => `
          <div class="item-box">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${escapeHtml(p.name)} · ${escapeHtml(p.kind)}</strong>
              <span class="badge ${p.success ? 'badge-up' : 'badge-down'}">${p.success ? '正增厚' : '负损耗'}</span>
            </div>
            <div class="micro" style="margin-top:3px;color:var(--ink-2);">${escapeHtml(fmtNumText(p.summary))}</div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <div class="micro" style="font-weight:600;color:var(--ink);margin:8px 0 4px;">逐笔位置诊断（对照近 20 日真实区间）</div>
    <div style="margin-bottom:10px;">
      ${(m.tradeDiagnostics || []).map(d => {
        const displayPrice = Number.isFinite(Number(d.effectivePrice ?? d.price)) ? Number(d.effectivePrice ?? d.price) : '—';
        return `
          <div class="trade-row">
            <div>
              <strong>${escapeHtml(d.name)} ${d.side === 'BUY' ? '买' : '卖'} ¥${escapeHtml(displayPrice)}</strong>
              <span class="micro"> (${escapeHtml(d.date || '日期缺失')})</span>
              <div class="micro" style="color:var(--ink-2);">${escapeHtml(fmtNumText(d.verdict))}</div>
              ${d.priceWarning ? `<div class="micro" style="color:var(--warn-text);margin-top:2px;">⚠ ${escapeHtml(d.priceWarning)}</div>` : ''}
            </div>
            <span class="badge ${d.tag.includes('追涨') || d.tag.includes('杀跌') ? 'badge-warn' : d.tag.includes('低位') || d.tag.includes('高位') ? 'badge-ok' : 'badge-muted'}">${escapeHtml(d.tag)}</span>
          </div>
        `;
      }).join('')}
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
    <div class="micro" style="margin-top:8px;">${escapeHtml(rev.complianceNotice || '说明：仅用于历史交易习惯复盘，不构成具体买卖建议。')}</div>
  `;
}

function renderApproval() {
  const p = state.activeThread?.pendingApproval;
  const box = $('approvalBanner');
  if (!p) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="approval-title">需要你确认后再继续</div>
    <div style="font-size:13px;color:var(--ink);">下一步将<strong>${escapeHtml(humanToolLabel(p.toolName))}</strong>（涉及深度公告检索，预估查询成本 ¥${escapeHtml(p.estCostCny)}）</div>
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
  const det = $('cotBlock');
  const echo = $('userGoalEcho');
  const t = state.activeThread;
  if (echo) {
    if (t?.goal) {
      echo.classList.remove('hidden');
      echo.textContent = t.goal;
    } else {
      echo.classList.add('hidden');
      echo.textContent = '';
    }
  }
  if (!det) return;
  const narrative = t?.narrative || [];
  const plan = t?.plan || [];
  const running = isRunningStatus(t?.status);

  if (!t || (!running && !narrative.length && !plan.length)) {
    det.classList.add('hidden');
    return;
  }
  det.classList.remove('hidden');

  const displaySec = Math.max(1, Math.round((Date.now() - Date.parse(t.createdAt)) / 1000));
  $('cotPulse')?.classList.toggle('hidden', !running);
  if (running) {
    // Auto-expand live CoT while streaming
    if (state.cotExpandedThreadId !== t.id) {
      det.open = true;
    }
  } else {
    // Auto-collapse once complete so deliverables take center stage (unless user manually opened it)
    const collapseKey = `${t.id}:${t.status}`;
    if (state.cotAutoCollapsedFor !== collapseKey) {
      det.open = false;
      state.cotAutoCollapsedFor = collapseKey;
    }
  }

  const items = [];
  for (const item of narrative) {
    if (item.type === 'note') {
      items.push(`<div class="cot-line is-step"><span class="cot-line-left"><span>·</span><span>${escapeHtml(item.text)}</span></span></div>`);
    } else if (item.type === 'tool') {
      const isBad = item.status !== 'ok';
      const evIdEsc = escapeHtml(item.evidenceId || '');
      items.push(`<div class="cot-line ${isBad ? 'is-bad' : ''}">
        <span class="cot-line-left"><span>${isBad ? '⚠' : '✓'}</span><span>${escapeHtml(humanToolLabel(item.tool))}</span></span>
        ${evIdEsc ? `<button class="cot-cite" data-cite="${evIdEsc}">[${evIdEsc}]</button>` : ''}
      </div>`);
    }
  }
  if (!items.length && running) {
    items.push('<div class="cot-line"><span class="cot-line-left"><span>·</span><span>正在梳理研究主线并并发拉取行情、财报与新闻...</span></span></div>');
  }
  const evidence = t.evidence || [];
  const valid = evidence.filter(e => e.quality === 'OK').length;
  const path = t.researchPath || {};
  const last = path.last;
  const pe = t.report?.baseline?.pe_ttm;
  const compare = Number.isFinite(last?.pe) && Number.isFinite(pe)
    ? ` · 滚动市盈率 ${last.pe} → ${pe} 倍` : '';
  const line = (key, value) => value ? `<p><b>${key}</b>${escapeHtml(String(value))}</p>` : '';
  $('cotTitle').textContent = running ? `研究过程 · ${displaySec}s · 已取回 ${evidence.length} 条记录` :
    `研究过程 · ${valid} 条可用证据${valid < evidence.length ? ' · ' + (evidence.length-valid) + ' 条待核实' : ''}`;
  const logOpen = $('planSteps').dataset.thread === t.id && $('planSteps').querySelector('details')?.open;
  $('planSteps').dataset.thread = t.id;
  $('planSteps').innerHTML = `<div class="study-path">
    ${line('研究重点', path.intent || t.goal)}
    ${line('计划', narrative.find(n => n.text?.includes('动态规划核验'))?.text)}
    ${(path.changes || []).map(v => line('调整', v)).join('')}
    ${last ? line('上次观点', last.date + ' · ' + last.headline + compare) + line('上次关注', last.risk) : ''}
    ${line('本次发现', !running && t.report?.headline)}
    ${last && !running ? line('本次复核', t.report?.summary) : ''}
    ${line('下一步', nextStep(t))}
    <details ${logOpen ? 'open' : ''}><summary>核查记录 · ${evidence.length} 条</summary>${items.join('')}</details>
  </div>`;
  det.querySelectorAll('[data-cite]').forEach(b => { b.onclick = () => focusEvidence(b.dataset.cite); });
}

function renderKlineChart(chart) {
  const allShort = chart?.bars || [];
  const all1y = chart?.bars1y || allShort;
  const bars = state.chartRange === '1y'
    ? all1y
    : state.chartRange === '30d'
      ? allShort.slice(-30)
      : allShort;
  if (!bars.length) return '';

  // Responsive SVG viewBox + dynamic left padding for 4-digit high-price stocks (e.g. 1526.8)
  const isMobile = window.innerWidth < 640;
  const w = isMobile ? 420 : 660;
  const priceTop = 16, priceBot = 148, volTop = 164, volBot = 204;
  const axisFont = isMobile ? 11.5 : 10.5;

  const vals = bars.flatMap(b => [b.close, b.ma5, b.ma20].filter(v => v != null));
  const minV = Math.min(...vals) * 0.985, maxV = Math.max(...vals) * 1.015, span = maxV - minV || 1;
  const padL = maxV >= 1000 ? (isMobile ? 54 : 58) : (isMobile ? 44 : 50);
  const padR = isMobile ? 56 : 58;
  const maxVol = Math.max(...bars.map(b => Number(b.volume || 0)), 1);
  const xAt = i => padL + (i / Math.max(1, bars.length - 1)) * (w - padL - padR);
  const yAt = v => priceTop + ((maxV - v) / span) * (priceBot - priceTop);

  const pts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.close).toFixed(1)}`).join(' ');
  const ma5Pts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.ma5 ?? b.close).toFixed(1)}`).join(' ');
  const ma20Pts = bars
    .map((b, i) => (b.ma20 != null ? `${xAt(i).toFixed(1)},${yAt(b.ma20).toFixed(1)}` : null))
    .filter(Boolean)
    .join(' ');
  const areaPts = `${xAt(0).toFixed(1)},${priceBot} ${pts} ${xAt(bars.length - 1).toFixed(1)},${priceBot}`;

  const ticks = [0, 0.5, 1].map(t => {
    const val = minV + span * (1 - t);
    const y = priceTop + t * (priceBot - priceTop);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#EBE4DE"/>
            <text x="${padL - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="${axisFont}" fill="#7A7F8A">${val.toFixed(1)}</text>`;
  }).join('');

  const barW = Math.max(2, Math.min(10, ((w - padL - padR) / Math.max(bars.length, 1)) * 0.56));
  const volBars = bars.map((b, i) => {
    const vh = (Number(b.volume || 0) / maxVol) * (volBot - volTop);
    const isUp = Number(b.close) >= Number(b.open ?? b.close);
    return `<rect x="${(xAt(i) - barW / 2).toFixed(1)}" y="${(volBot - vh).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, vh).toFixed(1)}" fill="${isUp ? '#E53E30' : '#10B981'}" opacity="0.62"/>`;
  }).join('');

  const step = Math.max(1, Math.floor(bars.length / (isMobile ? 3 : 4)));
  const xLabels = bars.map((b, i) => (i % step === 0 || i === bars.length - 1)
    ? `<text x="${xAt(i).toFixed(1)}" y="222" text-anchor="middle" font-size="${axisFont}" fill="#7A7F8A">${escapeHtml(state.chartRange === '1y' ? (b.fullDate || b.date).slice(2) : b.date)}</text>` : ''
  ).join('');

  const last = bars[bars.length - 1];
  const lx = xAt(bars.length - 1), ly = yAt(last.close);
  const evIdEsc = escapeHtml(chart.evidenceId || '');

  return `
    <div class="chart-wrap">
      <div class="chart-head">
        <div class="chart-title">${escapeHtml(chart.title)}</div>
        <div class="chart-tf-bar">
          <button class="tf-btn ${state.chartRange === '30d' ? 'active' : ''}" data-tf="30d">30日</button>
          <button class="tf-btn ${state.chartRange === '60d' ? 'active' : ''}" data-tf="60d">60日</button>
          <button class="tf-btn ${state.chartRange === '1y' ? 'active' : ''}" data-tf="1y">近1年</button>
          ${evIdEsc ? `<button class="cite" data-cite="${evIdEsc}">[${evIdEsc}]</button>` : ''}
        </div>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><i class="legend-line" style="background:#E83815;"></i>前复权收盘</span>
        <span class="legend-item"><i class="legend-line" style="border-top:1.5px dashed #F59E0B;height:0;"></i>MA5</span>
        <span class="legend-item"><i class="legend-line" style="background:#475569;"></i>MA20</span>
        <span class="legend-item"><i class="legend-line" style="background:#E53E30;height:6px;width:5px;"></i><i class="legend-line" style="background:#10B981;height:6px;width:5px;"></i>红涨绿跌量能</span>
      </div>
      <svg viewBox="0 0 ${w} 230" class="chart-svg">
        <defs><linearGradient id="quietArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#E83815" stop-opacity="0.13"/><stop offset="100%" stop-color="#E83815" stop-opacity="0"/></linearGradient></defs>
        ${ticks}
        <polygon points="${areaPts}" fill="url(#quietArea)"/>
        ${ma20Pts ? `<polyline points="${ma20Pts}" fill="none" stroke="#475569" stroke-width="1.3" opacity="0.82"/>` : ''}
        <polyline points="${ma5Pts}" fill="none" stroke="#F59E0B" stroke-width="1.2" stroke-dasharray="4,3"/>
        <polyline points="${pts}" fill="none" stroke="#E83815" stroke-width="2"/>
        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="3.4" fill="#E83815"/>
        <rect x="${(lx + 4).toFixed(1)}" y="${(ly - 10).toFixed(1)}" width="48" height="20" rx="4" fill="#E83815"/>
        <text x="${(lx + 28).toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" font-size="${axisFont}" font-weight="600" fill="#FFFFFF">${last.close.toFixed(1)}</text>
        <line x1="${padL}" y1="${volBot}" x2="${w - padR}" y2="${volBot}" stroke="#EBE4DE"/>
        ${volBars}
        ${xLabels}
      </svg>
      <div class="chart-footnote">
        <div>来源：${escapeHtml(chart.source)}（${evIdEsc}）｜ 时点：${escapeHtml(chart.asOf)}</div>
      </div>
    </div>
  `;
}

function renderScenarioCardsHtml(scenarios) {
  return scenarios.map(sc => {
    const upCls = sc.upsidePct > 0 ? 'is-up' : sc.upsidePct < 0 ? 'is-down' : '';
    return `
      <div class="scenario-box ${sc.isBase ? 'is-base' : ''}">
        <div class="scenario-name">
          <span>${escapeHtml(sc.name)}</span>
          <span class="${upCls}" style="font-family:var(--mono);" title="情景假设偏离度（非目标涨幅）">${sc.upsidePct != null ? `${sc.upsidePct >= 0 ? '+' : '−'}${Math.abs(sc.upsidePct)}%` : '—'}</span>
        </div>
        <div class="scenario-pe">${sc.impliedPe3y != null ? `${sc.impliedPe3y}x` : '—'} <span class="micro" style="font-weight:400;">远期PE</span></div>
        <div class="scenario-sub">
          增速 ${sc.growth3YPct}% · 净利率 ${sc.netMarginPct}%<br/>
          3年净利 ¥${sc.profit3yYi}亿
        </div>
      </div>
    `;
  }).join('');
}

function renderSensitivityGridBodyHtml(matrix) {
  if (!matrix?.rows?.length) return '';
  return matrix.rows.map((row, rIdx) => `
    <tr>
      <td class="sheet-input-cell">
        <input class="sheet-num-input" data-sheet-margin="${rIdx}" type="number" step="0.5" min="1" max="80" value="${row.netMarginPct}" aria-label="净利率假设 ${rIdx + 1}" /><span>%</span>
      </td>
      ${row.cells.map(c => {
        const pctStr = c.upsidePct == null ? '—' : `${c.upsidePct >= 0 ? '+' : '−'}${Math.abs(c.upsidePct)}%`;
        const cls = c.upsidePct == null ? '' : (c.upsidePct >= 0 ? 'is-up' : 'is-down');
        return `<td class="sheet-calc-cell" title="公式：3年后预计营收(${matrix.rev3yYi}亿) × ${c.netMarginPct}% × ${c.exitPe}x">
          <div class="sheet-mcap">¥${c.estMcap3yYi}亿</div>
          <div class="sheet-pct ${cls}">${pctStr}</div>
        </td>`;
      }).join('')}
      <td class="sheet-meta-cell">
        <div>¥${row.profit3yYi}亿</div>
        <div class="micro">${row.impliedPe3y != null ? `${row.impliedPe3y}x` : '—'}</div>
      </td>
    </tr>
  `).join('');
}

function renderValuationSandboxHtml(rep, threadId) {
  const models = getActiveValuationModels(rep);
  if (!models.length) return '';
  const activeKey = state.sandboxOverrides[`${threadId}__active`] || (models[0].targetThscode || models[0].targetName || '0');
  const vm = models.find(m => (m.targetThscode || m.targetName) === activeKey) || models[0];
  const vmKey = vm.targetThscode || vm.targetName || '0';
  const ovKey = `${threadId}::${vmKey}`;
  const ov = state.sandboxOverrides[ovKey] || state.sandboxOverrides[threadId] || {};

  const gVal = ov.growth3YPct ?? vm.inputs.growth3YPct;
  const mVal = ov.targetNetMarginPct ?? vm.inputs.targetNetMarginPct;
  const peVal = ov.targetPe ?? vm.inputs.targetPe;
  const mStep = mVal >= 20 ? 3 : 2;
  const peStep = Math.max(3, Math.round(peVal * 0.2));
  const margins = ov.margins || [Math.max(1, Math.round((mVal - mStep) * 10) / 10), mVal, Math.min(65, Math.round((mVal + mStep) * 10) / 10)];
  const exitPes = ov.exitPes || [Math.max(5, Math.round((peVal - peStep) * 10) / 10), peVal, Math.round((peVal + peStep) * 10) / 10];

  const gMin = Math.min(-15, Math.floor(vm.inputs.growth3YPct - 15));
  const gMax = Math.max(60, Math.ceil(vm.inputs.growth3YPct + 25));
  const mMin = 1;
  const mMax = Math.max(55, Math.ceil(vm.inputs.targetNetMarginPct + 15));
  const peMin = 6;
  const peMax = Math.max(65, Math.ceil(vm.inputs.targetPe + 20));

  const live = calcLocalValuation(vm.inputs, gVal, mVal, peVal);
  const matrix = calcSensitivityMatrixLocal(vm.inputs, gVal, margins, exitPes);
  const labelName = vm.targetName || rep.targetName || '当前标的';

  const tabsHtml = models.length > 1
    ? `<div class="sheet-tabs" role="tablist">
        ${models.map(m => {
          const k = m.targetThscode || m.targetName || '0';
          const active = k === vmKey;
          return `<button type="button" class="sheet-tab ${active ? 'active' : ''}" data-vm-tab="${escapeHtml(k)}">${escapeHtml(m.targetName || k)} <span class="micro">¥${m.inputs.marketCapYi}亿</span></button>`;
        }).join('')}
      </div>`
    : '';

  return `
    <div id="valSandbox" data-vm-key="${escapeHtml(vmKey)}">
      ${tabsHtml}
      <div class="item-meta-row" style="margin-bottom:6px;">
        <div class="item-meta-left">
          <strong style="font-size:12.5px;">${escapeHtml(labelName)} · ${escapeHtml(vm.modelModeLabel || '可编辑估值工作表')}</strong>
          <span class="kind-tag kind-infer">蓝字可改 · 实时联动</span>
        </div>
        <div class="btn-row">
          <button id="exportExcelBtn" class="btn btn-xs" title="下载带真实 Excel 公式链接的 .xls 工作簿">导出活公式 Excel</button>
          <button id="resetSandboxBtn" class="btn btn-xs">重置</button>
          <button id="askSandboxBtn" class="btn btn-xs btn-primary">按此假设追问</button>
        </div>
      </div>
      <div class="micro" style="color:var(--ink-2);margin-bottom:8px;">
        基准（${escapeHtml(labelName)}${vm.targetThscode ? ` ${escapeHtml(vm.targetThscode)}` : ''}）：真实总市值 <strong>¥${vm.inputs.marketCapYi} 亿</strong> · TTM营收约 ¥${vm.inputs.baseRevTtmYi} 亿${vm.inputs.baseProfitTtmYi != null ? ` · TTM净利约 ¥${fmtNumText(vm.inputs.baseProfitTtmYi)} 亿` : ''}
      </div>
      ${vm.isCyclicalWarning ? `<div class="micro" style="color:var(--warn-text);background:var(--warn-bg);border:1px solid #EAE0C8;padding:6px 9px;border-radius:8px;margin-bottom:8px;">周期股提示：当前市净率 PB 约 ${vm.inputs.pbMrq ?? '—'}x，景气高点不宜直接线性外推 PE，建议结合商品周期与 PB 分位交叉判断。</div>` : ''}

      <div id="sbScenarios" class="scenario-grid">
        ${renderScenarioCardsHtml(live.scenarios)}
      </div>

      <div class="sandbox-sliders">
        <div class="slider-field">
          <div class="slider-label"><span>3年营收年化增速</span><strong id="sbGrowthVal">${gVal}%</strong></div>
          <input id="sbGrowth" type="range" min="${gMin}" max="${gMax}" step="1" value="${gVal}" />
        </div>
        <div class="slider-field">
          <div class="slider-label"><span>3年后稳态净利率</span><strong id="sbMarginVal">${mVal}%</strong></div>
          <input id="sbMargin" type="range" min="${mMin}" max="${mMax}" step="1" value="${mVal}" />
        </div>
        <div class="slider-field">
          <div class="slider-label"><span>参考稳态市盈率</span><strong id="sbPeVal">${peVal}x</strong></div>
          <input id="sbPe" type="range" min="${peMin}" max="${peMax}" step="1" value="${peVal}" />
        </div>
      </div>

      <div class="live-sheet-wrap">
        <div class="live-sheet-head">
          <span><strong>敏感性联动工作表（3年后预计市值 / 情景偏离度）</strong></span>
          <span class="micro">3年后预计营收 <strong id="sbRev3yVal">¥${matrix.rev3yYi}亿</strong> · 点击蓝色数字可直接改</span>
        </div>
        <div class="table-scroll">
          <table class="fin-table sheet-table">
            <thead>
              <tr>
                <th>净利率 \ 退出PE</th>
                ${exitPes.map((pe, cIdx) => `<th class="sheet-input-th"><input class="sheet-num-input" data-sheet-pe="${cIdx}" type="number" step="1" min="3" max="150" value="${pe}" aria-label="退出PE假设 ${cIdx + 1}" /><span>x</span></th>`).join('')}
                <th>3年净利 / 远期PE</th>
              </tr>
            </thead>
            <tbody id="sbMatrixBody">
              ${renderSensitivityGridBodyHtml(matrix)}
            </tbody>
          </table>
        </div>
      </div>

      <div id="sbPriceInLine" class="micro" style="color:var(--ink);background:var(--fill);padding:7px 10px;border-radius:8px;line-height:1.5;margin-top:8px;">
        <strong>反推当前市值预期：</strong>${escapeHtml(live.priceInLine)}
      </div>
      <div class="micro" style="margin-top:6px;">${escapeHtml(vm.formulaNote || '说明：纯敏感性情景测算，百分比为情景假设偏离度，不构成目标涨幅或收益承诺。')}</div>
    </div>
  `;
}

function renderFinancialTrendHtml(ft) {
  if (!ft?.rows?.length) return '';
  return `
    <div class="table-wrap">
      <div class="table-head">
        <strong style="font-size:12.5px;">多期财报质量体检（拆穿账面水分）</strong>
        <span class="micro">最新 ${escapeHtml(ft.latestReport)}</span>
      </div>
      <div class="table-scroll">
        <table class="fin-table">
          <thead>
            <tr>
              <th>报告期</th><th>营收同比</th><th>净利同比</th><th>毛利率</th><th>ROE</th><th>扣非ROE</th><th>净利含金量</th><th>负债率</th>
            </tr>
          </thead>
          <tbody>
            ${ft.rows.map(r => `
              <tr>
                <td>${escapeHtml(r.report)}</td>
                <td class="${dirClass(r.revYoy)}">${r.revYoy != null ? `${r.revYoy >= 0 ? '+' : '−'}${Math.abs(r.revYoy)}%` : '—'}</td>
                <td class="${dirClass(r.profitYoy)}">${r.profitYoy != null ? `${r.profitYoy >= 0 ? '+' : '−'}${Math.abs(r.profitYoy)}%` : '—'}</td>
                <td>${r.grossMargin != null ? `${r.grossMargin}%` : '—'}</td>
                <td>${r.roe != null ? `${fmtNumText(r.roe)}%` : '—'}</td>
                <td>${r.deductRoe != null ? `${fmtNumText(r.deductRoe)}%` : '—'}</td>
                <td>${r.cashContent != null ? `${fmtNumText(r.cashContent)}%` : '—'}</td>
                <td>${r.debtRatio != null ? `${r.debtRatio}%` : '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      <div class="table-foot">注：左滑查看全部列（首列已冻结）。重点看「ROE vs 扣非ROE」剪刀差与「净利含金量（钱真到没到手）」。</div>
    </div>
  `;
}

function renderArtifact() {
  const t = state.activeThread;
  const rep = t?.report;
  const box = $('artifactBody');
  $('pinThesisBtn').disabled = !rep?.targetThscode;
  $('exportMdBtn').disabled = !rep;

  const isTracked = Boolean(rep?.targetThscode && state.memory?.theses?.some(x => x.thscode === rep.targetThscode));
  $('pinThesisBtn').textContent = isTracked ? '已跟踪 ✓' : '加入跟踪';

  const topActions = $('memoTopActions');
  if (topActions) {
    topActions.classList.toggle('hidden', !rep);
  }

  const badgeArea = $('memoMetaBadges');
  if (badgeArea) {
    if (rep) {
      const modeLabel = rep.mode === 'deep' ? '深度简报' : '概念简报';
      const warnTag = rep.degraded ? '<span class="badge badge-warn">部分数据受限</span>' : '';
      badgeArea.innerHTML = `<span class="badge ${rep.mode === 'deep' ? 'badge-run' : 'badge-muted'}">${modeLabel}</span>${warnTag}`;
    } else {
      badgeArea.innerHTML = '';
    }
  }

  if (!rep) {
    $('mobileOpenInspectorWrap')?.classList.add('hidden');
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
      box.innerHTML = '<div class="empty-box" style="padding:10px 0 4px;">正在生成买方简报...</div>';
      return;
    }
    const welcomeScenarios = [
      {
        tag: '看主线故事',
        title: '这只票现在在炒什么概念？',
        desc: '寒武纪的国产算力故事讲到哪一步了，股价是不是提前涨完了？',
        prompt: '寒武纪现在在炒什么国产算力故事？股价有没有把未来预期提前涨完？',
        icon: '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="m16.2 16.2 2.9 2.9"/><path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/></svg>'
      },
      {
        tag: '热门二选一',
        title: '两只热门股到底选哪个？',
        desc: '茅台和五粮液现在谁更划算？各自买的是确定性还是反弹？',
        prompt: '对比贵州茅台和五粮液，现在谁更划算？各自的赚钱成色和主力资金态度有什么区别？',
        icon: '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>'
      },
      {
        tag: '一键排雷',
        title: '利润有没有水分、该防啥坑？',
        desc: '看看昭衍新药赚的钱是真主业还是涨价浮盈，普通人最该防什么？',
        prompt: '帮我看看昭衍新药(603127.SH)赚的钱是不是真靠主业，现在有没有估值透支或业绩水分的坑？',
        icon: '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
      },
      {
        tag: '灵感选股',
        title: '找大资金正在买的绩优股',
        desc: '用大白话按条件挑一批赚钱稳、最近资金在流入的医药股',
        prompt: '帮我找出ROE大于15%且今日主力资金净流入的医药股',
        icon: '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>'
      }
    ];
    box.innerHTML = `
      <div class="welcome-hero">
        <h2 class="welcome-title">输入股票或概念，15 秒看懂它在涨什么</h2>
        <div class="welcome-sub">不说晦涩术语，直接给你核心概念主线、价格贵不贵、大资金风向和最该防的坑。</div>
        <div class="welcome-grid">
          ${welcomeScenarios.map((sc, i) => `
            <button type="button" class="welcome-card" data-welcome-idx="${i}">
              <div class="welcome-card-title">
                <span class="welcome-card-ico">${sc.icon}</span>
                <span>${escapeHtml(sc.title)}</span>
              </div>
              <div class="welcome-card-desc">${escapeHtml(sc.desc)}</div>
            </button>
          `).join('')}
        </div>
      </div>
    `;
    box.querySelectorAll('[data-welcome-idx]').forEach(btn => {
      btn.onclick = () => {
        const sc = welcomeScenarios[Number(btn.dataset.welcomeIdx)];
        if (sc) startResearch(sc.prompt);
      };
    });
    return;
  }
  $('mobileOpenInspectorWrap')?.classList.remove('hidden');

  const kindTagHtml = kind => {
    const cls = kind === 'FACT' ? 'kind-fact' : kind === 'INFERENCE' ? 'kind-infer' : 'kind-uncertain';
    const lbl = kind === 'FACT' ? '事实' : kind === 'INFERENCE' ? '推断' : '不确定';
    return `<span class="kind-tag ${cls}">${lbl}</span>`;
  };
  const citesHtml = ids => (ids || []).map(id => {
    const safe = escapeHtml(id);
    return `<button class="cite" data-cite="${safe}">[${safe}]</button>`;
  }).join('');

  const compHtml = rep.complianceNotice ? `<div class="alert alert-compliance"><strong>边界提示：</strong>${escapeHtml(rep.complianceNotice)}</div>` : '';
  const degHtml = rep.degraded ? `<div class="alert alert-danger"><strong>数据异常提示：</strong><ul style="margin:4px 0 0 18px;padding:0;">${rep.degradationReasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul></div>` : '';

  // Q&A Follow-up History Timeline (supports Markdown tables + quick jump to live editable Excel sheet)
  const qaList = rep.qaHistory?.length
    ? rep.qaHistory
    : (rep.followupAnswer ? [{ question: '最新追问', answer: rep.followupAnswer, degraded: false }] : []);
  const hasModels = getActiveValuationModels(rep).length > 0;
  const followupHtml = qaList.length
    ? `<div class="qa-timeline">
        ${qaList.slice(0, 3).map((qa, idx) => `
          <div class="followup-box ${qa.degraded ? 'degraded' : ''}">
            <div class="followup-title">
              <span>${idx === 0 ? '最新追问直答' : '历史追问'} · ${escapeHtml((qa.question || '').slice(0, 42))}</span>
              ${idx === 0 && hasModels && /(敏感性|九宫格|表格|excel|测算|市盈率|净利率|估值)/i.test(qa.question || '')
                ? `<button type="button" id="jumpSandboxBtn" class="btn btn-xs">打开可改表格 / 导出 Excel ↓</button>`
                : ''}
            </div>
            <div class="item-body-text" style="color:var(--ink);">${renderRichInlineAnswer(qa.answer)}</div>
          </div>
        `).join('')}
      </div>`
    : '';

  const regimeHtml = rep.primaryRegime?.type
    ? `<div class="regime-inline">
        <span class="regime-badge">${escapeHtml(rep.primaryRegime.type)}</span>
        <span>${escapeHtml(rep.primaryRegime.reason || '')}</span>
      </div>`
    : '';

  const priceInHtml = rep.priceInHeadline
    ? `<div class="pricein-card">
        <div class="pricein-head">
          <span class="pricein-title">当前股价已经提前算了多少预期？</span>
          ${rep.archetype?.valuationMethod ? `<span class="micro">${escapeHtml(rep.archetype.valuationMethod)}</span>` : ''}
        </div>
        <div class="item-body-text" style="color:var(--ink);">${escapeHtml(fmtNumText(rep.priceInHeadline))}</div>
      </div>`
    : '';

  const kpiHtml = rep.kpis?.length
    ? `<div class="kpi-grid">${rep.kpis.slice(0, 6).map(k => {
        const valStr = fmtNumText(k.value);
        const isDirectional = /[+−-]/.test(valStr) && /%|涨|跌|净流入|PCF|同比|偏离/i.test(`${k.label} ${valStr}`);
        const cls = isDirectional ? dirClass(valStr) : '';
        const safeEv = escapeHtml(k.evidenceId || '');
        return `<div class="kpi-card" data-cite="${safeEv}">
          <div class="kpi-label"><span>${escapeHtml(k.label)}</span>${safeEv ? `<span class="cite">${safeEv}</span>` : ''}</div>
          <div class="kpi-val ${cls}">${escapeHtml(valStr)}</div>
          <div class="kpi-sub">${escapeHtml(fmtNumText(k.sub || ''))}</div>
        </div>`;
      }).join('')}</div>`
    : '';

  const drivers = rep.drivers?.length ? rep.drivers : (rep.bullPoints || []).map(p => ({ title: '核心支撑', kind: 'FACT', text: p.text, evidenceIds: p.evidenceIds }));
  const risks = rep.risks?.length ? rep.risks : (rep.bearPoints || []).map(p => ({ title: '风险制约', kind: 'UNCERTAINTY', text: p.text, evidenceIds: p.evidenceIds }));
  const renderBlufCard = item => `
    <li class="bluf-item">
      <div class="item-meta-row" style="margin-bottom:3px;">
        <div class="item-meta-left">
          <strong style="font-size:13.5px;color:var(--ink);">${escapeHtml(item.title || '要点')}</strong>
        </div>
        <div class="item-meta-right">${citesHtml(item.evidenceIds)}</div>
      </div>
      <div class="item-body-text">${escapeHtml(item.text)}</div>
    </li>
  `;
  const blufHtml = (drivers.length || risks.length)
    ? `<div class="bluf-grid">
        <div class="bluf-box bluf-bull">
          <h4><span class="dot-bull"></span>看多理由</h4>
          <ul class="bluf-list">${drivers.slice(0, 3).map(renderBlufCard).join('') || '<li class="micro">暂无</li>'}</ul>
        </div>
        <div class="bluf-box bluf-bear">
          <h4><span class="dot-bear"></span>避坑提醒</h4>
          <ul class="bluf-list">${risks.slice(0, 3).map(renderBlufCard).join('') || '<li class="micro">暂无</li>'}</ul>
        </div>
      </div>`
    : '';

  const hiddenHtml = rep.hiddenFindings?.length
    ? `<div class="section-label">容易被忽略的深度发现</div>
       <div class="finding-list">
         ${rep.hiddenFindings.slice(0, 3).map(f => `
           <div class="finding-item">
             <div class="item-meta-row">
               <div class="item-meta-left">
                 <strong>${escapeHtml(f.title || '隐藏信号')}</strong>
                 ${kindTagHtml(f.kind || 'FACT')}
               </div>
               <div class="item-meta-right">${citesHtml(f.evidenceIds)}</div>
             </div>
             <div class="item-body-text">${escapeHtml(f.text || '')}</div>
           </div>
         `).join('')}
       </div>`
    : '';

  // L1 Technical & Capital Flow Card (unified with K-line)
  const tech = rep.technicals;
  const cf = rep.capitalFlow;
  const techStripHtml = tech
    ? `<div class="tech-strip">
        <span class="tech-pill">趋势分 ${tech.trend_score ?? '—'}/100</span>
        <span class="tech-pill">${escapeHtml(tech.ma_alignment)}</span>
        <span class="tech-pill ${dirClass(tech.pct_vs_ma20)}">MA20偏离 ${tech.pct_vs_ma20 >= 0 ? `+${tech.pct_vs_ma20}%` : `−${Math.abs(tech.pct_vs_ma20)}%`}</span>
        <span class="tech-pill">量比 ${tech.vol_ratio_5_vs_20}</span>
        <span class="tech-pill">RSI ${tech.rsi14}</span>
        ${cf?.net5dYi != null ? `<span class="tech-pill ${dirClass(cf.net5dYi)}">5日主力 ${cf.net5dYi >= 0 ? `+${cf.net5dYi}` : `−${Math.abs(cf.net5dYi)}`}亿</span>` : ''}
        ${cf?.latestTurnoverPct != null ? `<span class="tech-pill">换手 ${cf.latestTurnoverPct}%</span>` : ''}
      </div>
      ${tech.low_52w != null && tech.high_52w != null ? `
        <div class="range-bar-wrap">
          <div class="range-bar-top">近 1 年区间位置：${tech.range_pos_52w_pct}%（距52周高点 ${fmtNumText(tech.drawdown_from_52w_high_pct)}%）</div>
          <div class="range-bar-track">
            <div class="range-bar-fill" style="width:${Math.min(100, Math.max(0, tech.range_pos_52w_pct))}%"></div>
            <div class="range-bar-dot" style="left:${Math.min(100, Math.max(0, tech.range_pos_52w_pct))}%"></div>
          </div>
          <div class="range-bar-ends"><span>近1年低 ¥${tech.low_52w}</span><span>近1年高 ¥${tech.high_52w}</span></div>
        </div>
      ` : ''}`
    : '';

  // Fold technical K-line + capital flow into a clean L2 drawer (auto-open ONLY if user explicitly asked about technicals/capital flow)
  const asksTechExplicit = /(走势|技术|均线|主力|资金|抄底|K线|量价|波段)/.test(t.goal || '');
  const techPreviewParts = [];
  if (rep.technicalView?.trendStatus || tech?.trend_grade) techPreviewParts.push(rep.technicalView?.trendStatus || tech.trend_grade);
  if (cf?.net5dYi != null) techPreviewParts.push(`5日主力 ${cf.net5dYi >= 0 ? `+${cf.net5dYi}` : `−${Math.abs(cf.net5dYi)}`}亿`);
  const l2TechDrawer = (rep.technicalView || rep.chart)
    ? `<details class="l2-drawer" ${asksTechExplicit ? 'open' : ''}>
        <summary>
          <span>走势图与主力资金</span>
          <span class="l2-summary-right"><span class="l2-preview">${escapeHtml(techPreviewParts.join(' · ') || '展开看图')}</span></span>
        </summary>
        <div class="l2-body">
          ${rep.chart ? renderKlineChart(rep.chart) : ''}
          ${rep.technicalView ? `<div class="analysis-card" style="margin-bottom:4px;">
            <div class="item-meta-row" style="margin-bottom:2px;">
              <div class="item-meta-left"><strong>资金与趋势解读</strong> <span class="badge badge-muted">${escapeHtml(rep.technicalView.trendStatus || tech?.trend_grade || '观察')}</span></div>
              <div class="item-meta-right">${citesHtml(rep.technicalView.evidenceIds)}</div>
            </div>
            <div class="analysis-row"><strong>大资金态度：</strong>${escapeHtml(fmtNumText(rep.technicalView.capitalFlow || cf?.flowVerdict || ''))}</div>
            <div class="analysis-row"><strong>走强条件：</strong>${escapeHtml(rep.technicalView.keepStrongCondition || '')}</div>
            <div class="analysis-row"><strong>转弱警惕：</strong>${escapeHtml(rep.technicalView.turnWeakCondition || '')}</div>
            ${techStripHtml}
          </div>` : (techStripHtml ? `<div>${techStripHtml}</div>` : '')}
        </div>
      </details>`
    : '';

  // L2 Drawer A: Interactive Valuation Sandbox + Live Editable Sensitivity Excel Sheet
  const vmModels = getActiveValuationModels(rep);
  const baseSc = vmModels[0]?.scenarios?.[1];
  const l2ValPreview = baseSc
    ? `${vmModels.length > 1 ? `${vmModels.length}只标的 · ` : ''}中性 ${baseSc.upsidePct >= 0 ? `+${baseSc.upsidePct}%` : `−${Math.abs(baseSc.upsidePct)}%`} · 可改表格`
    : '查看推演';
  const asksValExplicit = rep.autoExpandSandbox === true;
  const note = rep.valuationPlan?.reason || (!hasModels && !rep.valuationPlan ? '这份报告没有可核实的测算基准，仅展示文字推演。' : '');
  const l2ValuationDrawer = (hasModels || rep.forwardScenario || note)
    ? `<details id="valDrawer" class="l2-drawer" ${asksValExplicit ? 'open' : ''}>
        <summary>
          <span>${valuationTitle(rep)}</span>
          <span class="l2-summary-right"><span class="l2-preview">${escapeHtml(l2ValPreview)}</span></span>
        </summary>
        <div class="l2-body">
          ${note ? `<p class="micro">${escapeHtml(note)}</p>` : ''}
          ${renderValuationSandboxHtml(rep, t.id)}
          ${rep.forwardScenario ? `<div class="analysis-card" style="margin-top:12px;">
            <div class="item-meta-row" style="margin-bottom:2px;">
              <div class="item-meta-left"><strong>关键假设与观察信号</strong> ${kindTagHtml('INFERENCE')}</div>
              <div class="item-meta-right">${citesHtml(rep.forwardScenario.evidenceIds)}</div>
            </div>
            <div class="analysis-row"><strong>核心胜负手：</strong>${escapeHtml(rep.forwardScenario.coreFactor || '')}</div>
            <div class="analysis-row"><strong>情景推演：</strong>${escapeHtml(fmtNumText(rep.forwardScenario.quantEstimate || ''))}</div>
            ${rep.forwardScenario.keyMilestones ? `<div class="analysis-row"><strong>盯盘信号：</strong>${escapeHtml(rep.forwardScenario.keyMilestones)}</div>` : ''}
          </div>` : ''}
        </div>
      </details>`
    : '';

  // L2 Drawer B: Multi-Period Financials + Peer Comparison
  const peerHtml = rep.peerTable?.rows?.length
    ? `<div class="table-wrap">
        <div class="table-head">
          <strong style="font-size:12.5px;">${escapeHtml(rep.peerTable.title || '同业估值对比')}</strong>
          <div class="btn-row">${citesHtml(rep.peerTable.evidenceIds)}<button id="copyPeerTableBtn" class="btn btn-xs">复制</button></div>
        </div>
        <div class="table-scroll">
          <table class="fin-table">
            <thead><tr>${(rep.peerTable.columns || []).map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
            <tbody>${rep.peerTable.rows.map(row => {
              const rowCode = (row.join(' ').match(/\b(\d{6}\.(?:SH|SZ|BJ))\b/i) || [])[1] || '';
              return `<tr>${row.map((cell, ci) => {
                const txt = escapeHtml(fmtNumText(cell));
                if (ci === 0 && rowCode && rowCode.toUpperCase() !== (rep.targetThscode || '').toUpperCase()) {
                  return `<td><button class="text-link-btn" style="padding:0;font-weight:600;color:var(--accent);text-align:left;" data-jump-stock="${escapeHtml(rowCode)}">${txt}</button></td>`;
                }
                return `<td class="${ci === 2 ? dirClass(cell) : ''}">${txt}</td>`;
              }).join('')}</tr>`;
            }).join('')}</tbody>
          </table>
        </div>
        <div class="table-foot">统计口径：${escapeHtml(rep.peerTable.caliber || '同口径实时快照')}</div>
      </div>`
    : '';
  const finTrendHtml = renderFinancialTrendHtml(rep.financialTrend);
  const finPreviewParts = [];
  if (rep.financialTrend?.rows?.length) finPreviewParts.push(`${rep.financialTrend.rows.length}期财报`);
  if (rep.peerTable?.rows?.length) finPreviewParts.push(`${rep.peerTable.rows.length}家同业对比`);

  // L2 Drawer C: Core Gaps + Logic Chain + Event Timeline
  const alphaHtml = rep.alphaVerifications?.length
    ? `<div class="section-label" style="margin-top:0;">核心分歧点</div>
       <div class="gap-list">
         ${rep.alphaVerifications.slice(0, 3).map(a => `
           <div class="gap-item">
             <div class="alpha-title">${escapeHtml(a.title)}</div>
             <div class="alpha-gap" style="margin-top:3px;">${escapeHtml(a.consensusVsGap)}</div>
           </div>
         `).join('')}
       </div>`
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
  const timelineHtml = rep.eventTimeline?.length
    ? `<div class="section-label">近期关键事件与公告</div>
       <div class="timeline">
         ${rep.eventTimeline.slice(0, 5).map(ev => {
           const safeEv = escapeHtml(ev.evidenceId || '');
           return `<div class="tl-item">
             <div class="item-meta-row" style="margin-bottom:2px;">
               <span class="tl-meta">${escapeHtml(ev.date || '')} · ${escapeHtml(ev.source || '公告')}</span>
               <span class="item-meta-right">${safeEv ? `<button class="cite" data-cite="${safeEv}">[${safeEv}]</button>` : ''}</span>
             </div>
             <div class="tl-title">${escapeHtml(ev.title || '')}</div>
             ${ev.impact ? `<div class="micro" style="color:var(--ink-2);">${escapeHtml(ev.impact)}</div>` : ''}
           </div>`;
         }).join('')}
       </div>`
    : '';
  const l2DeepPreview = `${rep.alphaVerifications?.length || 0}项分歧 · ${rep.eventTimeline?.length || 0}条近期事件`;
  const l2DeepDrawer = (alphaHtml || logicHtml || timelineHtml)
    ? `<details class="l2-drawer">
        <summary>
          <span>核心分歧点、逻辑链与公告时间线</span>
          <span class="l2-summary-right"><span class="l2-preview">${escapeHtml(l2DeepPreview)}</span></span>
        </summary>
        <div class="l2-body">
          ${alphaHtml}
          ${logicHtml}
          ${timelineHtml}
        </div>
      </details>`
    : '';

  const criticHtml = rep.criticGate
    ? `<div class="critic-bar ${rep.criticGate.fullyClean ? '' : 'warn'}">
        <span>${rep.criticGate.fullyClean ? '✓' : '⚠'} ${escapeHtml(rep.criticGate.summary)}</span>
        <span class="micro" style="color:inherit;">核验完整度 ${rep.criticGate.coveragePct}%</span>
      </div>`
    : '';

  const genTimeLabel = rep.generatedAt
    ? new Date(rep.generatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    : '';
  const stampHtml = genTimeLabel
    ? `<div class="micro" style="display:flex;align-items:center;justify-content:space-between;margin:-2px 0 10px;">
        <span>数据核验于 ${escapeHtml(genTimeLabel)}</span>
        <button id="refreshReportBtn" class="text-link-btn" style="padding:2px 4px;">↻ 刷新最新数据</button>
      </div>`
    : '';

  // Live Market Ticker Hero Strip (Instant price, daily change, 20D/1Y rally, market cap & turnover)
  const mt = rep.marketTicker;
  const tickerHeroHtml = (mt && mt.lastPrice != null)
    ? (() => {
        const chg = mt.pctChg != null ? Number(mt.pctChg) : null;
        const chgCls = chg != null ? (chg > 0 ? 'badge-up' : chg < 0 ? 'badge-down' : 'badge-muted') : 'badge-muted';
        const priceCls = chg != null ? dirClass(chg) : '';
        const fmtPct = v => v == null ? '—' : `${Number(v) >= 0 ? '+' : '−'}${Math.abs(Number(v)).toFixed(2)}%`;
        return `<div class="ticker-hero">
          <div class="ticker-left">
            <span class="ticker-price ${priceCls}">¥${Number(mt.lastPrice).toFixed(2)}</span>
            ${chg != null ? `<span class="ticker-chg ${chgCls}">${fmtPct(chg)}</span>` : ''}
            ${mt.evidenceId ? `<button class="cite" data-cite="${escapeHtml(mt.evidenceId)}">[${escapeHtml(mt.evidenceId)}]</button>` : ''}
          </div>
          <div class="ticker-stats">
            ${mt.marketCapYi != null ? `<div><span>总市值</span><strong>¥${mt.marketCapYi}亿</strong></div>` : ''}
            ${mt.turnoverYi != null ? `<div><span>成交额</span><strong>¥${mt.turnoverYi}亿</strong></div>` : ''}
            ${mt.pctChg20d != null ? `<div><span>近20日</span><strong class="${dirClass(mt.pctChg20d)}">${fmtPct(mt.pctChg20d)}</strong></div>` : ''}
            ${mt.pctChg250d != null ? `<div><span>近1年</span><strong class="${dirClass(mt.pctChg250d)}">${fmtPct(mt.pctChg250d)}</strong></div>` : ''}
          </div>
        </div>`;
      })()
    : '';

  // Concept-first Retail Hero Card + 3 Visual Pulse Signals (Price Temp / Money Flow / Next Watch)
  const ms = rep.marketStory;
  const storyBullets = ms?.narrative
    ? ms.narrative
        .split(/(?<=[。！？])\s*/)
        .map(s => s.trim())
        .filter(Boolean)
    : [];
  const leadSentence = storyBullets[0] || ms?.narrative || '';
  const extraDetailText = [
    storyBullets.length > 1 ? storyBullets.slice(1).join('') : '',
    rep.priceInHeadline ? `价格预期：${fmtNumText(rep.priceInHeadline)}` : ''
  ].filter(Boolean);

  // Derive 3 intuitive retail visual pulse signals
  const derivePriceSignal = () => {
    const txt = `${rep.priceInHeadline || ''} ${rep.headline || ''}`;
    const midUpside = rep.valuationModel?.scenarios?.[1]?.upsidePct;
    if (/不算便宜|偏贵|透支|提前.*算|提前.*涨|高估|偏高|不便宜|容错率较低/.test(txt) || (midUpside != null && midUpside <= -10)) {
      return { label: '预期打得偏满', tone: 'hot', note: '好消息已涨进股价不少' };
    }
    if (/便宜|低估|折价|安全垫|偏保守|性价比较高/.test(txt) || (midUpside != null && midUpside >= 18)) {
      return { label: '相对有安全垫', tone: 'cool', note: '市场预期给得偏克制' };
    }
    return { label: '估值处观察区', tone: 'neutral', note: '不算便宜，靠业绩兑现' };
  };

  const deriveFlowSignal = () => {
    const net5d = cf?.net5dYi;
    const trendTxt = rep.technicalView?.trendStatus || tech?.trend_grade || '';
    if (net5d != null) {
      if (net5d > 0.3) return { label: '大资金在进场', tone: 'hot', note: `近5日主力净流入 +${net5d}亿` };
      if (net5d < -0.3) return { label: '大资金在撤退', tone: 'cool', note: `近5日主力净流出 ${Math.abs(net5d)}亿` };
      return { label: '资金观望拉锯', tone: 'neutral', note: `近5日主力小幅波动 ${net5d >= 0 ? '+' : '−'}${Math.abs(net5d)}亿` };
    }
    if (/强势|走强|偏强/.test(trendTxt)) return { label: '短线偏强势', tone: 'hot', note: trendTxt };
    if (/回调|偏弱|弱势/.test(trendTxt)) return { label: '短线在消化', tone: 'cool', note: trendTxt };
    return { label: '筹码横盘观望', tone: 'neutral', note: trendTxt || '等待明确方向信号' };
  };

  const priceSig = derivePriceSignal();
  const flowSig = deriveFlowSignal();
  const watchShort = (ms?.nextCatalyst || rep.forwardScenario?.keyMilestones || '重点盯下一季财报与行业订单兑现')
    .replace(/^接下来\s*/, '')
    .slice(0, 34);

  const primaryConceptTag = rep.archetype?.shortTag || rep.primaryRegime?.type || '';
  const storyHtml = (ms && (ms.theme || ms.narrative))
    ? `<div class="story-card concept-hero">
        <div class="story-head">
          <span class="story-kicker">核心概念名片</span>
          <div class="btn-row" style="gap:6px;flex-wrap:wrap;">
            ${primaryConceptTag ? `<span class="concept-chip">${escapeHtml(primaryConceptTag)}</span>` : ''}
            ${ms.marketStage ? `<span class="story-stage">${escapeHtml(ms.marketStage)}</span>` : ''}
          </div>
        </div>
        ${ms.theme ? `<div class="concept-hero-title">${escapeHtml(ms.theme)}</div>` : ''}
        ${leadSentence ? `<div class="concept-lead">${escapeHtml(leadSentence)}</div>` : ''}
        ${renderStageMeterHtml(ms.marketStage)}

        <div class="pulse-grid">
          <div class="pulse-card pulse-${priceSig.tone}">
            <div class="pulse-kicker">现在贵不贵</div>
            <div class="pulse-val">${escapeHtml(priceSig.label)}</div>
            <div class="pulse-note">${escapeHtml(priceSig.note)}</div>
          </div>
          <div class="pulse-card pulse-${flowSig.tone}">
            <div class="pulse-kicker">大资金风向</div>
            <div class="pulse-val">${escapeHtml(flowSig.label)}</div>
            <div class="pulse-note">${escapeHtml(flowSig.note)}</div>
          </div>
          <div class="pulse-card pulse-watch">
            <div class="pulse-kicker">接下来盯什么</div>
            <div class="pulse-val pulse-val-sm">${escapeHtml(watchShort)}${(ms?.nextCatalyst || '').length > 34 ? '…' : ''}</div>
          </div>
        </div>

        ${extraDetailText.length ? `
          <details class="concept-more">
            <summary>
              <span>展开完整白话解读与价格逻辑</span>
              <span class="btn-row" style="gap:4px;">${citesHtml(ms.evidenceIds)}</span>
            </summary>
            <div class="concept-more-body">
              ${extraDetailText.map(p => `<p>${escapeHtml(p)}</p>`).join('')}
              ${ms.nextCatalyst ? `<p><strong>核心观察节点：</strong>${escapeHtml(ms.nextCatalyst)}</p>` : ''}
            </div>
          </details>
        ` : ''}
      </div>`
    : (priceInHtml || '');

  // Screening / Head-to-Head Compare: show peerTable prominently in L1; otherwise keep heavy financial & technical details cleanly folded in L2!
  const isCompareOrScreen = Boolean(rep.peerTable?.rows?.length && /对比|vs|PK|筛选|找出|选出|帮我找|ROE|大于|小于/i.test(t.goal || ''));
  const l2FinPeerDrawer = (finTrendHtml || (!isCompareOrScreen && peerHtml) || hiddenHtml || kpiHtml)
    ? `<details class="l2-drawer">
        <summary>
          <span>财报体检、关键指标与同业数据</span>
          <span class="l2-summary-right"><span class="l2-preview">${escapeHtml(finPreviewParts.join(' · ') || '展开核验')}</span></span>
        </summary>
        <div class="l2-body">
          ${kpiHtml}
          ${hiddenHtml}
          ${!isCompareOrScreen ? peerHtml : ''}
          ${finTrendHtml}
        </div>
      </details>`
    : '';

  box.innerHTML = `
    ${followupHtml}
    ${compHtml}
    ${degHtml}
    ${tickerHeroHtml}
    <h3 class="report-headline">${escapeHtml(rep.headline)}</h3>
    ${stampHtml}
    ${storyHtml}
    ${isCompareOrScreen ? peerHtml : ''}
    ${blufHtml}
    ${l2TechDrawer}
    ${l2ValuationDrawer}
    ${l2FinPeerDrawer}
    ${l2DeepDrawer}
    ${criticHtml}
    <div class="memo-footer-note">提示：划选上方任意文字可自动引用追问；所有情景测算与观察条件均基于公开数据，不构成涨跌预测或买卖建议。</div>
  `;

  box.querySelectorAll('[data-cite]').forEach(n => { n.onclick = () => focusEvidence(n.dataset.cite); });
  box.querySelectorAll('[data-jump-stock]').forEach(btn => {
    btn.onclick = () => {
      const code = btn.dataset.jumpStock;
      const label = btn.textContent?.trim() || code;
      showToast(`开始研究 ${label}`);
      startResearch(`全面分析 ${label}(${code}) 的市场故事、当前估值预期、财报质量与主力资金走势`);
    };
  });
  box.querySelectorAll('[data-tf]').forEach(btn => {
    btn.onclick = () => {
      state.chartRange = btn.dataset.tf;
      renderArtifact();
    };
  });
  const refreshBtn = $('refreshReportBtn');
  if (refreshBtn && t?.goal) {
    refreshBtn.onclick = () => {
      showToast('正在刷新最新实时行情与财报数据...');
      startResearch(t.goal);
    };
  }

  const jumpSandboxBtn = $('jumpSandboxBtn');
  if (jumpSandboxBtn) {
    jumpSandboxBtn.onclick = () => {
      const dr = $('valDrawer');
      if (dr) {
        dr.open = true;
        dr.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };
  }

  // Bind interactive valuation sandbox sliders, editable Excel-like matrix cells, multi-stock tabs & live-formula Excel export
  const sbRoot = $('valSandbox');
  const sbGrowth = $('sbGrowth');
  const sbMargin = $('sbMargin');
  const sbPe = $('sbPe');
  const activeModels = getActiveValuationModels(rep);
  if (sbRoot && sbGrowth && sbMargin && sbPe && activeModels.length > 0) {
    const vmKey = sbRoot.dataset.vmKey || (activeModels[0].targetThscode || activeModels[0].targetName || '0');
    const curVm = activeModels.find(m => (m.targetThscode || m.targetName) === vmKey) || activeModels[0];
    const ovKey = `${t.id}::${vmKey}`;

    const readSheetAxes = () => {
      const mInputs = Array.from(sbRoot.querySelectorAll('[data-sheet-margin]'));
      const peInputs = Array.from(sbRoot.querySelectorAll('[data-sheet-pe]'));
      const margins = mInputs.map(el => Math.max(0.5, Math.min(85, Number(el.value) || curVm.inputs.targetNetMarginPct)));
      const exitPes = peInputs.map(el => Math.max(3, Math.min(150, Number(el.value) || curVm.inputs.targetPe)));
      return { margins, exitPes };
    };

    const recalcAll = ({ syncAxesFromSliders = false } = {}) => {
      const g = Number(sbGrowth.value);
      const m = Number(sbMargin.value);
      const pe = Number(sbPe.value);
      $('sbGrowthVal').textContent = `${g}%`;
      $('sbMarginVal').textContent = `${m}%`;
      $('sbPeVal').textContent = `${pe}x`;

      let { margins, exitPes } = readSheetAxes();
      if (syncAxesFromSliders) {
        const mStep = m >= 20 ? 3 : 2;
        const peStep = Math.max(3, Math.round(pe * 0.2));
        margins = [Math.max(1, Math.round((m - mStep) * 10) / 10), m, Math.min(65, Math.round((m + mStep) * 10) / 10)];
        exitPes = [Math.max(5, Math.round((pe - peStep) * 10) / 10), pe, Math.round((pe + peStep) * 10) / 10];
        sbRoot.querySelectorAll('[data-sheet-pe]').forEach((el, idx) => { el.value = exitPes[idx]; });
      }

      state.sandboxOverrides[ovKey] = { growth3YPct: g, targetNetMarginPct: m, targetPe: pe, margins, exitPes };
      const live = calcLocalValuation(curVm.inputs, g, m, pe);
      $('sbScenarios').innerHTML = renderScenarioCardsHtml(live.scenarios);
      $('sbPriceInLine').innerHTML = `<strong>反推当前市值预期：</strong>${escapeHtml(live.priceInLine)}`;

      const matrix = calcSensitivityMatrixLocal(curVm.inputs, g, margins, exitPes);
      const revEl = $('sbRev3yVal');
      if (revEl) revEl.textContent = `¥${matrix.rev3yYi}亿`;
      const bodyEl = $('sbMatrixBody');
      if (bodyEl) {
        if (syncAxesFromSliders) {
          bodyEl.innerHTML = renderSensitivityGridBodyHtml(matrix);
          bindSheetInputs();
        } else {
          // Update calculated cells in-place without losing focus on the cell the user is typing in
          const rows = bodyEl.querySelectorAll('tr');
          matrix.rows.forEach((row, rIdx) => {
            const tr = rows[rIdx];
            if (!tr) return;
            const calcTds = tr.querySelectorAll('.sheet-calc-cell');
            row.cells.forEach((c, cIdx) => {
              const td = calcTds[cIdx];
              if (!td) return;
              const pctStr = c.upsidePct == null ? '—' : `${c.upsidePct >= 0 ? '+' : '−'}${Math.abs(c.upsidePct)}%`;
              const cls = c.upsidePct == null ? '' : (c.upsidePct >= 0 ? 'is-up' : 'is-down');
              td.title = `公式：3年后预计营收(${matrix.rev3yYi}亿) × ${c.netMarginPct}% × ${c.exitPe}x`;
              td.innerHTML = `<div class="sheet-mcap">¥${c.estMcap3yYi}亿</div><div class="sheet-pct ${cls}">${pctStr}</div>`;
            });
            const metaTd = tr.querySelector('.sheet-meta-cell');
            if (metaTd) {
              metaTd.innerHTML = `<div>¥${row.profit3yYi}亿</div><div class="micro">${row.impliedPe3y != null ? `${row.impliedPe3y}x` : '—'}</div>`;
            }
          });
        }
      }
    };

    const bindSheetInputs = () => {
      sbRoot.querySelectorAll('[data-sheet-margin], [data-sheet-pe]').forEach(inp => {
        inp.oninput = () => {
          const { margins, exitPes } = readSheetAxes();
          if (margins[1]) {
            sbMargin.value = Math.min(Number(sbMargin.max), Math.max(Number(sbMargin.min), Math.round(margins[1])));
          }
          if (exitPes[1]) {
            sbPe.value = Math.min(Number(sbPe.max), Math.max(Number(sbPe.min), Math.round(exitPes[1])));
          }
          recalcAll({ syncAxesFromSliders: false });
        };
      });
    };

    sbGrowth.oninput = () => recalcAll({ syncAxesFromSliders: false });
    sbMargin.oninput = () => recalcAll({ syncAxesFromSliders: true });
    sbPe.oninput = () => recalcAll({ syncAxesFromSliders: true });
    bindSheetInputs();

    sbRoot.querySelectorAll('[data-vm-tab]').forEach(tabBtn => {
      tabBtn.onclick = () => {
        state.sandboxOverrides[`${t.id}__active`] = tabBtn.dataset.vmTab;
        renderArtifact();
        const dr = $('valDrawer');
        if (dr) dr.open = true;
      };
    });

    const exportExcelBtn = $('exportExcelBtn');
    if (exportExcelBtn) {
      exportExcelBtn.onclick = () => {
        const overridesByKey = {};
        for (const m of activeModels) {
          const k = m.targetThscode || m.targetName || '0';
          if (state.sandboxOverrides[`${t.id}::${k}`]) {
            overridesByKey[k] = state.sandboxOverrides[`${t.id}::${k}`];
          }
        }
        const xml = buildLiveExcelXml(activeModels, overridesByKey);
        const blob = new Blob([xml], { type: 'application/vnd.ms-excel;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const baseName = activeModels.map(m => m.targetName || m.targetThscode).join('_vs_') || rep.targetName || 'valuation';
        a.download = `InvestXBuddy_${baseName}_敏感性联动模型.xls`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
        showToast('已导出带活公式 Excel 工作簿（修改蓝色假设格即可全表自动重算）');
      };
    }

    const resetBtn = $('resetSandboxBtn');
    if (resetBtn) {
      resetBtn.onclick = () => {
        delete state.sandboxOverrides[ovKey];
        delete state.sandboxOverrides[t.id];
        renderArtifact();
        const dr = $('valDrawer');
        if (dr) dr.open = true;
        showToast('已恢复基准假设');
      };
    }

    const askBtn = $('askSandboxBtn');
    if (askBtn) {
      askBtn.onclick = () => {
        const targetLabel = curVm.targetName || rep.targetName;
        sendFollowUp(`如果我假设 ${targetLabel} 未来 3 年营收年化增速为 ${sbGrowth.value}%、稳态净利率 ${sbMargin.value}%、市场给予 ${sbPe.value}x 估值，这个假设对照公司最新财报与行业现实是否过于乐观或保守？有哪些硬证伪指标？`);
      };
    }
  }

  const copyBtn = $('copyPeerTableBtn');
  if (copyBtn && rep.peerTable) {
    copyBtn.onclick = async () => {
      const cols = rep.peerTable.columns || [];
      const md = [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`, ...(rep.peerTable.rows || []).map(r => `| ${r.join(' | ')} |`)].join('\n');
      try {
        await navigator.clipboard.writeText(md);
        copyBtn.textContent = '已复制';
        showToast('同业对比表已复制为 Markdown');
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
      } catch {
        showToast('当前环境不允许自动写入剪贴板', 'err');
      }
    };
  }
}

function renderInspectorHeader() {
  const t = state.activeThread;
  const st = t?.status || 'IDLE';
  const badge = $('statusBadge');
  badge.textContent = st;
  badge.className = 'badge ' + (st === 'COMPLETED' ? 'badge-ok' : st === 'DEGRADED' || st === 'STOPPED' ? 'badge-err' : st === 'AWAITING_APPROVAL' ? 'badge-warn' : 'badge-run');
  $('mSteps').textContent = `${t?.telemetry?.steps || 0}/${t?.stopRules?.maxSteps || 14}`;
  $('mTokens').textContent = String(t?.telemetry?.totalTokens || 0);
  $('mCost').textContent = `¥${(t?.telemetry?.estCostCny || 0).toFixed(3)}`;
  $('mLatency').textContent = `${t?.telemetry?.latencyMs || 0}ms`;
}

function renderEvidence() {
  const list = state.activeThread?.evidence || [];
  const toolsHtml = `<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:11px;color:var(--ink-2);font-weight:600;">已注册工具与四级权限表（${state.tools.length}）</summary>
    ${state.tools.map(t => `<div class="ev-card ${t.blocked ? 'bad' : ''}" style="margin-top:6px;">
      <div style="display:flex;justify-content:space-between;gap:4px;"><code>${escapeHtml(t.name)}</code><span class="badge ${t.blocked ? 'badge-err' : t.requiresApproval ? 'badge-warn' : 'badge-ok'}">${escapeHtml(t.permissionLabel)}</span></div>
      <div class="micro" style="margin-top:2px;">${escapeHtml(t.provider)} · ${escapeHtml(t.description)}</div>
    </div>`).join('')}
  </details>`;

  if (!list.length) { $('tab-evidence').innerHTML = '<div class="micro">暂无证据记录</div>' + toolsHtml; return; }
  $('tab-evidence').innerHTML = list.map(e => `
    <div class="ev-card ${e.quality !== 'OK' ? 'bad' : ''} ${e.id === state.highlightedEvId ? 'highlight' : ''}" data-ev-id="${escapeHtml(e.id)}">
      <div style="display:flex;justify-content:space-between;align-items:center;"><strong>[${escapeHtml(e.id)}] ${escapeHtml(e.tool)}</strong><span class="badge ${e.quality === 'OK' ? 'badge-ok' : 'badge-err'}">${escapeHtml(e.quality)}</span></div>
      <div class="micro" style="margin:4px 0;line-height:1.45;">来源：${escapeHtml(e.source)}<br/>时点：<code>${escapeHtml(e.asOf)}</code> · 单位：${escapeHtml(e.unit)}<br/>口径：${escapeHtml(e.caliber)}</div>
      ${e.warnings?.length ? `<div style="color:var(--err-text);margin-bottom:4px;">⚠ ${escapeHtml(e.warnings.join('；'))}</div>` : ''}
      <details><summary style="cursor:pointer;color:var(--accent);">查看原始字段 (Raw JSON)</summary><pre class="raw-pre">${escapeHtml(JSON.stringify(e.raw, null, 2))}</pre></details>
    </div>
  `).join('') + toolsHtml;
}

function renderContext() {
  const t = state.activeThread;
  if (!t) { $('tab-context').innerHTML = '<div class="micro">运行后展示上下文治理统计</div>'; return; }
  const m = t.contextMetrics || { usedTokens: 0, maxTokens: 12000, usageRatio: 0 };
  const pct = Math.min(100, Math.round((m.usageRatio || 0) * 100));
  const cs = t.contextStats || {};
  $('tab-context').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <strong style="font-size:12px;">窗口占用 ${Number(m.usedTokens) || 0}/${Number(m.maxTokens) || 12000} (${pct}%)</strong>
      <button id="compactBtn" class="btn btn-xs">手动压缩</button>
    </div>
    <div class="meter"><div class="meter-bar" style="width:${pct}%"></div></div>
    <div class="micro" style="margin-bottom:8px;">
      L1 清理 ${Number(cs.l1ClearedCount) || 0} 次 · L2 折叠 ${Number(cs.compactionCount) || 0} 次 · Sub-Agent 隔离 ${Number(cs.subagentCalls) || 0} 次（省 ${Number(cs.isolatedTokensSaved) || 0}t）· 累计释放 ${Number(cs.totalSavedTokens) || 0} tokens
    </div>
    ${(t.messagesPreview || []).map(msg => `<div class="ev-card">
      <div style="display:flex;justify-content:space-between;"><strong>#${Number(msg.index)} ${escapeHtml(msg.role)} ${msg.toolName ? `(${escapeHtml(msg.toolName)})` : ''}</strong><span class="badge ${msg.cleared ? 'badge-ok' : msg.compactedSummary ? 'badge-warn' : 'badge-muted'}">${msg.cleared ? 'L1 CLEARED' : msg.compactedSummary ? 'L2 SUMMARY' : 'ACTIVE'}</span></div>
      <div class="micro" style="margin-top:3px;word-break:break-all;">${escapeHtml(msg.preview)}</div>
    </div>`).join('')}
  `;
  $('compactBtn').onclick = async () => {
    try {
      const res = await api(`/api/threads/${encodeURIComponent(t.id)}/compact`, { method: 'POST', body: {} });
      state.activeThread = res.thread;
      renderAll();
      showToast('已完成上下文压缩');
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
}

function renderCheckpoints() {
  const list = state.activeThread?.checkpoints || [];
  if (!list.length) { $('tab-checkpoints').innerHTML = '<div class="micro">运行后自动保存检查点</div>'; return; }
  $('tab-checkpoints').innerHTML = list.slice().reverse().map(c => `<div class="ev-card">
    <div><strong><code>${escapeHtml(c.id)}</code> ${escapeHtml(c.label)}</strong></div>
    <div class="micro">${escapeHtml((c.ts || '').slice(11, 19))} · ${Number(c.evidenceCount ?? c.evidence?.length ?? 0)} 证据 · ${escapeHtml(c.status)}</div>
    <div class="btn-row" style="margin-top:6px;">
      <button class="btn btn-xs" data-ckpt-view="${escapeHtml(c.id)}">回滚查看</button>
      <button class="btn btn-xs btn-primary" data-ckpt-resume="${escapeHtml(c.id)}">回滚并续跑</button>
    </div>
  </div>`).join('');
  $('tab-checkpoints').querySelectorAll('[data-ckpt-view]').forEach(b => { b.onclick = () => restoreCheckpointAction(b.dataset.ckptView, false); });
  $('tab-checkpoints').querySelectorAll('[data-ckpt-resume]').forEach(b => { b.onclick = () => restoreCheckpointAction(b.dataset.ckptResume, true); });
}

function renderTrace() {
  const list = state.activeThread?.trace || [];
  if (!list.length) { $('tab-trace').innerHTML = '<div class="micro">暂无追踪日志</div>'; return; }
  $('tab-trace').innerHTML = list.slice().reverse().map(tr => `<div style="padding:6px 0;border-bottom:1px solid var(--line);font-size:11px;">
    <strong style="font-family:var(--mono);">[${escapeHtml(tr.type)}]</strong> <span class="micro">${escapeHtml((tr.ts || '').slice(11, 19))}</span>
    <div style="color:var(--ink-2);margin-top:2px;">${escapeHtml(tr.message)}</div>
  </div>`).join('');
}

function studyDialog(title, content) {
  const dialog = $('studyDialog');
  $('studyTitle').textContent = title;
  $('studyBody').innerHTML = content;
  $('studyCancel').onclick = () => dialog.close();
  dialog.showModal();
  return dialog;
}

const samples = [
  ['回款与利润', '对照现金流和利润，看看钱有没有收回来。'],
  ['经营风险', '先查公告，优先讲经营风险和反面证据。'],
  ['估值', '解释估值背后的增长假设，不确定的地方单独标注。'],
  ['长期投资', '我关注长期护城河、竞争对手和管理层兑现承诺的能力。'],
  ['用大白话', '用生活中的例子解释专业术语，先说结论。']
];

function editPreferences(candidate = '') {
  const dialog = studyDialog(candidate ? '要记住这条偏好吗？' : '研究偏好', `
    <label for="studyText">你关心什么？希望我怎么讲？</label>
    <textarea rows="5" id="studyText" maxlength="600" placeholder="比如，我更在意风险。先告诉我哪里可能判断错，再解释原因。"></textarea>
    <div class="pref-actions"><button id="clearStudy" type="button">清空</button><span id="studyCount"></span></div>
    <div class="pref-examples">${samples.map(([label]) => `<button type="button">＋ ${label}</button>`).join('')}</div>
    <label><input type="checkbox" id="recallStudy"> 对照同一股票的上次研究</label>
    <p>保存后用于新研究，会提供给所选模型。请勿填写账号、密钥等敏感信息。清空后保存可删除偏好。</p>
    <button class="btn btn-primary" id="saveStudy">保存偏好</button>`);
  const input = $('studyText');
  const count = () => { $('studyCount').textContent = input.value.length + ' / 600'; };
  input.oninput = count;
  input.value = preferenceText(state.memory);
  function add(text) {
    if (input.value.includes(text)) return;
    const full = [input.value.trim(), text].filter(Boolean).join('\n');
    if (full.length > 600) return showToast('偏好最多 600 字，请先精简', 'err');
    input.value = full;
    count();
  }
  if (candidate) add(candidate);
  count();
  $('clearStudy').onclick = () => { input.value = ''; count(); input.focus(); };
  dialog.querySelectorAll('.pref-examples button').forEach((b,i) => b.onclick = () => add(samples[i][1]));
  $('recallStudy').checked = state.memory?.recall !== false;
  $('saveStudy').onclick = async () => {
    const body = { instructions: input.value.trim(), recall: $('recallStudy').checked };
    try {
      state.memory = (await api('/api/memory', { method: 'PATCH', body })).memory;
      dialog.close();
      showToast('已保存，下次新研究生效');
    } catch { showToast('偏好未保存，请重试', 'err'); }
  };
}
$('studyPrefs').onclick = () => editPreferences();

function offerPreference(question) {
  const saved = preferenceText(state.memory);
  const candidate = preferenceSuggestion(question, saved);
  if (candidate && saved.length + candidate.length < 600 && !$('studyDialog').open) editPreferences(candidate);
}

function chooseFocus(goal, submit) {
  const prompt = clarify(goal);
  if (!prompt) return submit(goal);
  const dialog = studyDialog(prompt.title, `<p>${escapeHtml(goal)}</p>` +
    prompt.choices.map(c => `<button class="btn" type="button">${c}</button>`).join(''));
  $('studyBody').querySelectorAll('button').forEach((btn,i) => {
    btn.onclick = () => {
      dialog.close();
      submit(i === prompt.choices.length - 1 ? goal : goal + '，' + prompt.choices[i]);
    };
  });
}

async function startResearch(goalText) {
  try {
    if (window.innerWidth < 1024) setMobileTab('research');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const res = await api('/api/threads', {
      method: 'POST',
      withByok: true,
      body: {
        goal: goalText,
        mode: state.researchMode,
        faultMode: $('faultModeSelect').value,
        stopRules: {
          maxSteps: Number($('ruleMaxSteps').value) || 14,
          maxTokens: Number($('ruleMaxTokens').value) || 48000,
          maxCostCny: Number($('ruleMaxCost').value) || 1.50
        }
      }
    });
    $('goalInput').value = '';
    autoResizeComposer();
    if (res.hostedQuota) state.hostedQuota = res.hostedQuota;
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    offerPreference(goalText);
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    showToast(`启动失败：${e.message}`, 'err');
  }
}

async function sendFollowUp(question) {
  if (!state.activeThread) return startResearch(question);
  try {
    if (window.innerWidth < 1024) setMobileTab('research');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/followup`, {
      method: 'POST',
      withByok: true,
      body: { question, faultMode: $('faultModeSelect').value }
    });
    $('goalInput').value = '';
    autoResizeComposer();
    if (res.hostedQuota) state.hostedQuota = res.hostedQuota;
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    offerPreference(question);
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    showToast(`追问失败：${e.message}`, 'err');
  }
}

async function sendApproval(decision) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/approve`, {
      method: 'POST',
      withByok: true,
      body: { decision }
    });
    if (res.hostedQuota) state.hostedQuota = res.hostedQuota;
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    showToast(`确认失败：${e.message}`, 'err');
  }
}

async function restoreCheckpointAction(ckptId, resume) {
  if (!state.activeThread) return;
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/restore`, {
      method: 'POST',
      withByok: true,
      body: { ckptId, resume, faultMode: $('faultModeSelect').value }
    });
    if (res.hostedQuota) state.hostedQuota = res.hostedQuota;
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    if (window.innerWidth < 1024 && resume) setMobileTab('research');
    if (isRunningStatus(res.thread.status)) startPolling(res.thread.id);
  } catch (e) {
    showToast(`恢复失败：${e.message}`, 'err');
  }
}

// Native Browser Voice Input (clean state machine, zero timer race, errors routed to Toast)
let speechRec = null;
let voiceBaseText = '';

function setRecordingUi(recording, text = '') {
  state.isRecording = recording;
  $('voiceBtn')?.classList.toggle('recording', recording);
  const bar = $('voiceStatusBar');
  if (bar) {
    bar.classList.toggle('hidden', !recording);
    if (recording) $('voiceStatusText').textContent = text || '正在聆听，请直接说出股票或问题...';
  }
}

function stopVoiceInput() {
  if (speechRec) {
    try { speechRec.stop(); } catch {}
  }
  setRecordingUi(false);
}

function toggleVoiceInput() {
  if (state.isRecording) {
    stopVoiceInput();
    return;
  }
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showToast('当前浏览器不支持网页直录，请使用手机键盘自带语音转文字');
    return;
  }
  try {
    speechRec = new SpeechRecognition();
    speechRec.lang = 'zh-CN';
    speechRec.continuous = false;
    speechRec.interimResults = true;
    voiceBaseText = $('goalInput').value.trim();

    speechRec.onstart = () => setRecordingUi(true, '正在聆听，请直接说出股票或问题...');
    speechRec.onresult = event => {
      let interim = '';
      let finalChunk = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) finalChunk += transcript;
        else interim += transcript;
      }
      if (finalChunk) voiceBaseText = `${voiceBaseText}${voiceBaseText ? ' ' : ''}${finalChunk}`.trim();
      $('goalInput').value = `${voiceBaseText}${interim ? (voiceBaseText ? ' ' : '') + interim : ''}`.trim();
      autoResizeComposer();
      renderRunState();
      if (interim) $('voiceStatusText').textContent = `识别中：「${interim}」`;
    };
    speechRec.onerror = ev => {
      setRecordingUi(false);
      const reason = ev.error === 'not-allowed'
        ? '未授予麦克风权限，请在浏览器地址栏允许后再试'
        : ev.error === 'no-speech'
          ? '未检测到人声，请重试'
          : '语音识别中断，请重试或直接文字输入';
      showToast(reason, 'err');
    };
    speechRec.onend = () => {
      if (state.isRecording) setRecordingUi(false);
    };
    speechRec.start();
  } catch {
    setRecordingUi(false);
    showToast('无法启动麦克风，请检查浏览器权限', 'err');
  }
}

// Event bindings
$('navResearch').onclick = () => setMobileTab('research');
$('navWatch').onclick = () => setMobileTab('watch');
$('backToMemoBtn').onclick = () => setMobileTab('research');
$('mobileOpenInspectorLink')?.addEventListener('click', () => openInspectorTab('evidence'));

$('cotBlock')?.addEventListener('toggle', () => {
  if (state.activeThread?.id) {
    state.cotExpandedThreadId = state.activeThread.id;
  }
});

// Model Settings Modal Bindings
let draftModelMode = 'default';
function syncSettingsModalMode(mode) {
  draftModelMode = mode === 'custom' ? 'custom' : 'default';
  $('modelModeDefaultBtn')?.classList.toggle('active', draftModelMode === 'default');
  $('modelModeCustomBtn')?.classList.toggle('active', draftModelMode === 'custom');
  $('defaultModelPane')?.classList.toggle('hidden', draftModelMode !== 'default');
  $('customModelPane')?.classList.toggle('hidden', draftModelMode !== 'custom');
}

function openSettingsModal(forceMode = null) {
  const pref = state.modelPref || { mode: 'default', model: '', baseUrl: '', apiKey: '' };
  $('customModelInput').value = pref.model || '';
  $('customBaseUrlInput').value = pref.baseUrl || '';
  $('customApiKeyInput').value = pref.apiKey || '';
  syncSettingsModalMode(forceMode || pref.mode);
  $('settingsModal')?.classList.remove('hidden');
}

$('openSettingsBtn')?.addEventListener('click', () => openSettingsModal());
$('closeSettingsBtn')?.addEventListener('click', () => $('settingsModal')?.classList.add('hidden'));
$('settingsModal')?.addEventListener('click', e => {
  if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden');
});
$('modelModeDefaultBtn')?.addEventListener('click', () => syncSettingsModalMode('default'));
$('modelModeCustomBtn')?.addEventListener('click', () => syncSettingsModalMode('custom'));

document.querySelectorAll('[data-preset]').forEach(btn => {
  btn.onclick = () => {
    const preset = MODEL_PRESETS[btn.dataset.preset];
    if (!preset) return;
    $('customModelInput').value = preset.model;
    $('customBaseUrlInput').value = preset.baseUrl;
    showToast(`已填入 ${btn.textContent} 预设，请补充 API Key`);
  };
});

$('resetSettingsBtn')?.addEventListener('click', () => {
  saveModelPref({ mode: 'default', model: '', baseUrl: '', apiKey: '' });
  syncSettingsModalMode('default');
  $('customModelInput').value = '';
  $('customBaseUrlInput').value = '';
  $('customApiKeyInput').value = '';
  renderHeader();
  $('settingsModal')?.classList.add('hidden');
  showToast('已恢复默认托管模型');
});

$('saveSettingsBtn')?.addEventListener('click', () => {
  if (draftModelMode === 'default') {
    saveModelPref({ mode: 'default', model: '', baseUrl: '', apiKey: '' });
    renderHeader();
    $('settingsModal')?.classList.add('hidden');
    showToast('已切换为默认托管模型');
    return;
  }
  const model = ($('customModelInput').value || '').trim();
  const baseUrl = ($('customBaseUrlInput').value || '').trim();
  const apiKey = ($('customApiKeyInput').value || '').trim();
  if (!model) { showToast('请填写模型名称（如 deepseek-chat / gpt-4o）', 'err'); return; }
  if (baseUrl && !baseUrl.startsWith('https://')) { showToast('自定义接口地址必须以 https:// 开头', 'err'); return; }
  if (baseUrl && !apiKey) { showToast('使用自定义接口地址时请填写对应 API Key', 'err'); return; }
  saveModelPref({ mode: 'custom', model, baseUrl, apiKey });
  renderHeader();
  $('settingsModal')?.classList.add('hidden');
  showToast(`已切换模型：${model}`);
});

// Auth Gate & Logout Event Bindings
$('authTabLogin')?.addEventListener('click', () => setAuthMode('login'));
$('authTabRegister')?.addEventListener('click', () => setAuthMode('register'));

$('authForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const username = ($('authUsername')?.value || '').trim();
  const password = $('authPassword')?.value || '';
  const confirm = $('authConfirm')?.value || '';
  const errBox = $('authError');
  const setErr = msg => {
    if (!errBox) return;
    errBox.textContent = msg;
    errBox.classList.toggle('hidden', !msg);
  };
  setErr('');
  if (authMode === 'register' && password !== confirm) {
    setErr('两次输入的密码不一致');
    return;
  }
  const btn = $('authSubmitBtn');
  if (btn) btn.disabled = true;
  try {
    const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const res = await api(endpoint, { method: 'POST', body: { username, password } });
    state.user = res.user;
    $('authPassword').value = '';
    if ($('authConfirm')) $('authConfirm').value = '';
    hideAuthGate();
    showToast(`欢迎回来，${res.user.username}`);
    await bootstrap();
  } catch (err) {
    setErr(err.message || '登录失败');
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('authGuestBtn')?.addEventListener('click', async () => {
  const btn = $('authGuestBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/auth/guest', { method: 'POST', body: {} });
    state.user = res.user;
    hideAuthGate();
    showToast(`已开启独立游客空间（${res.user.username}）`);
    await bootstrap();
  } catch (err) {
    showToast(`进入失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('logoutBtn')?.addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch {}
  $('settingsModal')?.classList.add('hidden');
  showAuthGate();
  showToast('已安全退出登录');
});

$('openHistoryBtn').onclick = () => $('historyDrawer').classList.remove('hidden');
$('closeHistoryBtn').onclick = () => $('historyDrawer').classList.add('hidden');
$('historyDrawer').onclick = e => { if (e.target === $('historyDrawer')) $('historyDrawer').classList.add('hidden'); };

$('segWatchBtn').onclick = () => setWatchSubTab('watch');
$('segReviewBtn').onclick = () => setWatchSubTab('review');

$('speedModeBtn').onclick = () => {
  state.researchMode = state.researchMode === 'fast' ? 'deep' : 'fast';
  renderHeader();
  showToast(state.researchMode === 'deep' ? '已切换：深度研报（含机构调研与同业对比）' : '已切换：快速研判（约 25 秒出结论）');
};

$('voiceBtn').onclick = toggleVoiceInput;
$('stopVoiceBtn').onclick = stopVoiceInput;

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
  document.body.classList.toggle('inspector-open', open);
  $('toggleInspectorBtn').classList.toggle('active', open);
};

document.querySelectorAll('.tab').forEach(b => { b.onclick = () => openInspectorTab(b.dataset.tab); });

$('newThreadTopBtn').onclick = () => {
  stopPolling();
  stopVoiceInput();
  state.activeThread = null;
  $('goalInput').value = '';
  renderAll();
  if (window.innerWidth < 1024) setMobileTab('research');
  else $('goalInput').focus();
};

$('runBtn').onclick = () => {
  stopVoiceInput();
  let txt = $('goalInput').value.trim();
  // Zero-friction Ghost Send: clicking ↑ while showing inline ghost prompt sends that predicted follow-up directly!
  if (!txt) {
    const ghost = getGhostPrompt();
    if (!ghost) return;
    txt = ghost;
  }
  const fullPrompt = state.quotedText
    ? `关于引用片段「${state.quotedText}」，请进一步分析：${txt}`
    : txt;
  const switchNew = looksLikeNewStockSwitch(txt, state.activeThread?.report);
  const running = isRunningStatus(state.activeThread?.status);
  state.quotedText = '';
  renderComposerAssist();
  if (state.activeThread && (state.activeThread.report || running) && !switchNew) {
    if (running) showToast('已实时插话引导（Steer），正在转向新焦点...');
    if (!running && /估值|测算|增速|增长率/.test(fullPrompt)) chooseFocus(fullPrompt, sendFollowUp);
    else sendFollowUp(fullPrompt);
  } else {
    if (switchNew) showToast('识别到新标的，已自动开启新研究');
    chooseFocus(fullPrompt, startResearch);
  }
};

function autoResizeComposer() {
  const el = $('goalInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(108, Math.max(24, el.scrollHeight))}px`;
}

function adoptGhostPrompt() {
  const ghost = getGhostPrompt();
  if (!ghost) return false;
  $('goalInput').value = ghost;
  autoResizeComposer();
  renderHeader();
  renderRunState();
  $('goalInput').focus();
  return true;
}

$('adoptGhostBtn')?.addEventListener('click', () => adoptGhostPrompt());

// IME-safe Enter to Send (Shift+Enter for newline; Tab adopts inline ghost prompt!)
let imeComposing = false;
let imeEndedAt = 0;
$('goalInput').addEventListener('compositionstart', () => { imeComposing = true; });
$('goalInput').addEventListener('compositionend', () => {
  imeComposing = false;
  imeEndedAt = Date.now();
});

$('goalInput').oninput = () => {
  autoResizeComposer();
  renderHeader();
  renderRunState();
};
$('goalInput').onkeydown = e => {
  // Strictly guard Chinese/Japanese/Korean IME confirmation Enter (including macOS Safari post-composition keydown)
  if (imeComposing || e.isComposing || e.keyCode === 229 || (Date.now() - imeEndedAt < 80)) return;
  if (e.key === 'Tab' && !$('goalInput').value.trim()) {
    if (adoptGhostPrompt()) {
      e.preventDefault();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('runBtn').click();
  }
};

$('clearQuoteBtn').onclick = () => {
  state.quotedText = '';
  renderHeader();
};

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
  try {
    const res = await api(`/api/threads/${encodeURIComponent(state.activeThread.id)}/stop`, { method: 'POST', body: {} });
    stopPolling();
    if (res.hostedQuota) state.hostedQuota = res.hostedQuota;
    state.activeThread = res.thread;
    state.threads = res.threads;
    renderAll();
    showToast('已停止研究并保存检查点');
  } catch (err) {
    showToast(err.message, 'err');
  }
};

$('editMemoryBtn').onclick = () => {
  $('memWatchlistInput').value = (state.memory?.watchlist || []).join(', ');
  $('memCaliberInput').value = state.memory?.preferredCaliber || '';
  $('memoryEditor').classList.toggle('hidden');
};
$('cancelMemoryBtn').onclick = () => $('memoryEditor').classList.add('hidden');
$('saveMemoryBtn').onclick = async () => {
  try {
    const watchlist = $('memWatchlistInput').value.split(/[,，\s]+/).filter(Boolean);
    const preferredCaliber = $('memCaliberInput').value.trim();
    const res = await api('/api/memory', { method: 'PATCH', body: { watchlist, preferredCaliber } });
    state.memory = res.memory;
    $('memoryEditor').classList.add('hidden');
    renderThesisWatch();
    showToast('偏好已保存');
  } catch (err) {
    showToast(err.message, 'err');
  }
};

$('pinThesisBtn').onclick = async () => {
  const rep = state.activeThread?.report;
  if (!rep?.targetThscode) return;
  try {
    const assumptions = rep.suggestedTheses?.length ? rep.suggestedTheses : [`关注 ${rep.targetName} 的估值倍数与最新公告变化`];
    const res = await api('/api/memory/theses', {
      method: 'POST',
      body: { thscode: rep.targetThscode, name: rep.targetName, assumptions, baseline: rep.baseline }
    });
    state.memory = res.memory;
    renderThesisWatch();
    renderArtifact();
    showToast(`已将 ${rep.targetName} 加入自选看板`);
  } catch (err) {
    showToast(err.message, 'err');
  }
};

$('runWatchSilentBtn').onclick = async () => {
  $('runWatchSilentBtn').disabled = true;
  $('runWatchSilentBtn').textContent = '正在核验全部自选标的...';
  try {
    const res = await api('/api/proactive/run', { method: 'POST', body: { mode: 'watch' } });
    state.proactiveLog = res.proactiveLog;
    state.memory = res.memory;
    renderThesisWatch();
    const cnt = Array.isArray(res.entry) ? res.entry.length : 1;
    showToast(`已完成 ${cnt} 只跟踪标的实时核验`);
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    $('runWatchSilentBtn').disabled = false;
    $('runWatchSilentBtn').textContent = '检查全部变化';
  }
};

$('fillSampleTradesBtn').onclick = () => {
  $('tradeTextInput').value = [
    '2026-12-02 寒武纪 买 1095 100股',
    '2026-12-08 寒武纪 卖 965 100股',
    '2026-12-11 寒武纪 买 1012 100股',
    '2026-12-16 新易盛 买 168.5 300股',
    '2026-12-19 新易盛 卖 174.2 300股',
    '2026-12-23 新易盛 买 163.0 300股'
  ].join('\n');
  showToast('已填入匿名示例成交记录');
};

$('runTradeReviewBtn').onclick = async () => {
  $('runTradeReviewBtn').disabled = true;
  $('runTradeReviewBtn').textContent = '正在对照历史行情复盘...';
  try {
    const rawText = ($('tradeTextInput')?.value || '').trim();
    const res = await api('/api/trades/review', {
      method: 'POST',
      withByok: true,
      body: rawText ? { rawText } : { trades: state.sampleTrades }
    });
    state.latestTradeReview = res.review;
    renderTradeReview();
    showToast('历史行为复盘完成');
  } catch (e) {
    showToast(`复盘失败：${e.message}`, 'err');
  } finally {
    $('runTradeReviewBtn').disabled = false;
    $('runTradeReviewBtn').textContent = '对照历史行情开始复盘';
  }
};

// Compliance-complete Markdown export (includes compliance notice, [事实/推断/不确定] tags, forward/tech analysis, and full evidence appendix)
$('exportMdBtn').onclick = () => {
  const rep = state.activeThread?.report;
  const evList = state.activeThread?.evidence || [];
  if (!rep) return;
  const kindLbl = k => (k === 'FACT' ? '[事实]' : k === 'INFERENCE' ? '[推断]' : '[不确定]');
  const lines = [
    `# ${rep.headline}`,
    `> 生成时间：${rep.generatedAt} ｜ 模式：${rep.mode === 'deep' ? '深度研报' : '快速研判'}${rep.archetype ? ` ｜ 商业模式：${rep.archetype.label}` : ''}`,
    '> **合规声明**：本简报严格基于公开金融数据源客观整理与确定性情景测算，仅供研究参考，**不构成任何确定性涨跌预测、收益承诺或买卖操作建议**。',
    rep.complianceNotice ? `\n> **合规边界改写提示**：${rep.complianceNotice}` : '',
    rep.degraded ? `\n> ⚠ **数据异常降级提示**：${rep.degradationReasons.join('；')}` : '',
    rep.priceInHeadline ? `\n## 当前股价已计价预期\n${rep.priceInHeadline}` : '',
    rep.summary ? `\n## 核心摘要\n${rep.summary}` : '',
    '\n## 核心驱动逻辑',
    ...(rep.drivers || []).map(d => `- ${kindLbl(d.kind)} **${d.title}**：${d.text} ${(d.evidenceIds || []).map(id => `[${id}]`).join(' ')}`),
    '\n## 风险预警',
    ...(rep.risks || []).map(r => `- ${kindLbl(r.kind)} **${r.title}**：${r.text} ${(r.evidenceIds || []).map(id => `[${id}]`).join(' ')}`),
    rep.hiddenFindings?.length ? '\n## 容易被忽略的深度发现' : '',
    ...(rep.hiddenFindings || []).map(f => `- ${kindLbl(f.kind)} **${f.title}**：${f.text} ${(f.evidenceIds || []).map(id => `[${id}]`).join(' ')}`),
    rep.forwardScenario ? `\n## 未来 1–3 年情景测算（假设推演，非收益承诺）\n- **核心因子**：${rep.forwardScenario.coreFactor}\n- **定量情景**：${rep.forwardScenario.quantEstimate}\n- **硬验证指标**：${rep.forwardScenario.keyMilestones}` : '',
    rep.technicalView ? `\n## 走势结构与主力资金\n- **趋势状态**：${rep.technicalView.trendStatus}\n- **资金流向**：${rep.technicalView.capitalFlow}\n- **延续强势条件**：${rep.technicalView.keepStrongCondition}\n- **转弱警惕位**：${rep.technicalView.turnWeakCondition}` : '',
    '\n## 证据溯源台账附录',
    ...evList.map(e => `- **[${e.id}]** ${e.tool}｜来源：${e.source}｜时点：${e.asOf}｜单位：${e.unit}｜状态：${e.quality}｜口径：${e.caliber}`),
    '\n---\n*风险提示：市场有风险，投资需谨慎。本文件内情景假设偏离度仅反映数学敏感性，不代表目标价或未来收益承诺。*'
  ].filter(Boolean);

  const safeSlug = String(rep.targetThscode || 'report').replace(/[^A-Za-z0-9._-]/g, '_');
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `invest-x-buddy-${safeSlug}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  showToast('已导出带溯源附录的 Markdown 简报');
};

bootstrap();
