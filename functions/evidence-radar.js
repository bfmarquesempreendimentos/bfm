'use strict';

/**
 * Radar de evidências (Jurídico): coleta automática de notícias/alertas
 * climáticos e de entorno nas regiões dos empreendimentos BF Marques.
 * Sem cadastro manual — cron + endpoint admin só lista/dispara coleta.
 */

var crypto = require('crypto');
var axios = require('axios');
var admin = require('firebase-admin');
var { verifyAdminAuth } = require('./admin-auth');

var COL = 'legal_evidence';
var META_DOC = 'legal_evidence_meta/radar';
var USER_AGENT = 'BFMarquesEvidenceRadar/1.0 (+https://bfmarquesempreendimentos.github.io/bfm; juridico)';

var EVENT_KEYWORDS = [
  { type: 'chuva', re: /\b(chuva|chuvas|temporal|temporais|tempestade|tromba\s*d[\'']?\s*agua|precipita)/i },
  { type: 'alagamento', re: /\b(alagament|enxurrada|inunda|alagad|transbord)/i },
  { type: 'vendaval', re: /\b(vendaval|vento\s+forte|rajada|tornado|ciclone)/i },
  { type: 'deslizamento', re: /\b(deslizament|desmoron|barranco|encosta)/i },
  { type: 'raio', re: /\b(raio|raios|descarga\s+el[eé]trica)/i },
  { type: 'falta_agua', re: /\b(falta\s+d[e\']?\s*agua|desabastecimento|sem\s+[aá]gua)/i },
  { type: 'obra_publica', re: /\b(obra\s+p[uú]blica|rompimento\s+de\s+adutora|vazamento\s+de\s+rede)/i },
  { type: 'incendio', re: /\b(inc[eê]ndio|explos[aã]o\s+de\s+transformador)/i },
];

var REPAIR_HINT = /\b(infiltra|vazament|goteir|telhado|calha|umidade|mofo|parede\s+molhad|chuva|alag)/i;

var PORTFOLIO = [
  { propertyId: 1, name: 'Condomínio Porto Novo', neighborhood: 'Porto Novo', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 2, name: 'Residencial Itaúna', neighborhood: 'Nova Cidade', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 3, name: 'Edifício Bandeirantes', neighborhood: 'Amendoeira', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 4, name: 'Condomínio Laranjal', neighborhood: 'Laranjal', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 5, name: 'Residencial Apolo', neighborhood: 'Apolo', city: 'Itaboraí', state: 'RJ' },
  { propertyId: 6, name: 'Residencial Coelho', neighborhood: 'Coelho', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 7, name: 'Edifício Nova Cidade', neighborhood: 'Luiz Caçador', city: 'São Gonçalo', state: 'RJ' },
  { propertyId: 8, name: 'Casa Luxo Maricá', neighborhood: 'Ponta Grossa', city: 'Maricá', state: 'RJ' },
];

var SOURCE_HINTS = [
  { source: 'g1', re: /\bg1\b|globo\.com\/g1/i },
  { source: 'extra', re: /\bextra\b|extra\.globo/i },
  { source: 'odia', re: /\bo\s*dia\b|odia\.ig/i },
  { source: 'band', re: /\bband\b|band\.com/i },
  { source: 'climatempo', re: /climatempo/i },
  { source: 'defesa_civil', re: /defesa\s+civil/i },
  { source: 'inmet', re: /\binmet\b/i },
];

function allowCors(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function stripTags(s) {
  return decodeXml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseRssItems(xml) {
  var items = [];
  var re = /<item>([\s\S]*?)<\/item>/gi;
  var m;
  while ((m = re.exec(xml))) {
    var block = m[1];
    var title = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
    var link = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '';
    var desc = (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';
    var pub = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '';
    var sourceEl = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || '';
    items.push({
      title: stripTags(title),
      url: stripTags(link),
      snippet: stripTags(desc).slice(0, 500),
      publishedAt: normalizeDate(pub),
      sourceHint: stripTags(sourceEl),
    });
  }
  return items;
}

function normalizeDate(raw) {
  if (!raw) return '';
  var d = new Date(raw);
  if (!isNaN(d.getTime())) return d.toISOString();
  return '';
}

function evidenceId(url) {
  return crypto.createHash('sha256').update(String(url || '').trim().toLowerCase()).digest('hex').slice(0, 40);
}

function detectEventTypes(text) {
  var out = [];
  var i;
  for (i = 0; i < EVENT_KEYWORDS.length; i++) {
    if (EVENT_KEYWORDS[i].re.test(text)) out.push(EVENT_KEYWORDS[i].type);
  }
  return out;
}

function detectSource(item) {
  var blob = [item.sourceHint, item.title, item.url].join(' ');
  var i;
  for (i = 0; i < SOURCE_HINTS.length; i++) {
    if (SOURCE_HINTS[i].re.test(blob)) return SOURCE_HINTS[i].source;
  }
  if (/news\.google\.com/i.test(item.url || '')) return 'google_news';
  return 'outro';
}

function matchPortfolio(text) {
  var matchedPropertyIds = [];
  var matchedNeighborhoods = [];
  var regions = [];
  var lower = String(text || '');
  // evita homônimos: "São Gonçalo do Pará", etc.
  var saoGoncaloRj = /\bs[aã]o\s+gon[cç]alo\b(?!\s+do\s+)/i.test(lower) ||
    /\bs[aã]o\s+gon[cç]alo\s*\(rj\)/i.test(lower);
  var i;
  for (i = 0; i < PORTFOLIO.length; i++) {
    var p = PORTFOLIO[i];
    var hitNeighborhood = new RegExp('\\b' + escapeRe(p.neighborhood) + '\\b', 'i').test(lower);
    // "Coelho" e "Laranjal" só contam com contexto RJ / São Gonçalo
    if ((p.neighborhood === 'Coelho' || p.neighborhood === 'Laranjal') && hitNeighborhood) {
      if (!saoGoncaloRj && !/\b\(rj\)|\brio\b|\bgon[cç]alo\b/i.test(lower)) {
        hitNeighborhood = false;
      }
    }
    var hitCity = false;
    if (p.city === 'São Gonçalo') hitCity = saoGoncaloRj;
    else hitCity = new RegExp('\\b' + escapeRe(p.city) + '\\b', 'i').test(lower);

    if (hitNeighborhood) {
      matchedPropertyIds.push(p.propertyId);
      if (matchedNeighborhoods.indexOf(p.neighborhood) < 0) matchedNeighborhoods.push(p.neighborhood);
      if (regions.indexOf(p.neighborhood) < 0) regions.push(p.neighborhood);
    } else if (hitCity) {
      if (regions.indexOf(p.city) < 0) regions.push(p.city);
      matchedPropertyIds.push(p.propertyId);
    }
  }
  if (/\brio\s+de\s+janeiro\b|\b\(rj\)\b|\bestado\s+do\s+rio\b|\bgrande\s+rio\b|\bbaixada\b/i.test(lower)) {
    if (regions.indexOf('Rio de Janeiro') < 0) regions.push('Rio de Janeiro');
  }
  if (saoGoncaloRj && regions.indexOf('São Gonçalo') < 0) {
    regions.push('São Gonçalo');
  }
  matchedPropertyIds = uniqueNums(matchedPropertyIds);
  return { matchedPropertyIds: matchedPropertyIds, matchedNeighborhoods: matchedNeighborhoods, regions: uniqueStrings(regions) };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function uniqueNums(arr) {
  var seen = {};
  var out = [];
  var i;
  for (i = 0; i < arr.length; i++) {
    var n = Number(arr[i]);
    if (!isFinite(n) || seen[n]) continue;
    seen[n] = 1;
    out.push(n);
  }
  return out;
}

function uniqueStrings(arr) {
  var seen = {};
  var out = [];
  var i;
  for (i = 0; i < arr.length; i++) {
    var s = String(arr[i] || '').trim();
    if (!s || seen[s]) continue;
    seen[s] = 1;
    out.push(s);
  }
  return out;
}

function relevanceScore(item, eventTypes, match) {
  var score = 0;
  if (eventTypes.length) score += 25 + Math.min(25, eventTypes.length * 8);
  if (match.matchedNeighborhoods.length) score += 30;
  else if (match.matchedPropertyIds.length) score += 18;
  if (match.regions.indexOf('São Gonçalo') >= 0 || match.regions.indexOf('Itaboraí') >= 0 || match.regions.indexOf('Maricá') >= 0) {
    score += 15;
  } else if (match.regions.indexOf('Rio de Janeiro') >= 0) {
    score += 8;
  }
  var src = detectSource(item);
  if (src === 'g1' || src === 'extra' || src === 'odia' || src === 'defesa_civil' || src === 'inmet') score += 12;
  if (src === 'band' || src === 'climatempo') score += 8;
  return Math.min(100, score);
}

function buildQueries() {
  var climate = '(chuva OR alagamento OR temporal OR enxurrada OR vendaval OR deslizamento OR inundação)';
  var cities = ['"São Gonçalo"', 'Itaboraí', 'Maricá', '"Rio de Janeiro"'];
  var neighborhoods = PORTFOLIO.map(function(p) { return '"' + p.neighborhood + '"'; });
  var queries = [];
  var i;
  for (i = 0; i < cities.length; i++) {
    queries.push(cities[i] + ' ' + climate);
  }
  // bairros do portfólio + clima
  queries.push('(' + neighborhoods.slice(0, 6).join(' OR ') + ') ' + climate + ' (RJ OR "São Gonçalo")');
  // fontes de grande circulação
  queries.push('site:g1.globo.com ("São Gonçalo" OR Amendoeira OR Laranjal OR Coelho) ' + climate);
  queries.push('site:extra.globo.com ("São Gonçalo" OR Itaboraí OR Maricá) ' + climate);
  queries.push('site:odia.ig.com.br ("São Gonçalo" OR alagamento OR temporal)');
  return queries;
}

function googleNewsRssUrl(query) {
  return 'https://news.google.com/rss/search?q=' + encodeURIComponent(query) +
    '&hl=pt-BR&gl=BR&ceid=BR:pt-419';
}

async function fetchText(url) {
  var res = await axios.get(url, {
    timeout: 20000,
    responseType: 'text',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/rss+xml, application/xml, text/xml, */*',
    },
    // Google News / G1 ok
    maxRedirects: 5,
    validateStatus: function(s) { return s >= 200 && s < 400; },
  });
  return typeof res.data === 'string' ? res.data : String(res.data || '');
}

async function collectFromGoogleNews() {
  var queries = buildQueries();
  var all = [];
  var i;
  for (i = 0; i < queries.length; i++) {
    try {
      var xml = await fetchText(googleNewsRssUrl(queries[i]));
      var items = parseRssItems(xml);
      var j;
      for (j = 0; j < items.length; j++) {
        items[j].feedQuery = queries[i];
        all.push(items[j]);
      }
    } catch (err) {
      console.warn('evidence-radar google query fail:', queries[i], err.message);
    }
  }
  return all;
}

async function collectFromG1Rio() {
  try {
    var xml = await fetchText('https://g1.globo.com/rss/g1/rio-de-janeiro/');
    return parseRssItems(xml).map(function(it) {
      it.feedQuery = 'g1-rio-rss';
      return it;
    });
  } catch (err) {
    console.warn('evidence-radar g1 fail:', err.message);
    return [];
  }
}

function isNoiseArticle(text) {
  var t = String(text || '');
  // previsão rotineira sem impacto / cidades homônimas fora do RJ
  if (/previs[aã]o\s+do\s+tempo\s+hoje\s+para/i.test(t)) return true;
  if (/previs[aã]o\s+do\s+tempo\s+em\s+s[aã]o\s+gon[cç]alo:/i.test(t) && !/\b(alag|temporal|inunda|desliz|alerta\s+severo)\b/i.test(t)) {
    return true;
  }
  if (/s[aã]o\s+gon[cç]alo\s+do\s+(par[aá]|sapuca[ií]|piau[ií]|abaet[eé]|rio\s+(abaixo|preto))/i.test(t)) return true;
  if (/laranjal\s+(paulista|do\s+jari)|\blaranjal\s*\(pr\)/i.test(t)) return true;
  if (/engenheiro\s+coelho|\bcoelho\s*\(sp\)/i.test(t)) return true;
  if (/\(mg\)|\(sp\)|\(pr\)|\(pi\)|\(ap\)|\(pa\)/i.test(t) && !/\(rj\)|\brio\s+de\s+janeiro\b|\bs[aã]o\s+gon[cç]alo\b/i.test(t)) {
    return true;
  }
  return false;
}

function isImpactEvent(eventTypes, text) {
  var strong = eventTypes.indexOf('alagamento') >= 0 ||
    eventTypes.indexOf('deslizamento') >= 0 ||
    eventTypes.indexOf('vendaval') >= 0 ||
    eventTypes.indexOf('raio') >= 0 ||
    eventTypes.indexOf('incendio') >= 0 ||
    eventTypes.indexOf('falta_agua') >= 0 ||
    eventTypes.indexOf('obra_publica') >= 0;
  if (strong) return true;
  // chuva só conta com impacto / alerta / transtorno
  if (eventTypes.indexOf('chuva') >= 0) {
    return /\b(alerta|temporal|forte|intensa|transtorno|alag|inunda|desliz|raio|vendaval|sem\s+luz|queda\s+de\s+[aá]rvore|defesa\s+civil|inmet)\b/i.test(text);
  }
  return false;
}

function isRelevantCandidate(item, eventTypes, match) {
  if (!item.title || !item.url) return false;
  if (!eventTypes.length) return false;
  var text = [item.title, item.snippet].join(' ');
  if (isNoiseArticle(text)) return false;
  if (!isImpactEvent(eventTypes, text)) return false;
  // exige ao menos região do RJ / cidade do portfólio / bairro
  if (!match.regions.length && !match.matchedPropertyIds.length && !match.matchedNeighborhoods.length) {
    if (!/\b(rj|rio\s+de\s+janeiro|gon[cç]alo|itabora[ií]|maric[aá]|baixada|niter[oó]i|grande\s+rio)\b/i.test(text)) {
      return false;
    }
  }
  return relevanceScore(item, eventTypes, match) >= 45;
}

async function findRelatedRepairs(db, publishedAt, matchedPropertyIds) {
  var related = [];
  if (!publishedAt) return related;
  var eventMs = new Date(publishedAt).getTime();
  if (!isFinite(eventMs)) return related;
  var windowStart = eventMs - 2 * 24 * 60 * 60 * 1000;
  var windowEnd = eventMs + 10 * 24 * 60 * 60 * 1000;
  try {
    var snap = await db.collection('repairRequests').orderBy('createdAt', 'desc').limit(120).get();
    snap.forEach(function(doc) {
      var d = doc.data() || {};
      var created = d.createdAt || d.created_at || '';
      var t = new Date(created).getTime();
      if (!isFinite(t) || t < windowStart || t > windowEnd) return;
      var blob = [d.description, d.issue, d.problem, d.location, d.unitCode, d.notes].join(' ');
      var propId = d.propertyId != null ? Number(d.propertyId) : null;
      var geoHit = propId != null && matchedPropertyIds.indexOf(propId) >= 0;
      var textHit = REPAIR_HINT.test(blob);
      if (geoHit || textHit) {
        related.push(doc.id);
      }
    });
  } catch (err) {
    console.warn('evidence-radar repairs correlate:', err.message);
  }
  return related.slice(0, 20);
}

async function requestArchive(url) {
  try {
    await axios.get('https://web.archive.org/save/' + encodeURI(url), {
      timeout: 12000,
      headers: { 'User-Agent': USER_AGENT },
      maxRedirects: 2,
      validateStatus: function() { return true; },
    });
  } catch (e) {
    // best-effort
  }
  return 'https://web.archive.org/web/*/' + url;
}

async function upsertEvidence(db, raw) {
  var text = [raw.title, raw.snippet, raw.sourceHint].join(' ');
  var eventTypes = detectEventTypes(text);
  var match = matchPortfolio(text);
  if (!isRelevantCandidate(raw, eventTypes, match)) {
    return { skipped: true };
  }
  var id = evidenceId(raw.url);
  var ref = db.collection(COL).doc(id);
  var existing = await ref.get();
  var score = relevanceScore(raw, eventTypes, match);
  var relatedRepairIds = await findRelatedRepairs(db, raw.publishedAt, match.matchedPropertyIds);
  var now = new Date().toISOString();
  var archiveUrl = 'https://web.archive.org/web/*/' + raw.url;
  var doc = {
    title: raw.title.slice(0, 300),
    url: raw.url,
    source: detectSource(raw),
    sourceHint: raw.sourceHint || '',
    publishedAt: raw.publishedAt || '',
    collectedAt: now,
    snippet: (raw.snippet || '').slice(0, 500),
    eventTypes: eventTypes,
    regions: match.regions,
    matchedPropertyIds: match.matchedPropertyIds,
    matchedNeighborhoods: match.matchedNeighborhoods,
    relatedRepairIds: relatedRepairIds,
    relevanceScore: score,
    feedQuery: raw.feedQuery || '',
    archiveUrl: archiveUrl,
    status: 'active',
    auto: true,
  };
  if (existing.exists) {
    var prev = existing.data() || {};
    doc.collectedAt = prev.collectedAt || now;
    doc.firstSeenAt = prev.firstSeenAt || prev.collectedAt || now;
    doc.updatedAt = now;
    // merge related repairs
    doc.relatedRepairIds = uniqueStrings([].concat(prev.relatedRepairIds || [], relatedRepairIds));
  } else {
    doc.firstSeenAt = now;
    doc.updatedAt = now;
    // dispara arquivamento automático (prova de existência)
    requestArchive(raw.url).catch(function() {});
  }
  await ref.set(doc, { merge: true });
  return { id: id, created: !existing.exists, score: score };
}

async function runEvidenceIngest() {
  var db = admin.firestore();
  var buckets = await Promise.all([
    collectFromGoogleNews(),
    collectFromG1Rio(),
  ]);
  var merged = [];
  var seenUrl = {};
  var b;
  for (b = 0; b < buckets.length; b++) {
    var list = buckets[b] || [];
    var i;
    for (i = 0; i < list.length; i++) {
      var it = list[i];
      var key = String(it.url || '').trim().toLowerCase();
      if (!key || seenUrl[key]) continue;
      seenUrl[key] = 1;
      merged.push(it);
    }
  }

  var created = 0;
  var updated = 0;
  var skipped = 0;
  for (i = 0; i < merged.length; i++) {
    try {
      var r = await upsertEvidence(db, merged[i]);
      if (r.skipped) skipped++;
      else if (r.created) created++;
      else updated++;
    } catch (err) {
      console.warn('evidence-radar upsert fail:', err.message);
    }
  }

  var meta = {
    lastRunAt: new Date().toISOString(),
    lastFetched: merged.length,
    lastCreated: created,
    lastUpdated: updated,
    lastSkipped: skipped,
  };
  await db.doc(META_DOC).set(meta, { merge: true });
  return Object.assign({ ok: true }, meta);
}

async function listEvidence(db, query) {
  var limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 80));
  var snap = await db.collection(COL).orderBy('publishedAt', 'desc').limit(300).get();
  // fallback if many lack publishedAt
  if (snap.empty) {
    snap = await db.collection(COL).orderBy('collectedAt', 'desc').limit(300).get();
  }
  var rows = [];
  snap.forEach(function(doc) {
    var d = doc.data() || {};
    d.id = doc.id;
    rows.push(d);
  });
  rows.sort(function(a, b) {
    var ta = new Date(a.publishedAt || a.collectedAt || 0).getTime();
    var tb = new Date(b.publishedAt || b.collectedAt || 0).getTime();
    return tb - ta;
  });

  var eventType = String(query.eventType || '').trim();
  var region = String(query.region || '').trim().toLowerCase();
  var propertyId = query.propertyId != null && query.propertyId !== '' ? Number(query.propertyId) : null;
  var minScore = query.minScore != null ? Number(query.minScore) : 0;
  var q = String(query.q || '').trim().toLowerCase();

  rows = rows.filter(function(r) {
    if (r.status === 'archived') return false;
    if (eventType && (!r.eventTypes || r.eventTypes.indexOf(eventType) < 0)) return false;
    if (propertyId != null && isFinite(propertyId) && (!r.matchedPropertyIds || r.matchedPropertyIds.indexOf(propertyId) < 0)) return false;
    if (minScore && Number(r.relevanceScore || 0) < minScore) return false;
    if (region) {
      var blob = [].concat(r.regions || [], r.matchedNeighborhoods || []).join(' ').toLowerCase();
      if (blob.indexOf(region) < 0) return false;
    }
    if (q) {
      var hay = [r.title, r.snippet, r.source, (r.regions || []).join(' ')].join(' ').toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  }).slice(0, limit);

  var metaSnap = await db.doc(META_DOC).get();
  return {
    ok: true,
    items: rows,
    meta: metaSnap.exists ? metaSnap.data() : {},
    portfolio: PORTFOLIO,
  };
}

async function adminEvidenceRadarHttp(req, res) {
  allowCors(res);
  if (req.method === 'OPTIONS') return res.status(204).send('');
  try {
    var auth = await verifyAdminAuth(req);
    if (!auth.ok) return res.status(403).json({ error: 'Acesso negado' });
    var db = admin.firestore();
    if (req.method === 'GET') {
      return res.json(await listEvidence(db, req.query || {}));
    }
    if (req.method === 'POST') {
      var body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      var action = String(body.action || 'ingest').toLowerCase();
      if (action === 'ingest' || action === 'run' || action === 'refresh') {
        var result = await runEvidenceIngest();
        return res.json(result);
      }
      return res.status(400).json({ error: 'Ação inválida' });
    }
    return res.status(405).json({ error: 'Método não permitido' });
  } catch (err) {
    console.error('adminEvidenceRadarHttp:', err);
    return res.status(500).json({ error: err.message || 'Erro interno' });
  }
}

module.exports = {
  adminEvidenceRadarHttp: adminEvidenceRadarHttp,
  runEvidenceIngest: runEvidenceIngest,
  parseRssItems: parseRssItems,
  detectEventTypes: detectEventTypes,
  matchPortfolio: matchPortfolio,
  relevanceScore: relevanceScore,
  PORTFOLIO: PORTFOLIO,
};
