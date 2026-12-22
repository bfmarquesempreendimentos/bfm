'use strict';

var admin = require('firebase-admin');
var { applyUnitStatusOverride } = require('../property-sales-handlers');
var reservationsHandlers = require('../reservations-handlers');
var financeHandlers = require('../finance-handlers');
var { resolveSaleSlot } = require('../sale-unit-validation');
var propertyUnitsCatalog = require('./property-units-data');
var { uploadMediaBuffer, sendMediaById } = require('./whatsapp-api');
var dossierSeed = require('../property-dossier-seed.json');

function isoNow() {
  return new Date().toISOString();
}

function money(n) {
  var v = Number(n);
  if (!isFinite(v)) return '—';
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function dossierId(propertyId, unitCode) {
  var u = String(unitCode || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return String(propertyId) + '__' + (u.slice(0, 80) || 'unidade');
}

async function findReservation(db, input) {
  var col = db.collection('reservations');
  if (input.reservationId) {
    var snap = await col.doc(String(input.reservationId)).get();
    if (!snap.exists) return null;
    return { id: snap.id, data: snap.data() || {} };
  }
  var pid = input.propertyId;
  var slot = resolveSaleSlot(pid, input.unidade || input.unitCode);
  if (slot.error) return { error: slot.error };
  var unit = String(slot.unitCode || '').toLowerCase();
  var all = await col.limit(1000).get();
  var hits = [];
  all.forEach(function(doc) {
    var d = doc.data() || {};
    if (String(d.propertyId) !== String(pid)) return;
    if (String(d.unitCode || '').toLowerCase() !== unit) return;
    var st = String(d.status || '');
    if (st === 'pending' || st === 'active') hits.push({ id: doc.id, data: d });
  });
  if (!hits.length) return null;
  hits.sort(function(a, b) {
    return new Date(b.data.requestedAt || 0) - new Date(a.data.requestedAt || 0);
  });
  return hits[0];
}

async function resumoOperacao(db) {
  var resSnap = await db.collection('reservations').limit(1000).get();
  var pending = 0;
  var active = 0;
  var renewal = 0;
  resSnap.forEach(function(doc) {
    var d = doc.data() || {};
    if (d.status === 'pending') pending++;
    if (d.status === 'active') active++;
    if (d.renewalDue) renewal++;
  });
  var repairs = await db.collection('repairRequests').limit(500).get();
  var reparosAbertos = 0;
  repairs.forEach(function(doc) {
    var st = String((doc.data() || {}).status || '').toLowerCase();
    if (st && st !== 'concluido' && st !== 'cancelado') reparosAbertos++;
  });
  var boletos = await db.collection('boletos').limit(500).get();
  var boletosAbertos = 0;
  boletos.forEach(function(doc) {
    var st = String((doc.data() || {}).status || 'pendente');
    if (st !== 'pago') boletosAbertos++;
  });
  var summary = await financeHandlers.computeSummary(db, null);
  return [
    'Resumo agora:',
    '- Reservas pendentes: ' + pending,
    '- Reservas ativas: ' + active,
    '- Aguardando decisão: ' + renewal,
    '- Reparos em aberto: ' + reparosAbertos,
    '- Boletos em aberto: ' + boletosAbertos,
    '- Saldo financeiro: ' + money(summary.balance),
    '- Receitas do mês: ' + money(summary.incomeMonth),
    '- Despesas do mês: ' + money(summary.expenseMonth),
  ].join('\n');
}

async function listarReservas(db, filtro) {
  var want = String(filtro || 'active').toLowerCase();
  var snap = await db.collection('reservations').limit(1000).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    var st = String(d.status || '');
    if (want === 'todas') {
      if (st === 'cancelled' || st === 'rejected' || st === 'expired') return;
    } else if (want === 'pending' || want === 'pendente') {
      if (st !== 'pending') return;
    } else if (want === 'signed' || want === 'assinada') {
      if (st !== 'signed') return;
    } else if (st !== 'active') {
      return;
    }
    rows.push({ id: doc.id, d: d });
  });
  rows.sort(function(a, b) {
    return String(a.d.propertyTitle || '').localeCompare(String(b.d.propertyTitle || ''), 'pt-BR');
  });
  if (!rows.length) return 'Nenhuma reserva nesse filtro.';
  var lines = rows.slice(0, 40).map(function(r) {
    var c = r.d.client || {};
    return '- ' + (r.d.propertyTitle || r.d.propertyId) + ' · ' + (r.d.unitCode || '') +
      ' · ' + (c.name || 'sem cliente') + ' · ' + (r.d.brokerName || 'sem corretor') +
      ' · ' + r.d.status + ' · id ' + r.id;
  });
  if (rows.length > 40) lines.push('… e mais ' + (rows.length - 40));
  return lines.join('\n');
}

async function fichaUnidade(db, propertyId, unidade) {
  var slot = resolveSaleSlot(propertyId, unidade);
  if (slot.error) return slot.error;
  var id = dossierId(propertyId, slot.unitCode);
  var snap = await db.collection('unit_engineering').doc(id).get();
  var d = snap.exists ? (snap.data() || {}) : {};
  return [
    'Ficha ' + propertyId + ' · ' + slot.unitCode,
    'Matrícula: ' + (d.matricula || '—'),
    'Inscrição IPTU: ' + (d.inscricaoMunicipal || '—'),
    'Situação: ' + (d.occupancy || '—'),
    'Engenharia: ' + (d.engineeringValue || '—') + (d.appraisalDate ? ' em ' + d.appraisalDate : ''),
    'Validade: ' + (d.expiresAt || '—'),
    'Preço: ' + (d.salePrice || '—'),
  ].join('\n');
}

async function listarCorretores(db) {
  var snap = await db.collection('brokers').limit(400).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    if (d.isActive === false) return;
    rows.push((d.name || doc.id) + (d.phone ? ' · ' + d.phone : ''));
  });
  rows.sort(function(a, b) { return a.localeCompare(b, 'pt-BR'); });
  return rows.length ? rows.slice(0, 60).join('\n') : 'Nenhum corretor ativo.';
}

async function listarBoletos(db) {
  var snap = await db.collection('boletos').limit(500).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    if (String(d.status || '') === 'pago') return;
    rows.push('- ' + (d.clientEmail || '') + ' · ' + (d.propertyTitle || '') +
      ' · ' + money(d.valor) + ' · vence ' + (d.vencimento || '—') + ' · ' + (d.status || 'pendente') +
      ' · id ' + doc.id);
  });
  return rows.length ? rows.slice(0, 30).join('\n') : 'Nenhum boleto em aberto.';
}

async function listarReparos(db) {
  var snap = await db.collection('repairRequests').limit(400).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    var st = String(d.status || '').toLowerCase();
    if (st === 'concluido' || st === 'cancelado') return;
    rows.push('- #' + (d.id || doc.id) + ' · ' + (d.propertyTitle || d.propertyId || '') +
      ' · ' + (d.clientName || '') + ' · ' + (d.status || '') + ' · id ' + doc.id);
  });
  return rows.length ? rows.slice(0, 30).join('\n') : 'Nenhum reparo em aberto.';
}

async function listarAlugueis(db) {
  var snap = await db.collection('unit_engineering').limit(2000).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    if (d.occupancy !== 'alugado') return;
    rows.push('- ' + d.propertyId + ' · ' + (d.unitCode || '') +
      ' · ' + (d.leaseTenant || 'sem inquilino') +
      (d.leaseRent ? ' · ' + money(d.leaseRent) : '') +
      (d.matricula ? ' · mat. ' + d.matricula : ''));
  });
  return rows.length ? rows.join('\n') : 'Nenhuma unidade marcada como alugada.';
}

async function radarEvidencias(db) {
  var snap = await db.collection('legal_evidence').limit(80).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    rows.push({
      title: d.title || '',
      when: d.publishedAt || d.collectedAt || '',
      score: d.relevanceScore || 0,
    });
  });
  rows.sort(function(a, b) { return String(b.when).localeCompare(String(a.when)); });
  if (!rows.length) return 'Radar sem evidências gravadas.';
  return rows.slice(0, 8).map(function(r) {
    return '- ' + String(r.when).slice(0, 10) + ' · ' + r.title;
  }).join('\n');
}

async function executarAcaoReserva(db, draft) {
  var found = await findReservation(db, draft);
  if (!found) return 'Reserva não encontrada.';
  if (found.error) return found.error;
  var existing = found.data;
  var ref = db.collection('reservations').doc(found.id);
  var action = draft.acao;
  var now = isoNow();

  if (action === 'approve') {
    if (existing.status !== 'pending') return 'Só reserva pendente pode ser aprovada.';
    var expires = reservationsHandlers.endOfBusinessDaysFrom(new Date(), reservationsHandlers.RESERVATION_BUSINESS_DAYS).toISOString();
    await ref.set({
      status: 'active', approvedAt: now, approvedBy: 'bia-secretaria',
      expiresAt: expires, renewalDue: false, updatedAt: now,
    }, { merge: true });
    if (existing.unitCode) await applyUnitStatusOverride(db, existing.propertyId, existing.unitCode, 'reservado');
    return 'Reserva aprovada: ' + (existing.propertyTitle || '') + ' · ' + (existing.unitCode || '') + '.';
  }
  if (action === 'reject') {
    if (existing.status !== 'pending') return 'Só reserva pendente pode ser rejeitada.';
    await ref.set({ status: 'rejected', rejectedAt: now, rejectedBy: 'bia-secretaria', updatedAt: now }, { merge: true });
    return 'Reserva rejeitada.';
  }
  if (action === 'release') {
    if (existing.status !== 'active' && existing.status !== 'pending') return 'Esta reserva não pode ser liberada.';
    await ref.set({ status: 'cancelled', cancelledAt: now, cancelledBy: 'bia-secretaria', renewalDue: false, updatedAt: now }, { merge: true });
    if (existing.status === 'active' && existing.unitCode) {
      await applyUnitStatusOverride(db, existing.propertyId, existing.unitCode, 'disponivel');
    }
    return 'Unidade liberada: ' + (existing.unitCode || '') + '.';
  }
  if (action === 'extend') {
    if (existing.status !== 'active') return 'Só reserva ativa pode ser prorrogada.';
    var base = existing.renewalDue ? new Date() : (existing.expiresAt ? new Date(existing.expiresAt) : new Date());
    var next = reservationsHandlers.endOfBusinessDaysFrom(base, reservationsHandlers.RESERVATION_BUSINESS_DAYS).toISOString();
    await ref.set({ expiresAt: next, renewalDue: false, lastExtendedAt: now, updatedAt: now }, { merge: true });
    return 'Reserva prorrogada até ' + next.slice(0, 10) + '.';
  }
  if (action === 'signed') {
    if (existing.status !== 'active') return 'Só reserva ativa pode ser marcada como assinada.';
    await ref.set({ status: 'signed', signedAt: now, signedBy: 'bia-secretaria', renewalDue: false, updatedAt: now }, { merge: true });
    if (existing.unitCode) await applyUnitStatusOverride(db, existing.propertyId, existing.unitCode, 'assinado');
    return 'Reserva marcada como assinada. Unidade saiu da disponibilidade.';
  }
  return 'Ação não reconhecida.';
}

function resolvePropertyLoose(raw) {
  var s = String(raw || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  var q = s.toLowerCase();
  var aliases = [
    [1, 'porto novo'], [2, 'itauna'], [2, 'itaúna'], [3, 'bandeirantes'],
    [4, 'laranjal'], [4, 'jussara'], [5, 'apolo'], [6, 'coelho'],
    [7, 'nova cidade'], [7, 'alcio souto'], [7, 'alcio'], [7, 'alcossolto'], [7, 'alcosolto'],
    [8, 'marica'], [8, 'maricá'],
  ];
  var i;
  for (i = 0; i < aliases.length; i++) {
    if (q.indexOf(aliases[i][1]) >= 0) return aliases[i][0];
  }
  return null;
}

function resolveUnitLoose(propertyId, unidade) {
  var raw = propertyUnitsCatalog[propertyId] || propertyUnitsCatalog[String(propertyId)];
  if (!raw || !raw.units) return { error: 'Empreendimento sem unidades.' };
  if (raw.units.length === 1) return { unitCode: raw.units[0].code };
  var want = String(unidade || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!want) return { error: 'Informe a unidade.' };
  var i;
  for (i = 0; i < raw.units.length; i++) {
    var code = raw.units[i].code;
    var nk = String(code).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (nk === want || nk.indexOf(want) >= 0 || want.indexOf(nk) >= 0) return { unitCode: code };
  }
  return { error: 'Unidade não encontrada. Exemplos: ' + raw.units.slice(0, 6).map(function(u) { return u.code; }).join(', ') };
}

function seedUnitDocs(propertyId, unitCode) {
  var props = (dossierSeed && dossierSeed.properties) || {};
  var p = props[String(propertyId)];
  if (!p || !p.units) return [];
  var want = String(unitCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  var i;
  for (i = 0; i < p.units.length; i++) {
    var u = p.units[i];
    var code = u.unitCode || u.code || '';
    if (String(code).toLowerCase().replace(/[^a-z0-9]/g, '') === want) {
      return Array.isArray(u.documents) ? u.documents : [];
    }
  }
  return [];
}

async function loadUnitDocs(db, propertyId, unitCode) {
  var id = dossierId(propertyId, unitCode);
  var snap = await db.collection('unit_engineering').doc(id).get();
  var d = snap.exists ? (snap.data() || {}) : {};
  var docs = Array.isArray(d.archiveDocuments) ? d.archiveDocuments.slice() : [];
  if (!docs.length) docs = seedUnitDocs(propertyId, unitCode);
  if (d.rgiPath) {
    docs.push({ kind: 'onus', label: 'Ônus / RGI', name: d.rgiName || 'onus.pdf', storagePath: d.rgiPath });
  }
  if (d.reportPath) {
    docs.push({ kind: 'laudo', label: 'Laudo atual', name: d.reportName || 'laudo.pdf', storagePath: d.reportPath });
  }
  var seen = {};
  return docs.filter(function(doc) {
    var p = doc && doc.storagePath;
    if (!p || seen[p]) return false;
    seen[p] = 1;
    return true;
  });
}

function kindWanted(tipo) {
  var t = String(tipo || '').toLowerCase();
  if (/onus|ônus|onu|rgi|certid/.test(t)) return 'onus';
  if (/laudo|engenhar/.test(t)) return 'laudo';
  if (/iptu/.test(t)) return 'iptu';
  return 'todos';
}

async function listarDocumentos(db, empreendimento, unidade) {
  var pid = resolvePropertyLoose(empreendimento);
  if (!pid) return 'Não reconheci o empreendimento.';
  var unit = resolveUnitLoose(pid, unidade);
  if (unit.error) return unit.error;
  var docs = await loadUnitDocs(db, pid, unit.unitCode);
  if (!docs.length) return 'Não há PDF arquivado para ' + unit.unitCode + '.';
  return docs.map(function(d) {
    return '- ' + (d.label || d.kind || 'documento') + ': ' + (d.name || d.storagePath);
  }).join('\n');
}

async function downloadStorage(storagePath) {
  var buckets = [
    'site-interativo-b-f-marques.firebasestorage.app',
    'site-interativo-b-f-marques.appspot.com',
  ];
  var i;
  for (i = 0; i < buckets.length; i++) {
    try {
      var file = admin.storage().bucket(buckets[i]).file(storagePath);
      var exists = await file.exists();
      if (exists[0]) {
        var buf = await file.download();
        return buf[0];
      }
    } catch (e) {
      console.warn('secretary download', buckets[i], e.message);
    }
  }
  return null;
}

async function enviarDocumentos(db, context, input) {
  var pid = resolvePropertyLoose(input.empreendimento);
  if (!pid) return 'Não reconheci o empreendimento.';
  var tipo = kindWanted(input.tipo);
  if (!input.unidade) {
    return 'Diga a unidade. Ex.: ônus do APTO 101 do Bandeirantes.';
  }
  var unit = resolveUnitLoose(pid, input.unidade);
  if (unit.error) return unit.error;
  var docs = await loadUnitDocs(db, pid, unit.unitCode);
  var chosen = docs.filter(function(d) {
    if (tipo === 'todos') return true;
    var k = String(d.kind || '').toLowerCase();
    if (tipo === 'onus') return k === 'onus' || k === 'rgi';
    return k === tipo;
  });
  if (!chosen.length) return 'Não achei ' + tipo + ' arquivado para ' + unit.unitCode + '.';
  if (chosen.length > 4) chosen = chosen.slice(0, 4);
  var sent = [];
  var i;
  for (i = 0; i < chosen.length; i++) {
    var doc = chosen[i];
    var buf = await downloadStorage(doc.storagePath);
    if (!buf || !buf.length) {
      sent.push((doc.name || doc.storagePath) + ' (arquivo não encontrado no armazenamento)');
      continue;
    }
    if (buf.length > 15 * 1024 * 1024) {
      sent.push((doc.name || 'arquivo') + ' (maior que 15 MB)');
      continue;
    }
    var filename = String(doc.name || 'documento.pdf').replace(/[^\w.\-]+/g, '_');
    if (filename.indexOf('.') < 0) filename += '.pdf';
    var up = await uploadMediaBuffer(buf, 'application/pdf', filename, { phoneNumberId: context.phoneNumberId });
    await sendMediaById(context.from, 'document', up.id, {
      filename: filename,
      caption: (doc.label || 'Documento') + ' · ' + unit.unitCode,
      phoneNumberId: context.phoneNumberId,
    });
    sent.push(filename);
  }
  return 'Enviei: ' + sent.join(', ');
}

async function unidadesDisponiveis(empreendimento) {
  var ids = [];
  if (empreendimento) {
    var one = resolvePropertyLoose(empreendimento);
    if (!one) return 'Não reconheci o empreendimento.';
    ids = [one];
  } else {
    ids = [2, 3, 4, 5, 6, 7, 8];
  }
  var { getMergedPropertyUnits } = require('./property-inventory');
  var lines = [];
  var i;
  for (i = 0; i < ids.length; i++) {
    var data = await getMergedPropertyUnits(ids[i]);
    if (!data) continue;
    var free = data.units.filter(function(u) { return String(u.status || '') === 'disponivel'; });
    lines.push(data.name + ': ' + (free.length ? free.map(function(u) { return u.code; }).join(', ') : 'nenhuma disponível'));
  }
  return lines.join('\n') || 'Sem inventário.';
}

async function laudosVencendo(db) {
  var snap = await db.collection('unit_engineering').limit(2000).get();
  var today = new Date();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    if (!d.expiresAt) return;
    var exp = new Date(d.expiresAt + 'T12:00:00');
    var days = Math.round((exp - today) / 86400000);
    if (days > 45) return;
    rows.push({ days: days, line: '- ' + d.propertyId + ' · ' + (d.unitCode || '') + ' · ' + d.expiresAt + ' · ' + (days < 0 ? 'vencido' : days + ' dia(s)') });
  });
  rows.sort(function(a, b) { return a.days - b.days; });
  return rows.length ? rows.slice(0, 25).map(function(r) { return r.line; }).join('\n') : 'Nenhum laudo vencido ou vencendo em 45 dias.';
}

async function vendasRecentes(db) {
  var snap = await db.collection('propertySales').limit(200).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    rows.push(d);
  });
  rows.sort(function(a, b) { return String(b.saleDate || b.createdAt || '').localeCompare(String(a.saleDate || a.createdAt || '')); });
  if (!rows.length) return 'Nenhuma venda registrada.';
  return rows.slice(0, 12).map(function(d) {
    return '- ' + (d.propertyTitle || d.propertyId || '') + ' · ' + (d.unitCode || '') + ' · ' + (d.clientName || '') + ' · ' + (d.saleDate || '');
  }).join('\n');
}

var EXTRA_TOOLS = [
  { name: 'resumo_operacao', description: 'Resumo de reservas, reparos, boletos e financeiro.', input_schema: { type: 'object', properties: {} } },
  { name: 'listar_reservas', description: 'Lista reservas. filtro: active, pending, signed ou todas.', input_schema: { type: 'object', properties: { filtro: { type: 'string' } } } },
  { name: 'ficha_unidade', description: 'Matrícula, IPTU, engenharia e situação da unidade.', input_schema: { type: 'object', properties: { propertyId: { type: 'number' }, unidade: { type: 'string' } }, required: ['propertyId', 'unidade'] } },
  { name: 'listar_corretores', description: 'Lista corretores ativos.', input_schema: { type: 'object', properties: {} } },
  { name: 'listar_boletos', description: 'Lista boletos em aberto.', input_schema: { type: 'object', properties: {} } },
  { name: 'resumo_financeiro', description: 'Saldo, receitas e despesas do mês.', input_schema: { type: 'object', properties: {} } },
  { name: 'listar_reparos', description: 'Lista reparos em aberto.', input_schema: { type: 'object', properties: {} } },
  { name: 'listar_alugueis', description: 'Lista unidades alugadas.', input_schema: { type: 'object', properties: {} } },
  { name: 'radar_evidencias', description: 'Últimas evidências do radar jurídico.', input_schema: { type: 'object', properties: {} } },
  {
    name: 'preparar_acao_reserva',
    description: 'Prepara aprovar, rejeitar, liberar, prorrogar ou marcar assinada. Não executa ainda.',
    input_schema: {
      type: 'object',
      properties: {
        acao: { type: 'string', description: 'approve, reject, release, extend ou signed' },
        reservationId: { type: 'string' },
        propertyId: { type: 'number' },
        unidade: { type: 'string' },
      },
      required: ['acao'],
    },
  },
  { name: 'confirmar_acao', description: 'Executa a ação de reserva preparada, só depois do sim do administrador.', input_schema: { type: 'object', properties: {} } },
  {
    name: 'listar_documentos_unidade',
    description: 'Lista PDFs da ficha: ônus/RGI, laudo, IPTU e outros.',
    input_schema: {
      type: 'object',
      properties: {
        empreendimento: { type: 'string', description: 'ID ou nome' },
        unidade: { type: 'string' },
      },
      required: ['empreendimento', 'unidade'],
    },
  },
  {
    name: 'enviar_documento_unidade',
    description: 'Envia ao WhatsApp do administrador um PDF já arquivado. tipo: onus (certidão de ônus/RGI), laudo, iptu, ou todos. Ônus NÃO é ONU.',
    input_schema: {
      type: 'object',
      properties: {
        empreendimento: { type: 'string' },
        unidade: { type: 'string', description: 'Unidade, ou vazio para listar o que existe no prédio' },
        tipo: { type: 'string', description: 'onus, laudo, iptu ou todos' },
      },
      required: ['empreendimento', 'tipo'],
    },
  },
  { name: 'unidades_disponiveis', description: 'Lista unidades disponíveis para venda, por empreendimento ou todas.', input_schema: { type: 'object', properties: { empreendimento: { type: 'string' } } } },
  { name: 'laudos_vencendo', description: 'Laudos vencidos ou que vencem em até 45 dias.', input_schema: { type: 'object', properties: {} } },
  { name: 'vendas_recentes', description: 'Últimas vendas registradas.', input_schema: { type: 'object', properties: {} } },
];

async function executeExtraTool(name, input, context) {
  var db = admin.firestore();
  input = input || {};
  if (name === 'resumo_operacao' || name === 'resumo_financeiro') return resumoOperacao(db);
  if (name === 'listar_reservas') return listarReservas(db, input.filtro);
  if (name === 'ficha_unidade') return fichaUnidade(db, input.propertyId, input.unidade);
  if (name === 'listar_corretores') return listarCorretores(db);
  if (name === 'listar_boletos') return listarBoletos(db);
  if (name === 'listar_reparos') return listarReparos(db);
  if (name === 'listar_alugueis') return listarAlugueis(db);
  if (name === 'radar_evidencias') return radarEvidencias(db);

  if (name === 'preparar_acao_reserva') {
    var acao = String(input.acao || '').toLowerCase();
    var map = { aprovar: 'approve', approve: 'approve', rejeitar: 'reject', reject: 'reject', liberar: 'release', release: 'release', prorrogar: 'extend', extend: 'extend', assinar: 'signed', signed: 'signed', assinada: 'signed' };
    acao = map[acao] || '';
    if (!acao) return 'Ação inválida. Use aprovar, rejeitar, liberar, prorrogar ou assinar.';
    var found = await findReservation(db, input);
    if (!found) return 'Não achei reserva pendente/ativa para essa unidade.';
    if (found.error) return found.error;
    var draft = {
      type: 'reserva_acao',
      acao: acao,
      reservationId: found.id,
      propertyId: found.data.propertyId,
      unidade: found.data.unitCode,
      label: (found.data.propertyTitle || '') + ' · ' + (found.data.unitCode || '') + ' · ' + acao,
    };
    await db.collection('chatbot_leads').doc(context.from).set({ secretaryDraft: draft, updatedAt: isoNow() }, { merge: true });
    return 'Rascunho: ' + draft.label + '. Ainda NÃO executei. Peça confirmação (sim).';
  }

  if (name === 'listar_documentos_unidade') {
    return listarDocumentos(db, input.empreendimento, input.unidade);
  }
  if (name === 'enviar_documento_unidade') {
    return enviarDocumentos(db, context, input);
  }
  if (name === 'unidades_disponiveis') return unidadesDisponiveis(input.empreendimento);
  if (name === 'laudos_vencendo') return laudosVencendo(db);
  if (name === 'vendas_recentes') return vendasRecentes(db);

  if (name === 'confirmar_acao') {
    if (!/\b(sim|confirmo|confirma|pode|fechado)\b/i.test(String(context.userText || ''))) {
      return 'Ainda não executei. Peça para o administrador responder sim.';
    }
    var leadSnap = await db.collection('chatbot_leads').doc(context.from).get();
    var draftNow = leadSnap.exists ? (leadSnap.data() || {}).secretaryDraft : null;
    if (!draftNow || draftNow.type !== 'reserva_acao') return 'Não há ação de reserva aguardando confirmação.';
    var result = await executarAcaoReserva(db, draftNow);
    await db.collection('chatbot_leads').doc(context.from).set({ secretaryDraft: null, updatedAt: isoNow() }, { merge: true });
    return result;
  }
  return null;
}

async function tryDirectDocumentSend(context, text) {
  var raw = String(text || '');
  var t = raw.toLowerCase();
  if (!/(onus|ônus|onu|certid|rgi|laudo|iptu)/i.test(t)) return null;
  if (!/(envi|mand|arquivo|pdf|certid|onus|ônus|onu|laudo|iptu)/i.test(t)) return null;
  var pid = resolvePropertyLoose(t);
  if (!pid && /nova cidade|alcio|alço/.test(t)) pid = 7;
  if (!pid && /bandeirantes|lopes da cruz/.test(t)) pid = 3;
  var unitMatch = t.match(/(?:apto|apartamento|unidade|casa|cs)\s*0*(\d{1,3})/i) || t.match(/\b(\d{3})\b/);
  if (!pid || !unitMatch) return null;
  var tipo = kindWanted(t);
  var result = await enviarDocumentos(admin.firestore(), context, {
    empreendimento: String(pid),
    unidade: unitMatch[0],
    tipo: tipo,
  });
  return result;
}

module.exports = {
  EXTRA_TOOLS: EXTRA_TOOLS,
  executeExtraTool: executeExtraTool,
  tryDirectDocumentSend: tryDirectDocumentSend,
};
