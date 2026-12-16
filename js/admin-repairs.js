// Admin - Gestão de Solicitações de Reparo

function getAdminRepairs() {
    return JSON.parse(localStorage.getItem('repairRequests') || '[]');
}

function forceRepairsSync() {
    localStorage.removeItem('repairRequests');
    if (typeof showMessage === 'function') showMessage('Cache limpo. Buscando dados atualizados...', 'info');
    loadAdminRepairs();
}

async function pushLocalRepairsToServer() {
    var local = getAdminRepairs();
    if (local.length === 0) {
        if (typeof showMessage === 'function') showMessage('Nenhum reparo local para enviar.', 'info');
        return;
    }
    var serverIds = {};
    var fromApi = await fetchRepairsFromCloudFunction();
    var fromFs = await fetchRepairsFromFirestore();
    for (var i = 0; i < fromApi.length; i++) { var id = fromApi[i].id; if (id != null) serverIds[id] = 1; }
    for (var i = 0; i < fromFs.length; i++) { var id = fromFs[i].id; if (id != null) serverIds[id] = 1; }
    var toPush = [];
    for (var j = 0; j < local.length; j++) {
        var lid = local[j].id;
        if (lid != null && !serverIds[lid]) toPush.push(local[j]);
    }
    if (toPush.length === 0) {
        if (typeof showMessage === 'function') showMessage('Todos os reparos locais já estão no servidor.', 'info');
        return;
    }
    if (typeof showMessage === 'function') showMessage('Enviando ' + toPush.length + ' reparo(s) para o servidor...', 'info');
    var base = (typeof ADMIN_FUNCTIONS_BASE !== 'undefined' && ADMIN_FUNCTIONS_BASE)
        ? ADMIN_FUNCTIONS_BASE
        : ((typeof getCloudFunctionsBaseUrl === 'function') ? getCloudFunctionsBaseUrl() : '');
    var ok = 0;
    for (var k = 0; k < toPush.length; k++) {
        try {
            var headers = { 'Content-Type': 'application/json' };
            if (typeof getAdminIdToken === 'function') {
                var adminTok = await getAdminIdToken();
                if (adminTok) headers.Authorization = 'Bearer ' + adminTok;
            }
            var r = await fetch(base + '/createRepair', {
                method: 'POST',
                headers: headers,
                body: JSON.stringify(toPush[k])
            });
            if (r.ok) ok++;
        } catch (e) {}
    }
    if (typeof showMessage === 'function') showMessage(ok + ' de ' + toPush.length + ' reparo(s) enviados. Atualizando...', ok === toPush.length ? 'success' : 'warning');
    loadAdminRepairs();
}

async function fetchRepairsFromCloudFunction() {
    var bestResult = [];
    if (typeof adminFetchJson === 'function') {
        try {
            var dataAuth = await adminFetchJson('/getRepairs');
            if (dataAuth && Array.isArray(dataAuth)) return dataAuth;
        } catch (eAuth) {}
    }
    var fetchOpts = { cache: 'no-store', credentials: 'omit', mode: 'cors' };
    var url = ((typeof getCloudFunctionsBaseUrl === 'function') ? getCloudFunctionsBaseUrl() : '') + '/getRepairs';
    for (var attempt = 0; attempt < 3; attempt++) {
        try {
            var ts = Date.now();
            var rand = Math.random().toString(36).slice(2, 10);
            var resp = await fetch(url + '?t=' + ts + '&r=' + rand + '&a=' + attempt, fetchOpts);
            if (resp.ok) {
                var data = await resp.json();
                if (data && Array.isArray(data) && data.length > bestResult.length) bestResult = data;
            }
        } catch (e) {}
        if (attempt < 2) await new Promise(function(r) { setTimeout(r, 500); });
    }
    return bestResult;
}

async function fetchRepairsFromFirestore() {
    if (typeof getAllRepairRequestsFromFirestore !== 'function' || typeof firebaseAvailable !== 'function' || !firebaseAvailable()) return [];
    try {
        return await getAllRepairRequestsFromFirestore();
    } catch (e) { return []; }
}

async function loadAdminRepairs() {
    var section = document.getElementById('repairs');
    if (!section) return;
    var cards = document.getElementById('adminRepairsCards');
    var tbody = document.getElementById('adminRepairsTableBody');
    if (!cards && !tbody) return;
    var statusEl = document.getElementById('repairSyncStatus');
    if (statusEl) { statusEl.style.display = 'none'; statusEl.className = 'repair-sync-status'; statusEl.textContent = ''; }
    if (cards) cards.innerHTML = '<div class="er-empty"><p>Carregando reparos…</p></div>';

    // Executar Firestore E Cloud Function EM PARALELO - unir resultados (evita cache parcial em qualquer plataforma)
    var fromFirestore = [];
    var promiseFirestore = fetchRepairsFromFirestore();
    var promiseFetch = typeof fetch === 'function' ? fetchRepairsFromCloudFunction() : Promise.resolve([]);
    var results = await Promise.all([promiseFirestore, promiseFetch]);
    var countFirestore = (results[0] && results[0].length) || 0;
    var countApi = (results[1] && results[1].length) || 0;

    var byFid = {};
    function addToMap(arr) {
        if (!arr || !Array.isArray(arr)) return;
        for (var i = 0; i < arr.length; i++) {
            var f = arr[i];
            var fid = f.id !== undefined ? f.id : (f.firestoreId || f.id);
            if (fid == null) continue;
            var existing = byFid[fid];
            if (!existing || (f.updatedAt && (!existing.updatedAt || new Date(f.updatedAt) > new Date(existing.updatedAt)))) {
                byFid[fid] = f;
            }
        }
    }
    addToMap(results[0]);
    addToMap(results[1]);

    var fromFirestore = [];
    for (var k in byFid) { if (byFid.hasOwnProperty(k)) fromFirestore.push(byFid[k]); }

    try {
        var local = getAdminRepairs();
        var byId = {};
        for (var j = 0; j < fromFirestore.length; j++) {
            var f = fromFirestore[j];
            var fid = f.id !== undefined ? f.id : (f.firestoreId || f.id);
            if (fid === undefined || fid === null) continue;
            var existing = byId[fid];
            if (!existing || (f.updatedAt && (!existing.updatedAt || new Date(f.updatedAt) > new Date(existing.updatedAt)))) {
                byId[fid] = f;
            }
        }
        // Mesmo com dados do servidor, incluir itens locais que não vieram (evita perda por resposta parcial)
        for (var i = 0; i < local.length; i++) {
            var lid = local[i].id;
            if (lid !== undefined && lid !== null && !byId[lid]) byId[lid] = local[i];
        }
        local = [];
        for (var k in byId) { if (byId.hasOwnProperty(k)) local.push(byId[k]); }
        localStorage.setItem('repairRequests', JSON.stringify(local));
            if (statusEl) {
                statusEl.style.display = 'none';
                statusEl.textContent = '';
            }
    } catch (e) {
        console.warn('Erro ao sincronizar reparos:', e);
        if (statusEl) {
            statusEl.style.display = 'block';
            statusEl.style.background = '#ffebee';
            statusEl.style.color = '#c62828';
            statusEl.innerHTML = '<strong>Erro ao conectar.</strong> <a href="#" onclick="loadAdminRepairs();return false;">Clique aqui para tentar novamente</a>.';
        }
        if (typeof showMessage === 'function') {
            showMessage('Erro ao buscar reparos. Clique em Atualizar para tentar novamente.', 'error');
        }
    }

    var repairs = getAdminRepairs();
    if (repairs.length === 0) {
        if (cards) cards.innerHTML = '<div class="er-empty"><p>Nenhuma solicitação de reparo cadastrada.</p></div>';
        if (tbody) tbody.innerHTML = '';
        return;
    }

    repairs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const statusLabels = {
        pendente: 'Pendente',
        em_analise: 'Em Análise',
        em_andamento: 'Em Andamento',
        concluido: 'Concluído',
        cancelado: 'Cancelado'
    };

    var canDelete = typeof isSuperAdmin === 'function' && isSuperAdmin();
    var esc = typeof escapeHtml === 'function' ? escapeHtml : function(t) {
        return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    };
    var html = repairs.map(function(r) {
        var idVal = typeof r.id === 'string' ? "'" + String(r.id).replace(/'/g, "\\'") + "'" : r.id;
        var deleteBtn = canDelete ? ' <button class="btn-action btn-delete" onclick="deleteRepairAdmin(' + idVal + ')" title="Excluir (apenas Super Admin)"><i class="fas fa-trash"></i></button>' : '';
        var statusKey = esc(r.status || '');
        var slaTxt = r.slaDueAt ? (typeof formatDate === 'function' ? formatDate(r.slaDueAt) : r.slaDueAt) : '—';
        var stLower = String(r.status || '').toLowerCase();
        var slaOver = r.slaDueAt && stLower !== 'concluido' && stLower !== 'cancelado' && new Date(r.slaDueAt).getTime() < Date.now();
        var slaHtml = slaOver ? '<span style="color:#c0392b;font-weight:600;">' + esc(slaTxt) + '</span>' : esc(slaTxt);
        var cardClass = slaOver ? ' admin-card--alert' : '';
        return '<article class="admin-card' + cardClass + '">' +
            '<div class="admin-card-top">' +
            '<div><div class="admin-card-title">#' + esc(r.id) + ' · ' + esc(r.propertyTitle || r.propertyId || '-') + '</div>' +
            '<div class="admin-card-meta">' + esc(r.clientName || '-') + ' · ' + esc(r.clientEmail || '-') + '</div></div>' +
            '<span class="status-badge status-' + statusKey + '">' + esc(statusLabels[r.status] || r.status) + '</span>' +
            '</div>' +
            '<dl class="admin-card-grid">' +
            '<div><dt>Localização</dt><dd>' + esc(r.location || '-') + '</dd></div>' +
            '<div><dt>SLA</dt><dd>' + slaHtml + '</dd></div>' +
            '<div><dt>Data</dt><dd>' + esc(typeof formatDate === 'function' ? formatDate(r.createdAt) : r.createdAt) + '</dd></div>' +
            '</dl>' +
            '<div class="admin-card-actions action-buttons">' +
            '<button class="btn-action btn-edit" onclick="openRepairEditModal(' + idVal + ')" title="Editar status"><i class="fas fa-edit"></i></button> ' +
            '<button class="btn-action btn-view" onclick="viewAdminRepairDetails(' + idVal + ')" title="Ver detalhes"><i class="fas fa-eye"></i></button>' +
            deleteBtn + '</div></article>';
    }).join('');
    if (cards) cards.innerHTML = html;
    if (tbody) tbody.innerHTML = '';
}

function fillRepairResponsavelOptions(selectedId) {
    var sel = document.getElementById('repairEditResponsavel');
    if (!sel) return;
    var brokers = [];
    try { brokers = JSON.parse(localStorage.getItem('brokers') || '[]'); } catch (e) {}
    if ((!brokers || !brokers.length) && typeof brokers !== 'undefined' && Array.isArray(window.brokers)) {
        brokers = window.brokers;
    }
    var html = '<option value="">Não atribuído</option>';
    for (var i = 0; i < brokers.length; i++) {
        var b = brokers[i];
        if (!b || b.isActive === false) continue;
        var bid = String(b.id || '');
        var label = (b.name || b.email || bid).replace(/</g, '&lt;');
        html += '<option value="' + bid.replace(/"/g, '&quot;') + '">' + label + '</option>';
    }
    sel.innerHTML = html;
    if (selectedId) sel.value = String(selectedId);
}

function openRepairEditModal(repairId) {
    const repairs = getAdminRepairs();
    const repair = repairs.find(r => r.id === repairId);
    if (!repair) {
        showMessage('Solicitação não encontrada.', 'error');
        return;
    }
    window._editingRepairId = repairId;
    var tipoEl = document.getElementById('repairEditTipo');
    if (tipoEl) tipoEl.value = repair.tipo || 'geral';
    fillRepairResponsavelOptions(repair.responsavelId || '');
    var custoEst = document.getElementById('repairEditCustoEstimado');
    var custoTot = document.getElementById('repairEditCustoTotal');
    if (custoEst) custoEst.value = repair.custoEstimado != null && repair.custoEstimado !== '' ? repair.custoEstimado : '';
    if (custoTot) custoTot.value = repair.custoTotal != null && repair.custoTotal !== '' ? repair.custoTotal : '';
    document.getElementById('repairEditStatus').value = repair.status || 'pendente';
    var slaEl = document.getElementById('repairEditSlaDueAt');
    if (slaEl) slaEl.value = toDatetimeLocalValue(repair.slaDueAt);
    document.getElementById('repairEditVisitDate').value = repair.visitDate ? repair.visitDate.slice(0, 16) : '';
    document.getElementById('repairEditResponse').value = '';
    document.getElementById('repairEditModal').style.display = 'block';
}

function closeRepairEditModal() {
    document.getElementById('repairEditModal').style.display = 'none';
    window._editingRepairId = null;
}

async function saveRepairStatus() {
    const repairId = window._editingRepairId;
    if (!repairId) return;
    const newStatus = document.getElementById('repairEditStatus').value;
    const visitDate = document.getElementById('repairEditVisitDate').value;
    const responseText = document.getElementById('repairEditResponse').value.trim();
    var tipoEl = document.getElementById('repairEditTipo');
    var respEl = document.getElementById('repairEditResponsavel');
    var custoEstEl = document.getElementById('repairEditCustoEstimado');
    var custoTotEl = document.getElementById('repairEditCustoTotal');
    var slaDueEl = document.getElementById('repairEditSlaDueAt');
    var slaDueAt = null;
    if (slaDueEl && slaDueEl.value) {
        var slaParsed = new Date(slaDueEl.value);
        if (!isNaN(slaParsed.getTime())) slaDueAt = slaParsed.toISOString();
    }
    var newTipo = tipoEl ? tipoEl.value : 'geral';
    var respId = respEl ? respEl.value : '';
    var respNome = '';
    if (respEl && respId && respEl.options[respEl.selectedIndex]) {
        respNome = respEl.options[respEl.selectedIndex].text;
    }
    var custoEstimado = custoEstEl && custoEstEl.value !== '' ? Number(custoEstEl.value) : null;
    var custoTotal = custoTotEl && custoTotEl.value !== '' ? Number(custoTotEl.value) : null;

    const repairs = getAdminRepairs();
    const index = repairs.findIndex(r => r.id === repairId);
    if (index === -1) {
        showMessage('Solicitação não encontrada.', 'error');
        return;
    }
    const repair = repairs[index];
    const oldStatus = repair.status;

    var newResponse = {
        type: 'manual',
        message: responseText || 'Status alterado para ' + newStatus + (visitDate ? ' - Visita agendada para ' + visitDate : ''),
        date: new Date().toISOString()
    };
    if (typeof addUpdatedBy === 'function') addUpdatedBy(newResponse);
    repair.status = newStatus;
    repair.tipo = newTipo;
    repair.responsavelId = respId || '';
    repair.responsavelNome = respNome || '';
    if (custoEstimado != null && !isNaN(custoEstimado)) repair.custoEstimado = custoEstimado;
    if (custoTotal != null && !isNaN(custoTotal)) repair.custoTotal = custoTotal;
    if (slaDueAt) repair.slaDueAt = slaDueAt;
    repair.updatedAt = new Date().toISOString();
    if (typeof addUpdatedBy === 'function') addUpdatedBy(repair);
    if (visitDate) repair.visitDate = visitDate;
    if (!repair.responses) repair.responses = [];
    repair.responses.push(newResponse);

    repairs[index] = repair;
    localStorage.setItem('repairRequests', JSON.stringify(repairs));

    if (typeof updateRepairRequestInFirestore === 'function') {
        const updates = {
            status: newStatus,
            tipo: newTipo,
            responsavelId: respId || '',
            responsavelNome: respNome || '',
            custoEstimado: custoEstimado,
            custoTotal: custoTotal,
            slaDueAt: slaDueAt,
            updatedAt: repair.updatedAt,
            visitDate: visitDate || null,
            responses: repair.responses
        };
        updateRepairRequestInFirestore(repairId, updates).catch(e => console.error('Erro ao atualizar Firestore:', e));
    }

    if (typeof sendRepairVisitScheduledEmail === 'function' && newStatus === 'em_andamento' && visitDate) {
        try {
            await sendRepairVisitScheduledEmail(repair, visitDate);
            showMessage('Status atualizado. Email de visita agendada enviado ao cliente.', 'success');
        } catch (e) {
            console.error('Erro ao enviar email visita:', e);
            showMessage('Status atualizado. Erro ao enviar email de visita.', 'error');
        }
    } else if (typeof sendRepairCompletedEmail === 'function' && newStatus === 'concluido') {
        try {
            await sendRepairCompletedEmail(repair);
            showMessage('Status atualizado. Email de conclusão enviado ao cliente.', 'success');
        } catch (e) {
            console.error('Erro ao enviar email conclusão:', e);
            showMessage('Status atualizado. Erro ao enviar email de conclusão.', 'error');
        }
    } else {
        showMessage('Status atualizado com sucesso.', 'success');
    }

    // Sempre que houver resposta da empresa, avisar o cliente por email (exceto em_andamento+visitDate e concluido que já têm email próprio)
    var skipGenericEmail = (newStatus === 'em_andamento' && visitDate) || newStatus === 'concluido';
    if (!skipGenericEmail && typeof sendRepairNewResponseEmailToClient === 'function' && repair.clientEmail) {
        try {
            await sendRepairNewResponseEmailToClient(repair, newResponse.message);
        } catch (e) {
            console.error('Erro ao enviar notificação de nova mensagem ao cliente:', e);
        }
    }

    closeRepairEditModal();
    loadAdminRepairs();
}

function viewAdminRepairDetails(repairId) {
    const repairs = getAdminRepairs();
    const repair = repairs.find(r => r.id === repairId);
    if (!repair) {
        showMessage('Solicitação não encontrada.', 'error');
        return;
    }
    const statusLabels = { pendente: 'Pendente', em_analise: 'Em Análise', em_andamento: 'Em Andamento', concluido: 'Concluído', cancelado: 'Cancelado' };
    const tipoLabels = { manutencao: 'Manutenção', reclamacao: 'Reclamação', sugestao: 'Sugestão', geral: 'Geral' };
    const escList = typeof escapeHtml === 'function' ? escapeHtml : function(t) {
        return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    };
    const respList = (repair.responses || []).map(function(r) {
        var who = r.type === 'automatic' ? 'Automático' : r.type === 'client' ? 'Cliente' : 'Equipe';
        var when = typeof formatDate === 'function' ? formatDate(r.date) : r.date;
        return '<li><strong>' + escList(who) + '</strong>: ' + escList(r.message) + ' <small>(' + escList(when) + ')</small></li>';
    }).join('');
    const comList = (repair.comentarios || []).map(function(c) {
        var whenC = typeof formatDate === 'function' ? formatDate(c.dataCriacao) : c.dataCriacao;
        return '<li><strong>' + escList(c.autorNome || 'Equipe') + '</strong>: ' + escList(c.texto || '') +
            ' <small>(' + escList(whenC) + ')</small></li>';
    }).join('');
    const esc = typeof escapeHtml === 'function' ? escapeHtml : function(t) {
        return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    };
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.style.display = 'block';
    modal.innerHTML = `
        <div class="modal-content" style="max-width:600px;">
            <span class="close" onclick="this.closest('.modal').remove()">&times;</span>
            <h2>Detalhes Reparo #${esc(repair.id)}</h2>
            <div style="margin:15px 0;">
                <p><strong>Cliente:</strong> ${esc(repair.clientName || '-')} (${esc(repair.clientEmail || '-')})</p>
                <p><strong>Imóvel:</strong> ${esc(repair.propertyTitle || repair.propertyId || '-')}</p>
                <p><strong>Localização:</strong> ${esc(repair.location || '-')}</p>
                <p><strong>Descrição:</strong> ${esc(repair.description || '-')}</p>
                <p><strong>Status:</strong> ${esc(statusLabels[repair.status] || repair.status)}</p>
                <p><strong>Tipo:</strong> ${esc(tipoLabels[repair.tipo] || repair.tipo || 'Geral')}</p>
                <p><strong>Responsável:</strong> ${esc(repair.responsavelNome || '—')}</p>
                ${repair.custoEstimado != null ? `<p><strong>Custo estimado:</strong> R$ ${Number(repair.custoEstimado).toFixed(2)}</p>` : ''}
                ${repair.custoTotal != null ? `<p><strong>Custo total:</strong> R$ ${Number(repair.custoTotal).toFixed(2)}</p>` : ''}
                <p><strong>Prioridade:</strong> ${esc(repair.priority || 'Normal')}</p>
                ${repair.slaDueAt ? `<p><strong>Prazo (SLA):</strong> ${esc(typeof formatDate === 'function' ? formatDate(repair.slaDueAt) : repair.slaDueAt)}</p>` : ''}
                <p><strong>Data abertura:</strong> ${esc(typeof formatDate === 'function' ? formatDate(repair.createdAt) : repair.createdAt)}</p>
                ${repair.visitDate ? `<p><strong>Data visita:</strong> ${esc(typeof formatDate === 'function' ? formatDate(repair.visitDate) : repair.visitDate)}</p>` : ''}
                ${(repair.attachments && repair.attachments.length) ? `<p><strong>Anexos:</strong> ${repair.attachments.length} arquivo(s)</p>` : ''}
                ${respList ? `<h4>Histórico de Respostas</h4><ul style="margin:10px 0;">${respList}</ul>` : ''}
                ${comList ? `<h4>Comentários internos</h4><ul style="margin:10px 0;">${comList}</ul>` : ''}
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    modal.onclick = e => { if (e.target === modal) modal.remove(); };
}

function deleteRepairAdmin(repairId) {
    if (typeof isSuperAdmin !== 'function' || !isSuperAdmin()) {
        if (typeof showMessage === 'function') showMessage('Apenas Super Admin pode excluir reparos.', 'error');
        return;
    }
    if (!confirm('Tem certeza que deseja excluir esta solicitação de reparo? Esta ação não pode ser desfeita.')) return;
    var repairs = getAdminRepairs();
    var index = -1;
    for (var i = 0; i < repairs.length; i++) {
        if (repairs[i].id === repairId || String(repairs[i].id) === String(repairId)) {
            index = i;
            break;
        }
    }
    if (index === -1) {
        if (typeof showMessage === 'function') showMessage('Solicitação não encontrada.', 'error');
        return;
    }
    repairs.splice(index, 1);
    localStorage.setItem('repairRequests', JSON.stringify(repairs));
    if (typeof deleteRepairRequestFromFirestore === 'function') {
        deleteRepairRequestFromFirestore(repairId).catch(function(e) {
            console.error('Erro ao excluir do Firestore:', e);
            if (typeof showMessage === 'function') showMessage('Reparo removido localmente. Erro ao sincronizar com servidor.', 'warning');
        });
    }
    if (typeof showMessage === 'function') showMessage('Solicitação de reparo excluída.', 'success');
    loadAdminRepairs();
}

function toDatetimeLocalValue(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 16);
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function csvCell(value) {
    return '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
}

function exportAdminRepairsCsv() {
    var repairs = typeof getAdminRepairs === 'function' ? getAdminRepairs() : [];
    if (!repairs.length) {
        if (typeof showMessage === 'function') showMessage('Não há reparos para exportar.', 'warning');
        return;
    }
    var statusLabels = { pendente: 'Pendente', em_analise: 'Em Análise', em_andamento: 'Em Andamento', concluido: 'Concluído', cancelado: 'Cancelado' };
    var headers = ['Protocolo', 'Cliente', 'Email', 'Imóvel', 'Localização', 'Tipo', 'Status', 'Prioridade', 'Responsável', 'SLA', 'Custo estimado', 'Custo total', 'Abertura', 'Descrição'];
    var lines = [headers.map(csvCell).join(',')];
    repairs.forEach(function(r) {
        var slaTxt = r.slaDueAt && typeof formatDate === 'function' ? formatDate(r.slaDueAt) : (r.slaDueAt || '');
        var opened = r.createdAt && typeof formatDate === 'function' ? formatDate(r.createdAt) : (r.createdAt || '');
        lines.push([
            r.id,
            r.clientName || '',
            r.clientEmail || '',
            r.propertyTitle || r.propertyId || '',
            r.location || '',
            typeof getRepairTipoLabel === 'function' ? getRepairTipoLabel(r.tipo) : (r.tipo || ''),
            statusLabels[r.status] || r.status || '',
            r.priority || '',
            r.responsavelNome || '',
            slaTxt,
            r.custoEstimado != null ? r.custoEstimado : '',
            r.custoTotal != null ? r.custoTotal : '',
            opened,
            r.description || ''
        ].map(csvCell).join(','));
    });
    var blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'reparos_' + new Date().toISOString().split('T')[0] + '.csv';
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    if (typeof showMessage === 'function') showMessage('Arquivo CSV de reparos exportado.', 'success');
}

function showSectionRepairs(sectionId) {
    if (sectionId === 'repairs') {
        loadAdminRepairs();
    }
}

// Abrir reparo via link (admin.html?openRepair=123) - carrega do Firestore se necessário
async function openRepairFromLink(repairId) {
    const id = Number(repairId);
    if (!id) return;
    let repairs = getAdminRepairs();
    let repair = repairs.find(r => r.id === id);
    if (!repair && typeof getRepairRequestFromFirestore === 'function' && typeof firebaseAvailable === 'function' && firebaseAvailable()) {
        try {
            const fromFirestore = await getRepairRequestFromFirestore(id);
            if (fromFirestore) {
                const { firestoreId, ...data } = fromFirestore;
                repair = data;
                repairs.push(repair);
                localStorage.setItem('repairRequests', JSON.stringify(repairs));
            }
        } catch (e) {
            console.warn('Erro ao carregar reparo do Firestore:', e);
        }
    }
    if (repair) {
        loadAdminRepairs();
        openRepairEditModal(id);
    }
    // Limpar parâmetro da URL sem recarregar
    if (window.history && window.history.replaceState) {
        const url = new URL(window.location.href);
        url.searchParams.delete('openRepair');
        window.history.replaceState({}, '', url.toString());
    }
}
