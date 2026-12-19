import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AuthManager } from '../src/auth.js';
import { DebugEventStore } from '../src/debug-events.js';
import { FailureLimiter, TokenStore, createTokenAdminRouter, createTokenGate } from '../src/tokens.js';
import type { RegisteredDevice } from '../src/types.js';

const baseDevice = (id: string, name: string, controlProfile: 'standard' | 'pc-power'): RegisteredDevice => ({
  id, name, deviceType: 'Bot', mac: 'AA:BB:CC:DD:EE:FF', mode: 'press', controlProfile,
  forceHoldSeconds: 10, exposeMatter: true, matterType: 'outlet', createdAt: '2026-01-01T00:00:00.000Z',
});
const devices = [baseDevice('PC1', 'SteamMachine', 'pc-power'), baseDevice('BOT2', 'Lamp', 'standard')];

let dir: string;
let server: Server;
let base: string;
let tokens: TokenStore;
let debug: DebugEventStore;
let commands: Array<[string, string]>;
let limiter: FailureLimiter;
let adminCookie: string;
let configHits: number;

async function start(): Promise<void> {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'homehub-tokens-'));
  tokens = new TokenStore(dir);
  await tokens.load();
  debug = new DebugEventStore();
  commands = [];
  configHits = 0;
  limiter = new FailureLimiter(20, 10 * 60_000);
  const auth = new AuthManager('admin', 'pw');
  const audit = (level: 'info' | 'warn' | 'error', message: string, details: Record<string, unknown>) => debug.add(level, 'api.token', message, details);
  const app = express();
  app.use(express.json());
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  app.post('/api/auth/login', (req, res) => auth.login(req, res));
  app.use('/api', createTokenGate({
    tokens, limiter, getDevices: () => devices, audit,
    run: async (id, action) => { commands.push([id, action]); return { success: true }; },
  }));
  app.use('/api', auth.middleware);
  app.use('/api', createTokenAdminRouter(tokens, () => devices, audit));
  // Mirrors the existing cookie-protected routes.
  app.get('/api/config', (_req, res) => { configHits++; res.json({ ok: true }); });
  app.get('/api/devices', (_req, res) => res.json({ devices }));
  app.post('/api/devices/:id/:action', (req, res) => { commands.push([String(req.params.id), String(req.params.action)]); res.json({ success: true }); });
  server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'pw' }),
  });
  adminCookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

const admin = (p: string, init: RequestInit = {}) =>
  fetch(`${base}${p}`, { ...init, headers: { 'content-type': 'application/json', cookie: adminCookie, ...(init.headers ?? {}) } });
const withKey = (key: string, p: string, init: RequestInit = {}) =>
  fetch(`${base}${p}`, { ...init, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

async function createKey(body: Record<string, unknown>): Promise<{ token: string; id: string }> {
  const res = await admin('/api/tokens', { method: 'POST', body: JSON.stringify(body) });
  expect(res.status).toBe(201);
  const json = await res.json() as { token: string; record: { id: string } };
  return { token: json.token, id: json.record.id };
}

beforeEach(start);
afterEach(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });

describe('API token management', () => {
  it('creates, lists and revokes; value is shown once and never stored', async () => {
    const { token, id } = await createKey({ name: 'controldeck', devices: ['PC1'], actions: ['power'] });
    expect(token).toMatch(/^hh_[A-Za-z0-9_-]{43}$/);
    const list = await (await admin('/api/tokens')).json() as { tokens: Array<Record<string, unknown>> };
    expect(list.tokens).toHaveLength(1);
    expect(list.tokens[0]).toMatchObject({ id, name: 'controldeck', devices: ['PC1'], actions: ['power'], last_used_at: null });
    expect(JSON.stringify(list)).not.toContain(token);
    expect(JSON.stringify(list)).not.toContain('sha256');
    const ledger = await fs.readFile(tokens.file, 'utf8');
    expect(ledger).not.toContain(token);
    expect(ledger).toContain('sha256');
    expect((await fs.stat(tokens.file)).mode & 0o777).toBe(0o600);

    expect((await withKey(token, '/api/devices')).status).toBe(200);
    expect((await admin(`/api/tokens/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await withKey(token, '/api/devices')).status).toBe(401);
    expect((await admin(`/api/tokens/${id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('rejects forceOff, unknown actions and unknown devices at creation', async () => {
    for (const body of [
      { name: 'x', devices: ['PC1'], actions: ['forceOff'] },
      { name: 'x', devices: ['PC1'], actions: ['power', 'status'] },
      { name: 'x', devices: ['NOPE'], actions: ['power'] },
      { name: '', devices: ['PC1'], actions: ['power'] },
      { name: 'x', devices: [], actions: ['power'] },
    ]) {
      expect((await admin('/api/tokens', { method: 'POST', body: JSON.stringify(body) })).status).toBe(400);
    }
  });

  it('is cookie-admin only: no cookie 401, a token 403', async () => {
    expect((await fetch(`${base}/api/tokens`)).status).toBe(401);
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    expect((await withKey(token, '/api/tokens')).status).toBe(403);
    expect((await withKey(token, '/api/tokens', { method: 'POST', body: JSON.stringify({ name: 'y', devices: ['PC1'], actions: ['power'] }) })).status).toBe(403);
    expect(tokens.list()).toHaveLength(1);
  });
});

describe('API token authorization', () => {
  it('allows the granted device and action only', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power', 'press'] });
    expect((await withKey(token, '/api/devices/PC1/power', { method: 'POST' })).status).toBe(200);
    expect((await withKey(token, '/api/devices/PC1/press', { method: 'POST' })).status).toBe(200);
    expect(commands).toEqual([['PC1', 'power'], ['PC1', 'press']]);
    expect((await withKey(token, '/api/devices/PC1/on', { method: 'POST' })).status).toBe(403);
    expect((await withKey(token, '/api/devices/PC1/status', { method: 'POST' })).status).toBe(403);
    expect((await withKey(token, '/api/devices/BOT2/press', { method: 'POST' })).status).toBe(403);
    expect(commands).toHaveLength(2);
  });

  it('never allows forceOff, even if the ledger lists it', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    expect((await withKey(token, '/api/devices/PC1/forceOff', { method: 'POST' })).status).toBe(403);
    // Hand-edited ledger granting forceOff is dropped on load.
    const ledger = JSON.parse(await fs.readFile(tokens.file, 'utf8')) as { tokens: Array<{ actions: string[] }> };
    ledger.tokens[0]!.actions.push('forceOff');
    await fs.writeFile(tokens.file, JSON.stringify(ledger));
    await tokens.load();
    expect(tokens.list()[0]?.actions).toEqual(['power']);
    expect((await withKey(token, '/api/devices/PC1/forceOff', { method: 'POST' })).status).toBe(403);
    expect(commands).toEqual([]);
  });

  it('keeps the pc-power profile requirement for power', async () => {
    const { token } = await createKey({ name: 'k', devices: ['BOT2'], actions: ['power', 'on'] });
    expect((await withKey(token, '/api/devices/BOT2/power', { method: 'POST' })).status).toBe(400);
    expect((await withKey(token, '/api/devices/BOT2/on', { method: 'POST' })).status).toBe(200);
  });

  it('refuses configuration, restart, diagnostics, radio, scan, debug and writes', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power', 'press', 'on', 'off'] });
    for (const [method, p] of [
      ['GET', '/api/config'], ['PATCH', '/api/config'], ['POST', '/api/system/restart'], ['GET', '/api/diagnostics'],
      ['GET', '/api/radio'], ['POST', '/api/scan'], ['GET', '/api/debug/status'], ['DELETE', '/api/devices/PC1'],
      ['PATCH', '/api/devices/PC1'], ['POST', '/api/devices'], ['POST', '/api/m5go'], ['POST', '/api/radio/control/mode'],
    ] as const) {
      const res = await withKey(token, p, { method, body: method === 'GET' ? undefined : '{}' });
      expect(res.status, `${method} ${p}`).toBe(403);
    }
    expect(configHits).toBe(0);
  });

  it('filters GET /api/devices and exposes no secrets or MAC', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    const res = await withKey(token, '/api/devices');
    const body = await res.json() as { devices: Array<Record<string, unknown>> };
    expect(body.devices.map(d => d.id)).toEqual(['PC1']);
    expect(Object.keys(body.devices[0]!).sort()).toEqual(['actions', 'controlProfile', 'deviceType', 'id', 'mode', 'name']);
    expect(JSON.stringify(body)).not.toMatch(/AA:BB|"mac"|password|secret|"key/i);
  });

  it('allows /api/health with a valid key', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    expect((await withKey(token, '/api/health')).status).toBe(200);
  });
});

describe('cookie administrator behavior is unchanged', () => {
  it('still has full access with the cookie and none without it', async () => {
    expect((await admin('/api/config')).status).toBe(200);
    expect(((await (await admin('/api/devices')).json()) as { devices: unknown[] }).devices).toHaveLength(2);
    expect((await admin('/api/devices/PC1/forceOff', { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/api/config`)).status).toBe(401);
    expect((await fetch(`${base}/api/devices`, { headers: { cookie: 'homehub_session=bad' } })).status).toBe(401);
  });

  it('does not let a valid cookie smuggle through a bad key (key path wins)', async () => {
    const res = await fetch(`${base}/api/config`, { headers: { cookie: adminCookie, authorization: 'Bearer hh_wrong' } });
    expect(res.status).toBe(401);
  });
});

describe('wrong keys', () => {
  it('returns 401 for wrong keys and 429 after 20 failures', async () => {
    const wrong = `hh_${'A'.repeat(43)}`;
    for (let i = 0; i < 20; i++) expect((await withKey(wrong, '/api/devices')).status).toBe(401);
    expect((await withKey(wrong, '/api/devices')).status).toBe(429);
    // Even a valid key from the blocked IP is held back during the window.
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    expect((await withKey(token, '/api/devices')).status).toBe(429);
    // Cookie admin is not affected.
    expect((await admin('/api/config')).status).toBe(200);
  });

  it('forgets failures after the window', () => {
    let now = 0;
    const l = new FailureLimiter(2, 1000, () => now);
    l.fail('ip'); l.fail('ip');
    expect(l.blocked('ip')).toBe(true);
    now = 1500;
    expect(l.blocked('ip')).toBe(false);
  });
});

describe('audit log', () => {
  it('records token name, device, action and result, never the key', async () => {
    const { token } = await createKey({ name: 'controldeck', devices: ['PC1'], actions: ['power'] });
    await withKey(token, '/api/devices/PC1/power', { method: 'POST' });
    await withKey(token, '/api/devices/PC1/forceOff', { method: 'POST' });
    await withKey(`hh_${'B'.repeat(43)}`, '/api/devices');
    const log = JSON.stringify(debug.list(100));
    expect(log).toContain('controldeck');
    expect(log).toContain('API token command completed');
    expect(log).toContain('"action":"power"');
    expect(log).not.toContain(token);
    expect(log).not.toContain('BBBBBBBB');
  });

  it('persists last_used_at on first use', async () => {
    const { token } = await createKey({ name: 'k', devices: ['PC1'], actions: ['power'] });
    await withKey(token, '/api/devices');
    expect(tokens.list()[0]?.last_used_at).not.toBeNull();
    expect(await fs.readFile(tokens.file, 'utf8')).toContain('"last_used_at": "20');
  });
});
