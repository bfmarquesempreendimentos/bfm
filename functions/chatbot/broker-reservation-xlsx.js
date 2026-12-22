'use strict';

var admin = require('firebase-admin');
var ExcelJS = require('exceljs');
var propertyUnitsCatalog = require('./property-units-data');
var unitEngineering = require('../unit-engineering');
var { uploadMediaBuffer, sendMediaById } = require('./whatsapp-api');

var WA_CAPTION =
  'Olá! Segue a relação das suas reservas. Por favor, atualize os campos amarelos com a situação de cada venda, pendências e previsão, e me devolva por aqui para atualizarmos o sistema.';

function matchesActive(r) {
  return String((r && r.status) || '').toLowerCase() === 'active';
}

function brokerKey(r) {
  var email = String((r && r.brokerEmail) || '').trim().toLowerCase();
  if (email) return 'e:' + email;
  var id = String((r && r.brokerId) || '').trim();
  if (id) return 'i:' + id;
  var name = String((r && r.brokerName) || '').trim();
  if (name && name !== 'A definir' && name !== 'N/A') return 'n:' + name.toLowerCase();
  return 'unassigned';
}

function brokerDisplayName(r) {
  var name = String((r && r.brokerName) || '').trim();
  if (name && name !== 'A definir' && name !== 'N/A') return name;
  var email = String((r && r.brokerEmail) || '').trim();
  if (email) return email;
  return 'Sem corretor';
}

function propertyLabel(r) {
  if (r && r.propertyTitle) return r.propertyTitle;
  var raw = propertyUnitsCatalog[String(r && r.propertyId)] || propertyUnitsCatalog[r && r.propertyId];
  if (raw && raw.name) return raw.name;
  return 'Empreendimento ' + ((r && r.propertyId) || '');
}

function normUnitKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function lookupMatricula(r, fichaMap) {
  var pid = String(r.propertyId || '');
  var key = pid + '|' + normUnitKey(r.unitCode);
  if (fichaMap && fichaMap[key]) return fichaMap[key];
  var raw = propertyUnitsCatalog[String(r.propertyId)] || propertyUnitsCatalog[r.propertyId];
  var map = raw && raw.matriculas ? raw.matriculas : {};
  if (r.unitCode && map[r.unitCode]) return String(map[r.unitCode]);
  var target = normUnitKey(r.unitCode);
  var keys = Object.keys(map);
  var i;
  for (i = 0; i < keys.length; i++) {
    if (normUnitKey(keys[i]) === target && map[keys[i]]) return String(map[keys[i]]);
  }
  return '';
}

async function loadMatriculaIndex() {
  var snap = await admin.firestore().collection('unit_engineering').limit(2000).get();
  var map = {};
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    var mat = String(d.matricula || '').trim();
    if (!mat) return;
    map[String(d.propertyId) + '|' + normUnitKey(d.unitCode)] = mat;
  });
  return map;
}

function clientName(r) {
  var c = (r && (r.client || r.clientInfo)) || {};
  return c.name || '';
}

function statusSistema(r) {
  var st = String((r && r.status) || '');
  if (st === 'active') return 'Ativa';
  if (st === 'pending') return 'Pendente';
  if (st === 'signed') return 'Assinada';
  return st || '—';
}

function slugName(name) {
  return String(name || 'corretor')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40) || 'corretor';
}

async function loadActiveReservations() {
  var snap = await admin.firestore().collection('reservations').limit(1000).get();
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    d.id = doc.id;
    if (matchesActive(d)) rows.push(d);
  });
  return rows;
}

function groupReservations(rows) {
  var map = {};
  var order = [];
  (rows || []).forEach(function(r) {
    var k = brokerKey(r);
    if (!map[k]) {
      map[k] = {
        key: k,
        name: brokerDisplayName(r),
        email: String(r.brokerEmail || '').trim().toLowerCase(),
        reservations: [],
      };
      order.push(k);
    }
    map[k].reservations.push(r);
  });
  order.sort(function(a, b) {
    return map[a].name.localeCompare(map[b].name, 'pt-BR');
  });
  return order.map(function(k) { return map[k]; });
}

function findGroup(groups, query) {
  var q = String(query || '').trim().toLowerCase();
  if (!q || q === 'todos' || q === 'todas' || q === 'all') return null;
  var hits = groups.filter(function(g) {
    return String(g.name || '').toLowerCase().indexOf(q) >= 0 ||
      String(g.email || '').toLowerCase().indexOf(q) >= 0;
  });
  return hits;
}

async function buildWorkbookBuffer(group, engineeringMap, matriculaMap) {
  var wb = new ExcelJS.Workbook();
  wb.creator = 'B F Marques';
  var sheet = wb.addWorksheet('Reservas', { views: [{ showGridLines: false }] });
  sheet.columns = [
    { width: 38 }, { width: 16 }, { width: 14 }, { width: 18 },
    { width: 18 }, { width: 22 }, { width: 16 }, { width: 22 },
    { width: 24 }, { width: 14 },
  ];
  sheet.mergeCells('A2:J2');
  sheet.getCell('A2').value = group.name;
  sheet.getCell('A2').font = { bold: true, size: 16, name: 'Calibri', color: { argb: 'FF0B1F3A' } };
  sheet.mergeCells('A3:J3');
  sheet.getCell('A3').value = 'Exportado em ' + new Date().toLocaleDateString('pt-BR');
  sheet.mergeCells('A4:J4');
  sheet.getCell('A4').value = 'Preencher os campos amarelos e devolver a planilha pelo WhatsApp.';

  var headers = [
    'Empreendimento / endereço', 'Unidade', 'Matrícula', 'Engenharia válida?',
    'Valor da engenharia (R$)', 'Nome na reserva', 'Situação no sistema',
    'Situação atual da venda', 'Pendência / próximo passo', 'Previsão',
  ];
  var headerRow = sheet.getRow(6);
  headers.forEach(function(h, i) {
    var cell = headerRow.getCell(i + 1);
    cell.value = h;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri', size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  });

  var rowNum = 7;
  var pidMap;
  group.reservations.forEach(function(r) {
    var engMap = (engineeringMap && engineeringMap[String(r.propertyId)]) || {};
    var engVal = engMap[r.unitCode];
    if (engVal == null) {
      pidMap = engMap;
      Object.keys(pidMap).some(function(code) {
        if (String(code).toLowerCase().replace(/[^a-z0-9]/g, '') === String(r.unitCode || '').toLowerCase().replace(/[^a-z0-9]/g, '')) {
          engVal = pidMap[code];
          return true;
        }
        return false;
      });
    }
    var report = r.brokerReport || {};
    var values = [
      propertyLabel(r),
      r.unitCode || '',
      lookupMatricula(r, matriculaMap),
      engVal != null && engVal !== '' ? 'Sim' : (report.engineeringValid || 'A confirmar'),
      engVal != null && engVal !== '' ? Number(engVal) : '',
      clientName(r),
      statusSistema(r),
      report.saleStatus || '',
      report.pendingNext || '',
      report.forecast || '',
    ];
    var excelRow = sheet.getRow(rowNum);
    values.forEach(function(val, i) {
      var cell = excelRow.getCell(i + 1);
      cell.value = val;
      if (i === 4 && val !== '' && val != null) cell.numFmt = '"R$" #,##0.00';
      if (i === 3 || i === 4 || i === 7 || i === 8 || i === 9) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
      }
    });
    rowNum += 1;
  });

  var buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

async function sendWorkbookToPhone(phone, buffer, filename, phoneNumberId) {
  var uploaded = await uploadMediaBuffer(
    buffer,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename,
    { phoneNumberId: phoneNumberId }
  );
  var sent = await sendMediaById(phone, 'document', uploaded.id, {
    filename: filename,
    caption: WA_CAPTION,
    phoneNumberId: phoneNumberId,
  });
  return sent;
}

async function listReservationGroups() {
  var rows = await loadActiveReservations();
  var groups = groupReservations(rows);
  return {
    total: rows.length,
    groups: groups.map(function(g) {
      return { name: g.name, email: g.email, count: g.reservations.length };
    }),
  };
}

/**
 * Gera e envia planilha(s) para o telefone do admin (quem pediu).
 * query: nome do corretor, ou "todos".
 */
async function sendReservationReportsToAdmin(adminPhone, query, phoneNumberId) {
  var rows = await loadActiveReservations();
  var groups = groupReservations(rows);
  if (!groups.length) {
    return { ok: true, sent: 0, message: 'Não há reservas ativas para montar planilha.' };
  }
  var selected = groups;
  var hits = findGroup(groups, query);
  if (hits) {
    if (!hits.length) {
      return {
        ok: false,
        sent: 0,
        message: 'Não achei corretor com esse nome. Corretores com reserva ativa: ' +
          groups.map(function(g) { return g.name + ' (' + g.reservations.length + ')'; }).join(', '),
      };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        sent: 0,
        message: 'Mais de um corretor bate com esse nome: ' + hits.map(function(g) { return g.name; }).join(', ') +
          '. Peça o nome completo.',
      };
    }
    selected = hits;
  }
  if (selected.length > 12) {
    return {
      ok: false,
      sent: 0,
      message: 'São ' + selected.length + ' corretores. Peça um corretor específico, ou diga “os 12 primeiros” depois de eu listar.',
    };
  }

  var engineeringMap = await unitEngineering.loadValidEngineeringMap(admin.firestore());
  var matriculaMap = await loadMatriculaIndex();
  var today = new Date().toISOString().slice(0, 10);
  var sentNames = [];
  var i;
  for (i = 0; i < selected.length; i++) {
    var g = selected[i];
    var buf = await buildWorkbookBuffer(g, engineeringMap, matriculaMap);
    var filename = 'Reservas_' + slugName(g.name) + '_' + today + '.xlsx';
    await sendWorkbookToPhone(adminPhone, buf, filename, phoneNumberId);
    sentNames.push(g.name + ' (' + g.reservations.length + ')');
  }
  return {
    ok: true,
    sent: sentNames.length,
    message: 'Enviei ' + sentNames.length + ' planilha(s) para você: ' + sentNames.join(', ') + '.',
  };
}

module.exports = {
  listReservationGroups,
  sendReservationReportsToAdmin,
};
