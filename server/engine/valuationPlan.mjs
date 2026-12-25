import { usableModel } from '../../public/valuation.mjs';
import { computeValuationModel, parseMarkdownTables, toNumInYi } from './quantEngine.mjs';

export function refillModel(evidence, code, targetName) {
  if (!code) return null;
  const ev = evidence.findLast(e => e.tool === 'ifind_valuation_inputs' && e.args?.thscode === code);
  if (ev?.quality !== 'OK') return null;
  const payload = ev.raw?.payload;
  const answer = payload?.data?.answer || payload?.text || '';
  for (const { rows } of parseMarkdownTables(answer)) {
    for (const row of rows) {
      const cells = Object.entries(row);
      if (!cells.some(([key, v]) => key.includes('代码') && [code, code.split('.')[0]].includes(v))) continue;
      const read = pattern => {
        const cell = cells.find(([key, v]) => pattern.test(key) && !/增长|同比|预测|占比/.test(key)
          && /[亿万元]/.test(key + v));
        return cell && toNumInYi(cell[1], cell[0]);
      };
      const marketCapYi = read(/总市值/);
      const revenueAnnualYi = read(/^(?=.*营业收入)(?=.*(?:TTM|近12个月|过去12个月))/i);
      if (marketCapYi > 0 && revenueAnnualYi > 0) {
        return computeValuationModel({ targetName, targetThscode: code, marketCapYi, revenueAnnualYi,
          profitAnnualYi: read(/^(?=.*归属.*净利润)(?=.*TTM)/i) });
      }
    }
  }
  return null;
}

export function resolvePlan(plan, candidates, scenario) {
  const models = candidates.filter(usableModel);
  const reason = typeof plan?.reason === 'string' ? plan.reason.trim().slice(0, 120) : '';
  if (plan?.mode === 'none') return { mode: 'none', models: [] };
  if (plan?.mode === 'worksheet' && models.length) {
    return { mode: 'worksheet', models, expand: plan.expand === true, reason };
  }
  const missing = plan?.mode === 'worksheet' && !models.length;
  return { mode: scenario || missing || plan?.mode === 'qualitative' ? 'qualitative' : 'none',
    models: [], reason: missing ? '测算需要核实总市值、近 12 个月营收和关键假设，目前信息不足。' : reason };
}
