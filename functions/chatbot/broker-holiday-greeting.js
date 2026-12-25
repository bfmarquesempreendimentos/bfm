/**
 * Mensagens de Natal e Ano Novo para corretores parceiros.
 * Envio pela Bia: texto livre dentro da janela de 24h; fora dela, template campanha_corretor_msg.
 */

const { sanitizeWhatsAppTemplateParam } = require('./whatsapp-api');

const GREETINGS = {
  'natal-2026': {
    date: '2026-12-25',
    build: buildChristmasMessage,
  },
  'ano-novo-2027': {
    date: '2027-01-01',
    build: buildNewYearMessage,
  },
};

function firstName(broker) {
  var raw = String((broker && broker.name) || '').trim();
  if (!raw || raw.indexOf('@') >= 0) return 'corretor';
  var token = raw.split(/\s+/)[0] || '';
  token = token.replace(/[^A-Za-zÀ-ÿ'-]/g, '');
  if (!token) return 'corretor';
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function buildChristmasMessage(broker) {
  var nome = firstName(broker);
  return (
    'Olá, ' + nome + '!\n\n' +
    'Neste Natal, a B F Marques Empreendimentos agradece a sua parceria. ' +
    'Obrigado pelo cuidado com cada cliente, pela confiança e pelo trabalho de todos os dias.\n\n' +
    'Celebramos o nascimento de Jesus. Ele veio ao mundo com simplicidade, ' +
    'trouxe luz a quem caminhava no escuro e nos ensinou que o amor se prova no cuidado com o próximo. ' +
    'Que essa luz entre na sua casa, aqueça a sua família e renove a sua esperança.\n\n' +
    'Desejamos um Feliz Natal, com paz, saúde e alegria, ao lado de quem você ama.\n\n' +
    'Com carinho,\n' +
    'B F Marques Empreendimentos'
  );
}

/** A Meta rejeita quebra de linha e acento na variável do template (erro 132018). */
function templateBodyForMeta(text) {
  var map = {
    'á': 'a', 'à': 'a', 'ã': 'a', 'â': 'a', 'ä': 'a',
    'é': 'e', 'è': 'e', 'ê': 'e', 'ë': 'e',
    'í': 'i', 'ì': 'i', 'î': 'i', 'ï': 'i',
    'ó': 'o', 'ò': 'o', 'õ': 'o', 'ô': 'o', 'ö': 'o',
    'ú': 'u', 'ù': 'u', 'û': 'u', 'ü': 'u',
    'ç': 'c', 'ñ': 'n',
    'Á': 'A', 'À': 'A', 'Ã': 'A', 'Â': 'A',
    'É': 'E', 'Ê': 'E', 'Í': 'I', 'Ó': 'O', 'Õ': 'O', 'Ô': 'O',
    'Ú': 'U', 'Ç': 'C',
  };
  var s = String(text || '');
  var out = '';
  var i;
  for (i = 0; i < s.length; i++) {
    out += map[s.charAt(i)] != null ? map[s.charAt(i)] : s.charAt(i);
  }
  out = out.split(/\n+/).map(function(line) {
    return line.replace(/\s+/g, ' ').trim();
  }).filter(Boolean).map(function(line) {
    if (/[.!?,:;]$/.test(line)) return line;
    return line + '.';
  }).join(' ');
  out = out.replace(/[()]/g, '');
  out = sanitizeWhatsAppTemplateParam(out);
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > 1024) out = out.substring(0, 1021) + '...';
  return out;
}

function buildNewYearMessage(broker) {
  var nome = firstName(broker);
  return (
    'Olá, ' + nome + '!\n\n' +
    'Que 2027 chegue com paz, saúde e novos caminhos para você e sua família.\n\n' +
    'Agradecemos a parceria neste ano. Seguimos juntos, com fé no trabalho bem feito ' +
    'e no cuidado com cada pessoa que confia em nós.\n\n' +
    'Feliz Ano Novo!\n' +
    'B F Marques Empreendimentos'
  );
}

function saoPauloParts(now) {
  var fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  var parts = {};
  fmt.formatToParts(now || new Date()).forEach(function(p) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  });
  return {
    date: parts.year + '-' + parts.month + '-' + parts.day,
    hour: parseInt(parts.hour, 10),
    minute: parseInt(parts.minute, 10),
  };
}

function greetingDue(now) {
  var parts = saoPauloParts(now);
  var key;
  for (key in GREETINGS) {
    if (!Object.prototype.hasOwnProperty.call(GREETINGS, key)) continue;
    if (GREETINGS[key].date === parts.date && parts.hour >= 9) {
      return { key: key, greeting: GREETINGS[key] };
    }
  }
  return null;
}

async function sendOneGreeting(opts) {
  var phone = opts.phone;
  var text = opts.text;
  var phoneNumberId = opts.phoneNumberId;
  var hasSession = opts.hasSession;
  var sendTextMessage = opts.sendTextMessage;
  var sendTemplateMessage = opts.sendTemplateMessage;
  var waOpts = phoneNumberId ? { phoneNumberId: phoneNumberId } : {};

  if (hasSession) {
    try {
      var textResult = await sendTextMessage(phone, text, waOpts);
      return { ok: true, mode: 'text', messageId: textResult && textResult.messageId };
    } catch (textErr) {
      var textMsg = (textErr && textErr.message) || '';
      if (!/template|24.?hour|re-engagement|janela|131047|131026/i.test(textMsg)) {
        throw textErr;
      }
    }
  }

  var body = templateBodyForMeta(text);
  var langs = [];
  var seenLang = {};
  (opts.languages || ['pt_BR']).forEach(function(code) {
    var lang = String(code || '').trim();
    if (!lang || seenLang[lang]) return;
    seenLang[lang] = true;
    langs.push(lang);
  });
  if (!langs.length) langs.push('pt_BR');
  var lastErr = null;
  var i;
  for (i = 0; i < langs.length; i++) {
    try {
      var tpl = await sendTemplateMessage(phone, opts.templateName || 'campanha_corretor_msg', langs[i], [{
        type: 'body',
        parameters: [{ type: 'text', text: body }],
      }], waOpts);
      return { ok: true, mode: 'template', messageId: tpl && tpl.messageId, language: langs[i] };
    } catch (tplErr) {
      lastErr = tplErr;
    }
  }
  throw lastErr || new Error('Falha ao enviar a mensagem de fim de ano.');
}

async function runHolidayGreetingSend(deps) {
  var now = deps.now || new Date();
  var due = greetingDue(now);
  if (!due) return { ok: true, skipped: true, reason: 'fora_da_data' };

  var db = deps.db;
  var runRef = db.collection('broker_holiday_greetings').doc(due.key);
  var snap = await runRef.get();
  var prev = snap.exists ? (snap.data() || {}) : {};
  if (prev.status === 'done') {
    return { ok: true, skipped: true, reason: 'ja_enviado', key: due.key };
  }

  var lockAt = prev.lockedAt ? new Date(prev.lockedAt).getTime() : 0;
  if (prev.status === 'running' && lockAt && (Date.now() - lockAt) < 9 * 60 * 1000) {
    return { ok: true, skipped: true, reason: 'em_andamento', key: due.key };
  }

  await runRef.set({
    status: 'running',
    lockedAt: new Date().toISOString(),
    date: due.greeting.date,
    startedAt: prev.startedAt || new Date().toISOString(),
  }, { merge: true });

  var targets = await deps.listTargets();
  var sentPhones = prev.sentPhones || {};
  var sent = 0;
  var errors = 0;
  var skipped = 0;
  var issues = [];
  var seen = {};
  var i;

  for (i = 0; i < targets.length; i++) {
    var broker = targets[i];
    var phone = deps.normalizePhone(broker.phone);
    if (!phone || seen[phone]) {
      skipped += 1;
      continue;
    }
    seen[phone] = true;
    if (sentPhones[phone]) {
      skipped += 1;
      continue;
    }
    var text = due.greeting.build(broker);
    try {
      var hasSession = await deps.hasSession(phone);
      var result = await sendOneGreeting({
        phone: phone,
        text: text,
        phoneNumberId: deps.phoneNumberId,
        hasSession: hasSession,
        sendTextMessage: deps.sendTextMessage,
        sendTemplateMessage: deps.sendTemplateMessage,
        templateName: deps.templateName,
        languages: deps.languages,
      });
      sentPhones[phone] = {
        brokerId: broker.id,
        mode: result.mode,
        at: new Date().toISOString(),
      };
      sent += 1;
      await runRef.set({ sentPhones: sentPhones, lockedAt: new Date().toISOString() }, { merge: true });
    } catch (err) {
      errors += 1;
      issues.push({
        brokerId: broker.id,
        error: (err && err.message) ? String(err.message).slice(0, 240) : 'erro',
      });
    }
  }

  var status = errors ? 'partial' : 'done';
  await runRef.set({
    status: status,
    finishedAt: new Date().toISOString(),
    sent: sent,
    errors: errors,
    skipped: skipped,
    issues: issues.slice(0, 40),
    sentPhones: sentPhones,
  }, { merge: true });

  return {
    ok: errors === 0,
    key: due.key,
    sent: sent,
    errors: errors,
    skipped: skipped,
    status: status,
  };
}

module.exports = {
  GREETINGS: GREETINGS,
  firstName: firstName,
  buildChristmasMessage: buildChristmasMessage,
  buildNewYearMessage: buildNewYearMessage,
  templateBodyForMeta: templateBodyForMeta,
  greetingDue: greetingDue,
  runHolidayGreetingSend: runHolidayGreetingSend,
};
