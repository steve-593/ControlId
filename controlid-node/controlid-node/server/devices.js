/**
 * Cadastro de equipamentos e uma instância de ControlIdClient por equipamento.
 * A sessão fica aberta entre as requisições da interface até o logout.
 */

import { randomUUID } from 'node:crypto';
import { ControlIdClient } from '../src/index.js';
import { HttpError } from './http.js';

export class DeviceRegistry {
  /**
   * @param {import('./store.js').JsonStore} store  { devices: [] }
   * @param {{logger?: any, timeout?: number}} [opts]
   */
  constructor(store, { logger, timeout } = {}) {
    this.store = store;
    this.logger = logger;
    this.timeout = timeout;
    /** @type {Map<string, ControlIdClient>} */
    this.clients = new Map();
  }

  list() {
    return this.store.data.devices.map((d) => this.toPublic(d));
  }

  get(id) {
    const d = this.store.data.devices.find((x) => x.id === id);
    if (!d) throw new HttpError(404, `Equipamento ${id} não encontrado`);
    return d;
  }

  /** Sem a senha, com o estado da sessão. */
  toPublic(d) {
    const client = this.clients.get(d.id);
    return {
      id: d.id,
      name: d.name,
      host: d.host,
      login: d.login,
      hasPassword: Boolean(d.password),
      loggedIn: Boolean(client?.isLoggedIn),
      lastLoginAt: d.lastLoginAt ?? null,
    };
  }

  async create({ name, host, login, password }) {
    const device = validate({ id: randomUUID(), name, host, login, password });
    await this.store.update((data) => data.devices.push(device));
    return this.toPublic(device);
  }

  async update(id, patch) {
    const current = this.get(id);
    const next = validate({
      ...current,
      ...pick(patch, ['name', 'host', 'login']),
      // senha vazia na edição = manter a atual
      password: patch.password ? patch.password : current.password,
    });
    await this.dropClient(id);
    await this.store.update((data) => {
      data.devices[data.devices.findIndex((d) => d.id === id)] = next;
    });
    return this.toPublic(next);
  }

  async remove(id) {
    this.get(id);
    await this.dropClient(id);
    await this.store.update((data) => {
      data.devices = data.devices.filter((d) => d.id !== id);
    });
  }

  /** Cliente do equipamento (cria na primeira vez). */
  client(id) {
    const d = this.get(id);
    let c = this.clients.get(id);
    if (!c) {
      c = new ControlIdClient({ host: d.host, login: d.login, password: d.password, timeout: this.timeout, logger: this.logger });
      this.clients.set(id, c);
    }
    return c;
  }

  async login(id) {
    const c = this.client(id);
    await c.logout(); // descarta sessão anterior, se houver
    await c.login();
    const at = new Date().toISOString();
    await this.store.update((data) => {
      const d = data.devices.find((x) => x.id === id);
      if (d) d.lastLoginAt = at;
    });
    return this.status(id);
  }

  async logout(id) {
    await this.client(id).logout();
    return this.status(id);
  }

  /** Consulta o equipamento para saber se a sessão ainda vale. */
  async status(id) {
    const c = this.client(id);
    const valid = c.isLoggedIn ? await c.isSessionValid() : false;
    return { ...this.toPublic(this.get(id)), sessionValid: valid };
  }

  async dropClient(id) {
    const c = this.clients.get(id);
    this.clients.delete(id);
    if (c) await c.logout();
  }

  async logoutAll() {
    await Promise.all([...this.clients.keys()].map((id) => this.dropClient(id)));
  }
}

function validate(d) {
  const name = String(d.name ?? '').trim();
  const host = String(d.host ?? '').trim();
  if (!name) throw new HttpError(400, 'Nome do equipamento é obrigatório');
  if (!host) throw new HttpError(400, 'Endereço (IP/host) é obrigatório');
  return {
    id: d.id,
    name,
    host,
    login: String(d.login ?? '').trim() || 'admin',
    password: d.password ? String(d.password) : 'admin',
    ...(d.lastLoginAt ? { lastLoginAt: d.lastLoginAt } : {}),
  };
}

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, obj[k]]));
}
