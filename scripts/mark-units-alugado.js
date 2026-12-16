#!/usr/bin/env node
'use strict';
/**
 * Marca occupancy=alugado nas fichas unit_engineering (Firestore).
 * Uso: node scripts/mark-units-alugado.js
 * Auth: Firebase CLI (npx firebase-tools login).
 */

var fs = require('fs');
var os = require('os');
var path = require('path');

var PROJECT_ID = 'site-interativo-b-f-marques';
var COL = 'unit_engineering';
var HOLD = path.join(__dirname, 'data/rental-hold-2026-12-16.json');
var NOTE = 'Contrato de locação em preparação / unidade alugada — bloqueada para venda.';

function dossierId(propertyId, unitCode) {
  var u = String(unitCode || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return String(propertyId) + '__' + (u.slice(0, 80) || 'unidade');
}

function collectTargets(hold) {
  var out = [];
  var p3 = hold.properties['3'];
  var p4 = hold.properties['4'];
  (p3.units || []).forEach(function(code) {
    out.push({ propertyId: 3, unitCode: code, id: dossierId(3, code) });
  });
  [].concat(p4.unitsNewlyReserved || [], p4.alreadyReserved || []).forEach(function(code) {
    out.push({ propertyId: 4, unitCode: code, id: dossierId(4, code) });
  });
  return out;
}

async function getFirebaseCliAccessToken() {
  var cfgPath = path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json');
  if (!fs.existsSync(cfgPath)) throw new Error('Firebase CLI não autenticado. Rode: npx firebase-tools login');
  var cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  var tokens = cfg && cfg.tokens;
  if (!tokens || !tokens.refresh_token) throw new Error('Refresh token ausente. Rode: npx firebase-tools login --reauth');
  if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at - 60000) {
    return tokens.access_token;
  }
  var res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: tokens.client_id || '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com',
      client_secret: tokens.client_secret || 'jEPSIDlA8BnpT7QRf2VoKAcs',
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) throw new Error('Falha ao renovar token: ' + res.status + ' ' + (await res.text()).slice(0, 300));
  var json = await res.json();
  tokens.access_token = json.access_token;
  tokens.expires_at = Date.now() + (json.expires_in || 3600) * 1000;
  cfg.tokens = tokens;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return tokens.access_token;
}

async function firestoreGet(accessToken, docId) {
  var url =
    'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID +
    '/databases/(default)/documents/' + COL + '/' + encodeURIComponent(docId);
  var res = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('GET ' + docId + ': ' + res.status + ' ' + (await res.text()).slice(0, 300));
  return res.json();
}

function readStringField(doc, key) {
  if (!doc || !doc.fields || !doc.fields[key]) return '';
  return doc.fields[key].stringValue || '';
}

async function firestorePatch(accessToken, docId, fields, mask) {
  var qs = mask.map(function(f) { return 'updateMask.fieldPaths=' + encodeURIComponent(f); }).join('&');
  var url =
    'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID +
    '/databases/(default)/documents/' + COL + '/' + encodeURIComponent(docId) + '?' + qs;
  var res = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: fields }),
  });
  if (!res.ok) throw new Error('PATCH ' + docId + ': ' + res.status + ' ' + (await res.text()).slice(0, 400));
}

async function main() {
  var hold = JSON.parse(fs.readFileSync(HOLD, 'utf8'));
  var targets = collectTargets(hold);
  var token = await getFirebaseCliAccessToken();
  var email = ((JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json'), 'utf8')).user || {}).email) || 'admin@bfmarques';
  var now = new Date().toISOString();
  var i;
  var ok = 0;
  for (i = 0; i < targets.length; i++) {
    var t = targets[i];
    var existing = await firestoreGet(token, t.id);
    var oldNotes = readStringField(existing, 'notes');
    var notes = oldNotes;
    if (!/alugad|locação|locacao/i.test(oldNotes)) {
      notes = oldNotes ? oldNotes + ' | ' + NOTE : NOTE;
    }
    var fields = {
      occupancy: { stringValue: 'alugado' },
      propertyId: { integerValue: String(t.propertyId) },
      unitCode: { stringValue: t.unitCode },
      notes: { stringValue: notes.slice(0, 500) },
      updatedAt: { stringValue: now },
      updatedBy: { stringValue: email },
    };
    await firestorePatch(token, t.id, fields, Object.keys(fields));
    ok++;
    console.log('OK', t.id, 'occupancy=alugado');
  }
  console.log('Concluído:', ok, 'fichas');
}

main().catch(function(err) {
  console.error(err.message || err);
  process.exit(1);
});
