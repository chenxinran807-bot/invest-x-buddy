/**
 * Zero-Dependency Production Authentication & Session Module
 * - Password hashing: Node native crypto.scryptSync with per-user 16-byte random salt + timingSafeEqual
 * - Session cookie: HMAC-SHA256 signed HttpOnly SameSite=Lax token (Secure on HTTPS)
 * - Supports both registered accounts AND isolated anonymous guest sessions
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.mjs';

export const SESSION_COOKIE_NAME = 'ixb_session';
export const ADMIN_COOKIE_NAME = 'ixb_admin_session';
const SESSION_TTL_SEC = 7 * 24 * 3600; // 7 days
const ADMIN_SESSION_TTL_SEC = 24 * 3600; // 24 hours

function loadOrCreateSecret(dataDir = CONFIG.dataDir) {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  const secretPath = path.join(dataDir, '.session_secret');
  try {
    if (fs.existsSync(secretPath)) {
      const s = fs.readFileSync(secretPath, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch {
    // regenerate below
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(secretPath, generated, { mode: 0o600 });
  } catch {
    // fallback to in-memory secret if read-only fs
  }
  return generated;
}

export function hashPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), saltHex, 64).toString('hex');
  return { salt: saltHex, hash: derived };
}

export function verifyPassword(password, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  const derived = crypto.scryptSync(String(password), saltHex, 64);
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function parseCookies(cookieHeader = '') {
  const map = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  }
  return map;
}

export class AuthManager {
  constructor(dataDir = CONFIG.dataDir) {
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, 'users.json');
    this.secret = loadOrCreateSecret(dataDir);
    this.users = this._loadUsers();
  }

  _loadUsers() {
    try {
      if (fs.existsSync(this.usersFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.usersFile, 'utf8'));
        if (Array.isArray(parsed?.users)) return parsed.users;
      }
    } catch {
      // ignore
    }
    return [];
  }

  _saveUsers() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.usersFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ users: this.users }), 'utf8');
    fs.renameSync(tmp, this.usersFile);
  }

  _validateCredentials(username, password) {
    const u = String(username || '').trim();
    const p = String(password || '');
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_.-]{2,24}$/.test(u)) {
      const err = new Error('用户名需为 2–24 位中英文、数字或下划线');
      err.statusCode = 400;
      throw err;
    }
    if (p.length < 6 || p.length > 72) {
      const err = new Error('密码长度需为 6–72 位');
      err.statusCode = 400;
      throw err;
    }
    return { username: u, password: p };
  }

  register({ username, password }) {
    const clean = this._validateCredentials(username, password);
    const norm = clean.username.toLowerCase();
    if (this.users.some(u => u.usernameLower === norm)) {
      const err = new Error('该用户名已被注册，请直接登录或更换用户名');
      err.statusCode = 409;
      throw err;
    }
    const id = `u_${crypto.randomBytes(6).toString('hex')}`;
    const { salt, hash } = hashPassword(clean.password);
    const record = {
      id,
      username: clean.username,
      usernameLower: norm,
      salt,
      hash,
      createdAt: new Date().toISOString()
    };
    this.users.push(record);
    this._saveUsers();
    return { id: record.id, username: record.username, isGuest: false };
  }

  login({ username, password }) {
    const clean = this._validateCredentials(username, password);
    const norm = clean.username.toLowerCase();
    const found = this.users.find(u => u.usernameLower === norm);
    if (!found || !verifyPassword(clean.password, found.salt, found.hash)) {
      const err = new Error('用户名或密码错误');
      err.statusCode = 401;
      throw err;
    }
    return { id: found.id, username: found.username, isGuest: false };
  }

  createGuest() {
    const suffix = crypto.randomBytes(6).toString('hex');
    return {
      id: `g_${suffix}`,
      username: `游客_${suffix.slice(0, 4)}`,
      isGuest: true
    };
  }

  signSession(user) {
    const payload = {
      sub: user.id,
      u: user.username,
      g: Boolean(user.isGuest),
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  verifySession(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', this.secret).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!payload?.sub || !payload?.exp) return null;
      if (payload.exp < Math.floor(Date.now() / 1000)) return null;
      if (!/^[ug]_[a-f0-9]{12}$/.test(payload.sub)) return null;
      return {
        id: payload.sub,
        username: String(payload.u || payload.sub).slice(0, 28),
        isGuest: Boolean(payload.g)
      };
    } catch {
      return null;
    }
  }

  getSessionFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    return this.verifySession(cookies[SESSION_COOKIE_NAME]);
  }

  buildSetCookieHeader(user, req) {
    const token = this.signSession(user);
    const isHttps = req?.headers?.['x-forwarded-proto'] === 'https' || Boolean(process.env.RAILWAY_ENVIRONMENT);
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      `Max-Age=${SESSION_TTL_SEC}`
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
  }

  buildClearCookieHeader(req) {
    const isHttps = req?.headers?.['x-forwarded-proto'] === 'https' || Boolean(process.env.RAILWAY_ENVIRONMENT);
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      'Max-Age=0'
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
  }

  listUsersPublic() {
    return this.users.map(u => ({
      id: u.id,
      username: u.username,
      createdAt: u.createdAt || null
    }));
  }

  isAdminConfigured(adminKeyOverride = null) {
    const key = String(adminKeyOverride ?? process.env.ADMIN_MONITOR_KEY ?? CONFIG.adminMonitorKey ?? '').trim();
    return key.length >= 8;
  }

  verifyAdminKey(inputKey, adminKeyOverride = null) {
    const expected = String(adminKeyOverride ?? process.env.ADMIN_MONITOR_KEY ?? CONFIG.adminMonitorKey ?? '').trim();
    if (expected.length < 8) return false;
    const provided = String(inputKey || '').trim();
    if (!provided) return false;
    const a = crypto.createHash('sha256').update(provided).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
  }

  signAdminSession() {
    const payload = {
      role: 'admin',
      exp: Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SEC
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', `${this.secret}:admin`).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  verifyAdminSession(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', `${this.secret}:admin`).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (payload?.role !== 'admin' || !payload?.exp) return null;
      if (payload.exp < Math.floor(Date.now() / 1000)) return null;
      return { role: 'admin', exp: payload.exp };
    } catch {
      return null;
    }
  }

  getAdminSessionFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    return this.verifyAdminSession(cookies[ADMIN_COOKIE_NAME]);
  }

  buildAdminSetCookieHeader(req) {
    const token = this.signAdminSession();
    const isHttps = req?.headers?.['x-forwarded-proto'] === 'https' || Boolean(process.env.RAILWAY_ENVIRONMENT);
    const parts = [
      `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/',
      'SameSite=Strict',
      `Max-Age=${ADMIN_SESSION_TTL_SEC}`
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
  }

  buildAdminClearCookieHeader(req) {
    const isHttps = req?.headers?.['x-forwarded-proto'] === 'https' || Boolean(process.env.RAILWAY_ENVIRONMENT);
    const parts = [
      `${ADMIN_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'SameSite=Strict',
      'Max-Age=0'
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
  }
}
