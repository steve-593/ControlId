/**
 * Utilitários HTTP mínimos (sem Express): roteador, leitura de corpo JSON,
 * resposta JSON segura para BigInt e arquivos estáticos.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { parse } from '../src/json.js';
import {
  ControlIdError,
  ControlIdAuthError,
  ControlIdConnectionError,
  DuplicateCredentialError,
  DuplicateFaceError,
  explainError,
} from '../src/index.js';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export class Router {
  constructor() {
    this.routes = [];
  }

  /** Caminho com parâmetros no formato "/api/devices/:id". */
  add(method, pattern, handler) {
    const keys = [];
    const regex = new RegExp(
      `^${pattern.replace(/:(\w+)/g, (_, k) => {
        keys.push(k);
        return '([^/]+)';
      })}$`,
    );
    this.routes.push({ method, regex, keys, handler });
    return this;
  }

  get(p, h) { return this.add('GET', p, h); }
  post(p, h) { return this.add('POST', p, h); }
  put(p, h) { return this.add('PUT', p, h); }
  delete(p, h) { return this.add('DELETE', p, h); }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = pathname.match(r.regex);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      return { handler: r.handler, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

export async function readJsonBody(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, `Corpo maior que ${limit} bytes`);
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    return parse(text);
  } catch {
    throw new HttpError(400, 'JSON inválido');
  }
}

/** BigInt vai como string: o JSON.parse do navegador perderia precisão acima de 2^53. */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body ?? {}, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

/**
 * Converte erros em resposta HTTP.
 *   error   mensagem da tratativa (ou o erro do módulo, quando não há tratativa)
 *   detail  resposta original do módulo, para investigação
 *   known   se existe tratativa específica para o erro
 */
export function errorToResponse(err) {
  if (err instanceof HttpError) return [err.status, { error: err.message, details: err.details, known: true }];
  const { message, detail, known, kind } = explainError(err);
  const body = { error: message, detail, known, kind };
  if (err instanceof ControlIdError) Object.assign(body, { endpoint: err.endpoint ?? null, deviceStatus: err.status ?? null });
  if (err instanceof ControlIdConnectionError) return [502, body];
  if (err instanceof ControlIdAuthError) return [401, body];
  if (err instanceof DuplicateCredentialError || err instanceof DuplicateFaceError) return [409, { ...body, owner: err.owner }];
  if (err instanceof ControlIdError) return [502, body];
  if (err instanceof TypeError || err instanceof RangeError) return [400, body];
  return [500, body];
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

export async function serveStatic(res, root, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(root, rel);
  if (!file.startsWith(path.resolve(root) + path.sep)) return false;
  try {
    const content = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

/** Autenticação básica opcional (APP_USER / APP_PASSWORD). */
export function checkBasicAuth(req, user, password) {
  if (!password) return true;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const expected = Buffer.from(`${user}:${password}`);
  const given = Buffer.from(Buffer.from(header.slice(6), 'base64').toString('utf8'));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
