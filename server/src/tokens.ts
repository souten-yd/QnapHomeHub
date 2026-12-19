import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { RegisteredDevice } from './types.js';

/**
 * Scoped API tokens ("hh_..." Bearer keys).
 *
 * A token is limited to a list of devices and a list of actions. forceOff (the long-press
 * forced shutdown) is never grantable, even if a hand-edited ledger lists it.
 * Only the SHA-256 of a token is stored; the token itself is shown once at creation.
 */
export const TOKEN_ACTIONS = ['power', 'press', 'on', 'off'] as const;
export type TokenAction = (typeof TOKEN_ACTIONS)[number];

export interface TokenRecord {
  id: string;
  name: string;
  sha256: string;
  devices: string[];
  actions: TokenAction[];
  created_at: string;
  last_used_at: string | null;
}

export type PublicTokenRecord = Omit<TokenRecord, 'sha256'>;

const TOKEN_PATTERN = /^hh_[A-Za-z0-9_-]{43}$/;
const MAX_TOKENS = 50;
const LAST_USED_FLUSH_MS = 5 * 60_000;

export function isTokenAction(value: unknown): value is TokenAction {
  return typeof value === 'string' && (TOKEN_ACTIONS as readonly string[]).includes(value);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function publicRecord(record: TokenRecord): PublicTokenRecord {
  const { sha256: _sha256, ...rest } = record;
  return { ...rest, devices: [...rest.devices], actions: [...rest.actions] };
}

export class TokenStore {
  readonly file: string;
  private tokens: TokenRecord[] = [];
  private lastFlush = new Map<string, number>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'api-tokens.json');
  }

  async load(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as { tokens?: unknown };
      this.tokens = Array.isArray(raw.tokens) ? raw.tokens.flatMap(item => this.normalize(item)) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.tokens = [];
    }
  }

  private normalize(item: unknown): TokenRecord[] {
    if (!item || typeof item !== 'object') return [];
    const r = item as Partial<TokenRecord>;
    if (typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)) return [];
    return [{
      id: r.id,
      name: r.name,
      sha256: r.sha256,
      devices: Array.isArray(r.devices) ? r.devices.filter((d): d is string => typeof d === 'string') : [],
      // forceOff (or anything unknown) in a hand-edited ledger is dropped on load.
      actions: Array.isArray(r.actions) ? r.actions.filter(isTokenAction) : [],
      created_at: typeof r.created_at === 'string' ? r.created_at : new Date(0).toISOString(),
      last_used_at: typeof r.last_used_at === 'string' ? r.last_used_at : null,
    }];
  }

  list(): PublicTokenRecord[] {
    return this.tokens.map(publicRecord);
  }

  async create(name: string, devices: string[], actions: TokenAction[]): Promise<{ token: string; record: PublicTokenRecord }> {
    if (this.tokens.length >= MAX_TOKENS) throw new Error('Too many tokens');
    const token = `hh_${crypto.randomBytes(32).toString('base64url')}`;
    const record: TokenRecord = {
      id: crypto.randomUUID(),
      name,
      sha256: hashToken(token),
      devices: [...new Set(devices)],
      actions: [...new Set(actions)],
      created_at: new Date().toISOString(),
      last_used_at: null,
    };
    this.tokens.push(record);
    await this.save();
    return { token, record: publicRecord(record) };
  }

  async revoke(id: string): Promise<boolean> {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter(token => token.id !== id);
    if (this.tokens.length === before) return false;
    this.lastFlush.delete(id);
    await this.save();
    return true;
  }

  /** Constant-time lookup. Walks every record so timing does not reveal which one matched. */
  verify(token: string): TokenRecord | undefined {
    if (!TOKEN_PATTERN.test(token)) return undefined;
    const digest = Buffer.from(hashToken(token), 'hex');
    let found: TokenRecord | undefined;
    for (const record of this.tokens) {
      const candidate = Buffer.from(record.sha256, 'hex');
      if (candidate.length === digest.length && crypto.timingSafeEqual(candidate, digest)) found = record;
    }
    return found;
  }

  /** Updates last_used_at in memory; writes to disk at most every 5 minutes per token (low disk I/O). */
  async touch(record: TokenRecord, now = Date.now()): Promise<void> {
    record.last_used_at = new Date(now).toISOString();
    const flushed = this.lastFlush.get(record.id) ?? 0;
    if (now - flushed < LAST_USED_FLUSH_MS) return;
    this.lastFlush.set(record.id, now);
    try { await this.save(); } catch { /* best effort; the ledger itself is unchanged */ }
  }

  private async save(): Promise<void> {
    const temp = `${this.file}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify({ tokens: this.tokens }, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, this.file);
  }
}

/** Failed-key limiter per IP: `max` failures within `windowMs` blocks further attempts. */
export class FailureLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly max = 20, private readonly windowMs = 10 * 60_000, private readonly now: () => number = Date.now) {}

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter(at => at > cutoff);
    if (list.length) this.hits.set(key, list); else this.hits.delete(key);
    return list;
  }

  blocked(key: string): boolean {
    return this.recent(key).length >= this.max;
  }

  fail(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.hits.set(key, list);
    if (this.hits.size > 2000) {
      for (const k of this.hits.keys()) { if (!this.recent(k).length) this.hits.delete(k); }
    }
  }
}

export type AuditFn = (level: 'info' | 'warn' | 'error', message: string, details: Record<string, unknown>) => void;

export interface TokenGateDeps {
  tokens: TokenStore;
  limiter: FailureLimiter;
  getDevices: () => RegisteredDevice[];
  run: (id: string, action: TokenAction) => Promise<unknown>;
  audit: AuditFn;
}

function bearerOf(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(.*)$/i.exec(header.trim());
  return match ? (match[1] ?? '').trim() : undefined;
}

function param(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/**
 * Mount at `app.use('/api', gate)` BEFORE the cookie middleware.
 * Requests without an Authorization: Bearer header pass through untouched (cookie behavior unchanged).
 * Requests with one are handled entirely here and never reach cookie-protected routes.
 */
export function createTokenGate(deps: TokenGateDeps): RequestHandler {
  const { tokens, limiter, audit } = deps;
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const candidate = bearerOf(req);
    if (candidate === undefined) return next();
    const ip = req.ip ?? 'unknown';
    if (limiter.blocked(ip)) return void res.status(429).json({ error: 'Too many failed attempts' });
    const record = tokens.verify(candidate);
    if (!record) {
      limiter.fail(ip);
      audit('warn', 'API token rejected', { ip });
      return void res.status(401).json({ error: 'Invalid API token' });
    }
    try {
      const deny = (reason: string): void => {
        audit('warn', 'API token request denied', { token: record.name, method: req.method, path: req.path, reason });
        res.status(403).json({ error: 'Forbidden for this API token' });
      };
      const visible = (): RegisteredDevice[] => deps.getDevices().filter(device => record.devices.includes(device.id));

      if (req.method === 'GET' && req.path === '/health') { await tokens.touch(record); return next(); }
      if (req.method === 'GET' && req.path === '/devices') {
        await tokens.touch(record);
        // Whitelisted fields only: no MAC address and nothing else a device record may gain later.
        res.json({
          devices: visible().map(device => ({
            id: device.id,
            name: device.name,
            deviceType: device.deviceType,
            mode: device.mode,
            controlProfile: device.controlProfile ?? 'standard',
            actions: record.actions,
          })),
        });
        return;
      }
      const match = req.method === 'POST' ? /^\/devices\/([^/]+)\/([^/]+)$/.exec(req.path) : null;
      if (!match) return deny('route');
      const id = decodeURIComponent(match[1] ?? '');
      const action = decodeURIComponent(match[2] ?? '');
      // forceOff and every non-grantable action are refused even if a ledger lists them.
      if (!isTokenAction(action) || !record.actions.includes(action)) return deny(`action:${action}`);
      if (!record.devices.includes(id)) return deny('device');
      const registered = deps.getDevices().find(device => device.id === id);
      if (!registered) return void res.status(404).json({ error: 'Device not found' });
      if (action === 'power' && registered.controlProfile !== 'pc-power') {
        return void res.status(400).json({ error: 'PC power actions require the PC power control profile' });
      }
      await tokens.touch(record);
      try {
        const result = await deps.run(id, action);
        const failed = Boolean(result && typeof result === 'object' && (result as { success?: unknown }).success === false);
        audit(failed ? 'error' : 'info', failed ? 'API token command failed' : 'API token command completed', {
          token: record.name, device: id, action, result: failed ? 'failed' : 'ok',
        });
        res.json(result);
      } catch (error) {
        audit('error', 'API token command failed', { token: record.name, device: id, action, result: 'error', error: (error as Error).message });
        res.status(500).json({ error: (error as Error).message });
      }
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  };
}

/** Management routes. Mount AFTER the cookie middleware; bearer requests never get here. */
export function createTokenAdminRouter(tokens: TokenStore, getDevices: () => RegisteredDevice[], audit: AuditFn): Router {
  const router = Router();
  router.get('/tokens', (_req, res) => { res.json({ tokens: tokens.list(), actions: TOKEN_ACTIONS }); });
  router.post('/tokens', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 60) return void res.status(400).json({ error: 'name is required (1-60 characters)' });
    const devices = Array.isArray(body.devices) ? body.devices : [];
    const actions = Array.isArray(body.actions) ? body.actions : [];
    if (!devices.length || !actions.length) return void res.status(400).json({ error: 'devices and actions are required' });
    if (!actions.every(isTokenAction)) return void res.status(400).json({ error: `actions must be among: ${TOKEN_ACTIONS.join(', ')}` });
    const known = new Set(getDevices().map(device => device.id));
    if (!devices.every((d): d is string => typeof d === 'string' && known.has(d))) {
      return void res.status(400).json({ error: 'Unknown device' });
    }
    try {
      const { token, record } = await tokens.create(name, devices, actions);
      audit('info', 'API token created', { token: record.name, id: record.id, devices: record.devices, actions: record.actions });
      res.status(201).json({ token, record });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  router.delete('/tokens/:id', async (req, res) => {
    const id = param(req.params.id);
    const name = tokens.list().find(t => t.id === id)?.name;
    if (!(await tokens.revoke(id))) return void res.status(404).json({ error: 'Token not found' });
    audit('info', 'API token revoked', { token: name, id });
    res.status(204).end();
  });
  return router;
}
