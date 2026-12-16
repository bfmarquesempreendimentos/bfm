/**
 * Portfólio → Unidades + módulo Aluguéis (visão por unidade).
 */
(function() {
    var _allRows = [];
    var _overrides = {};
    var _rentFilter = '';
    var _loading = false;

    var OCC_LABEL = {
        venda: 'À venda',
        alugado: 'Alugada',
        vago: 'Parada / vaga',
        uso_proprio: 'Uso próprio'
    };
    var SALE_LABEL = {
        disponivel: 'Disponível',
        reservado: 'Reservado',
        assinado: 'Assinado'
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
        var d = new Date(String(iso).length <= 10 ? iso + 'T12:00:00' : iso);
        if (isNaN(d.getTime())) return String(iso);
        return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    }

    function fmtMoney(v) {
        if (v == null || v === '') return '—';
        var n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'));
        if (!isFinite(n)) return '—';
        return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    }

    function catalogName(pid) {
        try {
            if (typeof getPropertyUnits === 'function') {
                var data = getPropertyUnits(pid);
                if (data && data.name) return data.name;
            }
            if (typeof propertyUnits !== 'undefined' && propertyUnits) {
                var raw = propertyUnits[pid] || propertyUnits[String(pid)];
                if (raw && raw.name) return raw.name;
            }
        } catch (e) {}
        return 'Empreendimento ' + pid;
    }

    function saleStatusFor(pid, unitCode, fallback) {
        var map = _overrides[String(pid)] || _overrides[pid] || {};
        var ov = map[unitCode];
        if (ov) return String(ov).toLowerCase();
        return String(fallback || 'disponivel').toLowerCase();
    }

    function catalogUnitStatus(pid, unitCode) {
        try {
            if (typeof getPropertyUnits === 'function') {
                var data = getPropertyUnits(pid);
                if (data && data.units) {
                    var i;
                    for (i = 0; i < data.units.length; i++) {
                        if (data.units[i].code === unitCode) return data.units[i].status || 'disponivel';
                    }
                }
            }
        } catch (e) {}
        return 'disponivel';
    }

    async function fetchOverrides() {
        try {
            var base = (typeof getCloudFunctionsBaseUrl === 'function') ? getCloudFunctionsBaseUrl() : '';
            var res = await fetch(base + '/getPublicUnitOverrides?_=' + Date.now(), { cache: 'no-store' });
            if (!res.ok) return {};
            return await res.json();
        } catch (e) {
            return {};
        }
    }

    async function fetchAllUnitRows() {
        if (typeof adminPostJson !== 'function') return [];
        var data = await adminPostJson('/adminUnitEngineering', { action: 'list' });
        if (!data || !data.ok) return [];
        return data.rows || [];
    }

    function enrich(rows) {
        return (rows || []).map(function(r) {
            var pid = r.propertyId;
            var code = r.unitCode || '';
            var catSt = catalogUnitStatus(pid, code);
            var saleStatus = saleStatusFor(pid, code, catSt);
            var occ = r.occupancy || '';
            return Object.assign({}, r, {
                propertyName: r.propertyName || catalogName(pid),
                saleStatus: saleStatus,
                occupancyEffective: occ || (saleStatus === 'assinado' ? '' : 'venda')
            });
        });
    }

    function renderCards(targetId, rows, emptyMsg) {
        var el = document.getElementById(targetId);
        if (!el) return;
        if (!rows.length) {
            el.innerHTML = '<div class="er-empty"><p>' + esc(emptyMsg || 'Nenhuma unidade neste filtro.') + '</p></div>';
            return;
        }
        el.innerHTML = rows.map(function(r) {
            var occ = r.occupancyEffective || r.occupancy || '';
            var sale = r.saleStatus || '';
            var chips = '';
            if (sale) chips += '<span class="er-tag er-tag--sale-' + esc(sale) + '">' + esc(SALE_LABEL[sale] || sale) + '</span>';
            if (occ) chips += '<span class="er-tag er-tag--occ">' + esc(OCC_LABEL[occ] || occ) + '</span>';
            if (r.keysHandoverDate) chips += '<span class="er-tag">Chaves ' + esc(fmtDate(r.keysHandoverDate)) + '</span>';
            var lease = '';
            if (occ === 'alugado') {
                lease = '<div class="pu-meta">Inquilino: ' + esc(r.leaseTenant || '—') +
                    ' · Aluguel: ' + esc(fmtMoney(r.leaseRent)) +
                    (r.leaseEnd ? ' · até ' + esc(fmtDate(r.leaseEnd)) : '') + '</div>';
            }
            return '<article class="pu-card">' +
                '<div class="pu-card-top">' +
                '<div><strong>' + esc(r.unitCode) + '</strong>' +
                '<div class="pu-prop">' + esc(r.propertyName) + '</div></div>' +
                '<div class="pu-chips">' + chips + '</div>' +
                '</div>' +
                '<div class="pu-meta">Matrícula ' + esc(r.matricula || '—') +
                ' · IPTU ' + esc(r.inscricaoMunicipal || '—') +
                (r.iptuMonthlyAmount ? ' · R$ mensal ' + esc(fmtMoney(r.iptuMonthlyAmount)) : '') +
                ' · Engenharia ' + esc(fmtMoney(r.engineeringValue)) +
                ' · Preço ' + esc(fmtMoney(r.salePrice)) + '</div>' +
                lease +
                '<div class="pu-actions">' +
                '<button type="button" class="btn btn-secondary btn-sm" data-pu-open="' + esc(r.propertyId) + '" data-pu-unit="' + esc(r.unitCode) + '">Abrir ficha</button>' +
                '</div>' +
                '</article>';
        }).join('');
        el.querySelectorAll('[data-pu-open]').forEach(function(btn) {
            btn.addEventListener('click', function() {
                var pid = btn.getAttribute('data-pu-open');
                var unit = btn.getAttribute('data-pu-unit');
                if (typeof openPropertyDocumentation === 'function') {
                    openPropertyDocumentation(pid);
                    setTimeout(function() {
                        if (typeof openUnitDrawer === 'function') openUnitDrawer(unit);
                    }, 700);
                }
            });
        });
    }

    function syncDossierMetaFromRows(rows) {
        var meta = {};
        (rows || []).forEach(function(r) {
            var pid = String(r.propertyId || '');
            if (!pid) return;
            if (!meta[pid]) {
                meta[pid] = {
                    id: r.propertyId,
                    title: r.propertyName || ('Imóvel ' + pid),
                    inventoryKind: r.inventoryKind || '',
                    unitCount: 0,
                    location: '',
                };
            }
            meta[pid].unitCount += 1;
            if (r.propertyName) meta[pid].title = r.propertyName;
            if (r.inventoryKind) meta[pid].inventoryKind = r.inventoryKind;
            if (typeof rememberKind === 'function' && r.inventoryKind) {
                rememberKind(pid, r.inventoryKind);
            }
        });
        window._portfolioDossierMeta = meta;
        return meta;
    }

    async function ensureData() {
        if (_loading) return;
        _loading = true;
        try {
            var pair = await Promise.all([fetchAllUnitRows(), fetchOverrides()]);
            _overrides = pair[1] || {};
            _allRows = enrich(pair[0]);
            syncDossierMetaFromRows(_allRows);
            if (typeof filterAdminProperties === 'function') filterAdminProperties();
        } finally {
            _loading = false;
        }
    }

    async function loadPortfolioUnitsView() {
        var summary = document.getElementById('puSummary');
        if (summary) summary.textContent = 'Carregando unidades…';
        try {
            await ensureData();
            var q = String((document.getElementById('puSearch') || {}).value || '').trim().toLowerCase();
            var sale = String((document.getElementById('puSaleStatus') || {}).value || '');
            var occ = String((document.getElementById('puOccupancy') || {}).value || '');
            var rows = _allRows.filter(function(r) {
                if (sale && r.saleStatus !== sale) return false;
                if (occ) {
                    var eo = r.occupancyEffective || r.occupancy || 'venda';
                    if (eo !== occ) return false;
                }
                if (q) {
                    var hay = [r.unitCode, r.propertyName, r.matricula, r.leaseTenant, r.inscricaoMunicipal].join(' ').toLowerCase();
                    if (hay.indexOf(q) < 0) return false;
                }
                return true;
            });
            if (summary) summary.textContent = rows.length + ' unidade(s)';
            renderCards('puCards', rows);
        } catch (e) {
            if (summary) summary.textContent = e.message || 'Falha ao carregar';
            renderCards('puCards', [], e.message || 'Falha ao carregar');
        }
    }

    function fillRentPropertyFilter(rows) {
        var sel = document.getElementById('rentProperty');
        if (!sel) return;
        var cur = sel.value;
        var seen = {};
        var opts = '<option value="">Todos</option>';
        rows.forEach(function(r) {
            var pid = String(r.propertyId);
            if (seen[pid]) return;
            seen[pid] = 1;
            opts += '<option value="' + esc(pid) + '">' + esc(r.propertyName) + '</option>';
        });
        sel.innerHTML = opts;
        if (cur) sel.value = cur;
    }

    function syncRentChips() {
        document.querySelectorAll('[data-rent-filter]').forEach(function(btn) {
            btn.classList.toggle('is-active', (btn.getAttribute('data-rent-filter') || '') === String(_rentFilter || ''));
        });
    }

    function filterRentalsAdmin(kind) {
        _rentFilter = kind || '';
        syncRentChips();
        loadRentalsAdmin();
    }

    async function loadRentalsAdmin() {
        var summary = document.getElementById('rentSummary');
        if (summary) summary.textContent = 'Carregando aluguéis…';
        try {
            await ensureData();
            // Locação de verdade — não misturar patrimônio/IPTU (vago) neste módulo.
            var rentalish = _allRows.filter(function(r) {
                var occ = r.occupancy || '';
                if (_rentFilter === 'vago') {
                    // Parados: só unidades que já tiveram vínculo de locação ou estão em empreendimento de venda
                    return occ === 'vago' && (r.leaseTenant || r.leaseRent || r.inventoryKind !== 'patrimonio');
                }
                if (_rentFilter === 'alugado') return occ === 'alugado';
                if (_rentFilter === 'uso_proprio') return occ === 'uso_proprio';
                // "Locação ativa" (padrão): alugado + uso próprio
                return occ === 'alugado' || occ === 'uso_proprio';
            });
            fillRentPropertyFilter(rentalish);
            var q = String((document.getElementById('rentSearch') || {}).value || '').trim().toLowerCase();
            var pid = String((document.getElementById('rentProperty') || {}).value || '');
            var rows = rentalish.filter(function(r) {
                if (pid && String(r.propertyId) !== pid) return false;
                if (q) {
                    var hay = [r.unitCode, r.propertyName, r.matricula, r.leaseTenant, r.leaseDoc].join(' ').toLowerCase();
                    if (hay.indexOf(q) < 0) return false;
                }
                return true;
            });
            if (summary) {
                var alug = rows.filter(function(r) { return r.occupancy === 'alugado'; }).length;
                summary.textContent = rows.length + ' unidade(s) · ' + alug + ' alugada(s)';
            }
            renderCards('rentCards', rows, 'Nenhuma locação neste filtro. Terrenos/IPTU ficam em Portfólio → Patrimônio.');
        } catch (e) {
            if (summary) summary.textContent = e.message || 'Falha ao carregar';
            renderCards('rentCards', [], e.message || 'Falha ao carregar');
        }
    }

    window.loadPortfolioUnitsView = loadPortfolioUnitsView;
    window.loadRentalsAdmin = loadRentalsAdmin;
    window.filterRentalsAdmin = filterRentalsAdmin;
})();
