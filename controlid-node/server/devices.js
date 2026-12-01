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
   * @param {{logger?: any, timeout?: number, companies?: import('./companies.js').CompanyService}} [opts]
   */
  constructor(store, { logger, timeout, companies } = {}) {
    this.store = store;
    this.companies = companies;
    this.logger = logger;
    this.timeout = timeout;
    /** @type {Map<string, ControlIdClient>} */
    this.clients = new Map();
  }

  /**
   * @param {{companyId?: string|null, search?: string}} [filter]
   *   companyId: '' ou undefined = todas; 'none' = sem empresa; outro = só daquela empresa
   *   search: parte do nome, do endereço ou do nome/ID da empresa
   */
  list({ companyId, search } = {}) {
    const term = String(search ?? '').trim().toLowerCase();
    return this.store.data.devices
      .filter((d) => {
        if (!companyId) return true;
        if (companyId === 'none') return !d.companyId;
        return d.companyId === companyId;
      })
      .map((d) => this.toPublic(d))
      .filter((d) => !term || [d.name, d.host, d.companyId, d.companyName].some((v) => v?.toLowerCase().includes(term)));
  }

  /** Nomes dos equipamentos vinculados à empresa. */
  namesOfCompany(companyId) {
    return this.store.data.devices.filter((d) => d.companyId === companyId).map((d) => d.name);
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
      companyId: d.companyId ?? null,
      companyName: d.companyId ? (this.companies?.find(d.companyId)?.name ?? null) : null,
      login: d.login,
      hasPassword: Boolean(d.password),
      loggedIn: Boolean(client?.isLoggedIn),
      lastLoginAt: d.lastLoginAt ?? null,
    };
  }

  async create({ name, host, login, password, companyId }) {
    const device = validate({ id: randomUUID(), name, host, login, password, companyId: this.checkCompany(companyId) });
    await this.store.update((data) => data.devices.push(device));
    return this.toPublic(device);
  }

  async update(id, patch) {
    const current = this.get(id);
    const next = validate({
      ...current,
      ...pick(patch, ['name', 'host', 'login']),
      // companyId ausente = manter; vazio/null = sem empresa
      companyId: patch.companyId === undefined ? current.companyId : this.checkCompany(patch.companyId),
      // senha vazia na edição = manter a atual
      password: patch.password ? patch.password : current.password,
    });
    await this.dropClient(id);
    await this.store.update((data) => {
      data.devices[data.devices.findIndex((d) => d.id === id)] = next;
    });
    return this.toPublic(next);
  }

  /** '' / null = sem empresa. Senão, a empresa precisa existir. */
  checkCompany(companyId) {
    const id = String(companyId ?? '').trim();
    if (!id) return null;
    if (!this.companies?.exists(id)) throw new HttpError(400, `Empresa ${id} não encontrada`);
    return id;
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
    ...(d.companyId ? { companyId: d.companyId } : {}),
    login: String(d.login ?? '').trim() || 'admin',
    password: d.password ? String(d.password) : 'admin',
    ...(d.lastLoginAt ? { lastLoginAt: d.lastLoginAt } : {}),
  };
}

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, obj[k]]));
}
