/**
 * Cadastro de empresas. Cada equipamento pode pertencer a uma empresa,
 * o que permite listar os equipamentos de uma empresa específica.
 *
 * O ID é informado manualmente na criação e não muda depois
 * (os equipamentos guardam o ID da empresa).
 */

import { HttpError } from './http.js';

const ID_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

export class CompanyService {
  /**
   * @param {import('./store.js').JsonStore} store  { companies: [] }
   */
  constructor(store) {
    this.store = store;
  }

  list() {
    return [...this.store.data.companies].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  find(id) {
    if (id === undefined || id === null) return null;
    return this.store.data.companies.find((c) => c.id === String(id)) ?? null;
  }

  get(id) {
    const c = this.find(id);
    if (!c) throw new HttpError(404, `Empresa ${id} não encontrada`);
    return c;
  }

  exists(id) {
    return Boolean(this.find(id));
  }

  async create(input) {
    const id = normalizeId(input?.id);
    const name = normalizeName(input?.name);
    if (this.find(id)) throw new HttpError(409, `Já existe uma empresa com o ID "${id}"`);
    this.checkNameClash(name);
    const company = { id, name, createdAt: new Date().toISOString() };
    await this.store.update((data) => data.companies.push(company));
    return company;
  }

  /** Só o nome pode ser alterado; o ID é fixo. */
  async update(id, input) {
    const current = this.get(id);
    if (input?.id !== undefined && String(input.id).trim() !== current.id) {
      throw new HttpError(400, 'O ID da empresa não pode ser alterado');
    }
    const name = normalizeName(input?.name);
    this.checkNameClash(name, current.id);
    const next = { ...current, name };
    await this.store.update((data) => {
      data.companies[data.companies.findIndex((c) => c.id === current.id)] = next;
    });
    return next;
  }

  /** @param {(id: string) => string[]} devicesOf  nomes dos equipamentos da empresa */
  async remove(id, devicesOf) {
    const c = this.get(id);
    const devices = devicesOf(c.id);
    if (devices.length) {
      throw new HttpError(409, `"${c.name}" tem ${devices.length} equipamento(s) vinculado(s) (${devices.slice(0, 5).join(', ')}${devices.length > 5 ? '…' : ''}). Desvincule-os antes de excluir.`);
    }
    await this.store.update((data) => {
      data.companies = data.companies.filter((x) => x.id !== c.id);
    });
  }

  checkNameClash(name, ignoreId) {
    const clash = this.store.data.companies.find((c) => c.id !== ignoreId && c.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new HttpError(409, `Já existe uma empresa chamada "${clash.name}" (ID ${clash.id})`);
  }
}

function normalizeId(value) {
  const id = String(value ?? '').trim();
  if (!id) throw new HttpError(400, 'ID da empresa é obrigatório');
  if (!ID_PATTERN.test(id)) throw new HttpError(400, 'ID da empresa: use até 32 letras, números, ponto, hífen ou sublinhado');
  return id;
}

function normalizeName(value) {
  const name = String(value ?? '').trim();
  if (!name) throw new HttpError(400, 'Nome da empresa é obrigatório');
  if (name.length > 100) throw new HttpError(400, 'Nome da empresa com mais de 100 caracteres');
  return name;
}
