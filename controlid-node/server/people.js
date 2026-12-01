/**
 * Cadastro local das pessoas a exportar (matrícula, nome, horário, cartões,
 * tags UHF, QR Codes, PIN e foto) e a sincronização com os equipamentos.
 */

import {
  cardInputToValue,
  CARD_FORMATS,
  CREDENTIAL_LABELS,
  describeCardValue,
  DuplicateCredentialError,
  OnDuplicate,
  explainError,
  isForeignKeyError,
  describeOwner,
} from '../src/index.js';
import { sameInt, toInt64 } from '../src/json.js';
import { HttpError } from './http.js';
import { DEFAULT_SCHEDULE_ID, syncScheduleToDevice, assignUserSchedule, loadDeviceSchedules } from './schedules.js';

const MAX_FACE_BYTES = 2 * 1024 * 1024;

export class PeopleService {
  /**
   * @param {import('./store.js').JsonStore} store  { people: [] }
   * @param {import('./devices.js').DeviceRegistry} devices
   * @param {import('./schedules.js').ScheduleService} schedules
   */
  constructor(store, devices, schedules) {
    this.store = store;
    this.devices = devices;
    this.schedules = schedules;
  }

  /** Matrículas que usam o horário. */
  usingSchedule(scheduleId) {
    return this.store.data.people.filter((p) => scheduleOf(p) === scheduleId).map((p) => p.registration);
  }

  list() {
    return this.store.data.people.map(toPublic);
  }

  find(registration) {
    return this.store.data.people.find((p) => p.registration === String(registration)) ?? null;
  }

  get(registration) {
    const p = this.find(registration);
    if (!p) throw new HttpError(404, `Matrícula ${registration} não cadastrada`);
    return p;
  }

  /** Cria ou atualiza pela matrícula. `originalRegistration` permite trocar a matrícula. */
  async save(input, originalRegistration) {
    const person = normalizePerson(input);
    const key = originalRegistration ?? person.registration;
    const existing = this.find(key);

    if (key !== person.registration && this.find(person.registration)) {
      throw new HttpError(409, `Matrícula ${person.registration} já existe`);
    }
    this.assertNoLocalConflicts(person, key);

    // foto: undefined = manter a atual, null = remover
    if (input.face === undefined) person.face = existing?.face ?? null;

    person.scheduleId = String(input.scheduleId || existing?.scheduleId || DEFAULT_SCHEDULE_ID);
    if (!this.schedules.find(person.scheduleId)) throw new HttpError(400, `Horário ${person.scheduleId} não existe`);

    const now = new Date().toISOString();
    const saved = { ...person, createdAt: existing?.createdAt ?? now, updatedAt: now, syncs: existing?.syncs ?? {} };
    await this.store.update((data) => {
      const i = data.people.findIndex((p) => p.registration === key);
      if (i >= 0) data.people[i] = saved;
      else data.people.push(saved);
    });
    return toPublic(saved);
  }

  async remove(registration) {
    this.get(registration);
    await this.store.update((data) => {
      data.people = data.people.filter((p) => p.registration !== String(registration));
    });
  }

  /** O mesmo cartão/tag/PIN não pode estar em duas pessoas do cadastro local. */
  assertNoLocalConflicts(person, ownKey) {
    for (const other of this.store.data.people) {
      if (other.registration === ownKey) continue;
      for (const c of person.cards) {
        if (other.cards.some((o) => sameInt(o.value, c.value))) {
          throw new HttpError(409, `Cartão ${c.number} já está no cadastro de ${other.name} (matrícula ${other.registration})`);
        }
      }
      for (const t of person.uhfTags) {
        if (other.uhfTags.includes(t)) throw new HttpError(409, `Tag UHF ${t} já está no cadastro de ${other.name} (matrícula ${other.registration})`);
      }
      for (const q of person.qrcodes) {
        if (other.qrcodes.includes(q)) throw new HttpError(409, `QR Code ${q} já está no cadastro de ${other.name} (matrícula ${other.registration})`);
      }
      if (person.pin && other.pin === person.pin) {
        throw new HttpError(409, `PIN já usado por ${other.name} (matrícula ${other.registration})`);
      }
    }
  }

  // ========================================================================
  // Sincronização
  // ========================================================================

  /**
   * Exporta as pessoas para os equipamentos. Cada par pessoa × equipamento é
   * independente: a falha de um não interrompe os outros.
   *
   * @param {string[]} registrations
   * @param {string[]} deviceIds
   * @param {{onDuplicate?: string, prune?: boolean}} opts
   */
  async sync(registrations, deviceIds, { onDuplicate = OnDuplicate.REPORT, prune = true } = {}) {
    if (!Object.values(OnDuplicate).includes(onDuplicate)) throw new HttpError(400, `onDuplicate inválido: ${onDuplicate}`);
    const people = registrations.map((r) => this.get(r));
    deviceIds.forEach((id) => this.devices.get(id));
    const managedNames = this.schedules.list().map((s) => s.name);
    const scheduleResults = [];

    // equipamentos em paralelo, pessoas em sequência dentro de cada equipamento
    const perDevice = await Promise.all(
      deviceIds.map(async (deviceId) => {
        const client = this.devices.client(deviceId);
        // cada horário é enviado uma vez por equipamento, antes do primeiro usuário que o usa
        const scheduleCache = new Map();
        const sendSchedule = (scheduleId) => {
          const schedule = this.schedules.get(scheduleId);
          const run = syncScheduleToDevice(client, schedule);
          scheduleCache.set(scheduleId, run);
          run.then(
            () => scheduleResults.push({ deviceId, scheduleId, ok: true }),
            (err) => scheduleResults.push({ deviceId, scheduleId, ok: false, ...failure(err) }),
          );
          return run;
        };
        const ensureSchedule = (scheduleId) => scheduleCache.get(scheduleId) ?? sendSchedule(scheduleId);

        const attempt = (person) => {
          const ctx = { onDuplicate, prune, ensureSchedule, managedNames, schedule: this.schedules.find(scheduleOf(person)) };
          return syncOne(client, person, ctx).then(
            (report) => ({ deviceId, registration: person.registration, ok: report.ok, report, foreignKey: Boolean(report.schedule?.foreignKey) }),
            (err) => ({ deviceId, registration: person.registration, ok: false, ...failure(err), owner: err.owner, foreignKey: isForeignKeyError(err) }),
          );
        };

        const results = [];
        for (const person of people) {
          let result = await attempt(person);
          // "constraint failed: foreign key constraint failed": ressincroniza os horários
          // do equipamento e o do usuário, e tenta o usuário de novo (uma vez)
          if (result.foreignKey) {
            const recovery = await resyncSchedulesOnDevice(client, this.schedules, scheduleOf(person), sendSchedule);
            result = await attempt(person);
            recovery.retryOk = result.ok;
            recovery.foreignKeyAgain = result.foreignKey;
            result.recovery = recovery;
          }
          delete result.foreignKey;
          if (result.report?.schedule) delete result.report.schedule.foreignKey;
          results.push(result);
        }
        return results;
      }),
    );
    const results = perDevice.flat();
    await this.schedules.recordSyncs(scheduleResults);

    const at = new Date().toISOString();
    await this.store.update((data) => {
      for (const r of results) {
        const p = data.people.find((x) => x.registration === r.registration);
        if (!p) continue;
        p.syncs ??= {};
        const note = r.recovery ? recoveryText(r.recovery) : null;
        const error = r.error ?? summarize(r.report);
        p.syncs[r.deviceId] = { at, ok: r.ok, error: [error, note].filter(Boolean).join(' | ') || null, detail: r.detail ?? detailOf(r.report) };
      }
    });
    return results;
  }

  /** Remove as pessoas (e credenciais/foto) dos equipamentos. */
  async unsync(registrations, deviceIds) {
    const results = [];
    for (const deviceId of deviceIds) {
      const client = this.devices.client(deviceId);
      for (const registration of registrations) {
        try {
          const user = await client.findUserByRegistration(registration);
          if (user) await client.deleteUser(user.id);
          results.push({ deviceId, registration, ok: true, removed: Boolean(user) });
        } catch (err) {
          results.push({ deviceId, registration, ok: false, ...failure(err) });
        }
      }
    }
    await this.store.update((data) => {
      for (const r of results.filter((x) => x.ok)) {
        const p = data.people.find((x) => x.registration === r.registration);
        if (p?.syncs) delete p.syncs[r.deviceId];
      }
    });
    return results;
  }

  /**
   * Traz os usuários do equipamento para o cadastro local.
   * Pessoas que já existem recebem as credenciais que faltam (união).
   */
  async importFromDevice(deviceId) {
    const snapshot = await loadDeviceSnapshot(this.devices.client(deviceId));
    const counts = { created: 0, updated: 0, skipped: [] };

    await this.store.update((data) => {
      for (const u of snapshot.users) {
        if (!u.registration) {
          counts.skipped.push({ id: String(u.id), name: u.name, reason: 'sem matrícula' });
          continue;
        }
        const incoming = {
          registration: String(u.registration),
          name: u.name || String(u.registration),
          cards: u.cards.map((c) => ({ number: describeCardValue(c.value).hex, format: 'raw', value: String(c.value) })),
          uhfTags: u.uhfTags.map((t) => String(t.value)),
          qrcodes: u.qrcodes.map((q) => String(q.value)),
          pin: u.pin ? String(u.pin.value) : '',
          scheduleId: DEFAULT_SCHEDULE_ID,
        };
        const existing = data.people.find((p) => p.registration === incoming.registration);
        if (!existing) {
          const now = new Date().toISOString();
          data.people.push({ ...incoming, face: null, createdAt: now, updatedAt: now, syncs: { [deviceId]: { at: now, ok: true, error: 'importado' } } });
          counts.created++;
          continue;
        }
        const before = JSON.stringify([existing.cards, existing.uhfTags, existing.qrcodes, existing.pin]);
        for (const c of incoming.cards) if (!existing.cards.some((o) => sameInt(o.value, c.value))) existing.cards.push(c);
        for (const t of incoming.uhfTags) if (!existing.uhfTags.includes(t)) existing.uhfTags.push(t);
        for (const q of incoming.qrcodes) if (!existing.qrcodes.includes(q)) existing.qrcodes.push(q);
        if (!existing.pin && incoming.pin) existing.pin = incoming.pin;
        if (JSON.stringify([existing.cards, existing.uhfTags, existing.qrcodes, existing.pin]) !== before) {
          existing.updatedAt = new Date().toISOString();
          counts.updated++;
        }
      }
    });
    return { ...counts, total: snapshot.users.length };
  }
}

// ==========================================================================
// Operações num equipamento
// ==========================================================================

/**
 * Exporta uma pessoa para um equipamento e aplica o horário dela. Com `prune`,
 * remove do usuário no equipamento os cartões/tags/QR/PIN que não estão mais
 * no cadastro local, deixando o equipamento igual ao cadastro.
 */
export async function syncOne(client, person, { onDuplicate, prune, ensureSchedule, managedNames, schedule }) {
  let report;
  try {
    report = await client.exportUser({
      user: { registration: person.registration, name: person.name },
      cards: person.cards.map((c) => toInt64(c.value)),
      uhfTags: person.uhfTags,
      qrcodes: person.qrcodes,
      pin: person.pin || undefined,
      face: person.face ? Buffer.from(person.face, 'base64') : undefined,
      onDuplicate,
    });
  } catch (err) {
    // "Interromper": a mensagem do cartão duplicado também mostra o número como foi cadastrado
    if (err instanceof DuplicateCredentialError && err.owner?.object === 'cards') err.display = cardDisplay(err.owner.value, person);
    throw err;
  }
  for (const c of report.credentials) if (c.object === 'cards') c.display = cardDisplay(c.value, person);

  report.removed = [];
  if (prune) {
    const current = await client.listUserCredentials(report.userId);
    const keep = {
      cards: (v) => person.cards.some((c) => sameInt(c.value, v)),
      uhf_tags: (v) => person.uhfTags.includes(String(v)),
      qrcodes: (v) => person.qrcodes.includes(String(v)),
      pins: (v) => Boolean(person.pin) && String(v) === person.pin,
    };
    for (const [object, rows] of Object.entries(current)) {
      for (const row of rows) {
        if (keep[object](row.value)) continue;
        await client.destroyObjects(object, { id: toInt64(row.id) });
        report.removed.push({ object, value: row.value, ...(object === 'cards' ? { display: cardDisplay(row.value, person) } : {}) });
      }
    }
  }

  try {
    const { accessRuleId } = await ensureSchedule(schedule.id);
    await assignUserSchedule(client, report.userId, accessRuleId, managedNames);
    report.schedule = { status: 'ok', name: schedule.name };
  } catch (err) {
    const { error, detail, known } = failure(err);
    report.schedule = { status: 'error', name: schedule.name, message: error, detail, known, foreignKey: isForeignKeyError(err) };
    report.ok = false;
  }
  return report;
}

/**
 * Tratativa do erro de foreign key: reenvia ao equipamento os horários do cadastro
 * que já existem nele (pelo nome) e o horário do usuário, refazendo time_zones,
 * intervalos, regras de acesso e vínculos com as portas. Os IDs novos substituem
 * os do cache, para os próximos usuários da mesma sincronização.
 *
 * @returns {Promise<{schedules: Array<{name: string, ok: boolean, error?: string, detail?: string}>, error?: string, detail?: string}>}
 */
export async function resyncSchedulesOnDevice(client, scheduleService, personScheduleId, sendSchedule) {
  const recovery = { schedules: [] };
  let onDevice = [];
  try {
    onDevice = await loadDeviceSchedules(client);
  } catch (err) {
    // sem a lista do equipamento, reenvia pelo menos o horário do usuário
    Object.assign(recovery, failure(err));
  }
  const names = new Set(onDevice.map((s) => String(s.name).toLowerCase()));
  const toSend = scheduleService.list().filter((s) => s.id === personScheduleId || names.has(s.name.toLowerCase()));
  for (const s of toSend) {
    try {
      await sendSchedule(s.id);
      recovery.schedules.push({ name: s.name, ok: true });
    } catch (err) {
      recovery.schedules.push({ name: s.name, ok: false, ...failure(err) });
    }
  }
  return recovery;
}

/** Cadastros antigos não têm horário: usam o padrão. */
const scheduleOf = (p) => p.scheduleId ?? DEFAULT_SCHEDULE_ID;

/** Usuários do equipamento com suas credenciais (uma leitura por tabela). */
export async function loadDeviceSnapshot(client) {
  const users = await collect(client.iterateObjects('users'));
  const byUser = new Map(users.map((u) => [String(u.id), { ...u, cards: [], uhfTags: [], qrcodes: [], pin: null }]));

  const tables = { cards: 'cards', uhf_tags: 'uhfTags', qrcodes: 'qrcodes', pins: 'pin' };
  for (const [object, key] of Object.entries(tables)) {
    let rows;
    try {
      rows = await collect(client.iterateObjects(object));
    } catch {
      continue; // objeto não existe neste modelo/firmware
    }
    for (const row of rows) {
      const u = byUser.get(String(row.user_id));
      if (!u) continue;
      if (key === 'pin') u.pin = row;
      else u[key].push(row);
    }
  }
  return { users: [...byUser.values()] };
}

export function deviceUserToPublic(u) {
  return {
    id: String(u.id),
    registration: u.registration ?? '',
    name: u.name ?? '',
    cards: u.cards.map((c) => ({ id: String(c.id), ...describeCardValue(c.value) })),
    uhfTags: u.uhfTags.map((t) => String(t.value)),
    qrcodes: u.qrcodes.map((q) => String(q.value)),
    hasPin: Boolean(u.pin),
  };
}

// ==========================================================================
// Validação
// ==========================================================================

function normalizePerson(input) {
  const registration = String(input?.registration ?? '').trim();
  const name = String(input?.name ?? '').trim();
  if (!registration) throw new HttpError(400, 'Matrícula é obrigatória');
  if (!/^\d+$/.test(registration)) throw new HttpError(400, 'Matrícula deve conter apenas números');
  if (!name) throw new HttpError(400, 'Nome é obrigatório');

  const cards = [];
  for (const c of input.cards ?? []) {
    const format = c.format ?? 'raw';
    if (!CARD_FORMATS[format]) throw new HttpError(400, `Formato de cartão inválido: ${format}`);
    const input = c.number ?? c.hex; // `hex` = nome do campo nas versões anteriores
    let number, value;
    try {
      ({ number, value } = cardInputToValue(input, format));
      value = String(value);
    } catch (err) {
      throw new HttpError(400, `Cartão "${input}" (${CARD_FORMATS[format]}): ${err.message}`);
    }
    if (value === '0') throw new HttpError(400, `Cartão "${input}" resulta em valor 0`);
    if (!cards.some((x) => x.value === value)) cards.push({ number, format, value });
  }

  // EPC UHF costuma ter 96 bits ou mais: não passa pelo limite de 64 bits dos cartões
  const uhfTags = unique((input.uhfTags ?? []).map((t) => {
    const s = String(t).trim().replace(/^0x/i, '').replace(/[\s:-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{1,64}$/.test(s)) throw new HttpError(400, `Tag UHF "${t}": hexadecimal inválido`);
    return s;
  }).filter(Boolean));
  const qrcodes = unique((input.qrcodes ?? []).map((q) => String(q).trim()).filter(Boolean));

  const pin = String(input.pin ?? '').trim();
  if (pin && !/^\d{1,16}$/.test(pin)) throw new HttpError(400, 'PIN deve conter apenas números');

  let face = input.face;
  if (face !== undefined && face !== null) {
    face = String(face).replace(/^data:[^,]*,/, '');
    if (Buffer.from(face, 'base64').length >= MAX_FACE_BYTES) throw new HttpError(400, 'A foto deve ter menos de 2 MB');
  }

  return { registration, name, cards, uhfTags, qrcodes, pin, face };
}

function toPublic(p) {
  const { face, ...rest } = p;
  const cards = p.cards.map(({ hex, ...c }) => ({ ...c, number: c.number ?? hex }));
  return { ...rest, cards, scheduleId: scheduleOf(p), hasFace: Boolean(face) };
}

function summarize(report) {
  if (!report) return null;
  const parts = [];
  if (report.duplicates?.length) {
    parts.push(...report.duplicates.map((d) => `${credentialText(d)} pertence a ${describeOwner(d.owner)}`));
  }
  if (report.face && report.face.status !== 'created') parts.push(`foto: ${report.face.message ?? report.face.status}`);
  if (report.schedule?.status === 'error') parts.push(`horário ${report.schedule.name}: ${report.schedule.message}`);
  return parts.join('; ') || null;
}

/**
 * Cartão como foi cadastrado, para o técnico reconhecer: "201,4321 (Wiegand 26)".
 * Cartão que não está no cadastro (removido do equipamento) não tem formato conhecido:
 * mostra as leituras possíveis, "hex 7BB26E / área,código 0,8106606".
 */
export function cardDisplay(value, person) {
  const card = person?.cards?.find((c) => sameInt(c.value, value));
  if (card) {
    const format = card.format ?? 'raw';
    return `${card.number ?? card.hex} (${CARD_FORMATS[format] ?? format})`;
  }
  try {
    const d = describeCardValue(value);
    return `hex ${d.hex} / área,código ${d.wiegand}`;
  } catch {
    return null;
  }
}

/** "Cartão 201,4321 (Wiegand 26) – 863288430817"; outras credenciais: "QR Code abc". */
export function credentialText(c) {
  const label = CREDENTIAL_LABELS[c.object] ?? c.object;
  const value = c.object === 'pins' ? '****' : String(c.value);
  return c.display ? `${label} ${c.display} – ${value}` : `${label} ${value}`;
}

/** Resumo da tratativa de foreign key, para o histórico de sincronização. */
export function recoveryText(rec) {
  const sent = rec.schedules.filter((s) => s.ok).map((s) => s.name);
  const failed = rec.schedules.filter((s) => !s.ok).map((s) => s.name);
  const parts = [`erro de foreign key: horários ressincronizados (${sent.join(', ') || 'nenhum'})`];
  if (failed.length) parts.push(`falharam: ${failed.join(', ')}`);
  parts.push(rec.retryOk ? 'nova tentativa concluída' : 'nova tentativa também falhou');
  return parts.join('; ');
}

/** Campos de erro dos resultados: mensagem da tratativa, detalhe do módulo e se há tratativa. */
export function failure(err) {
  const { message, detail, known } = explainError(err);
  return { error: message, detail, known };
}

/** Detalhes técnicos (resposta do módulo) das falhas parciais de um relatório. */
function detailOf(report) {
  if (!report) return null;
  const parts = [];
  if (report.face?.detail && report.face.status !== 'created') parts.push(`foto: ${report.face.detail}`);
  if (report.schedule?.detail) parts.push(`horário: ${report.schedule.detail}`);
  return parts.join(' | ') || null;
}

const unique = (arr) => [...new Set(arr)];

async function collect(iter) {
  const out = [];
  for await (const x of iter) out.push(x);
  return out;
}
