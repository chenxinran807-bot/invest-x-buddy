import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k && !(k in process.env)) {
      out[k] = v;
    }
  }
  return out;
}

const localFileEnv = {
  ...loadEnvFile(path.join(os.homedir(), '.config', 'invest-x-buddy.env')),
  ...loadEnvFile(path.resolve(process.cwd(), '.env.local'))
};

const env = (key, fallback = '') => process.env[key] || localFileEnv[key] || fallback;

export const CONFIG = {
  port: Number(env('PORT', '3000')),
  fuyaoBaseUrl: env('FUYAO_API_BASE', 'https://fuyao.aicubes.cn'),
  fuyaoApiKey: env('FUYAO_API_KEY', ''),
  ifindMcpUrl: env('IFIND_MCP_URL', ''),
  ifindMcpAuth: env('IFIND_MCP_AUTH', ''),
  llmBaseUrl: env('LLM_BASE_URL', 'https://api.kimi.com/coding/v1'),
  llmApiKey: env('LLM_API_KEY', ''),
  llmModel: env('LLM_MODEL', 'k3.2-flash'),
  llmUserAgent: env('LLM_USER_AGENT', 'KimiCLI/1.0'),
  hostedTotalMaxCostCny: Number(env('HOSTED_TOTAL_MAX_COST_CNY', '10')),
  adminMonitorKey: env('ADMIN_MONITOR_KEY', ''),
  dataDir: env('DATA_DIR', path.resolve(process.cwd(), '.data'))
};

export function getPublicHealth() {
  return {
    ok: true,
    service: 'invest-x-buddy-v2',
    providers: {
      fuyaoConfigured: Boolean(CONFIG.fuyaoApiKey),
      ifindMcpConfigured: Boolean(CONFIG.ifindMcpUrl && CONFIG.ifindMcpAuth),
      llmConfigured: Boolean(CONFIG.llmApiKey),
      llmModel: CONFIG.llmModel
    }
  };
}
