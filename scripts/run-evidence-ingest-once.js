#!/usr/bin/env node
'use strict';
/**
 * Dispara uma coleta do radar gravando direto no Firestore (OAuth Firebase CLI).
 * Uso: node scripts/run-evidence-ingest-once.js
 */
var fs = require('fs');
var path = require('path');
var os = require('os');
var crypto = require('crypto');
var axios = require(path.join(__dirname, '../functions/node_modules/axios'));
var radar = require(path.join(__dirname, '../functions/evidence-radar'));

var PROJECT = 'site-interativo-b-f-marques';

async function getToken() {
  var cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8'));
  var tokens = cfg.tokens || {};
  if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at - 60000) {
    return tokens.access_token;
  }
  var res = await axios.post(
    'https://oauth2.googleapis.com/token',
    new URLSearchParams({
      client_id: '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com',
      client_secret: 'jEPSIDlA8BnpT7QRf2VoKAcs',
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  tokens.access_token = res.data.access_token;
  tokens.expires_at = Date.now() + (res.data.expires_in || 3600) * 1000;
  cfg.tokens = tokens;
  fs.writeFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), JSON.stringify(cfg, null, 2));
  return tokens.access_token;
}

function toFirestoreValue(v) {
  if (v == null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number' && Number.isInteger(v)) return { integerValue: String(v) };
  if (typeof v === 'number') return { doubleValue: v };
  if (Array.isArray(v)) {
    return {
      arrayValue: {
        values: v.map(function(x) {
          if (typeof x === 'number' && Number.isInteger(x)) return { integerValue: String(x) };
          return { stringValue: String(x) };
        }),
      },
    };
  }
  return { stringValue: String(v) };
}

async function patchDoc(token, col, id, obj) {
  var fields = {};
  var mask = [];
  Object.keys(obj).forEach(function(k) {
    fields[k] = toFirestoreValue(obj[k]);
    mask.push(k);
  });
  var qs = mask.map(function(f) { return 'updateMask.fieldPaths=' + encodeURIComponent(f); }).join('&');
  var url =
    'https://firestore.googleapis.com/v1/projects/' + PROJECT +
    '/databases/(default)/documents/' + col + '/' + encodeURIComponent(id) + '?' + qs;
  var res = await axios.patch(url, { fields: fields }, {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    validateStatus: function() { return true; },
  });
  if (res.status >= 300) {
    throw new Error(col + '/' + id + ' ' + res.status + ' ' + JSON.stringify(res.data).slice(0, 240));
  }
}

async function fetchText(url) {
  var res = await axios.get(url, {
    timeout: 20000,
    responseType: 'text',
    headers: {
      'User-Agent': 'BFMarquesEvidenceRadar/1.0',
      Accept: 'application/rss+xml, application/xml, text/xml, */*',
    },
    maxRedirects: 5,
    validateStatus: function(s) { return s >= 200 && s < 400; },
  });
  return typeof res.data === 'string' ? res.data : String(res.data || '');
}

function guessSource(raw) {
  var blob = [raw.sourceHint, raw.title, raw.url].join(' ');
  if (/g1|globo\.com\/g1/i.test(blob)) return 'g1';
  if (/extra/i.test(blob)) return 'extra';
  if (/o\s*dia|odia/i.test(blob)) return 'odia';
  if (/news\.google/i.test(raw.url || '')) return 'google_news';
  return 'outro';
}

async function main() {
  var token = await getToken();
  var queries = [
    '"São Gonçalo" (chuva OR alagamento OR temporal OR enxurrada OR vendaval OR deslizamento OR inundação)',
    'Itaboraí (chuva OR alagamento OR temporal OR enxurrada)',
    'Maricá (chuva OR alagamento OR temporal OR enxurrada)',
    '"Rio de Janeiro" (alagamento OR temporal OR enxurrada) (baixada OR "são gonçalo" OR niterói)',
    'site:g1.globo.com ("São Gonçalo" OR Amendoeira OR Laranjal OR Coelho) (chuva OR alagamento OR temporal)',
    'site:extra.globo.com ("São Gonçalo" OR Itaboraí OR Maricá) (chuva OR alagamento OR temporal)',
    'site:odia.ig.com.br ("São Gonçalo" OR alagamento OR temporal)',
  ];
  var merged = [];
  var seen = {};
  var i;
  for (i = 0; i < queries.length; i++) {
    var rssUrl =
      'https://news.google.com/rss/search?q=' + encodeURIComponent(queries[i]) +
      '&hl=pt-BR&gl=BR&ceid=BR:pt-419';
    try {
      var xml = await fetchText(rssUrl);
      var items = radar.parseRssItems(xml);
      items.forEach(function(it) {
        var k = String(it.url || '').toLowerCase();
        if (!k || seen[k]) return;
        seen[k] = 1;
        it.feedQuery = queries[i];
        merged.push(it);
      });
      console.log('OK', items.length, queries[i].slice(0, 50));
    } catch (e) {
      console.log('FAIL', e.message, queries[i].slice(0, 40));
    }
  }
  try {
    var g1 = await fetchText('https://g1.globo.com/rss/g1/rio-de-janeiro/');
    radar.parseRssItems(g1).forEach(function(it) {
      var k = String(it.url || '').toLowerCase();
      if (!k || seen[k]) return;
      seen[k] = 1;
      it.feedQuery = 'g1-rio-rss';
      merged.push(it);
    });
    console.log('OK g1-rio');
  } catch (e) {
    console.log('FAIL g1', e.message);
  }

  var created = 0;
  var skipped = 0;
  for (i = 0; i < merged.length; i++) {
    var raw = merged[i];
    var text = [raw.title, raw.snippet, raw.sourceHint].join(' ');
    var eventTypes = radar.detectEventTypes(text);
    var match = radar.matchPortfolio(text);
    var score = radar.relevanceScore(raw, eventTypes, match);
    var geoOk = match.regions.length || match.matchedPropertyIds.length ||
      /\b(rj|rio|gon[cç]alo|itabora|maric)\b/i.test(text);
    if (!eventTypes.length || score < 40 || !geoOk) {
      skipped++;
      continue;
    }
    var id = crypto.createHash('sha256').update(String(raw.url).trim().toLowerCase()).digest('hex').slice(0, 40);
    var now = new Date().toISOString();
    var doc = {
      title: String(raw.title || '').slice(0, 300),
      url: raw.url,
      source: guessSource(raw),
      sourceHint: raw.sourceHint || '',
      publishedAt: raw.publishedAt || '',
      collectedAt: now,
      firstSeenAt: now,
      updatedAt: now,
      snippet: String(raw.snippet || '').slice(0, 500),
      eventTypes: eventTypes,
      regions: match.regions,
      matchedPropertyIds: match.matchedPropertyIds,
      matchedNeighborhoods: match.matchedNeighborhoods,
      relatedRepairIds: [],
      relevanceScore: score,
      feedQuery: raw.feedQuery || '',
      archiveUrl: 'https://web.archive.org/web/*/' + raw.url,
      status: 'active',
      auto: true,
    };
    await patchDoc(token, 'legal_evidence', id, doc);
    created++;
    console.log('saved', score, String(raw.title).slice(0, 90));
  }
  await patchDoc(token, 'legal_evidence_meta', 'radar', {
    lastRunAt: new Date().toISOString(),
    lastFetched: merged.length,
    lastCreated: created,
    lastUpdated: 0,
    lastSkipped: skipped,
  });
  console.log('DONE fetched=%s saved=%s skipped=%s', merged.length, created, skipped);
}

main().catch(function(err) {
  console.error(err);
  process.exit(1);
});
