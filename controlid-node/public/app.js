// Interface web da integração Control iD.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = { config: null, companies: [], devices: [], people: [], schedules: [], selected: new Set(), selectedSchedules: new Set() };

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

function toast(message, type = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 9000 : 4000);
}

/** Desabilita o botão enquanto a ação roda e mostra o erro, se houver. */
async function busy(button, fn) {
  const label = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Aguarde…'; }
  try {
    return await fn();
  } catch (err) {
    toast(err.message, 'error');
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

/** Equipamentos que passam no filtro de empresa e na busca. */
function filteredDevices() {
  const company = $('#device-filter-company').value;
  const term = $('#device-search').value.trim().toLowerCase();
  return state.devices.filter((d) => {
    if (company === 'none' ? d.companyId : company && d.companyId !== company) return false;
    return !term || [d.name, d.host, d.companyId, d.companyName].some((v) => v?.toLowerCase().includes(term));
  });
}

function renderDevices() {
  const list = $('#device-list');
  const count = $('#device-count');
  if (!state.devices.length) {
    list.innerHTML = '<p class="empty">Nenhum equipamento cadastrado.</p>';
    count.textContent = '';
    return;
  }
  const shown = filteredDevices();
  count.textContent = shown.length === state.devices.length
    ? `${shown.length} equipamento(s)`
    : `${shown.length} de ${state.devices.length} equipamento(s)`;
  if (!shown.length) {
    list.innerHTML = '<p class="empty">Nenhum equipamento encontrado com esse filtro.</p>';
    return;
  }
  list.innerHTML = shown.map((d) => `
    <div class="device" data-id="${d.id}">
      <div>
        <strong>${esc(d.name)}</strong>
        <span class="badge ${d.loggedIn ? 'on' : 'off'}" data-badge>${d.loggedIn ? 'sessão aberta' : 'desconectado'}</span>
        <div class="meta">${d.companyId
          ? `<span class="company-tag">${esc(d.companyName ?? '?')} · ID ${esc(d.companyId)}</span>`
          : '<span class="company-tag none">sem empresa</span>'} · ${esc(d.host)} · usuário ${esc(d.login)}${d.lastLoginAt ? ` · último login ${fmtDate(d.lastLoginAt)}` : ''}</div>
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
  f.companyId.value = d.companyId ?? '';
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
  const body = { name: f.name.value, host: f.host.value, companyId: f.companyId.value, login: f.login.value, password: f.password.value };
  busy(f.querySelector('[type=submit]'), async () => {
    if (f.id.value) await api('PUT', `/api/devices/${f.id.value}`, body);
    else await api('POST', '/api/devices', body);
    toast('Equipamento salvo');
    resetDeviceForm();
    await loadDevices();
  });
});

$('#device-filter-company').addEventListener('change', renderDevices);
$('#device-search').addEventListener('input', renderDevices);

// ---------------------------------------------------------------------------
// Empresas
// ---------------------------------------------------------------------------

async function loadCompanies() {
  state.companies = await api('GET', '/api/companies');
  renderCompanies();
  renderCompanyChoices();
}

function renderCompanies() {
  const tbody = $('#company-list');
  const term = $('#company-search').value.trim().toLowerCase();
  const shown = state.companies.filter((c) => !term || c.name.toLowerCase().includes(term) || c.id.toLowerCase().includes(term));
  if (!shown.length) {
    const msg = state.companies.length ? 'Nenhuma empresa encontrada.' : 'Nenhuma empresa cadastrada.';
    tbody.innerHTML = `<tr><td colspan="4" class="empty">${msg}</td></tr>`;
    return;
  }
  tbody.innerHTML = shown.map((c) => `
    <tr data-id="${esc(c.id)}">
      <td class="mono">${esc(c.id)}</td>
      <td>${esc(c.name)}</td>
      <td>${c.deviceCount}</td>
      <td class="nowrap">
        <button class="small ghost" data-act="devices">Ver equipamentos</button>
        <button class="small ghost" data-act="edit">Editar</button>
        <button class="small ghost danger" data-act="delete">Excluir</button>
      </td>
    </tr>`).join('');
}

/** Opções de empresa no cadastro e no filtro de equipamentos. */
function renderCompanyChoices() {
  const options = state.companies.map((c) => `<option value="${esc(c.id)}">${esc(c.name)} (ID ${esc(c.id)})</option>`).join('');

  const formSel = $('#device-company');
  const formCurrent = formSel.value;
  formSel.innerHTML = `<option value="">Sem empresa</option>${options}`;
  if (state.companies.some((c) => c.id === formCurrent)) formSel.value = formCurrent;

  const filter = $('#device-filter-company');
  const filterCurrent = filter.value;
  filter.innerHTML = `<option value="">Todas as empresas</option><option value="none">Sem empresa</option>${options}`;
  if (filterCurrent === 'none' || state.companies.some((c) => c.id === filterCurrent)) filter.value = filterCurrent;
}

function showCompanyDevices(companyId) {
  $('#device-filter-company').value = companyId;
  $('#device-search').value = '';
  renderDevices();
  $('.tabs button[data-tab="devices"]').click();
}

$('#company-search').addEventListener('input', renderCompanies);

$('#company-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const company = state.companies.find((c) => c.id === btn.closest('tr').dataset.id);
  const act = btn.dataset.act;
  if (act === 'devices') return showCompanyDevices(company.id);
  if (act === 'edit') return editCompany(company);
  if (act === 'delete') {
    if (!confirm(`Excluir a empresa "${company.name}" (ID ${company.id})?`)) return;
    busy(btn, async () => {
      await api('DELETE', `/api/companies/${encodeURIComponent(company.id)}`);
      toast('Empresa excluída');
      if ($('#company-form').editing.value === company.id) resetCompanyForm();
      await loadCompanies();
    });
  }
});

const COMPANY_ID_HINT = 'O ID é digitado manualmente (letras, números, ponto, hífen ou sublinhado) e não pode ser alterado depois.';

function editCompany(c) {
  const f = $('#company-form');
  f.editing.value = c.id;
  f.id.value = c.id;
  f.id.readOnly = true;
  f.name.value = c.name;
  $('#company-form-title').textContent = `Editar ${c.name}`;
  $('#company-id-hint').textContent = 'O ID da empresa não pode ser alterado.';
  $('#company-cancel').hidden = false;
  f.name.focus();
}

function resetCompanyForm() {
  const f = $('#company-form');
  f.reset();
  f.editing.value = '';
  f.id.readOnly = false;
  $('#company-form-title').textContent = 'Nova empresa';
  $('#company-id-hint').textContent = COMPANY_ID_HINT;
  $('#company-cancel').hidden = true;
}

$('#company-cancel').addEventListener('click', resetCompanyForm);
$('#company-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const editing = f.editing.value;
  busy(f.querySelector('[type=submit]'), async () => {
    if (editing) await api('PUT', `/api/companies/${encodeURIComponent(editing)}`, { name: f.name.value });
    else await api('POST', '/api/companies', { id: f.id.value, name: f.name.value });
    toast('Empresa salva');
    resetCompanyForm();
    await loadCompanies();
    await loadDevices(); // o nome da empresa aparece nos equipamentos
  });
});

/** Seleção de equipamentos na sincronização e na consulta. */
function renderDeviceChoices() {
  for (const box of ['#sync-devices', '#schedule-devices']) {
    const checked = new Set($$(`${box} input:checked`).map((i) => i.value));
    $(box).innerHTML = state.devices.length
      ? state.devices.map((d) => `<label><input type="checkbox" value="${d.id}" ${checked.has(d.id) ? 'checked' : ''}> ${esc(d.name)}${
        d.companyName ? ` <span class="hint">· ${esc(d.companyName)}</span>` : ''}</label>`).join('')
      : '<span class="hint">Cadastre um equipamento primeiro.</span>';
  }

  const sel = $('#du-device');
  const current = sel.value;
  sel.innerHTML = state.devices
    .map((d) => `<option value="${d.id}">${esc(d.name)} (${esc(d.host)})${d.companyName ? ` · ${esc(d.companyName)}` : ''}</option>`)
    .join('');
  if (state.devices.some((d) => d.id === current)) sel.value = current;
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
    const title = `${fmtDate(s.at)}${s.error ? ` — ${s.error}` : ''}${cls === 'warn' ? ' — alterado depois da última sincronização' : ''}`;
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

const deviceName = (id) => state.devices.find((d) => d.id === id)?.name ?? id;
const personName = (reg) => state.people.find((p) => p.registration === reg)?.name ?? reg;

function renderSyncResults(results, title) {
  $('#sync-result').innerHTML = `<h2>${esc(title)}</h2>` + results.map((r) => {
    const head = `<strong>${esc(personName(r.registration))}</strong> → ${esc(deviceName(r.deviceId))}`;
    if (r.error) return `<div class="result fail">${head}: ${esc(r.error)}</div>`;
    const rep = r.report;
    if (!rep) return `<div class="result">${head}: ${r.removed ? 'removido' : 'não estava no equipamento'}</div>`;
    const lines = rep.credentials.map((c) => {
      const label = { created: 'gravado', already_owned: 'já estava', duplicate: 'JÁ PERTENCE A OUTRO', transferred: 'transferido', updated: 'atualizado' }[c.status] ?? c.status;
      const owner = c.owner ? ` — ${c.owner.name ?? '?'} (matrícula ${c.owner.registration ?? '?'})` : '';
      return `<div class="mono">${esc(c.object)} ${esc(c.object === 'pins' ? '****' : c.value)}: ${label}${esc(owner)}</div>`;
    });
    for (const x of rep.removed ?? []) lines.push(`<div class="mono">${esc(x.object)} ${esc(x.object === 'pins' ? '****' : x.value)}: removido</div>`);
    if (rep.face) lines.push(`<div>foto: ${esc(rep.face.status === 'created' ? 'gravada' : rep.face.message ?? rep.face.status)}</div>`);
    if (rep.schedule) lines.push(`<div>horário ${esc(rep.schedule.name)}: ${esc(rep.schedule.status === 'ok' ? 'aplicado' : rep.schedule.message)}</div>`);
    return `<div class="result ${r.ok ? '' : 'warn'}">${head}: usuário ${rep.created ? 'criado' : 'atualizado'} (id ${esc(rep.userId)})${lines.join('')}</div>`;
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
      return `<span class="badge ${cls}" title="${esc(`${fmtDate(x.at)}${x.error ? ` — ${x.error}` : ''}`)}">${esc(d?.name ?? 'removido')}</span>`;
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
      r.ok ? `ok (horário id ${esc(r.timeZoneId)}, regra id ${esc(r.accessRuleId)}, ${esc(r.portals)} porta(s))` : esc(r.error)}</div>`).join('');
  const fails = results.filter((r) => !r.ok).length;
  toast(fails ? `${fails} de ${results.length} com problema` : 'Horários sincronizados', fails ? 'error' : 'ok');
  await Promise.all([loadSchedules(), loadDevices()]);
}));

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
      ? `Cartão ${esc(card.wiegand)} (value ${esc(card.value)}) é de <strong>${esc(owner.name)}</strong>, matrícula ${esc(owner.registration)}`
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
    await loadCompanies();
    await loadDevices();
    await loadPeople();
    renderSchedules();
    let tab = location.hash.slice(1);
    if (!tab) try { tab = localStorage.getItem('tab'); } catch {}
    if (tab) $(`.tabs button[data-tab="${tab}"]`)?.click();
  } catch (err) {
    toast(`Falha ao carregar: ${err.message}`, 'error');
  }
})();
