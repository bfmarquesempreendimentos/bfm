/**
 * Engenharia vigente (laudo dentro de 180 dias).
 * Valores antigos do catálogo não entram na vitrine nem no WhatsApp.
 * Carrega primeiro o snapshot estático (Storage / data/), depois a função nos EUA.
 */
(function() {
    var _valid = null;
    var _prices = null;
    var _at = 0;
    var CACHE_MS = 3 * 60 * 1000;

    function functionsBase() {
        if (typeof getCloudFunctionsBaseUrl === 'function') return getCloudFunctionsBaseUrl();
        if (typeof CONFIG !== 'undefined' && CONFIG.cloudFunctions && CONFIG.cloudFunctions.baseURL) {
            return CONFIG.cloudFunctions.baseURL;
        }
        return '';
    }

    function cacheBust() {
        var ver = (typeof CONFIG !== 'undefined' && CONFIG.assetVersion)
            ? String(CONFIG.assetVersion)
            : '';
        return ver ? ('?v=' + encodeURIComponent(ver)) : ('?t=' + Math.floor(Date.now() / 300000));
    }

    function applyEngineeringPayload(data) {
        _valid = (data && data.valid) ? data.valid : {};
        _prices = (data && data.prices) ? data.prices : {};
        _at = Date.now();
        if (typeof refreshEngineeringValuesDisplay === 'function') {
            refreshEngineeringValuesDisplay();
        }
        return _valid;
    }

    function snapshotUrls() {
        var urls = [];
        var eng = (typeof CONFIG !== 'undefined' && CONFIG.engineering) ? CONFIG.engineering : null;
        if (eng && eng.snapshotStorageUrl) {
            urls.push(String(eng.snapshotStorageUrl));
        }
        var basePath = '';
        try {
            basePath = window.location.pathname.replace(/\/[^/]*$/, '') || '';
        } catch (e) { /* ignore */ }
        var fallback = (eng && eng.staticFallbackPath) ? String(eng.staticFallbackPath) : 'data/valid-engineering.json';
        if (fallback.indexOf('http') === 0) {
            urls.push(fallback + cacheBust());
        } else {
            urls.push((basePath ? basePath + '/' : '') + fallback + cacheBust());
        }
        return urls;
    }

    function tryFetchSnapshot(urls, index) {
        index = index || 0;
        if (!urls || index >= urls.length) return Promise.resolve(null);
        var url = urls[index];
        return fetch(url, { credentials: 'omit', cache: 'default' })
            .then(function(res) {
                if (!res.ok) return tryFetchSnapshot(urls, index + 1);
                return res.json().then(function(data) {
                    if (data && (data.valid || data.prices)) return data;
                    return tryFetchSnapshot(urls, index + 1);
                });
            })
            .catch(function() {
                return tryFetchSnapshot(urls, index + 1);
            });
    }

    function fetchFromCloudFunction() {
        var base = functionsBase();
        if (!base) return Promise.resolve(null);
        return fetch(base + '/adminUnitEngineering', { method: 'GET', credentials: 'omit' })
            .then(function(res) { return res.ok ? res.json() : null; })
            .catch(function() { return null; });
    }

    function fetchValidEngineering() {
        if (_valid && Date.now() - _at < CACHE_MS) return Promise.resolve(_valid);

        // Função ao vivo primeiro: o Storage pode falhar no navegador (CORS) e o JSON
        // estático do GitHub Pages fica velho — aí laudo vencido continuaria na vitrine.
        return fetchFromCloudFunction().then(function(live) {
            if (live) return applyEngineeringPayload(live);
            return tryFetchSnapshot(snapshotUrls()).then(function(snapshot) {
                if (snapshot) return applyEngineeringPayload(snapshot);
                _valid = _valid || {};
                _prices = _prices || {};
                _at = Date.now();
                return _valid;
            });
        }).catch(function() {
            return tryFetchSnapshot(snapshotUrls()).then(function(snapshot) {
                if (snapshot) return applyEngineeringPayload(snapshot);
                _valid = _valid || {};
                _prices = _prices || {};
                _at = Date.now();
                return _valid;
            });
        });
    }

    function normAlnum(s) {
        return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    /** Data de hoje no fuso de Brasília (alinha com o backend da engenharia). */
    function todayYmdBrazil() {
        var now = new Date();
        try {
            var br = new Date(now.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
            function pad(n) { return (n < 10 ? '0' : '') + n; }
            return br.getFullYear() + '-' + pad(br.getMonth() + 1) + '-' + pad(br.getDate());
        } catch (e) {
            function pad2(n) { return (n < 10 ? '0' : '') + n; }
            return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
        }
    }

    function daysBetweenYmd(fromYmd, toYmd) {
        var a = new Date(fromYmd + 'T12:00:00');
        var b = new Date(toYmd + 'T12:00:00');
        if (isNaN(a.getTime()) || isNaN(b.getTime())) return null;
        return Math.round((b.getTime() - a.getTime()) / 86400000);
    }

    /** Recalcula dias restantes e oculta laudo vencido (não depende do snapshot congelado). */
    function liveValidEntry(raw) {
        if (!raw || raw.value == null || raw.value === '') return null;
        var exp = String(raw.expiresAt || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
            var daysLeft = daysBetweenYmd(todayYmdBrazil(), exp);
            if (daysLeft == null || daysLeft < 0) return null;
            return { value: raw.value, expiresAt: exp, daysLeft: daysLeft };
        }
        if (raw.daysLeft != null && isFinite(raw.daysLeft)) {
            if (raw.daysLeft < 0) return null;
            return {
                value: raw.value,
                expiresAt: raw.expiresAt || '',
                daysLeft: raw.daysLeft
            };
        }
        return { value: raw.value, expiresAt: '', daysLeft: null };
    }

    function lookupRawValidEntry(propertyId, unitCode) {
        if (!_valid || !propertyId || !unitCode) return null;
        var map = _valid[String(propertyId)] || {};
        if (map[unitCode] && map[unitCode].value != null && map[unitCode].value !== '') {
            return map[unitCode];
        }
        var target = normAlnum(unitCode);
        var keys = Object.keys(map);
        var i;
        for (i = 0; i < keys.length; i++) {
            if (normAlnum(keys[i]) === target && map[keys[i]] && map[keys[i]].value != null && map[keys[i]].value !== '') {
                return map[keys[i]];
            }
        }
        return null;
    }

    function lookupValidEntry(propertyId, unitCode) {
        return liveValidEntry(lookupRawValidEntry(propertyId, unitCode));
    }

    function scheduleEngineeringDisplayRefresh() {
        if (typeof refreshEngineeringValuesDisplay !== 'function') return;
        var hourMs = 60 * 60 * 1000;
        setInterval(function() {
            refreshEngineeringValuesDisplay();
        }, hourMs);
        document.addEventListener('visibilitychange', function() {
            if (!document.hidden) refreshEngineeringValuesDisplay();
        });
    }

    function lookupValidValue(propertyId, unitCode) {
        var entry = lookupValidEntry(propertyId, unitCode);
        return entry ? entry.value : '';
    }

    function lookupValidDaysLeft(propertyId, unitCode) {
        var entry = lookupValidEntry(propertyId, unitCode);
        if (!entry || entry.daysLeft == null || !isFinite(entry.daysLeft)) return null;
        return entry.daysLeft;
    }

    function displayEngineering(propertyId, unitCode) {
        var v = lookupValidValue(propertyId, unitCode);
        if (v == null || v === '') return '';
        if (typeof v === 'number' && isFinite(v)) {
            return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        }
        var s = String(v).trim();
        if (!s || /a confirmar/i.test(s)) return '';
        return s;
    }

    function lookupSalePrice(propertyId, unitCode) {
        if (!_prices || !propertyId || !unitCode) return '';
        var map = _prices[String(propertyId)] || {};
        if (map[unitCode] != null && map[unitCode] !== '') return map[unitCode];
        var target = normAlnum(unitCode);
        var keys = Object.keys(map);
        var i;
        for (i = 0; i < keys.length; i++) {
            if (normAlnum(keys[i]) === target && map[keys[i]] != null && map[keys[i]] !== '') {
                return map[keys[i]];
            }
        }
        return '';
    }

    function invalidateEngineeringCache() {
        _valid = null;
        _prices = null;
        _at = 0;
    }

    if (typeof window !== 'undefined') {
        window.fetchValidEngineering = fetchValidEngineering;
        window.lookupValidEngineeringValue = lookupValidValue;
        window.lookupValidEngineeringEntry = lookupValidEntry;
        window.lookupValidEngineeringDaysLeft = lookupValidDaysLeft;
        window.displayEngineeringValue = displayEngineering;
        window.lookupCadastroSalePrice = lookupSalePrice;
        window.invalidateEngineeringCache = invalidateEngineeringCache;
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() {
                fetchValidEngineering();
                scheduleEngineeringDisplayRefresh();
            });
        } else {
            fetchValidEngineering();
            scheduleEngineeringDisplayRefresh();
        }
    }
})();
