'use strict';

var admin = require('firebase-admin');
var { applyUnitStatusOverride } = require('../property-sales-handlers');
var reservationsHandlers = require('../reservations-handlers');
var financeHandlers = require('../finance-handlers');
var { resolveSaleSlot } = require('../sale-unit-validation');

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

module.exports = {
  EXTRA_TOOLS: EXTRA_TOOLS,
  executeExtraTool: executeExtraTool,
};
