'use strict';

var assert = require('assert');
var radar = require('./evidence-radar');

var sampleRss = [
  '<?xml version="1.0"?><rss><channel>',
  '<item><title>Temporal provoca alagamentos em São Gonçalo - G1</title>',
  '<link>https://g1.globo.com/rj/rio/noticia/exemplo.ghtml</link>',
  '<description>Chuva forte alaga Amendoeira e Laranjal.</description>',
  '<pubDate>Wed, 16 Dec 2026 12:00:00 GMT</pubDate>',
  '<source>G1</source></item>',
  '<item><title>Festival de música no Rio</title>',
  '<link>https://example.com/festa</link>',
  '<description>Shows na orla.</description>',
  '<pubDate>Wed, 16 Dec 2026 10:00:00 GMT</pubDate></item>',
  '</channel></rss>',
].join('');

var items = radar.parseRssItems(sampleRss);
assert.strictEqual(items.length, 2);
assert.ok(items[0].title.indexOf('Temporal') >= 0);
assert.ok(items[0].url.indexOf('g1.globo.com') >= 0);

var types = radar.detectEventTypes(items[0].title + ' ' + items[0].snippet);
assert.ok(types.indexOf('chuva') >= 0 || types.indexOf('alagamento') >= 0);

var match = radar.matchPortfolio(items[0].title + ' ' + items[0].snippet);
assert.ok(match.matchedPropertyIds.indexOf(3) >= 0 || match.matchedPropertyIds.indexOf(4) >= 0);
assert.ok(match.regions.length > 0);

var score = radar.relevanceScore(items[0], types, match);
assert.ok(score >= 40, 'score esperado >= 40, veio ' + score);

var typesFesta = radar.detectEventTypes(items[1].title + ' ' + items[1].snippet);
assert.strictEqual(typesFesta.length, 0);

var noise = radar.matchPortfolio('Previsão do tempo hoje para São Gonçalo do Pará (MG): Sol com chuva');
assert.strictEqual(noise.matchedPropertyIds.length, 0, 'não deve amarrar São Gonçalo do Pará');

console.log('evidence-radar.test.js OK');
