// Interface web da integração Control iD.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = { config: null, devices: [], people: [], schedules: [], selected: new Set(), selectedSchedules: new Set() };

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

async function api(method, url, body) {
  const resp = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw Object.assign(new Error(data.error ?? `HTTP ${resp.status}`), data);
  return data;
}

/**
 * Aviso no canto da tela. Em erros, `detail` traz a resposta original do módulo.
 * Erros ficam mais tempo na tela e fecham com um clique.
 */
function toast(message, type = 'ok', detail = null) {
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.innerHTML = `<div>${esc(message)}</div>${detail ? errorDetailHtml(detail) : ''}`;
  el.title = 'Clique para fechar';
  el.addEventListener('click', (e) => { if (!e.target.closest('details')) el.remove(); });
  $('#toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? (detail ? 20000 : 9000) : 4000);
}

/** Bloco recolhível com a resposta do módulo, para investigação. */
function errorDetailHtml(detail) {
  return `<details class="err-detail"><summary>Detalhe técnico (resposta do módulo)</summary><code>${esc(detail)}</code></details>`;
}

/** Mensagem da tratativa + detalhe técnico, para os resultados na tela. */
function errorHtml(message, detail) {
  return `${esc(message)}${detail ? errorDetailHtml(detail) : ''}`;
}

/** Texto para tooltip (title) com mensagem e detalhe. */
const errorTitle = (message, detail) => [message, detail ? `Detalhe: ${detail}` : ''].filter(Boolean).join('\n');

/** Desabilita o botão enquanto a ação roda e mostra o erro, se houver. */
async function busy(button, fn) {
  const label = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Aguarde…'; }
  try {
    return await fn();
  } catch (err) {
    toast(err.message, 'error', err.detail);
  } finally {
    if (button) { button.disabled = false; button.textContent = label; }
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR') : '');

const WIEGAND_FACILITY_BITS = { w26: 8, w34: 16 };

/**
 * Número digitado -> value da API, igual a cardInputToValue (src/card.js).
 * Só para pré-visualização: quem valida de verdade é o servidor.
 */
function cardToValue(input, format) {
  const bits = WIEGAND_FACILITY_BITS[format];
  if (!bits) return hexToValue(input, format);
  const s = String(input).trim();
  if (!s) return null;
  const m = s.match(/^(\d+)\s*[,./; ]\s*(\d+)$/);
  if (!m) throw new Error('use área,código em decimal (ex.: 123,45678)');
  const facility = BigInt(m[1]);
  const code = BigInt(m[2]);
  if (facility >= 1n << BigInt(bits)) throw new Error(`área acima de ${(1n << BigInt(bits)) - 1n}`);
  if (code > 0xffffn) throw new Error('código acima de 65535');
  return (facility << 32n) + code;
}

/** Leitura de um hexadecimal (src/card.js hexToCardValue), usada no conversor e nos formatos Hex. */
function hexToValue(hex, format) {
  const h = String(hex).trim().replace(/^0x/i, '').replace(/[\s:-]/g, '').toUpperCase();
  if (!h) return null;
  if (!/^[0-9A-F]+$/.test(h)) throw new Error('hex inválido');
  if (h.length > 16) throw new Error('mais de 64 bits');
  const n = BigInt(`0x${h}`);
  const wiegand = (max) => {
    if (n > max) throw new Error('não cabe no formato');
    return ((n >> 16n) << 32n) + (n & 0xffffn);
  };
  switch (format) {
    case 'raw': return n;
    case 'raw_rev': return BigInt(`0x${(h.length % 2 ? `0${h}` : h).match(/../g).reverse().join('')}`);
    case 'w26': return wiegand(0xffffffn);
    case 'w34': return wiegand(0xffffffffn);
    default: throw new Error('formato desconhecido');
  }
}
const wiegandOf = (v) => `${v >> 32n},${v & 0xffffffffn}`;

function fillFormatSelect(select, value = 'raw') {
  select.innerHTML = Object.entries(state.config.cardFormats)
    .map(([k, label]) => `<option value="${k}">${esc(label)}</option>`).join('');
  select.value = value;
}

/** Placeholder do campo de número conforme o tipo escolhido. */
function syncPlaceholder(select, input) {
  input.placeholder = state.config.cardFormatExamples[select.value] ?? '';
  input.inputMode = WIEGAND_FACILITY_BITS[select.value] ? 'numeric' : 'text';
}

// ---------------------------------------------------------------------------
// Abas
// ---------------------------------------------------------------------------

$$('.tabs button').forEach((btn) =>
  btn.addEventListener('click', () => {
    $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
    $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${btn.dataset.tab}`));
    history.replaceState(null, '', `#${btn.dataset.tab}`);
    try { localStorage.setItem('tab', btn.dataset.tab); } catch {}
  }),
);

// ---------------------------------------------------------------------------
// Equipamentos
// ---------------------------------------------------------------------------

async function loadDevices() {
  state.devices = await api('GET', '/api/devices');
  renderDevices();
  renderDeviceChoices();
}

function renderDevices() {
  const list = $('#device-list');
  if (!state.devices.length) {
    list.innerHTML = '<p class="empty">Nenhum equipamento cadastrado.</p>';
    return;
  }
  list.innerHTML = state.devices.map((d) => `
    <div class="device" data-id="${d.id}">
      <div>
        <strong>${esc(d.name)}</strong>
        <span class="badge ${d.loggedIn ? 'on' : 'off'}" data-badge>${d.loggedIn ? 'sessão aberta' : 'desconectado'}</span>
        <div class="meta">${esc(d.host)} · usuário ${esc(d.login)}${d.lastLoginAt ? ` · último login ${fmtDate(d.lastLoginAt)}` : ''}</div>
      </div>
      <div class="actions">
        ${d.loggedIn
          ? '<button class="small" data-act="logout">Logout</button>'
          : '<button class="small primary" data-act="login">Login</button>'}
        <button class="small ghost" data-act="status">Verificar sessão</button>
        <button class="small ghost" data-act="door">Abrir porta</button>
        <button class="small ghost" data-act="edit">Editar</button>
        <button class="small ghost danger" data-act="delete">Excluir</button>
      </div>
    </div>`).join('');
}

$('#device-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.closest('.device').dataset.id;
  const device = state.devices.find((d) => d.id === id);
  const act = btn.dataset.act;

  if (act === 'edit') return editDevice(device);

  busy(btn, async () => {
    if (act === 'login') {
      await api('POST', `/api/devices/${id}/login`);
      toast(`Login realizado em ${device.name}`);
    } else if (act === 'logout') {
      await api('POST', `/api/devices/${id}/logout`);
      toast(`Logout realizado em ${device.name}`);
    } else if (act === 'status') {
      const s = await api('GET', `/api/devices/${id}/status`);
      toast(s.sessionValid ? `${device.name}: sessão válida` : `${device.name}: sem sessão válida`, s.sessionValid ? 'ok' : 'error');
    } else if (act === 'door') {
      const door = prompt('Número da porta/relé:', '1');
      if (!door) return;
      await api('POST', `/api/devices/${id}/open-door`, { door: Number(door) });
      toast('Comando de abertura enviado');
    } else if (act === 'delete') {
      if (!confirm(`Excluir o equipamento "${device.name}" do sistema? (os usuários no equipamento não são apagados)`)) return;
      await api('DELETE', `/api/devices/${id}`);
      toast('Equipamento excluído');
    }
    await loadDevices();
  });
});

function editDevice(d) {
  const f = $('#device-form');
  f.id.value = d.id;
  f.name.value = d.name;
  f.host.value = d.host;
  f.login.value = d.login;
  f.password.value = '';
  $('#device-form-title').textContent = `Editar ${d.name}`;
  $('#device-pass-hint').hidden = false;
  $('#device-cancel').hidden = false;
  f.name.focus();
}

function resetDeviceForm() {
  const f = $('#device-form');
  f.reset();
  f.id.value = '';
  $('#device-form-title').textContent = 'Novo equipamento';
  $('#device-pass-hint').hidden = true;
  $('#device-cancel').hidden = true;
}

$('#device-cancel').addEventListener('click', resetDeviceForm);
$('#device-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { name: f.name.value, host: f.host.value, login: f.login.value, password: f.password.value };
  busy(f.querySelector('[type=submit]'), async () => {
    if (f.id.value) await api('PUT', `/api/devices/${f.id.value}`, body);
    else await api('POST', '/api/devices', body);
    toast('Equipamento salvo');
    resetDeviceForm();
    await loadDevices();
  });
});

/** Seleção de equipamentos na sincronização e na consulta. */
function renderDeviceChoices() {
  for (const box of ['#sync-devices', '#schedule-devices', '#mon-devices']) {
    const checked = new Set($$(`${box} input:checked`).map((i) => i.value));
    $(box).innerHTML = state.devices.length
      ? state.devices.map((d) => `<label><input type="checkbox" value="${d.id}" ${checked.has(d.id) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('')
      : '<span class="hint">Cadastre um equipamento primeiro.</span>';
  }

  const liveSel = $('#live-device');
  const liveCurrent = liveSel.value;
  liveSel.innerHTML = `<option value="">Todos os equipamentos</option>${state.devices.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}`;
  liveSel.value = state.devices.some((d) => d.id === liveCurrent) ? liveCurrent : '';

  for (const sel of [$('#du-device'), $('#sd-device'), $('#sys-device'), $('#mon-device')]) {
    const current = sel.value;
    sel.innerHTML = state.devices.map((d) => `<option value="${d.id}">${esc(d.name)} (${esc(d.host)})</option>`).join('');
    if (state.devices.some((d) => d.id === current)) sel.value = current;
  }
}

// ---------------------------------------------------------------------------
// Usuários (cadastro local)
// ---------------------------------------------------------------------------

function addCardRow(card = { number: '', format: 'raw' }) {
  const row = $('#card-row').content.firstElementChild.cloneNode(true);
  const number = $('.card-number', row);
  const format = $('.card-format', row);
  const preview = $('.card-preview', row);
  fillFormatSelect(format, card.format);
  number.value = card.number ?? '';
  const update = () => {
    syncPlaceholder(format, number);
    try {
      const v = cardToValue(number.value, format.value);
      preview.textContent = v === null ? '' : `grava ${v} · área,código ${wiegandOf(v)}`;
      preview.style.color = '';
    } catch (err) {
      preview.textContent = err.message;
      preview.style.color = 'var(--danger)';
    }
  };
  number.addEventListener('input', update);
  format.addEventListener('change', () => {
    update();
    number.focus();
  });
  $('.remove', row).addEventListener('click', () => row.remove());
  update();
  $('#cards').append(row);
  return row;
}

function addUhfRow(value = '') {
  const row = $('#uhf-row').content.firstElementChild.cloneNode(true);
  $('.uhf-hex', row).value = value;
  $('.remove', row).addEventListener('click', () => row.remove());
  $('#uhf').append(row);
}

$('#add-card').addEventListener('click', () => $('.card-number', addCardRow()).focus());
$('#add-uhf').addEventListener('click', () => { addUhfRow(); $$('#uhf .uhf-hex').at(-1).focus(); });

let facePayload; // undefined = manter, null = remover, string = nova (base64)

$('#person-form').face.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size >= 2 * 1024 * 1024) {
    toast('A foto deve ter menos de 2 MB', 'error');
    e.target.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    facePayload = reader.result;
    $('#face-preview').src = reader.result;
    $('#face-preview').hidden = false;
  };
  reader.readAsDataURL(file);
});

function resetPersonForm() {
  const f = $('#person-form');
  f.reset();
  f.original.value = '';
  facePayload = undefined;
  $('#cards').innerHTML = '';
  $('#uhf').innerHTML = '';
  $('#face-preview').hidden = true;
  $('#face-remove-wrap').hidden = true;
  $('#person-form-title').textContent = 'Novo usuário';
  $('#person-cancel').hidden = true;
  f.scheduleId.value = state.config.defaultScheduleId;
  addCardRow();
}

function editPerson(p) {
  resetPersonForm();
  const f = $('#person-form');
  f.original.value = p.registration;
  f.registration.value = p.registration;
  f.name.value = p.name;
  f.pin.value = p.pin ?? '';
  f.scheduleId.value = p.scheduleId;
  f.qrcodes.value = p.qrcodes.join('\n');
  $('#cards').innerHTML = '';
  (p.cards.length ? p.cards : [{ number: '', format: 'raw' }]).forEach((c) => addCardRow(c));
  p.uhfTags.forEach(addUhfRow);
  $('#face-remove-wrap').hidden = !p.hasFace;
  $('#person-form-title').textContent = `Editar ${p.name}`;
  $('#person-cancel').hidden = false;
  f.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

$('#person-cancel').addEventListener('click', resetPersonForm);

$('#person-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    registration: f.registration.value,
    name: f.name.value,
    pin: f.pin.value,
    scheduleId: f.scheduleId.value,
    qrcodes: f.qrcodes.value.split('\n').map((s) => s.trim()).filter(Boolean),
    cards: $$('#cards .card-row')
      .map((r) => ({ number: $('.card-number', r).value.trim(), format: $('.card-format', r).value }))
      .filter((c) => c.number),
    uhfTags: $$('#uhf .uhf-hex').map((i) => i.value.trim()).filter(Boolean),
  };
  if (f.faceRemove.checked) body.face = null;
  else if (facePayload) body.face = facePayload;

  busy(f.querySelector('[type=submit]'), async () => {
    if (f.original.value) await api('PUT', `/api/people/${encodeURIComponent(f.original.value)}`, body);
    else await api('POST', '/api/people', body);
    toast(`Usuário ${body.name} salvo`);
    resetPersonForm();
    await loadPeople();
  });
});

async function loadPeople() {
  state.people = await api('GET', '/api/people');
  const regs = new Set(state.people.map((p) => p.registration));
  for (const r of state.selected) if (!regs.has(r)) state.selected.delete(r);
  renderPeople();
  renderSchedules(); // coluna "Usuários" dos horários
}

function syncBadges(p) {
  const entries = Object.entries(p.syncs ?? {});
  if (!entries.length) return '<span class="badge off">não sincronizado</span>';
  return entries.map(([id, s]) => {
    const d = state.devices.find((x) => x.id === id);
    const cls = s.ok ? (new Date(s.at) < new Date(p.updatedAt) ? 'warn' : 'on') : 'err';
    const title = `${fmtDate(s.at)}${s.error ? ` — ${errorTitle(s.error, s.detail)}` : ''}${cls === 'warn' ? ' — alterado depois da última sincronização' : ''}`;
    return `<span class="badge ${cls}" title="${esc(title)}">${esc(d?.name ?? 'removido')}</span>`;
  }).join(' ');
}

function renderPeople() {
  const q = $('#people-search').value.trim().toLowerCase();
  const rows = state.people.filter((p) => !q || p.name.toLowerCase().includes(q) || p.registration.includes(q) ||
    p.cards.some((c) => c.number.toLowerCase().includes(q) || c.value === q));
  const tbody = $('#people-list');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty">${state.people.length ? 'Nada encontrado.' : 'Nenhum usuário cadastrado.'}</td></tr>`;
  } else {
    tbody.innerHTML = rows.map((p) => `
      <tr data-reg="${esc(p.registration)}">
        <td><input type="checkbox" data-sel ${state.selected.has(p.registration) ? 'checked' : ''} aria-label="Selecionar"></td>
        <td class="mono">${esc(p.registration)}</td>
        <td>${esc(p.name)}</td>
        <td>${esc(scheduleName(p.scheduleId))}</td>
        <td class="mono">
          ${p.cards.map((c) => `<div title="value ${esc(c.value)}">💳 ${esc(c.number)} <span class="hint">${esc(state.config.cardFormats[c.format] ?? c.format)}</span></div>`).join('')}
          ${p.uhfTags.map((t) => `<div>📡 ${esc(t)}</div>`).join('')}
          ${p.qrcodes.length ? `<div>QR × ${p.qrcodes.length}</div>` : ''}
          ${p.pin ? '<div>PIN</div>' : ''}${p.hasFace ? '<div>Foto</div>' : ''}
        </td>
        <td>${syncBadges(p)}</td>
        <td class="nowrap">
          <button class="small ghost" data-act="edit">Editar</button>
          <button class="small ghost danger" data-act="delete">Excluir</button>
        </td>
      </tr>`).join('');
  }
  $('#people-all').checked = rows.length > 0 && rows.every((p) => state.selected.has(p.registration));
}

$('#people-search').addEventListener('input', renderPeople);

$('#people-all').addEventListener('change', (e) => {
  $$('#people-list tr[data-reg]').forEach((tr) => {
    if (e.target.checked) state.selected.add(tr.dataset.reg);
    else state.selected.delete(tr.dataset.reg);
  });
  renderPeople();
});

$('#people-list').addEventListener('change', (e) => {
  if (!e.target.matches('[data-sel]')) return;
  const reg = e.target.closest('tr').dataset.reg;
  if (e.target.checked) state.selected.add(reg);
  else state.selected.delete(reg);
});

$('#people-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const p = state.people.find((x) => x.registration === btn.closest('tr').dataset.reg);
  if (btn.dataset.act === 'edit') return editPerson(p);
  if (btn.dataset.act === 'delete') {
    if (!confirm(`Excluir ${p.name} do cadastro local? (não remove dos equipamentos; use "Remover dos equipamentos" antes, se quiser)`)) return;
    busy(btn, async () => {
      await api('DELETE', `/api/people/${encodeURIComponent(p.registration)}`);
      state.selected.delete(p.registration);
      toast('Usuário excluído do cadastro');
      await loadPeople();
    });
  }
});

function syncTargets() {
  const registrations = [...state.selected];
  const deviceIds = $$('#sync-devices input:checked').map((i) => i.value);
  if (!registrations.length) throw new Error('Selecione ao menos um usuário na lista');
  if (!deviceIds.length) throw new Error('Selecione ao menos um equipamento de destino');
  return { registrations, deviceIds };
}

/** Dono de uma credencial: nome, matrícula e ID no equipamento (igual a describeOwner em src/explain.js). */
function ownerLabel(o) {
  const registration = o.registration ? `matrícula ${o.registration}` : 'sem matrícula no equipamento';
  const id = o.userId !== undefined && o.userId !== null ? `, ID ${o.userId} no equipamento` : '';
  return `${o.name || '(sem nome)'} (${registration}${id})`;
}

function ownerHtml(o) {
  const registration = o.registration ? `matrícula <strong>${esc(o.registration)}</strong>` : 'sem matrícula no equipamento';
  const id = o.userId !== undefined && o.userId !== null ? `, ID ${esc(o.userId)} no equipamento` : '';
  return `<strong>${esc(o.name || '(sem nome)')}</strong> (${registration}${id})`;
}

const CREDENTIAL_LABELS = { cards: 'Cartão', qrcodes: 'QR Code', uhf_tags: 'Tag UHF', pins: 'PIN' };

/**
 * Credencial no resultado (igual a credentialText em server/people.js):
 * cartão como foi cadastrado e, depois do traço, o número que o equipamento grava.
 */
function credentialText(c) {
  const label = CREDENTIAL_LABELS[c.object] ?? c.object;
  const value = c.object === 'pins' ? '****' : String(c.value);
  return c.display ? `${label} ${c.display} – ${value}` : `${label} ${value}`;
}

/** Tratativa do erro de foreign key: horários ressincronizados e resultado da nova tentativa. */
function recoveryHtml(rec) {
  const items = rec.schedules.map((s) => `<li>${esc(s.name)}: ${s.ok ? 'ressincronizado' : errorHtml(s.error, s.detail)}</li>`).join('');
  const outcome = rec.retryOk
    ? 'Nova tentativa concluída.'
    : rec.foreignKeyAgain
      ? 'Nova tentativa falhou com o mesmo erro.'
      : 'Nova tentativa falhou (veja abaixo).';
  return `<div class="recovery">Erro de foreign key no equipamento (constraint failed: foreign key constraint failed). ` +
    `Tratativa: horários do equipamento e do usuário ressincronizados e usuário sincronizado de novo. <strong>${outcome}</strong>` +
    `${rec.error ? `<div>Não foi possível listar os horários do equipamento: ${errorHtml(rec.error, rec.detail)}</div>` : ''}` +
    `<ul>${items || '<li>nenhum horário a reenviar</li>'}</ul></div>`;
}

const deviceName = (id) => state.devices.find((d) => d.id === id)?.name ?? id;
const personName = (reg) => state.people.find((p) => p.registration === reg)?.name ?? reg;

function renderSyncResults(results, title) {
  $('#sync-result').innerHTML = `<h2>${esc(title)}</h2>` + results.map((r) => {
    const head = `<strong>${esc(personName(r.registration))}</strong> → ${esc(deviceName(r.deviceId))}`;
    const recovery = r.recovery ? recoveryHtml(r.recovery) : '';
    if (r.error) return `<div class="result fail">${head}: ${errorHtml(r.error, r.detail)}${recovery}</div>`;
    const rep = r.report;
    if (!rep) return `<div class="result">${head}: ${r.removed ? 'removido' : 'não estava no equipamento'}</div>`;
    const lines = rep.credentials.map((c) => {
      const label = { created: 'gravado', already_owned: 'já estava', duplicate: 'JÁ PERTENCE A OUTRO', transferred: 'transferido', updated: 'atualizado' }[c.status] ?? c.status;
      const owner = c.owner ? ` — ${ownerLabel(c.owner)}` : '';
      return `<div class="mono">${esc(credentialText(c))}: ${label}${esc(owner)}</div>`;
    });
    for (const x of rep.removed ?? []) lines.push(`<div class="mono">${esc(credentialText(x))}: removido</div>`);
    if (rep.face) {
      lines.push(`<div>foto: ${rep.face.status === 'created' ? 'gravada' : errorHtml(rep.face.message ?? rep.face.status, rep.face.detail)}</div>`);
    }
    if (rep.schedule) {
      lines.push(`<div>horário ${esc(rep.schedule.name)}: ${rep.schedule.status === 'ok' ? 'aplicado' : errorHtml(rep.schedule.message, rep.schedule.detail)}</div>`);
    }
    return `<div class="result ${r.ok ? '' : 'warn'}">${head}: usuário ${rep.created ? 'criado' : 'atualizado'} (id ${esc(rep.userId)})${recovery}${lines.join('')}</div>`;
  }).join('');
}

$('#sync-btn').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  const body = { ...syncTargets(), onDuplicate: $('#sync-dup').value, prune: $('#sync-prune').checked };
  const { results } = await api('POST', '/api/sync', body);
  renderSyncResults(results, 'Resultado da sincronização');
  const fails = results.filter((r) => !r.ok).length;
  toast(fails ? `${fails} de ${results.length} com problema (veja abaixo)` : 'Sincronização concluída', fails ? 'error' : 'ok');
  await Promise.all([loadPeople(), loadDevices()]);
}));

$('#unsync-btn').addEventListener('click', (e) => {
  let targets;
  try { targets = syncTargets(); } catch (err) { return toast(err.message, 'error'); }
  if (!confirm(`Remover ${targets.registrations.length} usuário(s) de ${targets.deviceIds.length} equipamento(s), com cartões e foto?`)) return;
  busy(e.currentTarget, async () => {
    const { results } = await api('POST', '/api/unsync', targets);
    renderSyncResults(results, 'Remoção dos equipamentos');
    await Promise.all([loadPeople(), loadDevices()]);
  });
});

// ---------------------------------------------------------------------------
// Horários
// ---------------------------------------------------------------------------

const DAY_LABELS = { sun: 'Dom', mon: 'Seg', tue: 'Ter', wed: 'Qua', thu: 'Qui', fri: 'Sex', sat: 'Sáb', hol1: 'Fer 1', hol2: 'Fer 2', hol3: 'Fer 3' };
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];

const scheduleName = (id) => state.schedules.find((s) => s.id === id)?.name ?? '(excluído)';

async function loadSchedules() {
  state.schedules = await api('GET', '/api/schedules');
  const ids = new Set(state.schedules.map((s) => s.id));
  for (const id of state.selectedSchedules) if (!ids.has(id)) state.selectedSchedules.delete(id);

  const sel = $('#person-schedule');
  const current = sel.value;
  sel.innerHTML = state.schedules.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}${s.builtin ? ' (padrão)' : ''}</option>`).join('');
  sel.value = ids.has(current) ? current : state.config.defaultScheduleId;
  renderSchedules();
}

/** "Seg–Sex 08:00–18:00" */
function describeSpan(span) {
  const days = state.config.dayKeys.filter((k) => span[k]);
  const week = days.filter((k) => !k.startsWith('hol'));
  let label;
  if (week.length === 7) label = 'Todos os dias';
  else if (week.length === 5 && WEEKDAYS.every((k) => span[k])) label = 'Seg–Sex';
  else label = week.map((k) => DAY_LABELS[k]).join(', ');
  const hol = days.filter((k) => k.startsWith('hol'));
  if (hol.length) label += `${label ? ' + ' : ''}${hol.length === 3 ? 'feriados' : hol.map((k) => DAY_LABELS[k]).join(', ')}`;
  return `${label} ${span.start}–${span.end}`;
}

function renderSchedules() {
  const usage = (id) => state.people.filter((p) => p.scheduleId === id).length;
  $('#schedule-list').innerHTML = state.schedules.map((s) => {
    const syncs = Object.entries(s.syncs ?? {}).map(([id, x]) => {
      const d = state.devices.find((dv) => dv.id === id);
      const cls = !x.ok ? 'err' : s.updatedAt && new Date(x.at) < new Date(s.updatedAt) ? 'warn' : 'on';
      return `<span class="badge ${cls}" title="${esc(`${fmtDate(x.at)}${x.error ? ` — ${errorTitle(x.error, x.detail)}` : ''}`)}">${esc(d?.name ?? 'removido')}</span>`;
    }).join(' ') || '<span class="badge off">não sincronizado</span>';
    return `
      <tr data-id="${esc(s.id)}">
        <td><input type="checkbox" data-sel ${state.selectedSchedules.has(s.id) ? 'checked' : ''} aria-label="Selecionar"></td>
        <td>${esc(s.name)}${s.builtin ? ' <span class="badge off">padrão</span>' : ''}</td>
        <td>${s.spans.length ? s.spans.map((x) => `<div class="span-summary">${esc(describeSpan(x))}</div>`).join('') : '<span class="hint">nenhum (bloqueia sempre)</span>'}</td>
        <td>${usage(s.id)}</td>
        <td>${syncs}</td>
        <td class="nowrap">${s.builtin ? '' : `
          <button class="small ghost" data-act="edit">Editar</button>
          <button class="small ghost danger" data-act="delete">Excluir</button>`}
        </td>
      </tr>`;
  }).join('');
  $('#schedules-all').checked = state.schedules.length > 0 && state.schedules.every((s) => state.selectedSchedules.has(s.id));
}

function addSpanRow(span = { start: '08:00', end: '18:00', ...Object.fromEntries(WEEKDAYS.map((k) => [k, true])) }) {
  const row = $('#span-row').content.firstElementChild.cloneNode(true);
  $('.span-start', row).value = span.start;
  $('.span-end', row).value = span.end;
  $('.span-days', row).innerHTML = state.config.dayKeys.map((k) => `
    <label class="${k.startsWith('hol') ? 'hol' : ''}"><input type="checkbox" value="${k}" ${span[k] ? 'checked' : ''}> ${DAY_LABELS[k]}</label>`).join('');
  $('.remove', row).addEventListener('click', () => row.remove());
  $('#spans').append(row);
  return row;
}

function resetScheduleForm() {
  const f = $('#schedule-form');
  f.reset();
  f.id.value = '';
  $('#spans').innerHTML = '';
  addSpanRow();
  $('#schedule-form-title').textContent = 'Novo horário';
  $('#schedule-cancel').hidden = true;
}

function editSchedule(s) {
  const f = $('#schedule-form');
  f.id.value = s.id;
  f.name.value = s.name;
  $('#spans').innerHTML = '';
  s.spans.forEach((x) => addSpanRow(x));
  $('#schedule-form-title').textContent = `Editar ${s.name}`;
  $('#schedule-cancel').hidden = false;
  f.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

$('#add-span').addEventListener('click', () => addSpanRow({ start: '08:00', end: '18:00' }));
$('#schedule-cancel').addEventListener('click', resetScheduleForm);

$('#schedule-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    name: f.name.value,
    spans: $$('#spans .span-row').map((r) => ({
      start: $('.span-start', r).value,
      end: $('.span-end', r).value,
      ...Object.fromEntries($$('.span-days input', r).map((i) => [i.value, i.checked])),
    })),
  };
  busy(f.querySelector('[type=submit]'), async () => {
    if (f.id.value) await api('PUT', `/api/schedules/${encodeURIComponent(f.id.value)}`, body);
    else await api('POST', '/api/schedules', body);
    toast(`Horário ${body.name} salvo`);
    resetScheduleForm();
    await loadSchedules();
  });
});

$('#schedule-list').addEventListener('change', (e) => {
  if (!e.target.matches('[data-sel]')) return;
  const id = e.target.closest('tr').dataset.id;
  if (e.target.checked) state.selectedSchedules.add(id);
  else state.selectedSchedules.delete(id);
});

$('#schedules-all').addEventListener('change', (e) => {
  for (const s of state.schedules) {
    if (e.target.checked) state.selectedSchedules.add(s.id);
    else state.selectedSchedules.delete(s.id);
  }
  renderSchedules();
});

$('#schedule-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const s = state.schedules.find((x) => x.id === btn.closest('tr').dataset.id);
  if (btn.dataset.act === 'edit') return editSchedule(s);
  if (btn.dataset.act === 'delete') {
    if (!confirm(`Excluir o horário "${s.name}" do cadastro? (não remove dos equipamentos)`)) return;
    busy(btn, async () => {
      await api('DELETE', `/api/schedules/${encodeURIComponent(s.id)}`);
      toast('Horário excluído');
      await loadSchedules();
    });
  }
});

$('#schedule-sync-btn').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  const scheduleIds = [...state.selectedSchedules];
  const deviceIds = $$('#schedule-devices input:checked').map((i) => i.value);
  if (!scheduleIds.length) throw new Error('Selecione ao menos um horário na lista');
  if (!deviceIds.length) throw new Error('Selecione ao menos um equipamento de destino');
  const { results } = await api('POST', '/api/schedules/sync', { scheduleIds, deviceIds });
  $('#schedule-result').innerHTML = '<h2>Resultado</h2>' + results.map((r) =>
    `<div class="result ${r.ok ? '' : 'fail'}"><strong>${esc(scheduleName(r.scheduleId))}</strong> → ${esc(deviceName(r.deviceId))}: ${
      r.ok ? `ok (horário id ${esc(r.timeZoneId)}, regra id ${esc(r.accessRuleId)}, ${esc(r.portals)} porta(s))` : errorHtml(r.error, r.detail)}</div>`).join('');
  const fails = results.filter((r) => !r.ok).length;
  toast(fails ? `${fails} de ${results.length} com problema` : 'Horários sincronizados', fails ? 'error' : 'ok');
  await Promise.all([loadSchedules(), loadDevices()]);
}));

/** Consulta os horários cadastrados no equipamento escolhido e compara com o cadastro. */
async function loadDeviceSchedules() {
  const deviceId = $('#sd-device').value;
  if (!deviceId) throw new Error('Cadastre um equipamento primeiro');
  const { schedules, missing } = await api('GET', `/api/devices/${encodeURIComponent(deviceId)}/schedules/consult`);

  const LOCAL_BADGE = {
    igual: '<span class="badge on">igual ao cadastro</span>',
    diferente: '<span class="badge warn" title="Os intervalos não batem com o cadastro. Sincronize o horário para corrigir.">intervalos diferentes</span>',
  };
  $('#sd-list').innerHTML = schedules.map((s) => `
    <tr data-zone="${esc(s.id)}">
      <td>${esc(s.id)}</td>
      <td>${esc(s.name)}</td>
      <td>${s.spans.length ? s.spans.map((x) => `<div class="span-summary">${esc(describeSpan(x))}</div>`).join('') : '<span class="hint">nenhum (bloqueia sempre)</span>'}</td>
      <td>${s.rules.length ? s.rules.map((r) => `<div>${esc(r.name)} <span class="hint">#${esc(r.id)}${r.type === 1 ? '' : ` · tipo ${esc(r.type)}`}</span></div>`).join('') : '<span class="hint">nenhuma</span>'}</td>
      <td>${s.users}</td>
      <td>${s.local ? LOCAL_BADGE[s.local.status] : '<span class="badge off">só no equipamento</span>'}</td>
      <td class="nowrap">${s.local ? '' : '<button class="small ghost" data-act="import" title="Copiar este horário para o cadastro local">Importar horário</button>'}</td>
    </tr>`).join('');
  $('#sd-table').hidden = !schedules.length;
  $('#sd-import-all').hidden = !schedules.some((s) => !s.local);

  const info = [`${schedules.length} horário(s) em ${deviceName(deviceId)}.`];
  if (missing.length) info.push(`Do cadastro, não estão no equipamento: ${missing.map((m) => m.name).join(', ')}.`);
  $('#sd-info').textContent = info.join(' ');
}

$('#sd-load').addEventListener('click', (e) => busy(e.currentTarget, loadDeviceSchedules));

/** Importa para o cadastro horários que estão só no equipamento (zoneIds vazio = todos). */
async function importDeviceSchedules(zoneIds) {
  const deviceId = $('#sd-device').value;
  const { imported, skipped } = await api('POST', `/api/devices/${encodeURIComponent(deviceId)}/schedules/import`, { zoneIds });
  const dropped = imported.reduce((n, i) => n + i.dropped, 0);
  const msg = [`${imported.length} horário(s) importado(s)`];
  if (dropped) msg.push(`${dropped} intervalo(s) sem dia marcado descartado(s)`);
  if (skipped.length) msg.push(`não importado(s): ${skipped.map((s) => `${s.name} (${s.error})`).join('; ')}`);
  toast(msg.join(' · '), skipped.length ? 'error' : 'ok');
  await loadSchedules();
  await loadDeviceSchedules();
}

$('#sd-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act="import"]');
  if (btn) busy(btn, () => importDeviceSchedules([btn.closest('tr').dataset.zone]));
});

$('#sd-import-all').addEventListener('click', (e) => {
  if (!confirm('Importar para o cadastro todos os horários que estão só neste equipamento?')) return;
  busy(e.currentTarget, () => importDeviceSchedules([]));
});

// ---------------------------------------------------------------------------
// Sistema
// ---------------------------------------------------------------------------

const fmtBytes = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(v || 1) / Math.log(1024))));
  return `${(v / 1024 ** i).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} ${units[i]}`;
};

const fmtBool = (v) => (v === true || v === 1 || v === '1' ? 'Sim' : v === false || v === 0 || v === '0' ? 'Não' : String(v));

function fmtUptime(u) {
  if (!u || typeof u !== 'object') return u == null ? '' : String(u);
  const p = (n) => String(Number(n) || 0).padStart(2, '0');
  return `${Number(u.days) || 0} dia(s), ${p(u.hours)}:${p(u.minutes)}:${p(u.seconds)}`;
}

/** Relógio do equipamento (Unix) e a diferença para o relógio do servidor. */
function fmtDeviceClock(unix, serverIso) {
  const t = Number(unix);
  if (!Number.isFinite(t) || !t) return '';
  const shown = esc(new Date(t * 1000).toLocaleString('pt-BR'));
  const diff = Math.round(t - new Date(serverIso).getTime() / 1000);
  const abs = Math.abs(diff);
  if (abs < 60) return shown;
  const h = Math.floor(abs / 3600);
  const m = Math.round((abs % 3600) / 60);
  return `${shown} <span class="badge warn">${diff > 0 ? 'adiantado' : 'atrasado'} ${h ? `${h} h ` : ''}${m} min</span>`;
}

function memoryHtml(m) {
  if (!m || m.total == null) return '';
  const total = Number(m.total);
  const used = total - Number(m.free ?? 0);
  const pct = total ? Math.round((used / total) * 100) : 0;
  return `${esc(fmtBytes(used))} de ${esc(fmtBytes(total))} em uso (${pct}%)<div class="meter"><span class="${pct >= 85 ? 'high' : ''}" style="width:${pct}%"></span></div>`;
}

/**
 * Campos conhecidos de system_information.fcgi, por bloco:
 * [caminho, rótulo, formatação (texto), monoespaçado, formatação que devolve HTML]
 */
const SYSTEM_SECTIONS = [
  ['Identificação', [
    ['version', 'Versão do firmware', null, true],
    ['serial', 'Número de série', null, true],
    ['device_id', 'Device ID', null, true],
  ]],
  ['Rede', [
    ['network.mac', 'MAC', null, true],
    ['network.ip', 'IP', null, true],
    ['network.netmask', 'Máscara', null, true],
    ['network.gateway', 'Gateway', null, true],
    ['network.dns_primary', 'DNS primário', null, true],
    ['network.dns_secondary', 'DNS secundário', null, true],
    ['network.hostname', 'Hostname', null, true],
    ['network.custom_hostname_enabled', 'Hostname personalizado', fmtBool],
    ['network.web_server_port', 'Porta do servidor web', null, true],
    ['network.ssl_enabled', 'HTTPS (SSL)', fmtBool],
    ['network.self_signed_certificate', 'Certificado autoassinado', fmtBool],
  ]],
  ['Estado', [
    ['online', 'Modo online', fmtBool],
    ['uptime', 'Ligado há', fmtUptime],
    ['time', 'Relógio do equipamento', null, false, fmtDeviceClock],
    ['license.available', 'Licença disponível', fmtBool],
    ['license.timeout', 'Expiração da licença'],
  ]],
  ['Memória', [
    ['memory.disk', 'Armazenamento', null, false, memoryHtml],
    ['memory.ram', 'RAM', null, false, memoryHtml],
  ]],
];

const COUNT_LABELS = { users: 'Usuários', cards: 'Cartões', qrcodes: 'QR Codes', uhf_tags: 'Tags UHF', pins: 'PINs', time_zones: 'Horários', access_rules: 'Regras de acesso', portals: 'Portas' };

const getPath = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** Achata a resposta em "a.b.c" -> valor. */
function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

/** Consulta as informações do sistema do equipamento escolhido. */
async function loadSystemInfo() {
  const deviceId = $('#sys-device').value;
  if (!deviceId) throw new Error('Cadastre um equipamento primeiro');
  const { info, counts, serverTime } = await api('GET', `/api/devices/${encodeURIComponent(deviceId)}/system`);

  const shownPaths = SYSTEM_SECTIONS.flatMap(([, fields]) => fields.map(([p]) => p));
  const blocks = SYSTEM_SECTIONS.map(([title, fields]) => {
    const rows = fields.map(([p, label, fmt, mono, html]) => {
      const v = getPath(info, p);
      if (v === undefined || v === null || v === '') return '';
      const out = html ? html(v, serverTime) : esc(fmt ? fmt(v) : typeof v === 'object' ? JSON.stringify(v) : v);
      return out ? `<dt>${esc(label)}</dt><dd class="${mono ? 'mono' : ''}">${out}</dd>` : '';
    }).join('');
    return rows ? `<div class="info-block"><h3>${esc(title)}</h3><dl>${rows}</dl></div>` : '';
  });

  const countRows = Object.entries(counts).filter(([, n]) => n !== null)
    .map(([k, n]) => `<dt>${esc(COUNT_LABELS[k] ?? k)}</dt><dd>${Number(n).toLocaleString('pt-BR')}</dd>`).join('');
  if (countRows) blocks.push(`<div class="info-block"><h3>Cadastros no equipamento</h3><dl>${countRows}</dl></div>`);

  // o que o modelo devolver além dos campos conhecidos
  const isShown = (key) => shownPaths.some((p) => key === p || key.startsWith(`${p}.`));
  const others = Object.entries(flatten(info)).filter(([k]) => !isShown(k));
  if (others.length) {
    // largura total e 3 colunas de pares campo/valor, para não ficar uma lista comprida
    blocks.push(`<div class="info-block wide"><h3>Outras informações</h3><dl class="cols-3">${others.map(([k, v]) =>
      `<div><dt>${esc(k)}</dt><dd class="mono">${esc(Array.isArray(v) ? JSON.stringify(v) : v)}</dd></div>`).join('')}</dl></div>`);
  }

  $('#sys-result').innerHTML = `<div class="info-grid">${blocks.join('')}</div>
    <details class="raw-json"><summary>Resposta completa do equipamento (JSON)</summary><pre><code>${esc(JSON.stringify(info, null, 2))}</code></pre></details>`;
  $('#sys-info').textContent = `${deviceName(deviceId)} · consultado em ${fmtDate(serverTime)}`;
}

$('#sys-load').addEventListener('click', (e) => busy(e.currentTarget, loadSystemInfo));

// ---------------------------------------------------------------------------
// Eventos (monitor)
// ---------------------------------------------------------------------------

const MONITOR_LABELS = {
  hostname: 'Servidor',
  port: 'Porta',
  path: 'Caminho',
  request_timeout: 'Tempo limite (ms)',
  alive_interval: 'Sinal de vida (ms)',
  enable_photo_upload: 'Foto do acesso',
  inform_access_event_id: 'ID do evento de acesso',
};
const FLAG_FIELDS = new Set(['enable_photo_upload', 'inform_access_event_id']);
let monitorCurrent = null;

/** Prévia do endereço, só para a tela: quem valida é o servidor. */
function monitorPreview() {
  const f = $('#monitor-form');
  let host = f.hostname.value.trim();
  let port = f.port.value.trim();
  let path = f.path.value.trim();
  const m = host.match(/^(?:https?:\/\/)?([^:/]+)(?::(\d+))?(\/[^?#]*)?/i);
  if (!m || !m[1]) return null;
  host = m[1];
  port ||= m[2] || (/^https:/i.test(f.hostname.value.trim()) ? '443' : '80');
  if (!path && m[3] && m[3] !== '/') path = m[3];
  path = path.replace(/^\/+|\/+$/g, '') || state.config.monitorDefaultPath;
  return `http://${host}:${port}/${path}`;
}

function renderMonitorPreview() {
  const url = monitorPreview();
  $('#mon-preview').textContent = url ? `${url}/dao` : '—';
  renderMonitorEvents(url ?? monitorCurrent?.url ?? null);
}

function renderMonitorEvents(base) {
  $('#mon-events').innerHTML = state.config.monitorEvents.map((e) =>
    `<tr><td class="mono">${esc(base ? `${base}/${e.name}` : `…/${e.name}`)}</td><td>${esc(e.description)}</td></tr>`).join('');
}

async function loadMonitor() {
  const deviceId = $('#mon-device').value;
  if (!deviceId) throw new Error('Cadastre um equipamento primeiro');
  const { monitor, url } = await api('GET', `/api/devices/${encodeURIComponent(deviceId)}/monitor`);
  monitorCurrent = { monitor, url };
  const rows = Object.entries(monitor).map(([k, v]) => {
    const shown = FLAG_FIELDS.has(k) ? (v === '1' ? 'Sim' : v === '0' ? 'Não' : v) : v;
    return `<dt>${esc(MONITOR_LABELS[k] ?? k)}</dt><dd class="mono">${esc(shown) || '<span class="hint">vazio</span>'}</dd>`;
  }).join('');
  $('#mon-current').innerHTML = `<div class="info-block"><dl>${rows}</dl></div>`;
  $('#mon-info').innerHTML = url
    ? `${esc(deviceName(deviceId))} envia os eventos para <span class="mono">${esc(url)}</span>`
    : `${esc(deviceName(deviceId))} não tem servidor de eventos configurado.`;
  $('#mon-use').hidden = false;
  if (!monitorPreview()) renderMonitorEvents(url);
  await loadDevices(); // o acesso pode ter aberto sessão
}

$('#mon-load').addEventListener('click', (e) => busy(e.currentTarget, loadMonitor));

$('#mon-use').addEventListener('click', () => {
  if (!monitorCurrent) return;
  const f = $('#monitor-form');
  const m = monitorCurrent.monitor;
  f.hostname.value = m.hostname ?? '';
  f.port.value = m.port ?? '';
  f.path.value = m.path ?? '';
  f.requestTimeout.value = m.request_timeout ?? '';
  f.aliveInterval.value = m.alive_interval ?? '';
  f.enablePhotoUpload.value = ['0', '1'].includes(m.enable_photo_upload) ? m.enable_photo_upload : '';
  f.informAccessEventId.value = ['0', '1'].includes(m.inform_access_event_id) ? m.inform_access_event_id : '';
  renderMonitorPreview();
});

$('#monitor-form').addEventListener('input', renderMonitorPreview);

async function applyMonitor(extra) {
  const deviceIds = $$('#mon-devices input:checked').map((i) => i.value);
  if (!deviceIds.length) throw new Error('Selecione ao menos um equipamento');
  const f = $('#monitor-form');
  const body = extra.disable ? { deviceIds, disable: true } : {
    deviceIds,
    hostname: f.hostname.value,
    port: f.port.value,
    path: f.path.value,
    requestTimeout: f.requestTimeout.value,
    aliveInterval: f.aliveInterval.value,
    enablePhotoUpload: f.enablePhotoUpload.value,
    informAccessEventId: f.informAccessEventId.value,
  };
  const { results, warnings } = await api('POST', '/api/monitor', body);
  const lines = warnings.map((w) => `<div class="result warn">${esc(w)}</div>`);
  for (const r of results) {
    const head = `<strong>${esc(deviceName(r.deviceId))}</strong>`;
    if (!r.ok) { lines.push(`<div class="result fail">${head}: ${errorHtml(r.error, r.detail)}</div>`); continue; }
    const where = r.url ? `envia para <span class="mono">${esc(r.url)}</span>` : 'envio desativado';
    const diff = r.mismatch?.length ? ` · o equipamento mostra outro valor em: ${esc(r.mismatch.map((k) => MONITOR_LABELS[k] ?? k).join(', '))}` : '';
    lines.push(`<div class="result ${diff ? 'warn' : ''}">${head}: ${where}${diff}</div>`);
  }
  $('#mon-result').innerHTML = lines.join('');
  const failed = results.filter((r) => !r.ok).length;
  toast(failed ? `${failed} equipamento(s) com erro` : extra.disable ? 'Envio de eventos desativado' : 'Servidor de eventos configurado', failed ? 'error' : 'ok');
  if (deviceIds.includes($('#mon-device').value) && monitorCurrent) await loadMonitor().catch(() => {});
}

$('#monitor-form').addEventListener('submit', (e) => {
  e.preventDefault();
  busy(e.target.querySelector('[type=submit]'), () => applyMonitor({}));
});

$('#mon-disable').addEventListener('click', (e) => {
  if (!confirm('Apagar o servidor de eventos dos equipamentos selecionados? Eles param de enviar eventos e logs.')) return;
  busy(e.currentTarget, () => applyMonitor({ disable: true }));
});

// ---------------------------------------------------------------------------
// Eventos ao vivo (notificações recebidas do monitor)
// ---------------------------------------------------------------------------

const live = { entries: [], paused: false, source: null, max: 300 };
const HARDWARE_KINDS = new Set(['door', 'secbox', 'catra']);

function liveVisible(e) {
  const device = $('#live-device').value;
  const kind = $('#live-kind').value;
  if (device && e.deviceId !== device) return false;
  if (e.kind === 'alive' && !$('#live-alive').checked) return false;
  if (kind === 'access') return e.kind === 'access';
  if (kind === 'hardware') return HARDWARE_KINDS.has(e.kind);
  if (kind === 'other') return e.kind !== 'access' && !HARDWARE_KINDS.has(e.kind);
  return true;
}

function liveRow(e, fresh) {
  const d = e.details ?? {};
  const when = new Date(e.time ?? e.receivedAt).toLocaleString('pt-BR');
  const device = e.deviceName ?? `${e.source}${e.deviceSerialId ? ` · ID ${e.deviceSerialId}` : ''} (não cadastrado)`;
  const user = e.kind === 'access' && d.userId
    ? `${esc(d.userName ?? `ID ${d.userId}`)}${d.registration ? ` <span class="hint">mat. ${esc(d.registration)}</span>` : ''}`
    : '';
  const where = e.kind === 'access'
    ? [d.portalId ? `porta ${esc(d.portalId)}` : '', d.cardValue ? `cartão ${esc(d.cardValue)}` : '', d.qrcode ? 'QR' : '', d.pin ? 'PIN' : '', d.uhfTag ? `UHF ${esc(d.uhfTag)}` : ''].filter(Boolean).join(' · ')
    : '';
  return `<tr class="${fresh ? 'lv-new' : ''}">
    <td class="mono" title="recebido ${esc(new Date(e.receivedAt).toLocaleString('pt-BR'))}">${esc(when)}</td>
    <td>${esc(device)}</td>
    <td class="lv-${esc(e.level)}">${esc(e.title)}</td>
    <td>${user}</td>
    <td class="mono">${where}</td>
    <td><details><summary class="hint">JSON</summary><pre><code>${esc(JSON.stringify({ rota: e.event, ...d }, null, 2))}</code></pre></details></td>
  </tr>`;
}

function renderLive() {
  const rows = live.entries.filter(liveVisible).slice(-live.max).reverse();
  $('#live-list').innerHTML = rows.length
    ? rows.map((e) => liveRow(e, false)).join('')
    : '<tr><td colspan="6" class="empty">Nenhum evento recebido ainda.</td></tr>';
}

function addLive(e) {
  live.entries.push(e);
  if (live.entries.length > 1000) live.entries.splice(0, live.entries.length - 1000);
  if (live.paused || !liveVisible(e)) return;
  const body = $('#live-list');
  if (body.querySelector('.empty')) body.innerHTML = '';
  body.insertAdjacentHTML('afterbegin', liveRow(e, true));
  while (body.rows.length > live.max) body.deleteRow(-1);
}

function setLiveStatus(text, cls) {
  const el = $('#live-status');
  el.textContent = text;
  el.className = `badge ${cls}`;
}

function connectLive() {
  live.source?.close();
  const src = new EventSource('/api/events/stream');
  live.source = src;
  src.onopen = () => setLiveStatus(live.paused ? 'pausado' : 'conectado', live.paused ? 'warn' : 'on');
  src.onerror = () => setLiveStatus('reconectando…', 'err');
  src.onmessage = (m) => {
    try { addLive(JSON.parse(m.data)); } catch {}
  };
  src.addEventListener('clear', () => { live.entries = []; renderLive(); });
}

async function loadReceiver() {
  const r = await api('GET', '/api/events/receiver');
  const el = $('#live-receiver');
  if (r.loopbackOnly || !r.addresses.length) {
    el.innerHTML = `<span class="warn-text">Este servidor só aceita conexões da própria máquina (${esc(r.bound ?? '')}). Para receber eventos dos equipamentos, inicie com <span class="mono">HOST=0.0.0.0</span>.</span>`;
    return;
  }
  const urls = r.addresses.map((ip) => `http://${ip}:${r.port}/${r.path}`);
  el.innerHTML = `Para receber os eventos aqui, configure o servidor de eventos como ${urls.map((u) =>
    `<span class="mono">${esc(u)}</span> <button type="button" class="ghost small" data-url="${esc(u)}">Usar no formulário</button>`).join(' ou ')}`;
}

$('#live-receiver').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-url]');
  if (!btn) return;
  const f = $('#monitor-form');
  f.hostname.value = btn.dataset.url;
  f.port.value = '';
  f.path.value = '';
  renderMonitorPreview();
  f.scrollIntoView({ behavior: 'smooth' });
});

for (const id of ['#live-device', '#live-kind', '#live-alive']) $(id).addEventListener('change', renderLive);

$('#live-pause').addEventListener('click', (e) => {
  live.paused = !live.paused;
  e.currentTarget.textContent = live.paused ? 'Continuar' : 'Pausar';
  setLiveStatus(live.paused ? 'pausado' : 'conectado', live.paused ? 'warn' : 'on');
  if (!live.paused) renderLive();
});

$('#live-clear').addEventListener('click', (e) => {
  if (!confirm('Limpar os eventos recebidos (para todas as telas abertas)?')) return;
  busy(e.currentTarget, () => api('DELETE', '/api/events'));
});

// ---------------------------------------------------------------------------
// Consulta no equipamento
// ---------------------------------------------------------------------------

function requireDevice() {
  const id = $('#du-device').value;
  if (!id) throw new Error('Cadastre um equipamento primeiro');
  return id;
}

async function loadDeviceUsers() {
  const id = requireDevice();
  const search = $('#du-search').value.trim();
  const { total, users } = await api('GET', `/api/devices/${id}/users?search=${encodeURIComponent(search)}`);
  $('#du-info').textContent = `${users.length} de ${total} usuário(s) no equipamento.`;
  $('#du-list').innerHTML = users.length ? users.map((u) => `
    <tr data-id="${esc(u.id)}" data-name="${esc(u.name)}">
      <td class="mono">${esc(u.id)}</td>
      <td class="mono">${esc(u.registration)}</td>
      <td>${esc(u.name)}</td>
      <td class="mono">${u.cards.map((c) => `<div title="value ${esc(c.value)}">${esc(c.hex)} · ${esc(c.wiegand)}</div>`).join('')}</td>
      <td class="mono">${u.uhfTags.map((t) => `<div>📡 ${esc(t)}</div>`).join('')}${u.qrcodes.length ? `<div>QR × ${u.qrcodes.length}</div>` : ''}${u.hasPin ? '<div>PIN</div>' : ''}</td>
      <td><button class="small ghost danger" data-act="delete">Excluir</button></td>
    </tr>`).join('') : '<tr><td colspan="6" class="empty">Nenhum usuário.</td></tr>';
  await loadDevices(); // o acesso pode ter aberto sessão
}

$('#du-load').addEventListener('click', (e) => busy(e.currentTarget, loadDeviceUsers));
$('#du-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#du-load').click(); });

$('#du-import').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  const id = requireDevice();
  if (!confirm('Importar os usuários deste equipamento para o cadastro local? Quem já existe recebe só as credenciais que faltam.')) return;
  const r = await api('POST', `/api/devices/${id}/import`);
  toast(`Importação: ${r.created} novo(s), ${r.updated} atualizado(s), ${r.skipped.length} ignorado(s) de ${r.total}`);
  await loadPeople();
}));

$('#du-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act="delete"]');
  if (!btn) return;
  const tr = btn.closest('tr');
  if (!confirm(`Excluir "${tr.dataset.name}" do equipamento, com cartões e foto?`)) return;
  busy(btn, async () => {
    await api('DELETE', `/api/devices/${requireDevice()}/users/${tr.dataset.id}`);
    toast('Usuário excluído do equipamento');
    await loadDeviceUsers();
  });
});

$('#owner-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  busy(f.querySelector('button'), async () => {
    const q = new URLSearchParams({ number: f.number.value, format: f.format.value });
    const { card, owner } = await api('GET', `/api/devices/${requireDevice()}/card-owner?${q}`);
    $('#owner-result').innerHTML = owner
      ? `Cartão ${esc(card.wiegand)} (value ${esc(card.value)}) é de ${ownerHtml(owner)}`
      : `Cartão ${esc(card.wiegand)} (value ${esc(card.value)}) não está cadastrado.`;
  });
});

// ---------------------------------------------------------------------------
// Conversor
// ---------------------------------------------------------------------------

function renderConverter() {
  const hex = $('#conv-hex').value;
  $('#conv-out').innerHTML = Object.entries(state.config.hexInterpretations).map(([k, label]) => {
    let value, w;
    try {
      const v = hexToValue(hex, k);
      value = v === null ? '' : String(v);
      w = v === null ? '' : wiegandOf(v);
    } catch (err) {
      value = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
      w = '';
    }
    return `<tr><td>${esc(label)}</td><td class="mono">${value}</td><td class="mono">${w}</td></tr>`;
  }).join('');
}
$('#conv-hex').addEventListener('input', renderConverter);

// ---------------------------------------------------------------------------
// Início
// ---------------------------------------------------------------------------

(async () => {
  try {
    state.config = await api('GET', '/api/config');
    const owner = $('#owner-form');
    fillFormatSelect(owner.format);
    syncPlaceholder(owner.format, owner.number);
    owner.format.addEventListener('change', () => syncPlaceholder(owner.format, owner.number));
    await loadSchedules();
    resetPersonForm();
    resetScheduleForm();
    renderConverter();
    $('#monitor-form').path.placeholder = state.config.monitorDefaultPath;
    renderMonitorPreview();
    await loadDevices();
    await loadPeople();
    renderSchedules();
    renderLive();
    connectLive();
    loadReceiver().catch(() => {});
    let tab = location.hash.slice(1);
    if (!tab) try { tab = localStorage.getItem('tab'); } catch {}
    if (tab) $(`.tabs button[data-tab="${tab}"]`)?.click();
  } catch (err) {
    toast(`Falha ao carregar: ${err.message}`, 'error', err.detail);
  }
})();
