export const priorities = { auto: '跟随问题', cash: '回款与利润质量', event: '公告与经营风险', value: '估值与增长假设' };

export function clarify(goal) {
  const q = goal.trim().replace(/[？?。！!]+$/, '');
  const rates = [...q.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)].map(m => m[1]);
  if (/增速|增长率/.test(q) && /还是|或者|或是/.test(q) && rates.length === 2 && rates[0] !== rates[1] && !/净利率|毛利率|对比|分别|下降|负|[-−]/.test(q)) {
    return { title: '两种增长假设，按哪种测算？', choices: [
      ...rates.map(v => '仅按增长率 ' + v + '% 测算'), '分别测算两种增长假设，比较结果', '按原问题继续'
    ] };
  }
  if (/估值|测算|合理市值|值多少钱|目标价/.test(q) && !/增速|净利率|倍|%|％|情景|对比|假设|全面|公告|财报/.test(q)) {
    return { title: '这次估值想怎么看？', choices: ['只看当前估值和历史依据，不做远期测算', '比较保守、中性和乐观三种情景，列出假设', '按原问题继续'] };
  }
  if (/^(帮我|请)?(分析|看看|研究|查查|看下|看一看)?(一下)?[\u4e00-\u9fa5A-Za-z0-9.]{2,10}(怎么样|怎么看|如何)?$/.test(q)
      && !/行情|走势|对比|风险|财报|新闻|资金|利润|深度|全面|市盈率|现金流|分红|订单|收入|公告|增长|行业|板块|筛选|业绩|涨|跌/.test(q)) {
    return { title: '最想先弄清哪件事？', choices: ['利润有没有变成现金', '近期公告透露了哪些风险', '估值需要多快的增长才能支撑', '按原问题继续'] };
  }
  return null;
}

export function nextStep(t) {
  if (t.pendingApproval) return '等待你确认是否继续';
  if (t.status === 'STOPPED') return '研究已停止，可查看检查点';
  if (t.status === 'DEGRADED') return '部分信息未核实，请先查看证据缺口';
  if (t.status === 'COMPLETED') return t.report?.forwardScenario?.keyMilestones || '查看结论引用，核对来源和日期';
  if (t.status === 'EXECUTING' || t.status === 'PLANNING') return t.evidence?.length ? '核对证据，判断是否需要补查' : '识别标的，选择数据来源';
  return '查看运行记录';
}

export function preferenceText(memory) {
  return memory?.instructions ?? (memory?.priority !== 'auto' && priorities[memory?.priority] || '');
}

export function preferenceSuggestion(question, saved) {
  if (/关于引用片段|[「」“”]/.test(question)) return '';
  return question.split(/[，,。！？；\n]/).map(s => s.trim()).find(s =>
    /^(我偏好|我习惯|我更关注|我最关注|我看不懂|我的风险承受能力|以后请|今后请|每次请|我希望每次)/.test(s)
    && s.length >= 6 && s.length <= 80 && !/本次|这次|暂时|不要记|仅限|\d{6}/.test(question)
    && !saved.includes(s)) || '';
}
