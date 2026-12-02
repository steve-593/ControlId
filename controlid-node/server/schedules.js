/**
 * Horários de acesso e a sincronização com os equipamentos.
 *
 * Na Access API um horário é um `time_zones` com vários `time_spans`
 * (início/fim em segundos desde a meia-noite, dias da semana e feriados 1–3).
 * Para valer para um usuário, o horário precisa estar numa regra de acesso:
 *
 *   access_rules ── access_rule_time_zones ── time_zones ── time_spans
 *        │
 *        ├── user_access_rules ── users
 *        └── portal_access_rules ── portals   (qual porta a regra libera)
 *
 * Cada horário local vira, no equipamento, um time_zone e uma access_rule
 * (tipo 1, permissão) com o mesmo nome. O nome é a chave entre o cadastro
 * local e o equipamento.
 */

import { randomUUID } from 'node:crypto';
import { sameInt, toInt64 } from '../src/json.js';
import { HttpError } from './http.js';
import { explainError } from '../src/index.js';

export const DAY_KEYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'hol1', 'hol2', 'hol3']);

const ALL_DAYS = Object.fromEntries(DAY_KEYS.map((k) => [k, true]));

/** Horários padrão da Control iD. Sempre existem e não podem ser alterados nem excluídos. */
export const DEFAULT_SCHEDULES = Object.freeze([
  { id: '24h', name: '24 horas', builtin: true, spans: [{ start: '00:00', end: '23:59', ...ALL_DAYS }] },
  { id: 'sem-acesso', name: 'Sem acesso', builtin: true, spans: [] }, // nenhum intervalo = nunca libera
]);

export const DEFAULT_SCHEDULE_ID = '24h';

export class ScheduleService {
  /**
   * @param {import('./store.js').JsonStore} store  { schedules: [] }
   * @param {import('./devices.js').DeviceRegistry} devices
   */
  constructor(store, devices) {
    this.store = store;
    this.devices = devices;
  }

  /** Garante os horários padrão (inclusive se alguém apagou do arquivo). */
  async ensureDefaults() {
    const missing = DEFAULT_SCHEDULES.filter((d) => !this.store.data.schedules.some((s) => s.id === d.id));
    const changed = DEFAULT_SCHEDULES.filter((d) => {
      const s = this.store.data.schedules.find((x) => x.id === d.id);
      return s && JSON.stringify({ ...s, syncs: undefined }) !== JSON.stringify({ ...d, syncs: undefined });
    });
    if (!missing.length && !changed.length) return;
    await this.store.update((data) => {
      // de trás para frente: o unshift deixa os padrões no topo, na ordem de DEFAULT_SCHEDULES
      for (const d of [...DEFAULT_SCHEDULES].reverse()) {
        const i = data.schedules.findIndex((s) => s.id === d.id);
        const merged = { ...structuredClone(d), syncs: data.schedules[i]?.syncs ?? {} };
        if (i >= 0) data.schedules[i] = merged;
        else data.schedules.unshift(merged);
      }
    });
  }

  list() {
    return this.store.data.schedules;
  }

  find(id) {
    return this.store.data.schedules.find((s) => s.id === id) ?? null;
  }

  get(id) {
    const s = this.find(id);
    if (!s) throw new HttpError(404, `Horário ${id} não encontrado`);
    return s;
  }

  /** @param {{allowEmpty?: boolean, syncs?: object}} [opts]  usados na importação do equipamento */
  async save(input, id, { allowEmpty = false, syncs } = {}) {
    const current = id ? this.get(id) : null;
    if (current?.builtin) throw new HttpError(400, `"${current.name}" é um horário padrão e não pode ser alterado`);
    const schedule = normalizeSchedule(input, { allowEmpty });
    const clash = this.store.data.schedules.find((s) => s.id !== id && s.name.toLowerCase() === schedule.name.toLowerCase());
    if (clash) throw new HttpError(409, `Já existe um horário chamado "${clash.name}"`);

    const saved = { id: current?.id ?? randomUUID(), ...schedule, builtin: false, updatedAt: new Date().toISOString(), syncs: syncs ?? current?.syncs ?? {} };
    await this.store.update((data) => {
      const i = data.schedules.findIndex((s) => s.id === saved.id);
      if (i >= 0) data.schedules[i] = saved;
      else data.schedules.push(saved);
    });
    return saved;
  }

  /** @param {(id: string) => string[]} usedBy  matrículas que usam o horário */
  async remove(id, usedBy) {
    const s = this.get(id);
    if (s.builtin) throw new HttpError(400, `"${s.name}" é um horário padrão e não pode ser excluído`);
    const users = usedBy(id);
    if (users.length) {
      throw new HttpError(409, `"${s.name}" está em uso por ${users.length} usuário(s) (matrícula ${users.slice(0, 5).join(', ')}${users.length > 5 ? '…' : ''})`);
    }
    await this.store.update((data) => {
      data.schedules = data.schedules.filter((x) => x.id !== id);
    });
  }

  /** Envia horários para equipamentos (cada par independente). */
  async sync(scheduleIds, deviceIds) {
    const schedules = scheduleIds.map((id) => this.get(id));
    deviceIds.forEach((id) => this.devices.get(id));

    const results = (
      await Promise.all(
        deviceIds.map(async (deviceId) => {
          const client = this.devices.client(deviceId);
          const out = [];
          for (const s of schedules) {
            out.push(
              await syncScheduleToDevice(client, s).then(
                (r) => ({ deviceId, scheduleId: s.id, ok: true, ...r }),
                (err) => {
                  const { message, detail, known } = explainError(err);
                  return { deviceId, scheduleId: s.id, ok: false, error: message, detail, known };
                },
              ),
            );
          }
          return out;
        }),
      )
    ).flat();
    await this.recordSyncs(results);
    return results;
  }

  /**
   * Consulta os horários cadastrados no equipamento e compara com o cadastro local.
   *
   * Para cada time_zone: intervalos, regras de acesso que o usam, quantos
   * usuários têm essas regras e a situação em relação ao cadastro (pelo nome):
   *   igual       mesmo nome e mesmos intervalos
   *   diferente   mesmo nome, intervalos diferentes (sincronize para corrigir)
   *   null        só existe no equipamento
   *
   * @returns {Promise<{schedules: object[], missing: {id: string, name: string}[]}>}
   *   missing: horários do cadastro que não estão no equipamento
   */
  async consultDevice(deviceId) {
    const client = this.devices.client(deviceId);
    const optional = (object) => client.loadObjects(object).catch(() => []); // modelos sem o objeto
    const [zones, spans, ruleZones, rules, userRules] = await Promise.all([
      client.loadObjects('time_zones'),
      client.loadObjects('time_spans'),
      optional('access_rule_time_zones'),
      optional('access_rules'),
      optional('user_access_rules'),
    ]);

    const byName = new Map(this.list().map((s) => [s.name.toLowerCase(), s]));
    const seen = new Set();
    const schedules = zones
      .map((z) => {
        const zoneSpans = spans.filter((s) => sameInt(s.time_zone_id, z.id));
        const zoneRules = rules
          .filter((r) => ruleZones.some((l) => sameInt(l.time_zone_id, z.id) && sameInt(l.access_rule_id, r.id)))
          .map((r) => ({ id: String(r.id), name: r.name, type: Number(r.type) }));
        const users = new Set(userRules.filter((u) => zoneRules.some((r) => sameInt(u.access_rule_id, r.id))).map((u) => String(u.user_id)));

        const local = byName.get(String(z.name ?? '').toLowerCase());
        if (local) seen.add(local.id);
        const status = local ? (spansKey(local.spans.map(spanToDevice)) === spansKey(zoneSpans) ? 'igual' : 'diferente') : null;

        return {
          id: String(z.id),
          name: z.name,
          spans: zoneSpans.map(spanFromDevice),
          rules: zoneRules,
          users: users.size,
          local: local ? { id: local.id, name: local.name, status } : null,
        };
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR'));

    const missing = this.list().filter((s) => !seen.has(s.id)).map((s) => ({ id: s.id, name: s.name }));
    return { schedules, missing };
  }

  /**
   * Importa para o cadastro horários que existem só no equipamento.
   * Intervalos sem nenhum dia marcado são descartados (nunca valem); um horário
   * sem intervalos é importado assim mesmo (bloqueia sempre, como "Sem acesso").
   *
   * @param {string[]} [zoneIds]  ids de time_zones; vazio = todos os que estão só no equipamento
   */
  async importFromDevice(deviceId, zoneIds = []) {
    const { schedules } = await this.consultDevice(deviceId);
    const wanted = new Set(zoneIds.map(String));
    const candidates = schedules.filter((z) => (wanted.size ? wanted.has(z.id) : !z.local));
    for (const id of wanted) {
      if (!schedules.some((z) => z.id === id)) throw new HttpError(404, `Horário ${id} não encontrado no equipamento`);
    }

    const imported = [];
    const skipped = [];
    for (const z of candidates) {
      if (z.local) {
        skipped.push({ zoneId: z.id, name: z.name, error: `Já existe no cadastro como "${z.local.name}"` });
        continue;
      }
      try {
        const spans = z.spans.filter((s) => DAY_KEYS.some((k) => s[k]));
        const at = new Date().toISOString();
        const saved = await this.save({ name: z.name, spans }, undefined, {
          allowEmpty: true,
          syncs: { [deviceId]: { at, ok: true, error: null, detail: null } },
        });
        imported.push({ zoneId: z.id, name: saved.name, id: saved.id, spans: spans.length, dropped: z.spans.length - spans.length });
      } catch (err) {
        skipped.push({ zoneId: z.id, name: z.name, error: err.message });
      }
    }
    return { imported, skipped };
  }

  async recordSyncs(results) {
    if (!results.length) return;
    const at = new Date().toISOString();
    await this.store.update((data) => {
      for (const r of results) {
        const s = data.schedules.find((x) => x.id === r.scheduleId);
        if (!s) continue;
        s.syncs ??= {};
        s.syncs[r.deviceId] = { at, ok: r.ok, error: r.error ?? null, detail: r.detail ?? null };
      }
    });
  }
}

// ==========================================================================
// Operações no equipamento
// ==========================================================================

/**
 * Cria ou atualiza o horário no equipamento: time_zone + time_spans,
 * access_rule de permissão, vínculo regra↔horário e regra↔todas as portas.
 * @returns {Promise<{timeZoneId: number, accessRuleId: number, portals: number}>}
 */
export async function syncScheduleToDevice(client, schedule) {
  const timeZoneId = await upsertByName(client, 'time_zones', schedule.name, {});

  // intervalos: substitui todos (é mais simples e evita sobras)
  await client.destroyObjects('time_spans', { time_zone_id: toInt64(timeZoneId) });
  const spans = schedule.spans.map((s) => ({ time_zone_id: toInt64(timeZoneId), ...spanToDevice(s) }));
  if (spans.length) await client.createObjects('time_spans', spans);

  const accessRuleId = await upsertByName(client, 'access_rules', schedule.name, { type: 1, priority: 0 });

  const links = await client.loadObjects('access_rule_time_zones', { where: { access_rule_id: toInt64(accessRuleId) } });
  for (const l of links) {
    if (!sameInt(l.time_zone_id, timeZoneId)) {
      await client.destroyObjects('access_rule_time_zones', { access_rule_id: toInt64(accessRuleId), time_zone_id: toInt64(l.time_zone_id) });
    }
  }
  if (!links.some((l) => sameInt(l.time_zone_id, timeZoneId))) {
    await client.createObjects('access_rule_time_zones', [{ access_rule_id: toInt64(accessRuleId), time_zone_id: toInt64(timeZoneId) }]);
  }

  const portals = await linkAllPortals(client, accessRuleId);
  return { timeZoneId, accessRuleId, portals };
}

/**
 * Deixa o usuário com a regra do horário escolhido. Remove do usuário só as
 * regras que correspondem a horários do cadastro local (as demais regras do
 * equipamento, criadas por outro sistema ou à mão, ficam intactas).
 *
 * @param {string[]} managedNames  nomes de todos os horários locais
 */
export async function assignUserSchedule(client, userId, accessRuleId, managedNames) {
  const current = await client.loadObjects('user_access_rules', { where: { user_id: toInt64(userId) } });
  const managedRuleIds = new Set();
  if (current.length) {
    const rules = await client.loadObjects('access_rules');
    const names = new Set(managedNames.map((n) => n.toLowerCase()));
    for (const r of rules) if (names.has(String(r.name).toLowerCase())) managedRuleIds.add(String(r.id));
  }
  let has = false;
  for (const link of current) {
    if (sameInt(link.access_rule_id, accessRuleId)) {
      has = true;
    } else if (managedRuleIds.has(String(link.access_rule_id))) {
      await client.destroyObjects('user_access_rules', { user_id: toInt64(userId), access_rule_id: toInt64(link.access_rule_id) });
    }
  }
  if (!has) await client.createObjects('user_access_rules', [{ user_id: toInt64(userId), access_rule_id: toInt64(accessRuleId) }]);
}

/** Horários existentes no equipamento (para consulta). */
export async function loadDeviceSchedules(client) {
  const [zones, spans] = await Promise.all([client.loadObjects('time_zones'), client.loadObjects('time_spans')]);
  return zones.map((z) => ({
    id: String(z.id),
    name: z.name,
    spans: spans.filter((s) => sameInt(s.time_zone_id, z.id)).map(spanFromDevice),
  }));
}

async function upsertByName(client, object, name, extra) {
  const [row] = await client.loadObjects(object, { where: { name }, limit: 1 });
  if (row) {
    const differs = Object.entries(extra).some(([k, v]) => !sameInt(row[k], v));
    if (differs) await client.modifyObjects(object, extra, { id: toInt64(row.id) });
    return row.id;
  }
  const [id] = await client.createObjects(object, [{ name, ...extra }]);
  return id;
}

async function linkAllPortals(client, accessRuleId) {
  let portals;
  try {
    portals = await client.loadObjects('portals');
  } catch {
    return 0; // modelo sem o objeto portals
  }
  const links = await client.loadObjects('portal_access_rules', { where: { access_rule_id: toInt64(accessRuleId) } });
  const missing = portals.filter((p) => !links.some((l) => sameInt(l.portal_id, p.id)));
  if (missing.length) {
    await client.createObjects('portal_access_rules', missing.map((p) => ({ portal_id: toInt64(p.id), access_rule_id: toInt64(accessRuleId) })));
  }
  return portals.length;
}

// ==========================================================================
// Conversões e validação
// ==========================================================================

/** "08:30" -> 30600. Fim do intervalo inclui o minuto todo: "23:59" -> 86399. */
export function timeToSeconds(hhmm, { end = false } = {}) {
  const m = String(hhmm ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new HttpError(400, `Hora inválida: "${hhmm}" (use HH:MM)`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + (end ? 59 : 0);
}

export function secondsToTime(sec) {
  const s = Math.max(0, Math.min(86399, Number(sec)));
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

export function spanToDevice(span) {
  return {
    start: timeToSeconds(span.start),
    end: timeToSeconds(span.end, { end: true }),
    ...Object.fromEntries(DAY_KEYS.map((k) => [k, span[k] ? 1 : 0])),
  };
}

function spanFromDevice(s) {
  return {
    start: secondsToTime(s.start),
    end: secondsToTime(s.end),
    ...Object.fromEntries(DAY_KEYS.map((k) => [k, Number(s[k]) === 1])),
  };
}

/**
 * Chave para comparar listas de intervalos no formato do equipamento (ordem não importa).
 * Intervalos sem nenhum dia marcado nunca valem e ficam de fora.
 */
function spansKey(spans) {
  return spans
    .filter((s) => DAY_KEYS.some((k) => Number(s[k]) === 1))
    .map((s) => [Number(s.start), Number(s.end), ...DAY_KEYS.map((k) => (Number(s[k]) === 1 ? 1 : 0))].join(','))
    .sort()
    .join('|');
}

function normalizeSchedule(input, { allowEmpty = false } = {}) {
  const name = String(input?.name ?? '').trim();
  if (!name) throw new HttpError(400, 'Nome do horário é obrigatório');
  if (name.length > 64) throw new HttpError(400, 'Nome do horário com mais de 64 caracteres');
  const spans = (input.spans ?? []).map((s, i) => {
    const span = { start: String(s.start ?? '').trim(), end: String(s.end ?? '').trim(), ...Object.fromEntries(DAY_KEYS.map((k) => [k, Boolean(s[k])])) };
    const a = timeToSeconds(span.start);
    const b = timeToSeconds(span.end, { end: true });
    if (b <= a) throw new HttpError(400, `Intervalo ${i + 1}: o fim (${span.end}) deve ser depois do início (${span.start})`);
    if (!DAY_KEYS.some((k) => span[k])) throw new HttpError(400, `Intervalo ${i + 1}: marque ao menos um dia`);
    return span;
  });
  if (!spans.length && !allowEmpty) throw new HttpError(400, 'Inclua ao menos um intervalo (para bloquear tudo, use o horário padrão "Sem acesso")');
  return { name, spans };
}
