#!/usr/bin/env node
'use strict';

/**
 * Importa a relação de imóveis (IPTU) no Portfólio:
 * - Unidades dos empreendimentos 2–8: inscrição municipal + matrícula
 * - Patrimônio avulso (ids 100+): property_dossiers + unit_engineering
 *
 * Uso:
 *   node scripts/aplicar-relacao-imoveis-iptu.js --dry-run
 *   node scripts/aplicar-relacao-imoveis-iptu.js
 *
 * Auth: token do Firebase CLI (~/.config/configstore/firebase-tools.json).
 */

var fs = require('fs');
var os = require('os');
var path = require('path');

var PROJECT_ID = 'site-interativo-b-f-marques';
var SEED_PATH = path.join(__dirname, '..', 'data', 'relacao-imoveis-iptu-seed.json');
var UNIT_COL = 'unit_engineering';
var PROP_COL = 'property_dossiers';

var DRY = process.argv.indexOf('--dry-run') >= 0;

function dossierId(propertyId, unitCode) {
  var u = String(unitCode || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return String(propertyId) + '__' + (u.slice(0, 80) || 'unidade');
}

async function getFirebaseCliAccessToken() {
  var cfgPath = path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json');
  if (!fs.existsSync(cfgPath)) throw new Error('Firebase CLI não autenticado. Rode: firebase login');
  var cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  var tokens = cfg && cfg.tokens;
  if (!tokens || !tokens.refresh_token) throw new Error('Refresh token ausente. Rode: firebase login');
  if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at - 120000) {
    return tokens.access_token;
  }
  // refresh
  var body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
  });
  var res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: String(body),
  });
  if (!res.ok) throw new Error('Falha ao renovar token Firebase: ' + res.status);
  var json = await res.json();
  tokens.access_token = json.access_token;
  tokens.expires_at = Date.now() + (Number(json.expires_in || 3600) * 1000);
  cfg.tokens = tokens;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return tokens.access_token;
}

function firestoreValue(v) {
  if (v === true || v === false) return { booleanValue: v };
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'number' && isFinite(v)) {
    if (Number.isInteger(v)) return { integerValue: String(v) };
    return { doubleValue: v };
  }
  return { stringValue: String(v) };
}

function toFirestoreFields(obj) {
  var fields = {};
  Object.keys(obj).forEach(function(k) {
    fields[k] = firestoreValue(obj[k]);
  });
  return fields;
}

async function patchDoc(accessToken, collection, docId, patch) {
  var mask = Object.keys(patch);
  var qs = mask.map(function(f) {
    return 'updateMask.fieldPaths=' + encodeURIComponent(f);
  }).join('&');
  var url =
    'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID +
    '/databases/(default)/documents/' + collection + '/' + encodeURIComponent(docId) +
    (qs ? '?' + qs : '');
  if (DRY) {
    console.log('[dry-run] PATCH', collection + '/' + docId, JSON.stringify(patch));
    return;
  }
  var res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields: toFirestoreFields(patch) }),
  });
  if (!res.ok) {
    var errText = await res.text();
    throw new Error(collection + '/' + docId + ': ' + res.status + ' ' + errText.slice(0, 400));
  }
}

function sleep(ms) {
  return new Promise(function(r) { setTimeout(r, ms); });
}

async function main() {
  var seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  var token = await getFirebaseCliAccessToken();
  var now = new Date().toISOString();
  var ok = 0;
  var fail = 0;

  console.log(DRY ? '=== DRY RUN ===' : '=== APLICANDO ===');
  console.log('Unidades de catálogo:', (seed.matchedCatalogUnits || []).length);
  console.log('Imóveis patrimônio:', (seed.patrimonioProperties || []).length);

  for (var i = 0; i < (seed.matchedCatalogUnits || []).length; i++) {
    var u = seed.matchedCatalogUnits[i];
    var id = dossierId(u.propertyId, u.unitCode);
    var patch = {
      propertyId: u.propertyId,
      unitCode: u.unitCode,
      inscricaoMunicipal: u.inscricaoMunicipal || '',
      updatedAt: now,
      updatedBy: 'script-relacao-iptu-2026-12',
    };
    if (u.matricula) patch.matricula = u.matricula;
    try {
      await patchDoc(token, UNIT_COL, id, patch);
      ok++;
      console.log('OK unidade', id, patch.inscricaoMunicipal, patch.matricula || '');
    } catch (e) {
      fail++;
      console.error('FAIL', id, e.message);
    }
    await sleep(40);
  }

  for (var p = 0; p < (seed.patrimonioProperties || []).length; p++) {
    var prop = seed.patrimonioProperties[p];
    var propPatch = {
      officialName: prop.officialName || '',
      street: prop.street || '',
      neighborhood: prop.neighborhood || '',
      city: prop.city || '',
      inventoryKind: 'patrimonio',
      occupancy: prop.occupancy || 'vago',
      inSales: false,
      notes: prop.notes || '',
      updatedAt: now,
      updatedBy: 'script-relacao-iptu-2026-12',
    };
    if (prop.inscricaoTerreno) propPatch.inscricaoTerreno = prop.inscricaoTerreno;
    try {
      await patchDoc(token, PROP_COL, String(prop.propertyId), propPatch);
      ok++;
      console.log('OK dossier', prop.propertyId, prop.officialName);
    } catch (e) {
      fail++;
      console.error('FAIL dossier', prop.propertyId, e.message);
    }
    await sleep(40);

    for (var j = 0; j < (prop.units || []).length; j++) {
      var uu = prop.units[j];
      var uid = dossierId(prop.propertyId, uu.unitCode);
      var up = {
        propertyId: prop.propertyId,
        unitCode: uu.unitCode,
        inscricaoMunicipal: uu.inscricaoMunicipal || '',
        matricula: uu.matricula || '',
        occupancy: uu.occupancy || 'vago',
        notes: uu.notes || '',
        updatedAt: now,
        updatedBy: 'script-relacao-iptu-2026-12',
      };
      try {
        await patchDoc(token, UNIT_COL, uid, up);
        ok++;
        console.log('OK patrim unit', uid, up.inscricaoMunicipal);
      } catch (e) {
        fail++;
        console.error('FAIL', uid, e.message);
      }
      await sleep(40);
    }
  }

  console.log('\nConcluído. ok=' + ok + ' fail=' + fail + (DRY ? ' (dry-run)' : ''));
  if (!DRY) {
    console.log('Preencha iptuMonthlyAmount nas fichas (ou mande a lista de valores) para gerar encargos mensais no Financeiro.');
  }
}

main().catch(function(err) {
  console.error(err);
  process.exit(1);
});
