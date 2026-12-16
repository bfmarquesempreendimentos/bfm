/**
 * Jurídico — Radar de evidências (coleta 100% automática).
 */
(function() {
    var _items = [];
    var _meta = {};
    var _portfolio = [];
    var _loading = false;

    var EVENT_LABELS = {
        chuva: 'Chuva / temporal',
        alagamento: 'Alagamento',
        vendaval: 'Vendaval',
        deslizamento: 'Deslizamento',
        raio: 'Raio',
        falta_agua: 'Falta d\'água',
        obra_publica: 'Obra / rede pública',
        incendio: 'Incêndio / entorno'
    };

    var SOURCE_LABELS = {
        g1: 'G1',
        extra: 'Extra',
        odia: 'O Dia',
        band: 'Band',
        climatempo: 'Climatempo',
        defesa_civil: 'Defesa Civil',
        inmet: 'INMET',
        google_news: 'Google Notícias',
        outro: 'Outro'
    };

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function fmtDate(iso) {
        if (!iso) return '—';
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    }

    function propertyName(id) {
        var i;
        for (i = 0; i < _portfolio.length; i++) {
            if (Number(_portfolio[i].propertyId) === Number(id)) return _portfolio[i].name;
        }
        return 'Imóvel ' + id;
    }

    function queryParams() {
        var eventType = (document.getElementById('erEventType') || {}).value || '';
        var region = (document.getElementById('erRegion') || {}).value || '';
        var propertyId = (document.getElementById('erProperty') || {}).value || '';
        var q = (document.getElementById('erSearch') || {}).value || '';
        var parts = ['limit=100'];
        if (eventType) parts.push('eventType=' + encodeURIComponent(eventType));
        if (region) parts.push('region=' + encodeURIComponent(region));
        if (propertyId) parts.push('propertyId=' + encodeURIComponent(propertyId));
        if (q) parts.push('q=' + encodeURIComponent(q));
        return parts.join('&');
    }

    function fillPropertyFilter(portfolio) {
        var sel = document.getElementById('erProperty');
        if (!sel) return;
        var current = sel.value;
        var html = '<option value="">Todos os empreendimentos</option>';
        var i;
        for (i = 0; i < portfolio.length; i++) {
            var p = portfolio[i];
            html += '<option value="' + esc(p.propertyId) + '">' + esc(p.name) + ' (' + esc(p.neighborhood) + ')</option>';
        }
        sel.innerHTML = html;
        if (current) sel.value = current;
    }

    function renderMeta() {
        var el = document.getElementById('erMeta');
        if (!el) return;
        if (!_meta || !_meta.lastRunAt) {
            el.textContent = 'Ainda sem coleta registrada. A rotina roda sozinha a cada 6 horas; você pode disparar agora.';
            return;
        }
        el.innerHTML = 'Última coleta automática: <strong>' + esc(fmtDate(_meta.lastRunAt)) + '</strong>' +
            ' · analisadas ' + esc(_meta.lastFetched || 0) +
            ' · novas ' + esc(_meta.lastCreated || 0) +
            ' · atualizadas ' + esc(_meta.lastUpdated || 0) +
            ' · fora do filtro ' + esc(_meta.lastSkipped || 0);
    }

    function renderRows(items) {
        var tbody = document.getElementById('erTableBody');
        var empty = document.getElementById('erEmpty');
        var summary = document.getElementById('erSummary');
        if (!tbody) return;
        if (!items.length) {
            tbody.innerHTML = '';
            if (empty) empty.hidden = false;
            if (summary) summary.textContent = 'Nenhuma evidência neste filtro.';
            return;
        }
        if (empty) empty.hidden = true;
        if (summary) {
            summary.textContent = items.length + ' evidência(s) · ordenadas pela data da matéria';
        }
        var rows = items.map(function(it) {
            var types = (it.eventTypes || []).map(function(t) {
                return '<span class="er-tag">' + esc(EVENT_LABELS[t] || t) + '</span>';
            }).join(' ');
            var props = (it.matchedPropertyIds || []).map(function(id) {
                return '<span class="er-tag er-tag--prop">' + esc(propertyName(id)) + '</span>';
            }).join(' ');
            var repairs = (it.relatedRepairIds || []).length
                ? '<span class="er-tag er-tag--repair">' + (it.relatedRepairIds.length) + ' reparo(s) correlacionado(s)</span>'
                : '<span class="er-muted">—</span>';
            var regions = [].concat(it.matchedNeighborhoods || [], it.regions || []).filter(Boolean);
            regions = regions.filter(function(v, i, a) { return a.indexOf(v) === i; }).slice(0, 6).join(', ');
            return '<tr>' +
                '<td><div class="er-title">' + esc(it.title) + '</div>' +
                '<div class="er-snippet">' + esc(it.snippet || '') + '</div></td>' +
                '<td>' + esc(SOURCE_LABELS[it.source] || it.source || '—') + '</td>' +
                '<td>' + esc(fmtDate(it.publishedAt || it.collectedAt)) + '</td>' +
                '<td>' + types + '</td>' +
                '<td>' + esc(regions || 'RJ / geral') + '<div class="er-props">' + props + '</div></td>' +
                '<td>' + repairs + '</td>' +
                '<td><strong>' + esc(it.relevanceScore != null ? it.relevanceScore : '—') + '</strong></td>' +
                '<td class="er-actions">' +
                '<a class="btn btn-secondary btn-sm" href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">Abrir</a> ' +
                (it.archiveUrl
                    ? '<a class="btn btn-secondary btn-sm" href="' + esc(it.archiveUrl) + '" target="_blank" rel="noopener noreferrer">Arquivo</a>'
                    : '') +
                '</td>' +
                '</tr>';
        });
        if (typeof adminRenderHtmlChunks === 'function') {
            adminRenderHtmlChunks(tbody, rows, 25);
        } else {
            tbody.innerHTML = rows.join('');
        }
    }

    async function loadEvidenceRadar(opts) {
        opts = opts || {};
        if (_loading) return;
        var section = document.getElementById('legal');
        if (!section) return;
        _loading = true;
        var status = document.getElementById('erStatus');
        if (status) {
            status.hidden = false;
            status.textContent = opts.afterIngest ? 'Atualizando lista…' : 'Carregando evidências…';
        }
        try {
            var data = null;
            if (typeof adminFetchJson === 'function') {
                data = await adminFetchJson('/adminEvidenceRadar?' + queryParams());
            }
            if (!data || !data.ok) {
                if (status) status.textContent = 'Não foi possível carregar o radar (faça login admin e confira se a function está publicada).';
                renderRows([]);
                return;
            }
            _items = data.items || [];
            _meta = data.meta || {};
            _portfolio = data.portfolio || [];
            fillPropertyFilter(_portfolio);
            renderMeta();
            renderRows(_items);
            if (status) {
                status.textContent = '';
                status.hidden = true;
            }
        } catch (e) {
            if (status) status.textContent = 'Erro ao carregar: ' + (e.message || e);
            renderRows([]);
        } finally {
            _loading = false;
        }
    }

    async function refreshEvidenceRadarNow() {
        var btn = document.getElementById('erRefreshBtn');
        var status = document.getElementById('erStatus');
        if (btn) btn.disabled = true;
        if (status) {
            status.hidden = false;
            status.textContent = 'Coletando notícias automaticamente (pode levar até 1–2 min)…';
        }
        try {
            if (typeof adminPostJson !== 'function') throw new Error('API admin indisponível');
            var result = await adminPostJson('/adminEvidenceRadar', { action: 'ingest' });
            if (typeof showMessage === 'function') {
                showMessage(
                    'Coleta concluída: ' + (result.lastCreated || 0) + ' novas, ' +
                    (result.lastUpdated || 0) + ' atualizadas.',
                    'success'
                );
            }
            await loadEvidenceRadar({ afterIngest: true });
        } catch (e) {
            if (typeof showMessage === 'function') showMessage(e.message || 'Falha na coleta', 'error');
            if (status) status.textContent = e.message || 'Falha na coleta';
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function exportEvidenceRadarCsv() {
        if (!_items.length) {
            if (typeof showMessage === 'function') showMessage('Nada para exportar neste filtro.', 'info');
            return;
        }
        var header = ['publishedAt', 'title', 'source', 'url', 'archiveUrl', 'eventTypes', 'regions', 'matchedPropertyIds', 'relatedRepairIds', 'relevanceScore'];
        var lines = [header.join(';')];
        _items.forEach(function(it) {
            var row = [
                it.publishedAt || '',
                '"' + String(it.title || '').replace(/"/g, '""') + '"',
                it.source || '',
                it.url || '',
                it.archiveUrl || '',
                (it.eventTypes || []).join('|'),
                [].concat(it.regions || [], it.matchedNeighborhoods || []).join('|'),
                (it.matchedPropertyIds || []).join('|'),
                (it.relatedRepairIds || []).join('|'),
                it.relevanceScore != null ? it.relevanceScore : ''
            ];
            lines.push(row.join(';'));
        });
        var blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'radar-evidencias-' + new Date().toISOString().slice(0, 10) + '.csv';
        a.click();
        URL.revokeObjectURL(a.href);
    }

    window.loadEvidenceRadar = loadEvidenceRadar;
    window.refreshEvidenceRadarNow = refreshEvidenceRadarNow;
    window.exportEvidenceRadarCsv = exportEvidenceRadarCsv;
})();
