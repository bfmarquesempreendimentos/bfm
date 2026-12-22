'use strict';

var Anthropic = require('@anthropic-ai/sdk');
var admin = require('firebase-admin');
var { sendTextMessage } = require('./whatsapp-api');
var {
  saveMessage,
  getConversationHistory,
  updateLead,
  getLeadByPhone,
  brokerPhoneMatchKeys,
} = require('./lead-manager');
var { formatPropertyInventory, formatUnitDetail } = require('./property-inventory');
var { properties } = require('./property-data');
var { resolveSaleSlot } = require('../sale-unit-validation');
var reservationsHandlers = require('../reservations-handlers');
var reports = require('./broker-reservation-xlsx');
var ops = require('./secretary-ops');

/** Único WhatsApp autorizado a usar a Bia como secretária operacional. */
var SECRETARY_ADMIN_PHONE = '5521995557010';

function isSecretaryAdminPhone(phone) {
  var want = brokerPhoneMatchKeys(SECRETARY_ADMIN_PHONE);
  var got = brokerPhoneMatchKeys(phone);
  var i;
  for (i = 0; i < got.length; i++) {
    if (want.indexOf(got[i]) >= 0) return true;
  }
  return false;
}

function getClient() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

var SECRETARY_PROMPT = `Você é a *Bia*, secretária operacional do administrador geral da B F Marques.
Fale só com este administrador, em português, de forma objetiva.

Você PODE, por ordem do administrador:
- resumo da operação e financeiro
- listar reservas, corretores, boletos, reparos, aluguéis e radar jurídico
- ficha da unidade (matrícula, IPTU, engenharia)
- gerar e enviar a planilha de reservas (o arquivo vai para ESTE WhatsApp; a coluna Matrícula vem da ficha)
- consultar estoque e unidade
- preparar e concluir reserva
- aprovar, rejeitar, liberar, prorrogar ou marcar reserva como assinada
- enviar PDFs já arquivados: certidão de ônus/RGI, laudo, IPTU
- unidades disponíveis, laudos vencendo, vendas recentes

Ônus é a certidão do cartório. Se o áudio vier como "ONU" ou "ônus", trate como certidão de ônus e envie o PDF. Não diga que documento arquivado só sai pelo painel.

Senha, exclusão em massa e disparo de campanha continuam no painel.

Regras:
1. Nunca invente status de unidade. Use as ferramentas.
2. Antes de gravar ou alterar reserva: mostre o resumo e só confirme depois que o administrador disser claramente sim.
3. Se faltar dado, peça. Não conclua no escuro.
4. Relatório: se ele pedir "o relatório" ou "planilha", pergunte de qual corretor, ou se quer todos. Depois use enviar_relatorio_reservas. O arquivo chega neste WhatsApp.
8. Se pedir ônus, certidão, RGI, laudo ou IPTU de uma unidade, use enviar_documento_unidade e mande o PDF neste WhatsApp.
5. Não atenda como vendedora MCMV nesta conversa. Não peça renda.
6. Respostas curtas. Depois de enviar arquivo, confirme o que foi enviado.
7. IDs: 2 Itaúna, 3 Bandeirantes, 4 Laranjal, 5 Apolo, 6 Coelho, 7 Nova Cidade, 8 Maricá. Porto Novo (1) esgotado.`;

var SECRETARY_TOOLS = [
  {
    name: 'listar_reservas_corretores',
    description: 'Lista corretores com quantidade de reservas ativas.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'enviar_relatorio_reservas',
    description: 'Gera a planilha de reservas ativas e envia o Excel para o WhatsApp do administrador. Use corretor com o nome, ou "todos".',
    input_schema: {
      type: 'object',
      properties: {
        corretor: { type: 'string', description: 'Nome do corretor, ou todos' },
      },
      required: ['corretor'],
    },
  },
  {
    name: 'estoque_empreendimento',
    description: 'Lista unidades e status de um empreendimento.',
    input_schema: {
      type: 'object',
      properties: {
        propertyId: { type: 'number', description: 'ID do empreendimento (2 a 8)' },
      },
      required: ['propertyId'],
    },
  },
  {
    name: 'consultar_unidade',
    description: 'Detalha uma unidade.',
    input_schema: {
      type: 'object',
      properties: {
        propertyId: { type: 'number' },
        unidade: { type: 'string' },
      },
      required: ['propertyId', 'unidade'],
    },
  },
  {
    name: 'preparar_reserva',
    description: 'Valida unidade e guarda rascunho da reserva. Não grava ainda.',
    input_schema: {
      type: 'object',
      properties: {
        empreendimento: { type: 'string', description: 'ID ou nome do empreendimento' },
        unidade: { type: 'string' },
        clienteNome: { type: 'string' },
        clienteCpf: { type: 'string' },
        clienteTelefone: { type: 'string' },
        corretor: { type: 'string', description: 'Nome ou e-mail do corretor, ou a definir' },
        observacao: { type: 'string' },
      },
      required: ['empreendimento', 'unidade', 'clienteNome'],
    },
  },
  {
    name: 'confirmar_reserva',
    description: 'Grava a reserva do rascunho. Só use depois de confirmação explícita do administrador.',
    input_schema: { type: 'object', properties: {} },
  },
].concat(ops.EXTRA_TOOLS).concat([
  {
    name: 'cancelar_rascunho',
    description: 'Descarta o rascunho de reserva.',
    input_schema: { type: 'object', properties: {} },
  },
]);

function resolvePropertyId(raw) {
  var s = String(raw || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  var q = s.toLowerCase();
  var i;
  for (i = 0; i < properties.length; i++) {
    var p = properties[i];
    var blob = ((p.title || '') + ' ' + (p.location || '') + ' ' + (p.address || '')).toLowerCase();
    if (blob.indexOf(q) >= 0) return p.id;
  }
  var aliases = [
    [2, 'itauna'], [2, 'itaúna'], [3, 'bandeirantes'], [4, 'laranjal'], [4, 'jussara'],
    [5, 'apolo'], [6, 'coelho'], [7, 'nova cidade'], [8, 'marica'], [8, 'maricá'],
  ];
  for (i = 0; i < aliases.length; i++) {
    if (q.indexOf(aliases[i][1]) >= 0) return aliases[i][0];
  }
  return null;
}

async function findBrokerByQuery(query) {
  var q = String(query || '').trim().toLowerCase();
  if (!q || q === 'a definir' || q === 'nenhum') return null;
  var snap = await admin.firestore().collection('brokers').limit(400).get();
  var hits = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    var name = String(d.name || '').toLowerCase();
    var email = String(d.email || '').toLowerCase();
    if (name.indexOf(q) >= 0 || email.indexOf(q) >= 0) {
      hits.push({ id: doc.id, name: d.name || '', email: d.email || '' });
    }
  });
  return hits;
}

function userConfirmed(text) {
  return /\b(sim|confirmo|confirma|pode reservar|pode fazer|fechado|ok pode|isso)\b/i.test(String(text || ''));
}

async function executeSecretaryTool(name, input, context) {
  if (!isSecretaryAdminPhone(context.from)) {
    return 'Ação recusada: este WhatsApp não é o administrador geral.';
  }
  input = input || {};
  var db = admin.firestore();

  var extra = await ops.executeExtraTool(name, input, context);
  if (extra != null) return extra;

  if (name === 'listar_reservas_corretores') {
    var listed = await reports.listReservationGroups();
    if (!listed.groups.length) return 'Nenhuma reserva ativa.';
    return 'Reservas ativas: ' + listed.total + '\n' + listed.groups.map(function(g) {
      return '- ' + g.name + ': ' + g.count;
    }).join('\n');
  }

  if (name === 'enviar_relatorio_reservas') {
    var sent = await reports.sendReservationReportsToAdmin(context.from, input.corretor, context.phoneNumberId);
    return sent.message;
  }

  if (name === 'estoque_empreendimento') {
    return formatPropertyInventory(input.propertyId, { includeEngineering: true });
  }

  if (name === 'consultar_unidade') {
    return formatUnitDetail(input.propertyId, input.unidade, { includeEngineering: true });
  }

  if (name === 'preparar_reserva') {
    var pid = resolvePropertyId(input.empreendimento);
    if (!pid) return 'Não reconheci o empreendimento. Use o nome ou o ID (2 a 8).';
    var slot = resolveSaleSlot(pid, input.unidade);
    if (slot.error) return slot.error;
    var brokerHits = await findBrokerByQuery(input.corretor);
    if (brokerHits && brokerHits.length > 1) {
      return 'Achei mais de um corretor: ' + brokerHits.map(function(b) { return b.name; }).join(', ') + '. Peça o nome completo.';
    }
    var broker = brokerHits && brokerHits[0] ? brokerHits[0] : null;
    var draft = {
      propertyId: pid,
      unitCode: slot.unitCode,
      clientName: String(input.clienteNome || '').trim(),
      clientCpf: String(input.clienteCpf || '').replace(/\D/g, ''),
      clientPhone: String(input.clienteTelefone || '').trim(),
      brokerId: broker ? broker.id : '',
      brokerName: broker ? broker.name : String(input.corretor || 'A definir').trim(),
      notes: String(input.observacao || '').trim(),
      createdAt: new Date().toISOString(),
    };
    if (!draft.clientName) return 'Falta o nome do cliente.';
    await updateLead(context.from, { secretaryDraft: draft, updatedAt: new Date().toISOString() });
    return 'Rascunho pronto, ainda NÃO gravei.\n' +
      'Empreendimento ID ' + pid + '\nUnidade: ' + draft.unitCode +
      '\nCliente: ' + draft.clientName +
      (draft.clientCpf ? '\nCPF: ' + draft.clientCpf : '') +
      '\nCorretor: ' + draft.brokerName +
      '\nPeça confirmação explícita (sim) antes de confirmar_reserva.';
  }

  if (name === 'cancelar_rascunho') {
    await updateLead(context.from, { secretaryDraft: null, updatedAt: new Date().toISOString() });
    return 'Rascunho cancelado.';
  }

  if (name === 'confirmar_reserva') {
    if (!userConfirmed(context.userText)) {
      return 'Ainda não gravei. Peça ao administrador para responder *sim* confirmando a reserva.';
    }
    var lead = await getLeadByPhone(context.from);
    var draftNow = lead && lead.secretaryDraft;
    if (!draftNow || draftNow.type === 'reserva_acao' || !draftNow.propertyId || !draftNow.unitCode || !draftNow.clientName) {
      return 'Não há rascunho completo. Use preparar_reserva antes.';
    }
    var created = await reservationsHandlers.adminCreateReservationInternal(db, {
      propertyId: draftNow.propertyId,
      unitCode: draftNow.unitCode,
      status: 'active',
      brokerId: draftNow.brokerId || '',
      brokerName: draftNow.brokerName || 'A definir',
      client: {
        name: draftNow.clientName,
        cpf: draftNow.clientCpf || '',
        phone: draftNow.clientPhone || '',
      },
      notes: draftNow.notes || '',
      source: 'bia_secretaria',
    }, 'bia-secretaria');
    if (!created.ok) return 'Não gravei: ' + created.error;
    await updateLead(context.from, { secretaryDraft: null, updatedAt: new Date().toISOString() });
    var r = created.reservation || {};
    return 'Reserva concluída.\nID: ' + (r.id || '') +
      '\n' + (r.propertyTitle || '') + ' · ' + (r.unitCode || '') +
      '\nCliente: ' + ((r.client && r.client.name) || draftNow.clientName) +
      '\nCorretor: ' + (r.brokerName || draftNow.brokerName) +
      '\nStatus: ativa. Unidade marcada como reservada. Prazo: 3 dias úteis.';
  }

  return 'Ferramenta desconhecida.';
}

function dedupeHistory(history, textForAi) {
  var messages = (history || []).map(function(m) {
    return { role: m.role === 'user' ? 'user' : 'assistant', content: m.content };
  });
  if (!messages.length || (messages.length === 1 && messages[0].role === 'user')) {
    messages = [{ role: 'user', content: textForAi }];
  }
  if (messages.length && messages[messages.length - 1].role === 'user' &&
      messages[messages.length - 1].content !== textForAi) {
    messages.push({ role: 'user', content: textForAi });
  }
  var deduped = [];
  var i;
  for (i = 0; i < messages.length; i++) {
    var m = messages[i];
    if (!deduped.length || deduped[deduped.length - 1].role !== m.role) deduped.push({ role: m.role, content: m.content });
    else deduped[deduped.length - 1].content += '\n' + m.content;
  }
  if (!deduped.length) deduped.push({ role: 'user', content: textForAi });
  if (deduped[0].role !== 'user') deduped.unshift({ role: 'user', content: textForAi });
  return deduped;
}

async function handleSecretaryMessage(phone, textForAi, messageData) {
  try {
    var direct = await ops.tryDirectDocumentSend({
      from: phone,
      phoneNumberId: messageData.phoneNumberId,
    }, textForAi);
    if (direct) {
      var directMsg = String(direct);
      await saveMessage(phone, 'assistant', directMsg, 'bot');
      await sendTextMessage(phone, directMsg, { phoneNumberId: messageData.phoneNumberId });
      return;
    }
  } catch (directErr) {
    console.error('[Bia secretária] documento:', directErr.message);
  }
  var history = await getConversationHistory(phone, 20);
  var messages = dedupeHistory(history, textForAi);
  var client = getClient();
  var response = await client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 1200,
    system: SECRETARY_PROMPT,
    tools: SECRETARY_TOOLS,
    messages: messages,
  });

  var finalText = '';
  var iterations = 0;
  while (response.stop_reason === 'tool_use' && iterations < 8) {
    iterations++;
    var toolBlocks = response.content.filter(function(b) { return b.type === 'tool_use'; });
    var textBlocks = response.content.filter(function(b) { return b.type === 'text'; });
    if (textBlocks.length) finalText += textBlocks.map(function(b) { return b.text; }).join('');
    var toolResults = [];
    var t;
    for (t = 0; t < toolBlocks.length; t++) {
      var tool = toolBlocks[t];
      var result = await executeSecretaryTool(tool.name, tool.input, {
        from: phone,
        phoneNumberId: messageData.phoneNumberId,
        userText: textForAi,
      });
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tool.id,
        content: String(result || ''),
      });
    }
    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: toolResults });
    response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1200,
      system: SECRETARY_PROMPT,
      tools: SECRETARY_TOOLS,
      messages: messages,
    });
  }

  var lastTexts = response.content.filter(function(b) { return b.type === 'text'; });
  if (lastTexts.length) finalText += lastTexts.map(function(b) { return b.text; }).join('');
  if (!finalText.trim()) {
    finalText = 'Pronto. Pode pedir o relatório de um corretor, o estoque de um empreendimento ou uma reserva.';
  }
  await saveMessage(phone, 'assistant', finalText, 'bot');
  await sendTextMessage(phone, finalText, { phoneNumberId: messageData.phoneNumberId });
  await updateLead(phone, {
    contactType: 'admin_secretaria',
    followUpExcluded: true,
    followUpExcludeReason: 'admin_secretaria',
    modo_humano: false,
    updatedAt: new Date().toISOString(),
  });
}

module.exports = {
  SECRETARY_ADMIN_PHONE,
  isSecretaryAdminPhone,
  handleSecretaryMessage,
};
