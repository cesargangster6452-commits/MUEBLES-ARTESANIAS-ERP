(function () {
  let auditData = null;
  let activeSubTab = 'movements';
  let weekFilter = 'ALL';
  let statusFilter = 'ALL';
  let searchTerm = '';

  function openPhotoLightbox(src, caption) {
    if (!src) return;
    let modal = document.getElementById('audit-photo-lightbox');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'audit-photo-lightbox';
      modal.className = 'fixed inset-0 z-[9999] bg-black/85 flex items-center justify-center p-4';
      modal.innerHTML = `
        <div class="relative max-w-3xl w-full bg-stone-900 rounded-2xl overflow-hidden border border-stone-700 shadow-2xl">
          <div class="flex items-center justify-between px-4 py-2.5 bg-stone-950 text-white text-xs">
            <span id="audit-lb-caption" class="font-semibold truncate pr-4"></span>
            <button type="button" id="audit-lb-close" class="px-2.5 py-1 rounded-lg bg-stone-800 hover:bg-stone-700 text-white font-bold cursor-pointer">✕ Cerrar</button>
          </div>
          <div class="bg-black flex items-center justify-center p-2">
            <img id="audit-lb-img" src="" alt="Respaldo fotográfico" class="max-h-[78vh] w-auto object-contain rounded-lg" />
          </div>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.id === 'audit-lb-close') modal.classList.add('hidden');
      });
      document.body.appendChild(modal);
    }
    const img = document.getElementById('audit-lb-img');
    const cap = document.getElementById('audit-lb-caption');
    if (img) img.src = src;
    if (cap) cap.textContent = caption || 'Foto de respaldo';
    modal.classList.remove('hidden');
  }

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const fmtMXN = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  function getAuthHeaders() {
    const tok = sessionStorage.getItem('adg_erp_token') || localStorage.getItem('adg_auth_token') || '';
    return tok ? { Authorization: `Bearer ${tok}` } : {};
  }

  async function apiAudit(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: {
        ...getAuthHeaders(),
        ...(opts.headers || {})
      }
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Respuesta inválida del servidor.' }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function toast(msg, type = 'success') {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type);
    }
  }

  async function loadAuditData() {
    const root = document.getElementById('audit-dashboard-root');
    if (!root) return;
    root.innerHTML = '<div class="card p-6 text-center text-sm text-stone-500">Cargando Auditoría Financiera y Cruce de Sucursal Apizaco...</div>';
    try {
      auditData = await apiAudit('/api/audit/summary');
      renderAuditUI();
    } catch (err) {
      root.innerHTML = `<div class="card p-6 text-center text-sm text-rose-600 font-semibold">Error cargando auditoría: ${esc(err.message)}</div>`;
    }
  }

  function severityBadge(sev, status) {
    if (status === 'resuelto' || sev === 'resolved') {
      return '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">✓ RESUELTO</span>';
    }
    if (sev === 'critical') {
      return '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-300">🚨 CRÍTICO</span>';
    }
    if (sev === 'high') {
      return '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">⚠️ ALTO</span>';
    }
    if (sev === 'new') {
      return '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 text-sky-800 border border-sky-300">🆕 FALTANTE EN EXCEL</span>';
    }
    return '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-800 border border-purple-200">📌 REVISAR</span>';
  }

  function renderSubTabContent() {
    const body = document.getElementById('audit-subtab-body');
    if (!body || !auditData) return;

    if (activeSubTab === 'movements') {
      const moves = auditData.movement_log || [];
      const filtered = moves.filter((m) => {
        if (statusFilter === 'APARTADO' && m.status !== 'APARTADO') return false;
        if (statusFilter === 'LIQUIDADO' && m.status !== 'LIQUIDADO') return false;
        if (searchTerm) {
          const hay = `${m.nota} ${m.sku} ${m.item_description} ${m.sender_name} ${m.sender_email} ${m.reason} ${m.to_folder}`.toLowerCase();
          if (!hay.includes(searchTerm)) return false;
        }
        return true;
      });

      body.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div class="flex flex-wrap items-center gap-2">
            <input id="audit-mov-search" type="search" value="${esc(searchTerm)}" placeholder="Buscar nota, SKU, remitente o artículo..." class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs w-64 bg-white text-stone-900" />
            <select id="audit-mov-st" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs bg-white text-stone-900">
              <option value="ALL" ${statusFilter === 'ALL' ? 'selected' : ''}>Todos (${moves.length})</option>
              <option value="APARTADO" ${statusFilter === 'APARTADO' ? 'selected' : ''}>APARTADO (${moves.filter((x) => x.status === 'APARTADO').length})</option>
              <option value="LIQUIDADO" ${statusFilter === 'LIQUIDADO' ? 'selected' : ''}>LIQUIDADO (${moves.filter((x) => x.status === 'LIQUIDADO').length})</option>
            </select>
          </div>
          <button type="button" id="btn-audit-add-mov" class="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold cursor-pointer">
            📷 + Registrar movimiento con foto / OCR
          </button>
        </div>

        <form id="audit-add-mov-form" class="hidden mb-5 p-4 rounded-xl bg-stone-50 border border-stone-200 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div class="sm:col-span-3 flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-stone-200">
            <strong class="text-stone-900">Nuevo Registro de Movimiento (con Foto de Nota/Artículo + OCR Gemini)</strong>
            <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-blue-800 cursor-pointer">
              <input id="mov-new-autosched" type="checkbox" checked class="w-3.5 h-3.5 rounded" />
              Agendar también en Agenda Digital + Google Calendar
            </label>
          </div>
          <input id="mov-new-photo" type="file" accept="image/*" capture="environment" class="px-2.5 py-1.5 rounded-lg border border-stone-300 bg-white text-stone-900 sm:col-span-2" />
          <select id="mov-new-status" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900">
            <option value="APARTADO">APARTADO → SUCURSAL ACC.APARTADO</option>
            <option value="LIQUIDADO">LIQUIDADO / VENTA → Liquidaciones Sucursal</option>
          </select>
          <input id="mov-new-nota" type="text" placeholder="No. Nota (OCR lo detecta si lo dejas vacío)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="mov-new-sku" type="text" placeholder="SKU (opcional, ej. ACC-VEL-0512)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="mov-new-price" type="number" step="1" placeholder="Precio MXN (opcional)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="mov-new-item" type="text" placeholder="Descripción del artículo (OCR la llena si la dejas vacía)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900 sm:col-span-2" />
          <input id="mov-new-sender" type="text" value="Araceli Altamirano" placeholder="Quién envió el correo / capturó" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="mov-new-email" type="email" value="adgsucursal.apizaco@gmail.com" placeholder="Correo remitente" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="mov-new-reason" type="text" placeholder="Motivo del movimiento (ej. Apartado por correo de sucursal)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900 sm:col-span-2" />
          <button type="submit" id="btn-mov-submit" class="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer sm:col-span-3">Guardar en Registro de Movimientos</button>
        </form>

        <div class="space-y-3">
          ${filtered.map((m) => {
            const isAp = m.status === 'APARTADO';
            const thumb = m.photo_url || m.note_photo_url || '';
            return `
              <div class="rounded-xl border ${isAp ? 'border-amber-300 bg-amber-50/30' : 'border-emerald-200 bg-white'} p-3.5 flex flex-col sm:flex-row gap-4 items-start">
                <div class="w-full sm:w-44 shrink-0">
                  ${thumb ? `
                    <button type="button" data-open-photo="${esc(thumb)}" data-open-caption="Nota ${esc(m.nota)} · ${esc(m.sku || m.status)} · ${esc(m.item_description)}" class="block w-full overflow-hidden rounded-xl border border-stone-200 bg-stone-900 hover:opacity-95 transition cursor-pointer group relative">
                      <img src="${esc(thumb)}" alt="Foto Nota ${esc(m.nota)}" class="w-full h-32 object-cover" loading="lazy" />
                      <span class="absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded-md bg-black/75 text-white text-[10px] font-semibold">🔍 Ampliar</span>
                    </button>
                  ` : `
                    <div class="w-full h-32 rounded-xl border border-dashed border-stone-300 bg-stone-100 flex items-center justify-center text-[11px] text-stone-400">Sin foto</div>
                  `}
                </div>
                <div class="flex-1 min-w-0 space-y-2 text-xs">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="px-2.5 py-0.5 rounded-full text-[10px] font-extrabold ${isAp ? 'bg-amber-600 text-white' : 'bg-emerald-700 text-white'}">${esc(m.status)}</span>
                      <span class="font-mono text-sm font-extrabold text-stone-900">Nota ${esc(m.nota)}</span>
                      ${m.sku ? `<span class="font-mono text-[11px] px-2 py-0.5 rounded bg-stone-100 border border-stone-200 text-stone-700 font-bold">${esc(m.sku)}</span>` : ''}
                      ${Number(m.price_mxn) > 0 ? `<span class="font-mono font-bold text-stone-900">${fmtMXN(m.price_mxn)} MXN</span>` : ''}
                    </div>
                    <span class="text-[11px] font-semibold text-stone-600 bg-stone-100 px-2.5 py-0.5 rounded-full">
                      📧 Recibido: ${esc(m.email_received_at || '—')}
                    </span>
                  </div>
                  <p class="text-sm font-bold text-stone-900">${esc(m.item_description)}</p>
                  <p class="text-stone-700"><strong>Motivo:</strong> ${esc(m.reason || m.email_subject || '—')}</p>
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-2 pt-2 border-t border-stone-200/80 text-[11px] text-stone-600">
                    <div>
                      <strong class="text-stone-800">Quién envió el correo:</strong>
                      ${esc(m.sender_name || 'Sucursal')} ${m.sender_email ? `&lt;${esc(m.sender_email)}&gt;` : ''}
                    </div>
                    <div>
                      <strong class="text-stone-800">Movimiento en Drive:</strong>
                      <span class="text-stone-500">${esc(m.from_folder || 'SUCURSAL ACCESORIO')}</span> → <strong class="${isAp ? 'text-amber-800' : 'text-emerald-800'}">${esc(m.to_folder || '—')}</strong>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center gap-3 pt-1 text-[11px]">
                    ${m.drive_url ? `<a href="${esc(m.drive_url)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-blue-700 hover:underline">Abrir archivo estampado en Google Drive ↗</a>` : ''}
                    ${m.ocr_model ? `<span class="text-stone-400 font-mono">Fuente: ${esc(m.ocr_model)}</span>` : ''}
                  </div>
                </div>
              </div>
            `;
          }).join('') || '<p class="text-xs text-stone-500 py-6 text-center">No hay movimientos registrados con ese filtro.</p>'}
        </div>
      `;

      document.getElementById('audit-mov-search')?.addEventListener('input', (e) => {
        searchTerm = (e.target.value || '').toLowerCase().trim();
        renderSubTabContent();
      });
      document.getElementById('audit-mov-st')?.addEventListener('change', (e) => {
        statusFilter = e.target.value;
        renderSubTabContent();
      });
      document.getElementById('btn-audit-add-mov')?.addEventListener('click', () => {
        document.getElementById('audit-add-mov-form')?.classList.toggle('hidden');
      });
      body.querySelectorAll('[data-open-photo]').forEach((btn) => {
        btn.addEventListener('click', () => {
          openPhotoLightbox(btn.getAttribute('data-open-photo'), btn.getAttribute('data-open-caption'));
        });
      });
      document.getElementById('audit-add-mov-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = document.getElementById('btn-mov-submit');
        if (btn) { btn.disabled = true; btn.textContent = 'Procesando foto / OCR y guardando...'; }
        try {
          const fd = new FormData();
          const fileInput = document.getElementById('mov-new-photo');
          if (fileInput?.files?.[0]) fd.append('photo', fileInput.files[0]);
          fd.append('status', document.getElementById('mov-new-status').value);
          fd.append('nota', document.getElementById('mov-new-nota').value.trim());
          fd.append('sku', document.getElementById('mov-new-sku').value.trim());
          fd.append('price_mxn', document.getElementById('mov-new-price').value.trim());
          fd.append('item_description', document.getElementById('mov-new-item').value.trim());
          fd.append('sender_name', document.getElementById('mov-new-sender').value.trim());
          fd.append('sender_email', document.getElementById('mov-new-email').value.trim());
          fd.append('reason', document.getElementById('mov-new-reason').value.trim());
          fd.append('auto_schedule', document.getElementById('mov-new-autosched')?.checked ? 'true' : 'false');
          const res = await apiAudit('/api/audit/movements', { method: 'POST', body: fd });
          toast(`✅ Movimiento guardado (Nota ${res.nota}${res.ocr_used ? ` · OCR ${res.ocr_model}` : ''}).`);
          await loadAuditData();
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = 'Guardar en Registro de Movimientos'; }
        }
      });
      return;
    }

    if (activeSubTab === 'crossref') {
      const items = auditData.cross_reference || [];
      const filtered = items.filter((it) => {
        if (statusFilter === 'PENDIENTE' && it.status === 'resuelto') return false;
        if (statusFilter === 'RESUELTO' && it.status !== 'resuelto') return false;
        if (searchTerm) {
          const hay = `${it.nota} ${it.email_subject} ${it.photo_verified} ${it.excel_ref} ${it.summary}`.toLowerCase();
          if (!hay.includes(searchTerm)) return false;
        }
        return true;
      });

      const autoAlerts = auditData.auto_alerts || [];

      body.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div class="flex flex-wrap items-center gap-2">
            <input id="audit-search" type="search" value="${esc(searchTerm)}" placeholder="Buscar nota, artículo o hallazgo..." class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs w-60 bg-white text-stone-900" />
            <select id="audit-status-filter" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs bg-white text-stone-900">
              <option value="ALL" ${statusFilter === 'ALL' ? 'selected' : ''}>Todos (${items.length})</option>
              <option value="PENDIENTE" ${statusFilter === 'PENDIENTE' ? 'selected' : ''}>Pendientes (${items.filter((x) => x.status !== 'resuelto').length})</option>
              <option value="RESUELTO" ${statusFilter === 'RESUELTO' ? 'selected' : ''}>Resueltos (${items.filter((x) => x.status === 'resuelto').length})</option>
            </select>
          </div>
          <button type="button" id="btn-audit-add-cr" class="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold cursor-pointer">
            + Registrar hallazgo / nota faltante
          </button>
        </div>

        <form id="audit-add-cr-form" class="hidden mb-4 p-4 rounded-xl bg-stone-50 border border-stone-200 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <input id="cr-new-nota" type="text" required placeholder="No. Nota (ej. 0512)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <select id="cr-new-sev" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900">
            <option value="new">🆕 Faltante en Excel</option>
            <option value="critical">🚨 Crítico (diferencia dinero)</option>
            <option value="high">⚠️ Alto (estatus / monto)</option>
            <option value="medium">📌 Medio (revisar)</option>
          </select>
          <input id="cr-new-diff" type="number" step="1" placeholder="Diferencia MXN (opcional)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="cr-new-subject" type="text" placeholder="Asunto / Fecha correo Sucursal" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900 sm:col-span-2" />
          <input id="cr-new-photo" type="text" placeholder="Artículo en foto (opcional)" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900" />
          <input id="cr-new-summary" type="text" required placeholder="Descripción del hallazgo o corrección necesaria" class="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-900 sm:col-span-2" />
          <button type="submit" class="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer">Guardar hallazgo</button>
        </form>

        <div class="space-y-3">
          ${filtered.map((it) => `
            <div class="rounded-xl border ${it.status === 'resuelto' ? 'border-emerald-200 bg-emerald-50/40' : (it.severity === 'critical' ? 'border-rose-300 bg-rose-50/40' : 'border-stone-200 bg-white')} p-4 space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono text-sm font-extrabold text-stone-900">Nota ${esc(it.nota)}</span>
                  ${severityBadge(it.severity, it.status)}
                  ${Number(it.difference_mxn || 0) !== 0 ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800">Dif: ${fmtMXN(it.difference_mxn)} MXN</span>` : ''}
                  <span class="text-[11px] text-stone-500">${esc(it.email_date)}</span>
                </div>
                <button type="button" data-toggle-cr="${esc(it.id)}" data-next-status="${it.status === 'resuelto' ? 'pendiente' : 'resuelto'}" class="px-3 py-1 rounded-lg text-xs font-bold border cursor-pointer ${it.status === 'resuelto' ? 'bg-white border-stone-300 text-stone-700 hover:bg-stone-100' : 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'}">
                  ${it.status === 'resuelto' ? '↩ Reabrir' : '✓ Marcar Resuelto'}
                </button>
              </div>
              <p class="text-xs font-semibold text-stone-800">${esc(it.summary)}</p>
              <div class="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] text-stone-600 pt-1 border-t border-stone-200/70">
                <div><strong class="text-stone-800">Correo Sucursal:</strong> ${esc(it.email_subject || '—')}</div>
                <div><strong class="text-stone-800">Foto Verificada:</strong> ${esc(it.photo_verified || '—')}</div>
                <div><strong class="text-stone-800">Registro Excel:</strong> ${esc(it.excel_ref || '—')}</div>
              </div>
              ${it.resolution_note ? `<p class="text-[11px] text-emerald-800 bg-emerald-100/70 rounded-lg px-2.5 py-1"><strong>Nota de cierre:</strong> ${esc(it.resolution_note)}</p>` : ''}
            </div>
          `).join('') || '<p class="text-xs text-stone-500 py-6 text-center">No hay hallazgos con ese filtro.</p>'}
        </div>

        ${autoAlerts.length ? `
          <div class="mt-6 pt-4 border-t border-stone-200">
            <h4 class="text-xs font-bold uppercase tracking-wider text-stone-600 mb-2">Alertas matemáticas automáticas detectadas en el Excel (${autoAlerts.length})</h4>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
              ${autoAlerts.slice(0, 12).map((a) => `
                <div class="p-2.5 rounded-lg border border-amber-200 bg-amber-50/60 text-stone-800">
                  <span class="font-mono font-bold">Nota ${esc(a.nota)} (S${a.semana})</span> · ${esc(a.detail)}
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
      `;

      document.getElementById('audit-search')?.addEventListener('input', (e) => {
        searchTerm = (e.target.value || '').toLowerCase().trim();
        renderSubTabContent();
      });
      document.getElementById('audit-status-filter')?.addEventListener('change', (e) => {
        statusFilter = e.target.value;
        renderSubTabContent();
      });
      document.getElementById('btn-audit-add-cr')?.addEventListener('click', () => {
        document.getElementById('audit-add-cr-form')?.classList.toggle('hidden');
      });
      document.getElementById('audit-add-cr-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await apiAudit('/api/audit/crossref', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              nota: document.getElementById('cr-new-nota').value.trim(),
              severity: document.getElementById('cr-new-sev').value,
              category: document.getElementById('cr-new-sev').value === 'new' ? 'missing_in_excel' : 'discrepancy',
              difference_mxn: document.getElementById('cr-new-diff').value || 0,
              email_subject: document.getElementById('cr-new-subject').value.trim(),
              photo_verified: document.getElementById('cr-new-photo').value.trim(),
              summary: document.getElementById('cr-new-summary').value.trim()
            })
          });
          toast('Hallazgo registrado en Auditoría.');
          await loadAuditData();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      body.querySelectorAll('[data-toggle-cr]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-toggle-cr');
          const nextStatus = btn.getAttribute('data-next-status');
          let note = '';
          if (nextStatus === 'resuelto') {
            note = window.prompt('Nota de verificación / corrección (opcional):', '') || '';
          }
          try {
            await apiAudit(`/api/audit/crossref/${encodeURIComponent(id)}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: nextStatus, resolution_note: note })
            });
            toast(nextStatus === 'resuelto' ? 'Hallazgo marcado como resuelto.' : 'Hallazgo reabierto.');
            await loadAuditData();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
      return;
    }

    if (activeSubTab === 'weekly') {
      const weeks = auditData.byWeek || [];
      const k = auditData.kpis || {};
      body.innerHTML = `
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr class="border-b border-stone-300 text-stone-600 uppercase text-[11px]">
                <th class="py-2 pr-3">Semana</th>
                <th class="py-2 px-3 text-right">Notas</th>
                <th class="py-2 px-3 text-right">Total Notas</th>
                <th class="py-2 px-3 text-right">Abonado / Liq.</th>
                <th class="py-2 px-3 text-right">Notas A/c</th>
                <th class="py-2 px-3 text-right">Retiros / Gastos</th>
                <th class="py-2 pl-3 text-right">Flujo Neto</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-stone-200">
              ${weeks.map((w) => {
                const net = (w.totalAbonado || 0) - (w.retirosGastos || 0);
                return `
                  <tr class="hover:bg-stone-50">
                    <td class="py-2.5 pr-3 font-bold text-stone-900">Semana ${w.semana}</td>
                    <td class="py-2.5 px-3 text-right font-mono">${w.registros}</td>
                    <td class="py-2.5 px-3 text-right font-mono font-semibold">${fmtMXN(w.totalNotas)}</td>
                    <td class="py-2.5 px-3 text-right font-mono text-emerald-700 font-semibold">${fmtMXN(w.totalAbonado)}</td>
                    <td class="py-2.5 px-3 text-right font-mono">${w.notasAc}</td>
                    <td class="py-2.5 px-3 text-right font-mono text-rose-700">${fmtMXN(w.retirosGastos)}</td>
                    <td class="py-2.5 pl-3 text-right font-mono font-bold ${net >= 0 ? 'text-emerald-800' : 'text-rose-700'}">${fmtMXN(net)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr class="border-t-2 border-stone-400 bg-stone-100 font-bold text-stone-900">
                <td class="py-2.5 pr-3">TOTAL</td>
                <td class="py-2.5 px-3 text-right font-mono">${k.notasCount || 0}</td>
                <td class="py-2.5 px-3 text-right font-mono">${fmtMXN(k.totalNotas)}</td>
                <td class="py-2.5 px-3 text-right font-mono text-emerald-800">${fmtMXN(k.totalAbonado)}</td>
                <td class="py-2.5 px-3 text-right font-mono">${weeks.reduce((s, w) => s + w.notasAc, 0)}</td>
                <td class="py-2.5 px-3 text-right font-mono text-rose-800">${fmtMXN(k.totalRetirosGastos)}</td>
                <td class="py-2.5 pl-3 text-right font-mono">${fmtMXN(k.flujoNetoEstimado)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      `;
      return;
    }

    if (activeSubTab === 'notas') {
      const weeks = [...new Set((auditData.notas || []).map((n) => n.semana))].sort((a, b) => a - b);
      const filtered = (auditData.notas || []).filter((n) => {
        if (weekFilter !== 'ALL' && String(n.semana) !== String(weekFilter)) return false;
        if (statusFilter === 'AC' && !/a\/c/i.test(n.estatus)) return false;
        if (statusFilter === 'LIQ' && !/liq/i.test(n.estatus)) return false;
        if (searchTerm) {
          const hay = `${n.nota} ${n.fecha} ${n.descripcion} ${n.observaciones}`.toLowerCase();
          if (!hay.includes(searchTerm)) return false;
        }
        return true;
      });
      const subTot = filtered.reduce((s, n) => s + Number(n.total_nota || 0), 0);
      const subAb = filtered.reduce((s, n) => s + Number(n.abono_liq || 0), 0);

      body.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div class="flex flex-wrap items-center gap-2">
            <input id="audit-notas-search" type="search" value="${esc(searchTerm)}" placeholder="Buscar no. nota o mueble..." class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs w-56 bg-white text-stone-900" />
            <select id="audit-week-filter" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs bg-white text-stone-900">
              <option value="ALL">Todas las semanas</option>
              ${weeks.map((w) => `<option value="${w}" ${String(weekFilter) === String(w) ? 'selected' : ''}>Semana ${w}</option>`).join('')}
            </select>
            <select id="audit-notas-st" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs bg-white text-stone-900">
              <option value="ALL" ${statusFilter === 'ALL' ? 'selected' : ''}>Estatus: Todos</option>
              <option value="LIQ" ${statusFilter === 'LIQ' ? 'selected' : ''}>LIQ (Liquidado)</option>
              <option value="AC" ${statusFilter === 'AC' ? 'selected' : ''}>A/c (Apartado)</option>
            </select>
          </div>
          <div class="text-xs font-semibold text-stone-700">
            Mostrando ${filtered.length} · Total: <span class="font-mono">${fmtMXN(subTot)}</span> · Abonado: <span class="font-mono text-emerald-700">${fmtMXN(subAb)}</span>
          </div>
        </div>
        <div class="overflow-x-auto max-h-[520px] overflow-y-auto border border-stone-200 rounded-xl">
          <table class="w-full text-left text-xs border-collapse">
            <thead class="sticky top-0 bg-stone-100 border-b border-stone-300 text-stone-600 text-[11px]">
              <tr>
                <th class="py-2 px-2">Sem</th>
                <th class="py-2 px-2">Fecha</th>
                <th class="py-2 px-2">Nota</th>
                <th class="py-2 px-2">Descripción</th>
                <th class="py-2 px-2 text-right">Total</th>
                <th class="py-2 px-2 text-center">Est.</th>
                <th class="py-2 px-2 text-right">Abono/Liq</th>
                <th class="py-2 px-2">Observaciones</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-stone-200 bg-white">
              ${filtered.map((n) => `
                <tr class="hover:bg-stone-50">
                  <td class="py-1.5 px-2 font-mono text-stone-500">S${n.semana}</td>
                  <td class="py-1.5 px-2 whitespace-nowrap text-stone-600">${esc(n.fecha)}</td>
                  <td class="py-1.5 px-2 font-mono font-bold text-stone-900 whitespace-nowrap">${esc(n.nota)}${n.in_erp_db ? ' <span title="También existe en BD ERP" class="text-emerald-600">●</span>' : ''}</td>
                  <td class="py-1.5 px-2 text-stone-800 max-w-xs">${esc(n.descripcion)}</td>
                  <td class="py-1.5 px-2 text-right font-mono font-semibold whitespace-nowrap">${fmtMXN(n.total_nota)}</td>
                  <td class="py-1.5 px-2 text-center whitespace-nowrap">
                    <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${/liq/i.test(n.estatus) ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">${esc(n.estatus)}</span>
                  </td>
                  <td class="py-1.5 px-2 text-right font-mono whitespace-nowrap ${n.abono_liq > n.total_nota && n.total_nota > 0 ? 'text-rose-700 font-bold' : 'text-emerald-700'}">${fmtMXN(n.abono_liq)}</td>
                  <td class="py-1.5 px-2 text-stone-500 text-[11px]">${esc(n.observaciones)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;

      document.getElementById('audit-notas-search')?.addEventListener('input', (e) => {
        searchTerm = (e.target.value || '').toLowerCase().trim();
        renderSubTabContent();
      });
      document.getElementById('audit-week-filter')?.addEventListener('change', (e) => {
        weekFilter = e.target.value;
        renderSubTabContent();
      });
      document.getElementById('audit-notas-st')?.addEventListener('change', (e) => {
        statusFilter = e.target.value;
        renderSubTabContent();
      });
      return;
    }

    if (activeSubTab === 'retiros') {
      const weeks = [...new Set((auditData.retiros_y_gastos || []).map((r) => r.semana))].sort((a, b) => a - b);
      const filtered = (auditData.retiros_y_gastos || []).filter((r) => {
        if (weekFilter !== 'ALL' && String(r.semana) !== String(weekFilter)) return false;
        if (searchTerm) {
          const hay = `${r.fecha} ${r.tipo} ${r.concepto} ${r.observacion}`.toLowerCase();
          if (!hay.includes(searchTerm)) return false;
        }
        return true;
      });
      const tot = filtered.reduce((s, r) => s + Number(r.monto || 0), 0);

      body.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div class="flex flex-wrap items-center gap-2">
            <input id="audit-ret-search" type="search" value="${esc(searchTerm)}" placeholder="Buscar gasto, retiro o persona..." class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs w-56 bg-white text-stone-900" />
            <select id="audit-ret-week" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs bg-white text-stone-900">
              <option value="ALL">Todas las semanas</option>
              ${weeks.map((w) => `<option value="${w}" ${String(weekFilter) === String(w) ? 'selected' : ''}>Semana ${w}</option>`).join('')}
            </select>
          </div>
          <div class="text-xs font-bold text-rose-700">Mostrando ${filtered.length} · Total Salidas: <span class="font-mono">${fmtMXN(tot)} MXN</span></div>
        </div>
        <div class="overflow-x-auto max-h-[520px] overflow-y-auto border border-stone-200 rounded-xl">
          <table class="w-full text-left text-xs border-collapse">
            <thead class="sticky top-0 bg-stone-100 border-b border-stone-300 text-stone-600 text-[11px]">
              <tr>
                <th class="py-2 px-2">Sem</th>
                <th class="py-2 px-2">Fecha</th>
                <th class="py-2 px-2">Tipo</th>
                <th class="py-2 px-2">Quién / Concepto</th>
                <th class="py-2 px-2 text-right">Monto</th>
                <th class="py-2 px-2">Observación</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-stone-200 bg-white">
              ${filtered.map((r) => `
                <tr class="hover:bg-stone-50">
                  <td class="py-1.5 px-2 font-mono text-stone-500">S${r.semana}</td>
                  <td class="py-1.5 px-2 whitespace-nowrap text-stone-600">${esc(r.fecha)}</td>
                  <td class="py-1.5 px-2 whitespace-nowrap font-semibold text-stone-800">${esc(r.tipo)}</td>
                  <td class="py-1.5 px-2 text-stone-900">${esc(r.concepto)}</td>
                  <td class="py-1.5 px-2 text-right font-mono font-bold text-rose-700 whitespace-nowrap">${fmtMXN(r.monto)}</td>
                  <td class="py-1.5 px-2 text-stone-500 text-[11px]">${esc(r.observacion)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;

      document.getElementById('audit-ret-search')?.addEventListener('input', (e) => {
        searchTerm = (e.target.value || '').toLowerCase().trim();
        renderSubTabContent();
      });
      document.getElementById('audit-ret-week')?.addEventListener('change', (e) => {
        weekFilter = e.target.value;
        renderSubTabContent();
      });
    }
  }

  function renderAuditUI() {
    const root = document.getElementById('audit-dashboard-root');
    if (!root || !auditData) return;
    const m = auditData.meta || {};
    const k = auditData.kpis || {};

    root.innerHTML = `
      <div class="space-y-5">
        <div class="card p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p class="text-[11px] font-bold uppercase tracking-wider text-amber-700">Auditoría Financiera &amp; Cruce de Correos</p>
            <h2 class="text-xl font-extrabold text-stone-900 mt-0.5">${esc(m.branch || 'Sucursal Apizaco')} · ${esc(m.period || 'Semanas 45–51')}</h2>
            <p class="text-xs text-stone-500 mt-1">Archivo activo: <span class="font-mono font-semibold text-stone-700">${esc(m.source_file)}</span> · Cruce: ${esc(m.email_crossref_source)}</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <label class="px-3.5 py-2 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-bold cursor-pointer inline-flex items-center gap-1.5">
              📤 Subir nuevo Excel (.xlsx)
              <input id="audit-xlsx-upload" type="file" accept=".xlsx" class="hidden" />
            </label>
            <button type="button" id="btn-audit-refresh" class="btn-secondary px-3 py-2 rounded-xl text-xs font-semibold cursor-pointer">🔄 Actualizar</button>
          </div>
        </div>

        <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Total Notas (${k.notasCount || 0})</p>
            <p class="text-lg font-extrabold text-stone-900 font-mono mt-1">${fmtMXN(k.totalNotas)}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Abonado / Liq.</p>
            <p class="text-lg font-extrabold text-emerald-700 font-mono mt-1">${fmtMXN(k.totalAbonado)}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Retiros y Gastos (${k.retirosCount || 0})</p>
            <p class="text-lg font-extrabold text-rose-700 font-mono mt-1">${fmtMXN(k.totalRetirosGastos)}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Flujo Neto Est.</p>
            <p class="text-lg font-extrabold text-sky-800 font-mono mt-1">${fmtMXN(k.flujoNetoEstimado)}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Cruce Pendientes</p>
            <p class="text-lg font-extrabold ${k.openCrossRefAlerts > 0 ? 'text-rose-700' : 'text-emerald-700'} font-mono mt-1">${k.openCrossRefAlerts || 0}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Cruce Resueltos</p>
            <p class="text-lg font-extrabold text-emerald-700 font-mono mt-1">${k.resolvedCrossRefAlerts || 0}</p>
          </div>
        </div>

        <div class="card p-4 sm:p-5">
          <div class="flex items-center gap-1.5 overflow-x-auto pb-3 mb-4 border-b border-stone-200 text-xs">
            <button type="button" data-audit-tab="movements" class="px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer ${activeSubTab === 'movements' ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'}">📦 Registro de Movimientos (${(auditData.movement_log || []).length})</button>
            <button type="button" data-audit-tab="crossref" class="px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer ${activeSubTab === 'crossref' ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'}">🚨 Cruce Sucursal (${(auditData.cross_reference || []).length})</button>
            <button type="button" data-audit-tab="weekly" class="px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer ${activeSubTab === 'weekly' ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'}">📊 Resumen Semanal</button>
            <button type="button" data-audit-tab="notas" class="px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer ${activeSubTab === 'notas' ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'}">🧾 Todas las Notas (${k.notasCount || 0})</button>
            <button type="button" data-audit-tab="retiros" class="px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer ${activeSubTab === 'retiros' ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'}">💸 Retiros y Gastos (${k.retirosCount || 0})</button>
          </div>
          <div id="audit-subtab-body"></div>
        </div>
      </div>
    `;

    root.querySelectorAll('[data-audit-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeSubTab = btn.getAttribute('data-audit-tab');
        statusFilter = 'ALL';
        searchTerm = '';
        renderAuditUI();
      });
    });

    document.getElementById('btn-audit-refresh')?.addEventListener('click', loadAuditData);
    document.getElementById('audit-xlsx-upload')?.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      toast(`Procesando ${file.name}...`);
      try {
        const res = await apiAudit('/api/audit/upload-xlsx', { method: 'POST', body: fd });
        toast(`✅ Excel actualizado: ${res.notasCount} notas y ${res.retirosCount} retiros/gastos cargados.`);
        await loadAuditData();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    renderSubTabContent();
  }

  window.renderAuditModule = function () {
    loadAuditData();
  };

  // =========================================================
  // ADMIN EMAIL INBOX MODULE (📬 Correo / Multi-Gmail + Filtros)
  // =========================================================
  let inboxData = null;
  let inboxAccountFilter = 'ALL';
  let inboxFilter = 'ALL';
  let inboxSearch = '';
  let showAccountsPanel = false;

  function updateNavInboxBadge(unread) {
    const badge = document.getElementById('inbox-unread-badge');
    if (!badge) return;
    const count = Number(unread || 0);
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.toggle('hidden', count <= 0);
  }

  function buildAppsScriptForAccount(acc) {
    const origin = window.location.origin || 'https://muebles-artesanias-erp.onrender.com';
    const senders = String(acc.allowed_senders || '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    const keywords = String(acc.subject_keywords || '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    const exts = String(acc.allowed_extensions || 'jpg, jpeg, png, xlsx, pdf').split(/[,;\n]+/).map((s) => s.trim().replace(/^\./, '').toLowerCase()).filter(Boolean);

    const queryParts = ['newer_than:14d', '-label:ADG_SYNCED'];
    if (senders.length === 1) queryParts.push(`from:${senders[0]}`);
    else if (senders.length > 1) queryParts.push(`(${senders.map((s) => `from:${s}`).join(' OR ')})`);
    if (keywords.length > 0) queryParts.push(`(${keywords.map((k) => `"${k.replace(/"/g, '')}"`).join(' OR ')})`);
    if (acc.only_with_attachments) queryParts.push('has:attachment');

    const searchQuery = queryParts.join(' ');
    return `/**
 * A.D.G. Muebles — Sincronización Automática Gmail -> ERP (Sin reenviar correos)
 * Cuenta configurada: ${acc.email} (${acc.label})
 * Instrucciones:
 * 1. Abre https://script.google.com iniciado con ${acc.email}
 * 2. Pega este código y reemplaza PON_AQUI_TU_ADG_SYNC_SECRET con tu clave ADG_SYNC_SECRET de Render -> Environment.
 * 3. Ejecuta testWebhookPing() primero para verificar la conexión (revisa Registro de ejecución).
 * 4. En Activadores (reloj) crea un activador por tiempo cada 5 minutos para syncIncomingAdgEmails.
 */
const WEBHOOK_URL = '${origin}/api/audit/ingest-webhook';
const SYNC_SECRET = 'PON_AQUI_TU_ADG_SYNC_SECRET';
const ACCOUNT_EMAIL = '${acc.email}';
const ACCOUNT_LABEL = '${String(acc.label || '').replace(/'/g, '')}';
const ALLOWED_EXTENSIONS = ${JSON.stringify(exts)};
const SEARCH_QUERY = '${searchQuery.replace(/'/g, "\\'")}';

function testWebhookPing() {
  if (!SYNC_SECRET || SYNC_SECRET === 'PON_AQUI_TU_ADG_SYNC_SECRET') {
    throw new Error('Reemplaza PON_AQUI_TU_ADG_SYNC_SECRET con tu ADG_SYNC_SECRET real de Render.');
  }
  const resp = UrlFetchApp.fetch(WEBHOOK_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-adg-sync-secret': SYNC_SECRET },
    payload: JSON.stringify({ test_ping: true, account_email: ACCOUNT_EMAIL }),
    muteHttpExceptions: true
  });
  Logger.log('TEST HTTP ' + resp.getResponseCode() + ': ' + resp.getContentText());
}

function syncIncomingAdgEmails() {
  if (!SYNC_SECRET || SYNC_SECRET === 'PON_AQUI_TU_ADG_SYNC_SECRET') {
    throw new Error('Reemplaza PON_AQUI_TU_ADG_SYNC_SECRET con tu ADG_SYNC_SECRET real de Render.');
  }
  const label = GmailApp.getUserLabelByName('ADG_SYNCED') || GmailApp.createLabel('ADG_SYNCED');
  const threads = GmailApp.search(SEARCH_QUERY, 0, 25);
  Logger.log('Hilos encontrados para ' + ACCOUNT_EMAIL + ' (' + SEARCH_QUERY + '): ' + threads.length);
  threads.forEach(function (thread) {
    const msgs = thread.getMessages();
    let syncedAny = false;
    msgs.forEach(function (msg) {
      const subject = msg.getSubject() || '';
      const fromRaw = msg.getFrom() || '';
      const emailMatch = fromRaw.match(/<([^>]+)>/);
      const senderEmail = emailMatch ? emailMatch[1].trim() : fromRaw.trim();
      const senderName = fromRaw.replace(/<[^>]+>/, '').replace(/"/g, '').trim() || senderEmail;
      const receivedAt = Utilities.formatDate(msg.getDate(), 'America/Mexico_City', 'dd-MM-yyyy HH:mm') + ' MX';
      const attachments = msg.getAttachments({ includeInlineImages: false }) || [];
      const matchingAtts = attachments.filter(function (att) {
        const ext = (att.getName().split('.').pop() || '').toLowerCase();
        return !ALLOWED_EXTENSIONS.length || ALLOWED_EXTENSIONS.indexOf(ext) !== -1;
      });
      const imageAtt = matchingAtts.find(function (att) { return /^image\\//i.test(att.getContentType() || ''); });
      const payload = {
        account_email: ACCOUNT_EMAIL,
        account_label: ACCOUNT_LABEL,
        sender_name: senderName,
        sender_email: senderEmail,
        email_subject: subject,
        email_received_at: receivedAt,
        reason: (msg.getPlainBody() || '').slice(0, 450),
        attachment_names: matchingAtts.map(function (a) { return a.getName(); }),
        image_base64: imageAtt ? Utilities.base64Encode(imageAtt.getBytes()) : '',
        mime_type: imageAtt ? imageAtt.getContentType() : 'image/jpeg'
      };
      const resp = UrlFetchApp.fetch(WEBHOOK_URL, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-adg-sync-secret': SYNC_SECRET },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      const code = resp.getResponseCode();
      const bodyTxt = resp.getContentText() || '';
      Logger.log('[' + subject + '] HTTP ' + code + ': ' + bodyTxt.slice(0, 200));
      let parsed = null;
      try { parsed = JSON.parse(bodyTxt); } catch (e) {}
      if (code >= 200 && code < 300 && parsed && parsed.ok && !parsed.skipped) {
        syncedAny = true;
      }
    });
    if (syncedAny) {
      thread.addLabel(label);
    }
  });
}`;
  }

  async function loadAdminInbox() {
    const root = document.getElementById('admin-inbox-root');
    if (!root) return;
    root.innerHTML = '<div class="card p-6 text-center text-sm text-stone-500">Cargando bandeja multi-cuenta de Administrador...</div>';
    try {
      inboxData = await apiAudit('/api/admin/inbox');
      updateNavInboxBadge(inboxData.unreadCount);
      renderAdminInboxUI();
    } catch (err) {
      root.innerHTML = `<div class="card p-6 text-center text-sm text-rose-600 font-semibold">Error cargando Correo Admin: ${esc(err.message)}</div>`;
    }
  }

  function renderAdminInboxList() {
    const listEl = document.getElementById('admin-inbox-list');
    if (!listEl || !inboxData) return;
    const msgs = inboxData.messages || [];
    const q = inboxSearch.trim().toLowerCase();
    const filtered = msgs.filter((m) => {
      const mAcc = String(m.account_email || 'mueblesadgoficial@gmail.com').toLowerCase();
      if (inboxAccountFilter !== 'ALL' && mAcc !== inboxAccountFilter.toLowerCase()) return false;
      if (inboxFilter === 'UNREAD' && m.is_read) return false;
      if (inboxFilter === 'APARTADO' && m.status_tag !== 'APARTADO') return false;
      if (inboxFilter === 'LIQUIDADO' && m.status_tag !== 'LIQUIDADO') return false;
      if (inboxFilter === 'PHOTO' && !m.photo_url) return false;
      if (q) {
        const hay = `${m.subject} ${m.sender_name} ${m.sender_email} ${m.account_email || ''} ${m.account_label || ''} ${m.body_preview} ${m.nota} ${m.status_tag}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = '<div class="card p-8 text-center text-xs text-stone-500">No hay correos en esta cuenta o filtro todavía.</div>';
      return;
    }

    listEl.innerHTML = filtered.map((m) => {
      const isUnread = !m.is_read;
      const tag = String(m.status_tag || 'GENERAL').toUpperCase();
      const tagBadge = tag === 'APARTADO'
        ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">APARTADO</span>'
        : tag === 'LIQUIDADO'
          ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">LIQUIDADO</span>'
          : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 border border-blue-300">CORREO</span>';
      const unreadDot = isUnread
        ? '<span class="inline-block w-2 h-2 rounded-full bg-amber-400 shrink-0" title="No leído"></span>'
        : '';
      let attList = [];
      try { attList = JSON.parse(m.attachments_json || '[]'); } catch (_) {}

      return `
        <div class="rounded-2xl border ${isUnread ? 'border-amber-400/60 bg-amber-50/40' : 'border-stone-200 bg-white'} p-4 shadow-sm flex flex-col sm:flex-row gap-4 items-start justify-between transition">
          <div class="flex gap-3.5 items-start min-w-0 flex-1">
            ${m.photo_url ? `
              <button type="button" class="inbox-photo-btn shrink-0 w-20 h-20 rounded-xl overflow-hidden border border-stone-200 bg-stone-100 hover:ring-2 hover:ring-amber-500 transition cursor-pointer" data-photo="${esc(m.photo_url)}" data-caption="${esc(`${m.subject} · Nota ${m.nota || 'S/N'} · ${m.received_at || ''}`)}">
                <img src="${esc(m.photo_url)}" alt="Adjunto correo" class="w-full h-full object-cover" loading="lazy" />
              </button>
            ` : `
              <div class="shrink-0 w-12 h-12 rounded-xl bg-stone-100 border border-stone-200 flex items-center justify-center text-lg">✉️</div>
            `}
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                ${unreadDot}
                ${tagBadge}
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-stone-100 border border-stone-300">${esc(m.account_label || m.account_email || 'Oficial ADG')}</span>
                ${m.nota && m.nota !== 'S/N' ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-stone-900 text-white">Nota ${esc(m.nota)}</span>` : ''}
                <span class="text-[11px] font-mono text-stone-500">${esc(m.received_at || '')}</span>
              </div>
              <h4 class="text-sm ${isUnread ? 'font-extrabold' : 'font-semibold'} leading-snug break-words">${esc(m.subject)}</h4>
              <p class="text-xs text-stone-600">
                <strong>${esc(m.sender_name || 'Sucursal')}</strong>
                <span class="text-stone-400">&lt;${esc(m.sender_email || '')}&gt;</span>
              </p>
              <p class="text-xs text-stone-700 leading-relaxed break-words">${esc(m.body_preview || '')}</p>
              ${attList.length ? `<p class="text-[11px] text-amber-700 font-mono">📎 Adjuntos: ${esc(attList.join(', '))}</p>` : ''}
              <div class="flex flex-wrap items-center gap-2 pt-1">
                ${m.photo_url ? `<button type="button" class="inbox-photo-btn text-[11px] font-bold text-amber-700 hover:underline cursor-pointer" data-photo="${esc(m.photo_url)}" data-caption="${esc(`${m.subject} · Nota ${m.nota || 'S/N'}`)}">🔍 Ver foto adjunta</button>` : ''}
                ${m.drive_url ? `<a href="${esc(m.drive_url)}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-bold text-blue-700 hover:underline">☁️ Abrir en Drive ↗</a>` : ''}
              </div>
            </div>
          </div>
          <div class="flex sm:flex-col items-end gap-2 shrink-0">
            <button type="button" class="inbox-read-toggle px-3 py-1.5 rounded-xl text-[11px] font-bold border transition cursor-pointer ${isUnread ? 'btn-neon' : 'btn-secondary'}" data-id="${esc(m.id)}" data-next="${isUnread ? '1' : '0'}">
              ${isUnread ? '✓ Marcar leído' : '↩ Marcar no leído'}
            </button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.inbox-photo-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        openPhotoLightbox(btn.getAttribute('data-photo'), btn.getAttribute('data-caption'));
      });
    });

    listEl.querySelectorAll('.inbox-read-toggle').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        const nextRead = btn.getAttribute('data-next') === '1';
        btn.disabled = true;
        try {
          await apiAudit(`/api/admin/inbox/${encodeURIComponent(id)}/read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_read: nextRead })
          });
          const target = (inboxData.messages || []).find((x) => x.id === id);
          if (target) target.is_read = nextRead ? 1 : 0;
          inboxData.unreadCount = (inboxData.messages || []).filter((x) => !x.is_read).length;
          updateNavInboxBadge(inboxData.unreadCount);
          renderAdminInboxUI();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      });
    });
  }

  function renderAdminInboxUI() {
    const root = document.getElementById('admin-inbox-root');
    if (!root || !inboxData) return;
    const msgs = inboxData.messages || [];
    const accounts = inboxData.accounts || [];
    const unread = inboxData.unreadCount || 0;
    const total = inboxData.totalCount || 0;
    const syncOk = !!inboxData.syncSecretConfigured;

    const accountTabsHtml = [
      `<button type="button" data-acc-tab="ALL" class="px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${inboxAccountFilter === 'ALL' ? 'btn-neon' : 'btn-secondary'}">📬 Todas las cuentas (${total})</button>`,
      ...accounts.map((acc) => {
        const countAcc = msgs.filter((m) => String(m.account_email || 'mueblesadgoficial@gmail.com').toLowerCase() === acc.email.toLowerCase()).length;
        const unreadAcc = msgs.filter((m) => !m.is_read && String(m.account_email || 'mueblesadgoficial@gmail.com').toLowerCase() === acc.email.toLowerCase()).length;
        const active = inboxAccountFilter.toLowerCase() === acc.email.toLowerCase();
        return `<button type="button" data-acc-tab="${esc(acc.email)}" class="px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${active ? 'btn-neon' : 'btn-secondary'}">${acc.enabled ? '🟢' : '⏸️'} ${esc(acc.label)} <span class="opacity-75 font-normal">(${countAcc}${unreadAcc ? ` · ${unreadAcc} nuevos` : ''})</span></button>`;
      })
    ].join('');

    const accountsConfigHtml = accounts.map((acc) => `
      <div class="rounded-xl border border-stone-200 p-3.5 space-y-2.5 bg-stone-50" data-acc-card="${esc(acc.id)}">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p class="text-xs font-extrabold">${esc(acc.label)} · <span class="font-mono text-amber-700">${esc(acc.email)}</span></p>
            <p class="text-[11px] text-stone-500">Solo sincroniza correos que cumplan estos filtros (servidor + Apps Script).</p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <label class="inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer px-2 py-1 rounded-lg bg-stone-100">
              <input type="checkbox" class="acc-enabled w-3.5 h-3.5" ${acc.enabled ? 'checked' : ''} />
              <span>Activa</span>
            </label>
            <button type="button" class="btn-copy-acc-script btn-secondary px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer" data-acc-id="${esc(acc.id)}">📋 Copiar Apps Script</button>
            <button type="button" class="btn-save-acc btn-neon px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer" data-acc-id="${esc(acc.id)}" data-acc-email="${esc(acc.email)}" data-acc-label="${esc(acc.label)}">💾 Guardar Filtros</button>
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <div>
            <label class="block text-[10px] font-semibold text-stone-500 mb-1">Remitentes permitidos (opcional)</label>
            <input type="text" class="acc-senders w-full px-2.5 py-1.5 text-xs" value="${esc(acc.allowed_senders || '')}" placeholder="Ej. adgsucursal.apizaco@gmail.com" />
          </div>
          <div>
            <label class="block text-[10px] font-semibold text-stone-500 mb-1">Palabras clave en asunto / cuerpo</label>
            <input type="text" class="acc-keywords w-full px-2.5 py-1.5 text-xs" value="${esc(acc.subject_keywords || '')}" placeholder="APARTADO, VENTA, NOTA, PEDIDO" />
          </div>
          <div>
            <label class="block text-[10px] font-semibold text-stone-500 mb-1">Archivos permitidos (extensiones)</label>
            <input type="text" class="acc-exts w-full px-2.5 py-1.5 text-xs" value="${esc(acc.allowed_extensions || '')}" placeholder="jpg, jpeg, png, xlsx, pdf" />
          </div>
        </div>
        <label class="inline-flex items-center gap-2 text-[11px] cursor-pointer">
          <input type="checkbox" class="acc-only-att w-3.5 h-3.5" ${acc.only_with_attachments ? 'checked' : ''} />
          <span>Sincronizar únicamente correos que traigan archivo adjunto (foto, Excel o PDF)</span>
        </label>
      </div>
    `).join('');

    root.innerHTML = `
      <div class="space-y-5">
        <div class="card p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p class="text-[11px] font-bold uppercase tracking-wider text-amber-700">Solo Administrador · Multi-Gmail + Filtros</p>
            <h2 class="text-xl font-extrabold mt-0.5">📬 Correo Multi-Cuenta ADG (Inbox &amp; Filtros)</h2>
            <p class="text-xs text-stone-500 mt-1">
              Cambia entre tus cuentas Gmail conectadas, ajusta qué correos o archivos sincronizar y copia el Google Apps Script de cada cuenta en 1 clic.
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="px-3 py-1.5 rounded-xl text-xs font-bold border ${syncOk ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-amber-50 text-amber-800 border-amber-300'}">
              ${syncOk ? '🟢 Webhook Gmail Activo' : '⚠️ Falta configurar ADG_SYNC_SECRET en Render'}
            </span>
            <button type="button" id="btn-toggle-gmail-accounts" class="btn-secondary px-3 py-2 rounded-xl text-xs font-bold cursor-pointer">⚙️ Cuentas y Filtros (${accounts.length})</button>
            <button type="button" id="btn-inbox-refresh" class="btn-secondary px-3 py-2 rounded-xl text-xs font-semibold cursor-pointer">🔄 Actualizar</button>
          </div>
        </div>

        <!-- Account Switcher Bar -->
        <div class="flex flex-wrap items-center gap-2">
          ${accountTabsHtml}
        </div>

        <!-- Live Webhook Diagnostics (latest hits since last restart) -->
        <div class="card p-3.5 text-xs space-y-1.5 border border-stone-200 bg-stone-50/70">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="font-bold text-stone-800">📡 Últimos intentos del webhook Gmail</span>
            <span class="text-[11px] text-stone-500">Se muestra en vivo cada vez que Google Apps Script envía o prueba conexión</span>
          </div>
          ${(inboxData.recentWebhookPings && inboxData.recentWebhookPings.length > 0)
            ? `<div class="space-y-1 max-h-36 overflow-y-auto">${inboxData.recentWebhookPings.slice(0, 6).map((p) => {
                const badgeCls = p.outcome === 'ingested' || p.outcome === 'test_ok'
                  ? 'bg-emerald-100 text-emerald-800'
                  : (p.outcome === 'unauthorized' || p.outcome === 'error'
                    ? 'bg-rose-100 text-rose-800'
                    : 'bg-amber-100 text-amber-800');
                return `<div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1 rounded-lg bg-white border border-stone-200">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-1.5 py-0.5 rounded font-bold text-[10px] ${badgeCls}">${esc(p.outcome)} (${p.status})</span>
                    <span class="font-semibold text-stone-800">${esc(p.account_email || '')}</span>
                    <span class="text-stone-500">${esc(p.subject || '')}</span>
                  </div>
                  <span class="text-[10px] text-stone-500">${esc(p.reason || '')}</span>
                </div>`;
              }).join('')}</div>`
            : `<p class="text-[11px] text-stone-500">Aún no se recibe ningún intento desde el último reinicio. En <strong>script.google.com</strong> (iniciado con <code>adgsucursal.apizaco@gmail.com</code>), pega el script actualizado de <strong>⚙️ Cuentas y Filtros</strong>, pon tu <code>ADG_SYNC_SECRET</code> real y ejecuta <code>testWebhookPing()</code> para verlo aparecer aquí al instante.</p>`}
        </div>

        <!-- Collapsible Multi-Gmail Account & Filter Manager -->
        <div id="gmail-accounts-panel" class="${showAccountsPanel ? '' : 'hidden'} card p-4 sm:p-5 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-2.5">
            <div>
              <h3 class="text-sm font-extrabold">⚙️ Cuentas Gmail y Reglas de Filtrado</h3>
              <p class="text-[11px] text-stone-500">Cada cuenta solo sincroniza los correos y archivos que coincidan con sus filtros.</p>
            </div>
          </div>
          <div class="space-y-3">${accountsConfigHtml}</div>
          <form id="add-gmail-account-form" class="pt-3 border-t border-stone-200 space-y-2.5">
            <p class="text-xs font-bold text-amber-700">+ Agregar Otra Cuenta Gmail (ej. 3ra cuenta)</p>
            <div class="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <input id="new-gmail-email" type="email" required placeholder="tercera.cuenta@gmail.com" class="px-3 py-1.5 text-xs" />
              <input id="new-gmail-label" type="text" required placeholder="Etiqueta (ej. Matriz / Personal)" class="px-3 py-1.5 text-xs" />
              <input id="new-gmail-keywords" type="text" value="APARTADO, VENTA, NOTA, PEDIDO" placeholder="Palabras clave" class="px-3 py-1.5 text-xs" />
              <input id="new-gmail-exts" type="text" value="jpg, jpeg, png, xlsx, pdf" placeholder="Extensiones" class="px-3 py-1.5 text-xs" />
            </div>
            <button type="submit" class="btn-neon px-4 py-1.5 text-xs font-bold cursor-pointer">+ Guardar Cuenta Gmail</button>
          </form>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Total Correos</p>
            <p class="text-lg font-extrabold font-mono mt-1">${total}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">No Leídos</p>
            <p class="text-lg font-extrabold ${unread > 0 ? 'text-amber-700' : 'text-emerald-700'} font-mono mt-1">${unread}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Cuentas Activas</p>
            <p class="text-lg font-extrabold text-amber-700 font-mono mt-1">${accounts.filter((a) => a.enabled).length} / ${accounts.length}</p>
          </div>
          <div class="card p-3.5">
            <p class="text-[11px] text-stone-500 font-semibold">Liquidaciones</p>
            <p class="text-lg font-extrabold text-emerald-700 font-mono mt-1">${msgs.filter((m) => m.status_tag === 'LIQUIDADO').length}</p>
          </div>
        </div>

        <div class="card p-4 sm:p-5 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-stone-200">
            <div class="flex flex-wrap items-center gap-2">
              <input id="admin-inbox-search" type="search" value="${esc(inboxSearch)}" placeholder="Buscar asunto, nota, remitente o cuenta..." class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs w-64" />
              <select id="admin-inbox-filter" class="px-3 py-1.5 rounded-xl border border-stone-300 text-xs font-semibold">
                <option value="ALL" ${inboxFilter === 'ALL' ? 'selected' : ''}>Todos (${total})</option>
                <option value="UNREAD" ${inboxFilter === 'UNREAD' ? 'selected' : ''}>No leídos (${unread})</option>
                <option value="APARTADO" ${inboxFilter === 'APARTADO' ? 'selected' : ''}>Solo APARTADO</option>
                <option value="LIQUIDADO" ${inboxFilter === 'LIQUIDADO' ? 'selected' : ''}>Solo LIQUIDADO</option>
                <option value="PHOTO" ${inboxFilter === 'PHOTO' ? 'selected' : ''}>Con foto adjunta</option>
              </select>
            </div>
            <span class="text-[11px] text-stone-500 font-mono">Endpoint: ${esc(inboxData.webhookUrl || '/api/audit/ingest-webhook')}</span>
          </div>
          <div id="admin-inbox-list" class="space-y-3"></div>
        </div>
      </div>
    `;

    document.getElementById('btn-inbox-refresh')?.addEventListener('click', loadAdminInbox);
    document.getElementById('btn-toggle-gmail-accounts')?.addEventListener('click', () => {
      showAccountsPanel = !showAccountsPanel;
      document.getElementById('gmail-accounts-panel')?.classList.toggle('hidden', !showAccountsPanel);
    });
    root.querySelectorAll('[data-acc-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        inboxAccountFilter = btn.getAttribute('data-acc-tab') || 'ALL';
        renderAdminInboxUI();
      });
    });

    root.querySelectorAll('.btn-save-acc').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('[data-acc-card]');
        const id = btn.getAttribute('data-acc-id');
        const email = btn.getAttribute('data-acc-email');
        const label = btn.getAttribute('data-acc-label');
        btn.disabled = true;
        try {
          await apiAudit('/api/admin/inbox/accounts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id,
              email,
              label,
              enabled: !!card?.querySelector('.acc-enabled')?.checked,
              allowed_senders: card?.querySelector('.acc-senders')?.value || '',
              subject_keywords: card?.querySelector('.acc-keywords')?.value || '',
              allowed_extensions: card?.querySelector('.acc-exts')?.value || '',
              only_with_attachments: !!card?.querySelector('.acc-only-att')?.checked
            })
          });
          toast(`✅ Filtros guardados para ${email}.`);
          await loadAdminInbox();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      });
    });

    root.querySelectorAll('.btn-copy-acc-script').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-acc-id');
        const acc = accounts.find((a) => a.id === id);
        if (!acc) return;
        const card = btn.closest('[data-acc-card]');
        const liveAcc = {
          ...acc,
          allowed_senders: card?.querySelector('.acc-senders')?.value ?? acc.allowed_senders,
          subject_keywords: card?.querySelector('.acc-keywords')?.value ?? acc.subject_keywords,
          allowed_extensions: card?.querySelector('.acc-exts')?.value ?? acc.allowed_extensions,
          only_with_attachments: card ? !!card.querySelector('.acc-only-att')?.checked : !!acc.only_with_attachments
        };
        const code = buildAppsScriptForAccount(liveAcc);
        try {
          await navigator.clipboard.writeText(code);
          toast(`📋 Apps Script copiado para ${liveAcc.email}. Pégalo en script.google.com.`);
        } catch (_) {
          window.prompt(`Copia el Apps Script para ${liveAcc.email}:`, code);
        }
      });
    });

    document.getElementById('add-gmail-account-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('new-gmail-email')?.value?.trim();
      const label = document.getElementById('new-gmail-label')?.value?.trim();
      const keywords = document.getElementById('new-gmail-keywords')?.value?.trim();
      const exts = document.getElementById('new-gmail-exts')?.value?.trim();
      if (!email) return;
      try {
        await apiAudit('/api/admin/inbox/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            label: label || email.split('@')[0],
            enabled: true,
            subject_keywords: keywords || '',
            allowed_extensions: exts || 'jpg, jpeg, png, xlsx, pdf',
            only_with_attachments: false
          })
        });
        toast(`✅ Cuenta ${email} agregada. Ya puedes copiar su Apps Script.`);
        showAccountsPanel = true;
        await loadAdminInbox();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('admin-inbox-search')?.addEventListener('input', (e) => {
      inboxSearch = e.target.value || '';
      renderAdminInboxList();
    });
    document.getElementById('admin-inbox-filter')?.addEventListener('change', (e) => {
      inboxFilter = e.target.value || 'ALL';
      renderAdminInboxList();
    });

    renderAdminInboxList();
  }

  window.renderAdminInboxModule = function () {
    loadAdminInbox();
  };
})();


