'use strict';

var admin = require('firebase-admin');
var { verifyAdminAuth } = require('./admin-auth');
var {
  uploadMediaBuffer,
  sendMediaById,
  extractMetaError,
  listWabaPhoneNumbers,
  waitForWhatsAppDeliveryStatus,
  explainMetaDeliveryError,
} = require('./chatbot/whatsapp-api');
var { getLeadByPhone } = require('./chatbot/lead-manager');

var BRUNO_PERSONAL_HINT = '995557010';

function allowCors(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function normalizeBrazilWhatsApp(phone) {
  var digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;
  while (digits.charAt(0) === '0') digits = digits.substring(1);
  if (digits.indexOf('5555') === 0) digits = digits.substring(2);
  var national = digits;
  if (digits.indexOf('55') === 0 && digits.length > 2) national = digits.substring(2);
  if (national.length === 10) national = national.substring(0, 2) + '9' + national.substring(2);
  if (national.length === 11) digits = '55' + national;
  else if (digits.length === 11) digits = '55' + digits;
  else return null;
  if (digits.length === 12 || digits.length === 13) return digits;
  if (digits.length > 13) return digits.substring(0, 13);
  return null;
}

function pickPersonalPhoneId(phones, campaignId, hintDigits) {
  var i;
  var p;
  var hint = String(hintDigits || BRUNO_PERSONAL_HINT).replace(/\D/g, '');
  if (hint.length >= 8) {
    for (i = 0; i < (phones || []).length; i++) {
      p = phones[i] || {};
      var disp = String(p.display_phone_number || '').replace(/\D/g, '');
      if (disp && disp.indexOf(hint.slice(-8)) >= 0) return String(p.id || '');
    }
  }
  for (i = 0; i < (phones || []).length; i++) {
    p = phones[i] || {};
    var pid = String(p.id || '');
    if (pid && pid !== String(campaignId || '')) return pid;
  }
  return '';
}

async function resolveSendPhoneNumberId(db, channel) {
  var snap = await db.collection('settings').doc('whatsapp').get();
  var s = snap.exists ? (snap.data() || {}) : {};
  var campaignId = String(s.phoneNumberId || s.lastWebhookPhoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  if (channel !== 'personal') {
    return { phoneNumberId: campaignId, channel: 'campaign', fallback: false };
  }
  if (s.personalPhoneNumberId) {
    return { phoneNumberId: String(s.personalPhoneNumberId).trim(), channel: 'personal', fallback: false };
  }
  var wabaId = String(s.wabaId || '').trim();
  var token = process.env.WHATSAPP_TOKEN;
  var phones = [];
  if (wabaId && token) {
    phones = await listWabaPhoneNumbers(token, wabaId);
  }
  var personalId = pickPersonalPhoneId(phones, campaignId, BRUNO_PERSONAL_HINT);
  if (personalId) {
    db.collection('settings').doc('whatsapp').set({
      personalPhoneNumberId: personalId,
      updatedAt: new Date().toISOString(),
    }, { merge: true }).catch(function() {});
    return { phoneNumberId: personalId, channel: 'personal', fallback: false };
  }
  return { phoneNumberId: campaignId, channel: 'campaign', fallback: true };
}

async function hasWhatsAppSessionWindow(waPhone) {
  if (!waPhone) return false;
  try {
    var lead = await getLeadByPhone(waPhone);
    if (!lead) return false;
    var lastUser = lead.lastUserMessageAt || lead.lastMessageAt || lead.updatedAt;
    if (!lastUser) return false;
    var age = Date.now() - new Date(lastUser).getTime();
    return age >= 0 && age < 24 * 60 * 60 * 1000;
  } catch (e) {
    return false;
  }
}

async function verifyDocumentDelivery(messageId) {
  if (!messageId) {
    return {
      deliveryStatus: 'unknown',
      deliveryFailed: false,
      deliveryHint: 'Meta não retornou ID da mensagem — entrega incerta. Confira o celular.',
    };
  }
  var delivery = await waitForWhatsAppDeliveryStatus(messageId, 18000);
  if (delivery.status === 'failed') {
    return {
      deliveryStatus: 'failed',
      deliveryFailed: true,
      deliveryHint: delivery.errorHint || explainMetaDeliveryError(delivery.errors) ||
        'A Meta reportou falha na entrega. Fora da janela de 24h o WhatsApp não entrega planilha (documento livre). Peça ao corretor mandar um “oi” para a Bia e tente de novo, ou use “Abrir conversa (eu envio)”.',
      deliveryErrors: delivery.errors || [],
    };
  }
  if (delivery.status === 'delivered' || delivery.status === 'read') {
    return { deliveryStatus: delivery.status, deliveryFailed: false, deliveryHint: '' };
  }
  if (delivery.status === 'sent') {
    return {
      deliveryStatus: 'sent',
      deliveryFailed: false,
      deliveryHint: 'Aceito pelo WhatsApp; confirmação no aparelho ainda pendente. Se não chegar em 1–2 min, use “Abrir conversa (eu envio)”.',
    };
  }
  return {
    deliveryStatus: delivery.status || 'pending',
    deliveryFailed: false,
    deliveryHint: 'Sem confirmação de entrega a tempo. Se não chegar, o corretor precisa falar com a Bia nas últimas 24h ou use “Abrir conversa (eu envio)”.',
  };
}

async function sendBrokerReservationReportsHttp(req, res) {
  allowCors(res);
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  if (!(await verifyAdminAuth(req)).ok) return res.status(403).json({ error: 'Acesso negado' });
  try {
    var body = req.body || {};
    var phone = normalizeBrazilWhatsApp(body.phone);
    if (!phone) return res.status(400).json({ error: 'WhatsApp do responsável inválido' });
    var b64 = String(body.xlsxBase64 || '').replace(/\s/g, '');
    if (!b64) return res.status(400).json({ error: 'Arquivo Excel ausente' });
    var filename = String(body.filename || 'Reservas.xlsx').replace(/[^\w.\-]+/g, '_');
    if (filename.indexOf('.xlsx') < 0) filename += '.xlsx';
    var caption = String(body.caption || '').slice(0, 1000);
    var buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 6 * 1024 * 1024) {
      return res.status(400).json({ error: 'Arquivo inválido ou grande demais' });
    }
    var db = admin.firestore();
    var resolved = await resolveSendPhoneNumberId(db, body.channel === 'personal' ? 'personal' : 'campaign');
    if (!resolved.phoneNumberId) {
      return res.status(400).json({ error: 'Número WhatsApp de envio não configurado' });
    }

    // Documento livre (xlsx) só entrega dentro da janela de 24h (cliente falou com o número da Bia).
    var hasSession = await hasWhatsAppSessionWindow(phone);
    if (!hasSession && body.forceOutsideSession !== true) {
      return res.status(409).json({
        ok: false,
        error:
          'Sem janela de 24h com este WhatsApp. A API até “aceita”, mas a planilha não chega no celular. ' +
          'Peça ao corretor mandar um “oi” para a Bia e tente de novo, ou use “Abrir conversa (eu envio)”.',
        code: 'NEEDS_SESSION_WINDOW',
        to: phone,
        channel: resolved.channel,
      });
    }

    var uploaded = await uploadMediaBuffer(
      buf,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename,
      { phoneNumberId: resolved.phoneNumberId }
    );
    var sent = await sendMediaById(phone, 'document', uploaded.id, {
      filename: filename,
      caption: caption,
      phoneNumberId: resolved.phoneNumberId,
    });
    var delivery = await verifyDocumentDelivery(sent && sent.messageId);

    if (delivery.deliveryFailed) {
      return res.status(502).json({
        ok: false,
        error: delivery.deliveryHint || 'WhatsApp não entregou a planilha no celular.',
        code: 'DELIVERY_FAILED',
        to: phone,
        filename: filename,
        channel: resolved.channel,
        waMessageId: (sent && sent.messageId) || '',
        deliveryStatus: delivery.deliveryStatus,
      });
    }

    return res.json({
      ok: true,
      to: phone,
      filename: filename,
      channel: resolved.channel,
      fallbackToCampaign: !!resolved.fallback,
      waMessageId: (sent && sent.messageId) || '',
      deliveryStatus: delivery.deliveryStatus,
      deliveryHint: delivery.deliveryHint || '',
      sessionWindow: hasSession,
    });
  } catch (err) {
    console.error('adminBrokerReservationReportSend:', err);
    return res.status(500).json({
      error: extractMetaError(err) || err.message || 'Falha no envio. Use “eu envio” e mande o arquivo na conversa.',
      ok: false,
    });
  }
}

module.exports = {
  sendBrokerReservationReportsHttp,
};
