/* ==========================================================================
   A.D.G. MUEBLES & ARTESANÍAS — PERFILES ESPECIALIZADOS & COPILOTOS IA
   1. Lic. Administradora (Administración Ejecutiva, Excel Entregas, Taller MSF Tlaloc, agente_admin)
   2. Vendedora Matriz (Candado Precio Oficial, Notas IA, Anti-Olvidos Correos, Stock/Mañana, agente_matriz)
   3. Conductor David Altamirano (Confirmación Obligatoria, Manifiesto Bodegas, Carga LIFO 14.5m³, Vidrios Atotonilco, agente_chofer)
   STRICT RBAC: ZERO OWNER PRIVATE NET PROFITS / MARGINS / COST_PRICE
   ========================================================================== */
(function () {
  'use strict';

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getTlaxcalaDateStr(offsetDays = 0) {
    try {
      const dt = new Date(Date.now() + offsetDays * 86400000);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(dt);
    } catch (_) {
      return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
    }
  }

  function bridge() {
    return window.ADG_BRIDGE || null;
  }

  function toast(msg, type = 'success') {
    bridge()?.showToast?.(msg, type);
  }

  async function api(url, opts = {}) {
    if (bridge()?.apiCall) return bridge().apiCall(url, opts);
    const token = sessionStorage.getItem('adg_erp_token') || '';
    const headers = Object.assign({}, opts.headers || {});
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (opts.body && !(opts.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const r = await fetch(url, { ...opts, headers });
    const data = await r.json();
    if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  async function downloadProtectedFile(url, fallbackFilename) {
    const token = sessionStorage.getItem('adg_erp_token') || '';
    const resp = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    if (!resp.ok) {
      let errMsg = `Error descargando archivo (HTTP ${resp.status})`;
      try { const j = await resp.json(); if (j.error) errMsg = j.error; } catch (_) {}
      throw new Error(errMsg);
    }
    const blob = await resp.blob();
    const disp = resp.headers.get('content-disposition') || '';
    const m = disp.match(/filename="?([^"]+)"?/i);
    const filename = m ? m[1] : fallbackFilename;
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 2500);
  }

  let currentUserRef = null;
  let lastOrganizedNote = null;
  let lastPriceCheckResult = null;
  let activeDriverDate = '';

  function reset() {
    currentUserRef = null;
    lastOrganizedNote = null;
    lastPriceCheckResult = null;
    activeDriverDate = '';
    ['view-admin-exec', 'view-matriz-copilot', 'view-driver-copilot'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.innerHTML = '';
        delete el.dataset.initialized;
      }
    });
  }

  // =========================================================================
  // 1. LIC. ADMINISTRADORA — ADMINISTRACIÓN EJECUTIVA + EXCEL + TALLER MSF
  // =========================================================================
  function ensureAdminExecShell() {
    const container = document.getElementById('view-admin-exec');
    if (!container || container.dataset.initialized === '1') return container;
    container.dataset.initialized = '1';

    container.innerHTML = `
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold text-white">📋 Administración Ejecutiva · Lic. Administradora</h2>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40">Taller MSF Tlaloc + Excel</span>
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Generador de Órdenes de Entrega en Excel, reposiciones automáticas a Taller MSF (Muebles San Francisco, Tlaloc) y copiloto administrativo.</p>
        </div>
        <button type="button" id="admx-btn-refresh" class="btn-secondary min-h-[40px] px-3.5 py-1.5 rounded-xl text-xs font-bold">↻ Actualizar Panel</button>
      </div>

      <!-- KPIs Operativos (CERO utilidades privadas del dueño) -->
      <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div class="card p-4 space-y-1">
          <span class="text-xs text-slate-400 font-semibold">Órdenes de Entrega Pendientes</span>
          <div id="admx-kpi-del" class="text-2xl font-bold text-white tabular-nums">0</div>
          <p id="admx-kpi-del-sub" class="text-xs text-cyan-300">Confirmadas vs sin confirmar</p>
        </div>
        <div class="card p-4 space-y-1">
          <span class="text-xs text-slate-400 font-semibold">Reposiciones Pendientes (Taller MSF)</span>
          <div id="admx-kpi-msf" class="text-2xl font-bold text-amber-300 tabular-nums">0</div>
          <p id="admx-kpi-msf-sub" class="text-xs text-slate-400">Tlaloc, Tlaxcala</p>
        </div>
        <div class="card p-4 space-y-1">
          <span class="text-xs text-slate-400 font-semibold">Cuentas por Pagar a Talleres</span>
          <div id="admx-kpi-pay" class="text-2xl font-bold text-rose-300 tabular-nums">$0</div>
          <p id="admx-kpi-pay-sub" class="text-xs text-slate-400">Pendientes de liquidación</p>
        </div>
        <div class="card p-4 space-y-1">
          <span class="text-xs text-slate-400 font-semibold">Ventas Registradas Hoy (Bruto)</span>
          <div id="admx-kpi-sales" class="text-2xl font-bold text-emerald-300 tabular-nums">$0</div>
          <p id="admx-kpi-sales-sub" class="text-xs text-slate-400">Operación diaria Matriz + Sucursal</p>
        </div>
      </div>

      <!-- GENERADOR DE ÓRDENES DE ENTREGA EN EXCEL -->
      <div class="card p-5 space-y-4">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm sm:text-base font-bold text-white">📊 Generador de Órdenes de Entrega en Excel</h3>
            <p class="text-xs text-slate-400">Filtra por fechas, sucursal y estado para descargar el formato oficial listo para impresión y seguimiento.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" id="admx-export-del-xlsx" class="btn-neon min-h-[42px] px-4 py-2 text-xs font-extrabold">📥 Descargar Excel (.xlsx)</button>
            <button type="button" id="admx-export-del-csv" class="btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-bold">📄 Descargar CSV</button>
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
          <div>
            <label class="block text-slate-400 mb-1">Desde</label>
            <input id="admx-f-from" type="date" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
          <div>
            <label class="block text-slate-400 mb-1">Hasta</label>
            <input id="admx-f-to" type="date" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
          <div>
            <label class="block text-slate-400 mb-1">Sucursal</label>
            <select id="admx-f-unit" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white">
              <option value="Todas">Ambas (Matriz + Sucursal)</option>
              <option value="Matriz">Sucursal Matriz</option>
              <option value="Sucursal">Sucursal Centro</option>
            </select>
          </div>
          <div>
            <label class="block text-slate-400 mb-1">Estado</label>
            <select id="admx-f-status" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white">
              <option value="Todos">Todos</option>
              <option value="Pendiente">Pendientes</option>
              <option value="Entregado">Entregados</option>
            </select>
          </div>
        </div>
      </div>

      <!-- LISTA DE REPOSICIONES A TALLER MSF (MUEBLES SAN FRANCISCO, TLALOC) -->
      <div class="card p-5 space-y-4">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm sm:text-base font-bold text-white">🏭 Lista de Reposiciones · Taller MSF (Muebles San Francisco, Tlaloc, Tlaxcala)</h3>
            <p class="text-xs text-slate-400">Cada venta de mueble en Matriz o Sucursal se agrega aquí automáticamente para pedir reposición al taller (a minutos de San Antonio Atotonilco).</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" id="admx-export-msf-xlsx" class="btn-neon min-h-[40px] px-3.5 py-2 text-xs font-extrabold">📥 Excel Taller MSF (.xlsx)</button>
            <button type="button" id="admx-export-msf-csv" class="btn-secondary min-h-[40px] px-3 py-2 rounded-xl text-xs font-bold">📄 CSV MSF</button>
          </div>
        </div>

        <!-- Formulario rápido reposición manual -->
        <form id="admx-msf-form" class="grid grid-cols-1 sm:grid-cols-12 gap-2 text-xs p-3 rounded-xl bg-slate-950/70 border border-white/10">
          <select id="admx-msf-unit" class="sm:col-span-2 min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-white/15 text-white">
            <option value="Matriz">Matriz</option>
            <option value="Sucursal">Sucursal</option>
          </select>
          <input id="admx-msf-sku" type="text" placeholder="SKU (ej. COM-10CAR)" class="sm:col-span-2 min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-white/15 text-white" />
          <input id="admx-msf-desc" type="text" required placeholder="Mueble a pedir a Taller MSF Tlaloc..." class="sm:col-span-4 min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-white/15 text-white" />
          <input id="admx-msf-qty" type="number" min="1" value="1" class="sm:col-span-1 min-h-[40px] px-2 py-1.5 rounded-lg bg-slate-900 border border-white/15 text-white text-center font-bold" />
          <select id="admx-msf-prio" class="sm:col-span-1 min-h-[40px] px-2 py-1.5 rounded-lg bg-slate-900 border border-white/15 text-white">
            <option value="Normal">Normal</option>
            <option value="Alta">Alta</option>
            <option value="Urgente">Urgente</option>
          </select>
          <button type="submit" class="sm:col-span-2 btn-neon min-h-[40px] px-3 py-1.5 text-xs font-extrabold">+ Agregar</button>
        </form>

        <div class="overflow-x-auto border border-white/10 rounded-xl">
          <table class="w-full text-left border-collapse min-w-[740px]">
            <thead>
              <tr class="bg-slate-900/70 border-b border-white/10 text-xs text-slate-400">
                <th class="p-2.5">Fecha / Folio</th>
                <th class="p-2.5">Sucursal</th>
                <th class="p-2.5">Mueble / SKU</th>
                <th class="p-2.5">Cant.</th>
                <th class="p-2.5">Estado Taller MSF</th>
                <th class="p-2.5">Pedido / Correo</th>
              </tr>
            </thead>
            <tbody id="admx-msf-tbody" class="text-xs divide-y divide-white/10"></tbody>
          </table>
        </div>
      </div>

      <!-- COPILOTO IA LIC. ADMINISTRADORA + CUENTAS POR PAGAR -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-7 card p-5 space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <h3 class="text-sm font-bold text-white">🤖 Agente Copiloto Administrativo (<code>agente_admin</code>)</h3>
              <p class="text-xs text-slate-400">Te ayuda con tareas diarias de administración de empresas: Excel de entregas, pendientes MSF, compras y pagos a talleres.</p>
            </div>
            <button type="button" id="admx-agent-quick" class="btn-neon min-h-[38px] px-3 py-1.5 text-xs shrink-0">✨ Resumen del Día</button>
          </div>
          <form id="admx-agent-form" class="flex flex-col sm:flex-row gap-2">
            <input id="admx-agent-input" type="text" placeholder="Ej: Hazme el checklist de hoy para cerrar pedidos de Taller MSF y entregas..." class="flex-1 min-h-[44px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
            <button type="submit" id="admx-agent-submit" class="btn-neon min-h-[44px] px-4 py-2 text-xs font-extrabold">Consultar</button>
          </form>
          <div id="admx-agent-out" class="p-3.5 rounded-xl bg-slate-950/70 border border-white/10 text-xs text-slate-200 whitespace-pre-line">Presiona "✨ Resumen del Día" o escribe cualquier tarea administrativa.</div>
        </div>

        <div class="lg:col-span-5 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">🧾 Cuentas por Pagar a Talleres</h3>
          <form id="admx-pay-form" class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <input id="admx-pay-sup" type="text" required placeholder="Proveedor (ej. Taller MSF)" class="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white" />
            <input id="admx-pay-amt" type="number" min="1" required placeholder="Monto MXN" class="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white" />
            <input id="admx-pay-con" type="text" placeholder="Concepto" class="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white" />
            <div class="flex gap-1.5">
              <input id="admx-pay-due" type="date" class="flex-1 min-h-[38px] px-2 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white" />
              <button type="submit" class="btn-neon min-h-[38px] px-3 py-1 text-xs font-bold">+</button>
            </div>
          </form>
          <div id="admx-payables-list" class="space-y-2 max-h-64 overflow-y-auto pr-1 text-xs"></div>
        </div>
      </div>
    `;

    bindAdminExecEvents();
    return container;
  }

  function bindAdminExecEvents() {
    document.getElementById('admx-btn-refresh')?.addEventListener('click', renderAdminExec);

    const buildDelQs = (format) => {
      const p = new URLSearchParams({ format });
      const from = document.getElementById('admx-f-from')?.value;
      const to = document.getElementById('admx-f-to')?.value;
      const unit = document.getElementById('admx-f-unit')?.value;
      const status = document.getElementById('admx-f-status')?.value;
      if (from) p.set('from', from);
      if (to) p.set('to', to);
      if (unit && unit !== 'Todas') p.set('unit', unit);
      if (status && status !== 'Todos') p.set('status', status);
      return p.toString();
    };

    document.getElementById('admx-export-del-xlsx')?.addEventListener('click', async () => {
      try {
        await downloadProtectedFile(`/api/admin-exec/deliveries/export?${buildDelQs('xlsx')}`, 'Ordenes_Entrega_ADG.xlsx');
        toast('📥 Órdenes de entrega descargadas en Excel (.xlsx).', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('admx-export-del-csv')?.addEventListener('click', async () => {
      try {
        await downloadProtectedFile(`/api/admin-exec/deliveries/export?${buildDelQs('csv')}`, 'Ordenes_Entrega_ADG.csv');
        toast('📄 Órdenes de entrega descargadas en CSV.', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('admx-export-msf-xlsx')?.addEventListener('click', async () => {
      try {
        await downloadProtectedFile('/api/replenishments/export?format=xlsx', 'Reposiciones_Taller_MSF_Tlaloc.xlsx');
        toast('📥 Lista de reposiciones Taller MSF descargada en Excel (.xlsx).', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });
    document.getElementById('admx-export-msf-csv')?.addEventListener('click', async () => {
      try {
        await downloadProtectedFile('/api/replenishments/export?format=csv', 'Reposiciones_Taller_MSF_Tlaloc.csv');
        toast('📄 Lista de reposiciones Taller MSF descargada en CSV.', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('admx-msf-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/replenishments', {
          method: 'POST',
          body: JSON.stringify({
            sale_unit: document.getElementById('admx-msf-unit').value,
            sku: document.getElementById('admx-msf-sku').value.trim(),
            item_description: document.getElementById('admx-msf-desc').value.trim(),
            quantity: Number(document.getElementById('admx-msf-qty').value) || 1,
            priority: document.getElementById('admx-msf-prio').value
          })
        });
        document.getElementById('admx-msf-sku').value = '';
        document.getElementById('admx-msf-desc').value = '';
        toast('✅ Reposición agregada para Taller MSF Tlaloc.', 'success');
        renderAdminExec();
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('admx-msf-tbody')?.addEventListener('change', async (e) => {
      const sel = e.target.closest('.admx-msf-status');
      if (!sel) return;
      try {
        await api(`/api/replenishments/${encodeURIComponent(sel.dataset.rid)}`, {
          method: 'PUT',
          body: JSON.stringify({ status: sel.value })
        });
        toast(`Estado actualizado a "${sel.value}".`, 'success');
        renderAdminExec();
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('admx-msf-tbody')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.admx-msf-send');
      if (!btn) return;
      btn.disabled = true;
      try {
        const res = await api(`/api/replenishments/${encodeURIComponent(btn.dataset.rid)}/send-order`, {
          method: 'POST',
          body: JSON.stringify({ channel: 'whatsapp' })
        });
        toast('✅ Pedido enviado por WhatsApp y marcado como "Pedido a MSF".', 'success');
        if (res.whatsappUrl) window.open(res.whatsappUrl, '_blank', 'noopener');
        renderAdminExec();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    const runAdminAgent = async (prompt) => {
      const out = document.getElementById('admx-agent-out');
      const btn = document.getElementById('admx-agent-submit');
      if (out) out.textContent = '⏳ Analizando...';
      if (btn) btn.disabled = true;
      try {
        const res = await api('/api/role-agents/agente_admin/run', {
          method: 'POST',
          body: JSON.stringify({ prompt })
        });
        if (out) {
          const tasks = Array.isArray(res.tasks) ? res.tasks : [];
          const tasksHtml = tasks.length
            ? `<ul class="mt-3 pt-2.5 border-t border-white/10 space-y-1.5">${tasks.map((t, idx) => {
                const prioCls = /alta|urgente/i.test(t.priority || '')
                  ? 'bg-rose-500/20 text-rose-200 border-rose-400/40'
                  : /media/i.test(t.priority || '')
                  ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
                  : 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40';
                return `<li class="admx-task p-2 rounded-lg bg-slate-900/80 border border-white/10 flex items-start gap-2" data-task="${esc(t.action || idx)}"><span class="px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${prioCls}">${esc(t.priority || 'Normal')}</span><div class="min-w-0"><div class="font-bold text-white">${esc(t.title || '')}</div>${t.detail ? `<div class="text-[11px] text-slate-400">${esc(t.detail)}</div>` : ''}</div></li>`;
              }).join('')}</ul>`
            : '';
          out.innerHTML = `<p class="text-slate-100 leading-relaxed whitespace-pre-line">${esc(res.summary || 'Listo.')}</p>${tasksHtml}`;
        }
      } catch (err) {
        if (out) out.textContent = `Error: ${err.message}`;
      } finally {
        if (btn) btn.disabled = false;
      }
    };
    document.getElementById('admx-agent-quick')?.addEventListener('click', () => runAdminAgent(''));
    document.getElementById('admx-agent-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = document.getElementById('admx-agent-input');
      const val = inp.value.trim();
      inp.value = '';
      runAdminAgent(val);
    });

    document.getElementById('admx-pay-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/owner/payables', {
          method: 'POST',
          body: JSON.stringify({
            supplier: document.getElementById('admx-pay-sup').value.trim(),
            amount: Number(document.getElementById('admx-pay-amt').value) || 0,
            concept: document.getElementById('admx-pay-con').value.trim() || 'Reposición taller',
            due_date: document.getElementById('admx-pay-due').value
          })
        });
        document.getElementById('admx-pay-sup').value = '';
        document.getElementById('admx-pay-amt').value = '';
        document.getElementById('admx-pay-con').value = '';
        toast('✅ Cuenta por pagar registrada.', 'success');
        renderAdminExec();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderAdminExec() {
    ensureAdminExecShell();
    try {
      const [ov, repl, payRes] = await Promise.all([
        api('/api/admin-exec/overview'),
        api('/api/replenishments'),
        api('/api/owner/payables')
      ]);

      const k = ov.kpis || {};
      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('admx-kpi-del', String(k.pendingDeliveriesCount || 0));
      setTxt('admx-kpi-del-sub', `✅ ${k.confirmedByDriver || 0} confirmadas · ⏳ ${k.unconfirmedByDriver || 0} por confirmar`);
      setTxt('admx-kpi-msf', String(k.pendingReplenishmentsCount || 0));
      setTxt('admx-kpi-msf-sub', `${k.unsentMsfEmailsCount || 0} sin enviar a Tlaloc`);
      setTxt('admx-kpi-pay', mxn(k.payablesPendingTotal || 0));
      setTxt('admx-kpi-pay-sub', `${k.payablesPendingCount || 0} cuenta(s) pendiente(s)`);
      setTxt('admx-kpi-sales', mxn(k.todayGrossOperational || 0));
      setTxt('admx-kpi-sales-sub', `${k.todaySalesCount || 0} venta(s)/apartado(s) hoy (${ov.today || ''})`);

      const tbody = document.getElementById('admx-msf-tbody');
      if (tbody) {
        const items = repl.items || [];
        tbody.innerHTML = items.length ? items.map((r) => `
          <tr>
            <td class="p-2.5"><div class="font-bold text-white">${esc(r.id)}</div><div class="text-slate-400">${esc(String(r.created_at || '').slice(0, 10))} · ${esc(r.note_number || '-')}</div></td>
            <td class="p-2.5"><span class="px-2 py-0.5 rounded-full bg-white/10 text-slate-200 font-semibold">${esc(r.sale_unit)}</span></td>
            <td class="p-2.5"><div class="font-bold text-white">${esc(r.item_description)}</div><div class="text-cyan-300 font-mono">${esc(r.sku || 'Sin SKU')}</div></td>
            <td class="p-2.5 font-bold text-white">${Number(r.quantity) || 1}</td>
            <td class="p-2.5">
              <select data-rid="${esc(r.id)}" class="admx-msf-status min-h-[34px] px-2 py-1 rounded-lg bg-slate-950 border border-white/15 text-white text-xs">
                ${['Pendiente', 'Pedido a MSF', 'En Producción', 'Recibido', 'Cancelado'].map((st) => `<option value="${st}" ${r.status === st ? 'selected' : ''}>${st}</option>`).join('')}
              </select>
            </td>
            <td class="p-2.5">
              <button type="button" data-rid="${esc(r.id)}" class="admx-msf-send min-h-[34px] px-2.5 py-1 rounded-lg ${(r.email_sent || r.whatsapp_sent) ? 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-200' : 'bg-amber-400 text-slate-950 font-extrabold'} text-xs cursor-pointer">
                ${(r.email_sent || r.whatsapp_sent) ? '✓ Reenviar MSF' : '📲 Pedir a MSF'}
              </button>
            </td>
          </tr>
        `).join('') : `<tr><td colspan="6" class="p-6 text-center text-slate-400">Sin reposiciones pendientes para Taller MSF Tlaloc.</td></tr>`;
      }

      const payEl = document.getElementById('admx-payables-list');
      if (payEl) {
        const pays = payRes.payables || [];
        payEl.innerHTML = pays.map((p) => {
          const isPaid = p.status === 'Pagado';
          return `
            <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="font-bold text-white truncate">${esc(p.supplier)}</div>
                <div class="text-slate-400 truncate">${esc(p.concept)} · Vence ${esc(p.due_date || '-')}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <strong class="${isPaid ? 'text-emerald-300' : 'text-rose-300'}">${esc(mxn(p.amount))}</strong>
                ${!isPaid ? `<button type="button" data-pay-id="${esc(p.id)}" class="admx-pay-btn min-h-[32px] px-2 py-1 rounded-lg bg-emerald-500 text-slate-950 font-bold cursor-pointer">Pagar</button>` : '<span class="text-emerald-400">✓</span>'}
              </div>
            </div>
          `;
        }).join('') || `<p class="text-slate-400">Sin cuentas registradas.</p>`;
        payEl.querySelectorAll('.admx-pay-btn').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              await api(`/api/owner/payables/${encodeURIComponent(btn.dataset.payId)}/pay`, { method: 'PUT', body: '{}' });
              toast('✅ Pago a taller registrado.', 'success');
              renderAdminExec();
            } catch (err) {
              toast(err.message, 'error');
            } finally {
              btn.disabled = false;
            }
          });
        });
      }
    } catch (err) {
      toast(`Error cargando Administración Ejecutiva: ${err.message}`, 'error');
    }
  }

  // =========================================================================
  // 2. VENDEDORA MATRIZ — COPILOTO ANTI-OLVIDOS & VENTAS DIGITALES
  // =========================================================================
  function ensureMatrizShell() {
    const container = document.getElementById('view-matriz-copilot');
    if (!container || container.dataset.initialized === '1') return container;
    container.dataset.initialized = '1';

    container.innerHTML = `
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold text-white">🛍️ Copiloto Matriz · Anti-Olvidos &amp; Ventas Digitales</h2>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Precio Oficial Protegido</span>
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Verifica precios oficiales al instante, ordena notas desordenadas, revisa stock/entregas mañana y envía correos pendientes sin olvidar ninguno.</p>
        </div>
        <button type="button" id="mat-btn-refresh" class="btn-secondary min-h-[40px] px-3.5 py-1.5 rounded-xl text-xs font-bold">↻ Actualizar</button>
      </div>

      <!-- RECORDATORIO PERSISTENTE ANTI-OLVIDOS DE CORREOS / PEDIDOS -->
      <div id="mat-antiforget-bar" class="hidden rounded-2xl border-2 border-rose-500/70 bg-rose-500/15 p-4 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="text-xs sm:text-sm font-extrabold text-rose-200">🚨 RECORDATORIO ANTI-OLVIDOS: Tienes <span id="mat-unsent-count">0</span> correo(s) de pedido de mercancía SIN ENVIAR</div>
          <span class="text-[11px] text-rose-200/80">Envíalos con 1 clic para que no se atrase la reposición</span>
        </div>
        <div id="mat-unsent-list" class="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs"></div>
      </div>

      <!-- FILA 1: ¿SE PUEDE ENTREGAR MAÑANA? + BUSCADOR RÁPIDO DE STOCK -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-5 card p-5 space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-bold text-white">🚚 ¿Se puede entregar mañana?</h3>
            <input id="mat-del-date" type="date" class="min-h-[38px] px-2.5 py-1 text-xs rounded-lg bg-slate-950 border border-white/15 text-white" />
          </div>
          <div id="mat-del-verdict" class="p-3.5 rounded-xl bg-slate-950/70 border border-white/10 text-xs space-y-1.5">
            <p class="text-slate-400">Consultando capacidad Nissan Pickup (14.5 m³) y disponibilidad de David...</p>
          </div>
          <button type="button" id="mat-btn-check-del" class="btn-neon w-full min-h-[42px] py-2 text-xs font-extrabold">🔎 Verificar Fecha Seleccionada</button>
        </div>

        <div class="lg:col-span-7 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">📦 Buscador Instantáneo: Stock Real + Precio de Tienda Oficial</h3>
          <p class="text-xs text-slate-400">Revisa Matriz, Sucursal Centro, Bodega Atotonilco, Tlaloc, Taller MSF y Vidrios sin necesidad de llamar.</p>
          <form id="mat-stock-form" class="flex gap-2">
            <input id="mat-stock-q" type="text" placeholder="Ej: comedor carla, sala houston, vidrio montse, B69..." class="flex-1 min-h-[44px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
            <button type="submit" class="btn-neon min-h-[44px] px-4 py-2 text-xs font-extrabold">Buscar</button>
          </form>
          <div id="mat-stock-out" class="space-y-2 max-h-60 overflow-y-auto pr-1 text-xs"></div>
        </div>
      </div>

      <!-- FILA 2: CANDADO DE PRECIO OFICIAL + ORGANIZADOR IA DE NOTAS -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-6 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">🔒 Candado de Precio Oficial (Evita vender más barato o más caro)</h3>
          <p class="text-xs text-slate-400">Valida el precio contra los 651 SKUs oficiales antes de cerrar la nota. Si necesitas un descuento especial, pídelo a César en 1 clic.</p>
          <form id="mat-price-form" class="space-y-2.5 text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input id="mat-pr-desc" type="text" required placeholder="Modelo o SKU (ej. COM-10CAR)" class="sm:col-span-2 min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
              <input id="mat-pr-val" type="number" min="1" required placeholder="Precio $" class="min-h-[42px] px-3 py-2 text-base sm:text-xs font-bold rounded-xl bg-slate-950 border border-white/15 text-white" />
            </div>
            <button type="submit" class="btn-neon w-full min-h-[42px] py-2 text-xs font-extrabold">✅ Validar contra Lista Oficial ADG</button>
          </form>
          <div id="mat-price-out" class="text-xs space-y-2"></div>
        </div>

        <div class="lg:col-span-6 card p-5 space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-bold text-white">📝 Organizador IA de Notas Desordenadas</h3>
            <div class="flex gap-1.5">
              <button type="button" id="mat-note-mic" class="btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-xs">🎤 Dictar</button>
              <label class="btn-secondary min-h-[36px] inline-flex items-center px-2.5 py-1 rounded-lg text-xs cursor-pointer">
                📷 Foto nota
                <input id="mat-note-photo" type="file" accept="image/*" class="hidden" />
              </label>
            </div>
          </div>
          <textarea id="mat-note-text" rows="3" placeholder="Pega aquí tu nota desordenada, mensajes de WhatsApp o dicta los datos del cliente..." class="w-full px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white"></textarea>
          <div class="flex flex-wrap gap-2">
            <button type="button" id="mat-btn-organize" class="btn-neon min-h-[42px] flex-1 px-4 py-2 text-xs font-extrabold">✨ Ordenar Nota y Verificar Precios</button>
            <button type="button" id="mat-btn-send-m1" class="hidden btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-bold border border-emerald-400/50 text-emerald-200">📥 Pasar a Módulo 1</button>
          </div>
          <div id="mat-note-out" class="text-xs space-y-2"></div>
        </div>
      </div>

      <!-- FILA 3: COPY VENTAS DIGITALES (WA/FB) + COPILOTO AGENTE MATRIZ -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-6 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">📱 Generador de Copy Digital (WhatsApp &amp; Facebook Marketplace)</h3>
          <p class="text-xs text-slate-400">Genera textos listos para cerrar ventas digitales con Precio de Tienda exacto y apartado del 30%.</p>
          <form id="mat-copy-form" class="flex gap-2">
            <input id="mat-copy-q" type="text" required placeholder="Modelo o clave (ej. COM-10CAR, Comedor Carla)" class="flex-1 min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
            <button type="submit" class="btn-neon min-h-[42px] px-4 py-2 text-xs font-extrabold">Generar</button>
          </form>
          <div id="mat-copy-out" class="space-y-2 text-xs"></div>
        </div>

        <div class="lg:col-span-6 card p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-bold text-white">🤖 Pregúntale a tu Copiloto (<code>agente_matriz</code>)</h3>
            <button type="button" id="mat-agent-quick" class="btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-xs">📋 Resumen rápido</button>
          </div>
          <form id="mat-agent-form" class="flex gap-2">
            <input id="mat-agent-in" type="text" placeholder="Ej: ¿Cuánto cuesta el Comedor Carla y podemos entregarlo mañana?" class="flex-1 min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
            <button type="submit" class="btn-neon min-h-[42px] px-4 py-2 text-xs font-extrabold">Preguntar</button>
          </form>
          <div id="mat-agent-out" class="p-3 rounded-xl bg-slate-950/70 border border-white/10 text-xs text-slate-200 whitespace-pre-line">Tu asistente responde stock, entregas mañana, precios oficiales y correos pendientes al instante.</div>
        </div>
      </div>
    `;

    bindMatrizEvents();
    return container;
  }

  function renderDeliveryVerdictBox(d) {
    const el = document.getElementById('mat-del-verdict');
    if (!el || !d) return;
    const tone = d.canDeliver
      ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200'
      : 'border-rose-400/50 bg-rose-500/15 text-rose-200';
    el.innerHTML = `
      <div class="p-3 rounded-xl border ${tone} space-y-1">
        <div class="flex items-center justify-between gap-2">
          <strong class="text-sm">${d.canDeliver ? '✅' : '🚫'} ${esc(d.badge)} (${esc(d.date)})</strong>
          <span class="font-mono font-bold">${d.usedVolM3}/${d.capacityM3} m³</span>
        </div>
        <p>${esc(d.reason)}</p>
        <div class="text-[11px] opacity-90">David: ✅ ${d.driverSummary?.confirmedCount || 0} confirmadas · ⚠️ ${d.driverSummary?.altCount || 0} alternas · 🚫 ${d.driverSummary?.unavailableCount || 0} no disp · ⏳ ${d.driverSummary?.pendingCount || 0} pend.</div>
      </div>
    `;
  }

  function bindMatrizEvents() {
    document.getElementById('mat-btn-refresh')?.addEventListener('click', renderMatrizCopilot);

    document.getElementById('mat-btn-check-del')?.addEventListener('click', async () => {
      const dt = document.getElementById('mat-del-date')?.value || 'tomorrow';
      try {
        const res = await api(`/api/matriz/can-deliver?date=${encodeURIComponent(dt)}`);
        renderDeliveryVerdictBox(res);
      } catch (err) { toast(err.message, 'error'); }
    });

    document.getElementById('mat-unsent-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.mat-send-repl-btn');
      if (!btn) return;
      btn.disabled = true;
      try {
        const res = await api(`/api/replenishments/${encodeURIComponent(btn.dataset.rid)}/send-order`, {
          method: 'POST',
          body: JSON.stringify({ channel: 'whatsapp' })
        });
        toast(res.emailSent ? '✅ Correo enviado a Taller MSF y marcado como pedido.' : '✅ Pedido marcado vía WhatsApp (abre el enlace para confirmar al taller).', 'success');
        if (res.whatsappUrl) window.open(res.whatsappUrl, '_blank', 'noopener');
        renderMatrizCopilot();
      } catch (err) { toast(err.message, 'error'); }
      finally { btn.disabled = false; }
    });

    document.getElementById('mat-stock-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = document.getElementById('mat-stock-q').value.trim();
      const out = document.getElementById('mat-stock-out');
      out.innerHTML = '<p class="text-cyan-300">⏳ Revisando las 5 ubicaciones y 651 precios...</p>';
      try {
        const res = await api(`/api/matriz/stock-check?q=${encodeURIComponent(q)}`);
        const blocks = [];
        if (res.officialPrices?.length) {
          blocks.push(`<div class="font-bold text-amber-300">🏷️ Precios Oficiales de Tienda (${res.officialPrices.length})</div>` +
            res.officialPrices.slice(0, 6).map((p) => `<div class="p-2 rounded-lg bg-slate-950 border border-white/10 flex justify-between gap-2"><span><strong>${esc(p.clave)}</strong> · ${esc(p.nombre)} (${esc(p.medidas || '-')})</span><strong class="text-emerald-300 shrink-0">${esc(mxn(p.precio))}</strong></div>`).join(''));
        }
        if (res.inventory?.length) {
          blocks.push(`<div class="font-bold text-cyan-300 mt-2">📦 Existencias en Tiendas y Bodegas (${res.inventory.length})</div>` +
            res.inventory.slice(0, 6).map((i) => `<div class="p-2 rounded-lg bg-slate-950 border border-white/10"><strong>${esc(i.sku)}</strong> ${esc(i.description)}<div class="text-slate-300">Matriz: <strong>${i.stock_matriz}</strong> · Sucursal: <strong>${i.stock_sucursal}</strong> · Bodega Atot.: <strong>${i.stock_bodega || 0}</strong> · Tlaloc: <strong>${i.stock_tlaloc || 0}</strong></div></div>`).join(''));
        }
        if (res.catalog?.length) {
          blocks.push(`<div class="font-bold text-emerald-300 mt-2">📸 Catálogo Fotográfico (${res.catalog.length})</div>` +
            res.catalog.slice(0, 5).map((c) => `<div class="p-2 rounded-lg bg-slate-950 border border-white/10 flex justify-between gap-2"><span><strong>${esc(c.title)}</strong> [${esc(c.folder_status)}] · M:${c.stock_matriz || 0} S:${c.stock_sucursal || 0} B:${c.stock_bodega || 0} T:${c.stock_tlaloc || 0}</span><strong class="text-emerald-300 shrink-0">${Number(c.price) > 0 ? esc(mxn(c.price)) : 'Cotizar'}</strong></div>`).join(''));
        }
        if (res.vidrios?.length) {
          blocks.push(`<div class="font-bold text-purple-300 mt-2">🪞 Vidrios en Existencia (${res.vidrios.length})</div>` +
            res.vidrios.slice(0, 5).map((v) => `<div class="p-2 rounded-lg bg-slate-950 border border-white/10">${esc(v.modelo)} (${esc(v.medidas)}) — <strong>${v.qty_available} pzas</strong> en ${esc(v.location_label)}</div>`).join(''));
        }
        if (res.tallerMsf?.length) {
          blocks.push(`<div class="font-bold text-amber-200 mt-2">🏭 En Producción / Pedido Taller MSF (${res.tallerMsf.length})</div>` +
            res.tallerMsf.slice(0, 4).map((m) => `<div class="p-2 rounded-lg bg-slate-950 border border-white/10">[${esc(m.status)}] ${esc(m.item_description)} ×${m.quantity} (${esc(m.sale_unit)})</div>`).join(''));
        }
        out.innerHTML = blocks.length ? blocks.join('') : '<p class="text-slate-400">Sin coincidencias. Intenta con otra palabra (ej. carla, houston, montse, vidrio).</p>';
      } catch (err) { out.innerHTML = `<p class="text-rose-400">${esc(err.message)}</p>`; }
    });

    document.getElementById('mat-price-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const desc = document.getElementById('mat-pr-desc').value.trim();
      const price = Number(document.getElementById('mat-pr-val').value) || 0;
      const out = document.getElementById('mat-price-out');
      try {
        const res = await api('/api/matriz/check-price', {
          method: 'POST',
          body: JSON.stringify({ items: [{ description: desc, unit_price: price, quantity: 1 }] })
        });
        const r = res.results[0];
        lastPriceCheckResult = r;
        const cls = r.status === 'blocked'
          ? 'border-rose-500/60 bg-rose-500/15 text-rose-100'
          : r.status === 'ok' || r.status === 'authorized'
          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-100'
          : 'border-amber-500/50 bg-amber-500/15 text-amber-100';
        out.innerHTML = `
          <div class="p-3 rounded-xl border ${cls} space-y-2">
            <p class="font-bold">${esc(r.message)}</p>
            ${r.officialPrice ? `<p class="text-[11px]">SKU: <strong>${esc(r.matchedSku)}</strong> (${esc(r.matchedName)}) · Oficial: <strong>${esc(mxn(r.officialPrice))}</strong> · Ingresado: <strong>${esc(mxn(r.enteredPrice))}</strong></p>` : ''}
            ${r.status === 'blocked' ? `<button type="button" id="mat-btn-req-override" class="min-h-[38px] px-3 py-1.5 rounded-lg bg-amber-400 text-slate-950 font-extrabold text-xs cursor-pointer">📩 Solicitar Autorización a César (Modo Dueño)</button>` : ''}
          </div>
        `;
        document.getElementById('mat-btn-req-override')?.addEventListener('click', async (ev) => {
          ev.currentTarget.disabled = true;
          try {
            const ovRes = await api('/api/matriz/price-override-request', {
              method: 'POST',
              body: JSON.stringify({
                sku: r.matchedSku || '',
                item_description: r.matchedName || desc,
                official_price: r.officialPrice || 0,
                requested_price: r.enteredPrice,
                reason: `Solicitud de autorización desde Copiloto Matriz (${r.direction === 'cheaper' ? 'Descuento' : 'Ajuste'})`
              })
            });
            toast(`✅ ${ovRes.message}`, 'success');
          } catch (err) { toast(err.message, 'error'); }
        });
      } catch (err) { out.innerHTML = `<p class="text-rose-400">${esc(err.message)}</p>`; }
    });

    const runOrganize = async (photoFile) => {
      const text = document.getElementById('mat-note-text').value.trim();
      const out = document.getElementById('mat-note-out');
      const passBtn = document.getElementById('mat-btn-send-m1');
      if (!text && !photoFile) { toast('Escribe/pega la nota o sube una foto.', 'error'); return; }
      out.innerHTML = '<p class="text-cyan-300">⏳ Ordenando nota y validando contra lista oficial...</p>';
      try {
        let res;
        if (photoFile) {
          const fd = new FormData();
          fd.append('photo', photoFile);
          fd.append('text', text);
          res = await api('/api/matriz/organize-note', { method: 'POST', body: fd });
        } else {
          res = await api('/api/matriz/organize-note', { method: 'POST', body: JSON.stringify({ text }) });
        }
        lastOrganizedNote = res.structured;
        if (passBtn) passBtn.classList.remove('hidden');
        const missingHtml = res.missing_fields?.length
          ? `<div class="p-2 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-200">⚠️ <strong>Falta confirmar con el cliente:</strong> ${res.missing_fields.map((m) => esc(m)).join(', ')}</div>`
          : '';
        const alertsHtml = (res.structured?.items || []).filter((i) => i.price_alert).map((i) => `<div class="p-2 rounded-lg bg-rose-500/15 border border-rose-400/40 text-rose-200">${esc(i.price_alert)}</div>`).join('');
        out.innerHTML = `
          <pre class="p-3 rounded-xl bg-slate-950 border border-white/10 text-slate-100 whitespace-pre-wrap font-sans">${esc(res.clean_summary)}</pre>
          ${alertsHtml}
          ${missingHtml}
        `;
      } catch (err) { out.innerHTML = `<p class="text-rose-400">${esc(err.message)}</p>`; }
    };

    document.getElementById('mat-btn-organize')?.addEventListener('click', () => runOrganize(null));
    document.getElementById('mat-note-photo')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) runOrganize(f);
      e.target.value = '';
    });
    document.getElementById('mat-note-mic')?.addEventListener('click', () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { toast('Dictado no disponible en este navegador.', 'info'); return; }
      const rec = new SR();
      rec.lang = 'es-MX';
      toast('🎤 Dicta los datos de tu nota...', 'info');
      rec.onresult = (ev) => {
        const txt = ev.results?.[0]?.[0]?.transcript || '';
        const ta = document.getElementById('mat-note-text');
        if (txt && ta) ta.value = (ta.value ? ta.value + ' ' : '') + txt;
      };
      rec.start();
    });
    document.getElementById('mat-btn-send-m1')?.addEventListener('click', () => {
      if (!lastOrganizedNote) return;
      const b = bridge();
      if (b && b.populateOCRForm) {
        b.populateOCRForm({
          location_unit: 'Matriz',
          movement_type: lastOrganizedNote.movement_type || 'Venta',
          payment_method: lastOrganizedNote.payment_method || 'Efectivo',
          client: lastOrganizedNote.client || 'Cliente Matriz',
          client_phone: lastOrganizedNote.client_phone || '',
          deposit_amount: Number(lastOrganizedNote.deposit_amount) || 0,
          scheduling: {
            requires_delivery: Boolean(lastOrganizedNote.delivery_address || lastOrganizedNote.delivery_date),
            delivery_date: lastOrganizedNote.delivery_date || '',
            delivery_address: lastOrganizedNote.delivery_address || ''
          },
          items: (lastOrganizedNote.items || []).map((i) => ({
            category: 'Muebles',
            sku: i.matched_sku || i.sku || '',
            description: `${(i.matched_sku || i.sku) ? (i.matched_sku || i.sku) + ' ' : ''}${i.description || ''}`.trim(),
            quantity: Number(i.quantity) || 1,
            unit_price: Number(i.official_price) || Number(i.unit_price) || 0
          }))
        }, lastOrganizedNote.notes || '');
        b.switchTab?.('ocr');
        toast('✅ Nota ordenada cargada en Módulo 1 OCR con Precio Oficial.', 'success');
      }
    });

    document.getElementById('mat-copy-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = document.getElementById('mat-copy-q').value.trim();
      const out = document.getElementById('mat-copy-out');
      out.innerHTML = '<p class="text-cyan-300">⏳ Generando copy con Precio de Tienda exacto...</p>';
      try {
        const res = await api('/api/matriz/sales-copy', {
          method: 'POST',
          body: JSON.stringify({ query: q, channel: 'both' })
        });
        out.innerHTML = `
          <div class="p-3 rounded-xl bg-slate-950 border border-emerald-500/30 space-y-2">
            <div class="flex items-center justify-between"><strong class="text-emerald-300">📲 WhatsApp (${esc(res.product.clave)} · ${esc(mxn(res.product.precio))})</strong><button type="button" id="mat-cp-wa" class="px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-bold cursor-pointer">📋 Copiar WA</button></div>
            <pre class="whitespace-pre-wrap font-sans text-slate-200">${esc(res.whatsappCopy)}</pre>
          </div>
          <div class="p-3 rounded-xl bg-slate-950 border border-cyan-500/30 space-y-2">
            <div class="flex items-center justify-between"><strong class="text-cyan-300">📘 Facebook Marketplace</strong><button type="button" id="mat-cp-fb" class="px-2.5 py-1 rounded-lg bg-cyan-400 text-slate-950 font-bold cursor-pointer">📋 Copiar FB</button></div>
            <pre class="whitespace-pre-wrap font-sans text-slate-200">${esc(res.facebookCopy)}</pre>
          </div>
        `;
        document.getElementById('mat-cp-wa')?.addEventListener('click', () => {
          navigator.clipboard?.writeText(res.whatsappCopy).catch(() => {});
          toast('📋 Copy WhatsApp copiado.', 'success');
        });
        document.getElementById('mat-cp-fb')?.addEventListener('click', () => {
          navigator.clipboard?.writeText(res.facebookCopy).catch(() => {});
          toast('📋 Copy Facebook copiado.', 'success');
        });
      } catch (err) { out.innerHTML = `<p class="text-rose-400">${esc(err.message)}</p>`; }
    });

    const runMatrizAgent = async (prompt) => {
      const out = document.getElementById('mat-agent-out');
      if (out) out.textContent = '⏳ Consultando stock, entregas y precios oficiales...';
      try {
        const res = await api('/api/role-agents/agente_matriz/run', { method: 'POST', body: JSON.stringify({ prompt }) });
        if (out) out.textContent = res.reply || 'Listo.';
      } catch (err) {
        if (out) out.textContent = `Error: ${err.message}`;
      }
    };
    document.getElementById('mat-agent-quick')?.addEventListener('click', () => runMatrizAgent(''));
    document.getElementById('mat-agent-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = document.getElementById('mat-agent-in');
      const v = inp.value.trim();
      inp.value = '';
      runMatrizAgent(v);
    });
  }

  async function renderMatrizCopilot() {
    ensureMatrizShell();
    try {
      const data = await api('/api/matriz/copiloto');
      const dateInp = document.getElementById('mat-del-date');
      if (dateInp && !dateInp.value) dateInp.value = data.tomorrow || data.today || '';
      renderDeliveryVerdictBox(data.tomorrowDeliveryCheck || data.todayDeliveryCheck);

      const bar = document.getElementById('mat-antiforget-bar');
      const cntEl = document.getElementById('mat-unsent-count');
      const listEl = document.getElementById('mat-unsent-list');
      const unsent = data.pendingEmailReplenishments || [];
      if (bar && cntEl && listEl) {
        cntEl.textContent = String(unsent.length);
        bar.classList.toggle('hidden', unsent.length === 0);
        listEl.innerHTML = unsent.slice(0, 6).map((u) => `
          <div class="p-2.5 rounded-xl bg-slate-950/80 border border-rose-400/40 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-bold text-white truncate">${esc(u.item_description)} (×${Number(u.quantity) || 1})</div>
              <div class="text-[11px] text-rose-200 truncate">Nota ${esc(u.note_number || u.id)} · Pedir a Taller MSF Tlaloc</div>
            </div>
            <button type="button" data-rid="${esc(u.id)}" class="mat-send-repl-btn min-h-[36px] px-3 py-1 rounded-lg bg-amber-400 text-slate-950 font-extrabold shrink-0 cursor-pointer">📧 Enviar ya</button>
          </div>
        `).join('');
      }
    } catch (err) {
      toast(`Error cargando Copiloto Matriz: ${err.message}`, 'error');
    }
  }

  // =========================================================================
  // 3. CONDUCTOR DAVID ALTAMIRANO — CONFIRMACIÓN + CARGA LIFO + VIDRIOS/RUTA
  // =========================================================================
  function ensureDriverShell() {
    const container = document.getElementById('view-driver-copilot');
    if (!container || container.dataset.initialized === '1') return container;
    container.dataset.initialized = '1';

    container.innerHTML = `
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold text-white">🚚 Copiloto Chofer · David Altamirano (Nissan Pickup 14.5 m³)</h2>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Base: San Antonio Atotonilco</span>
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Confirma si puedes entregar ese día, revisa en qué bodega/taller está cada mueble, optimiza el acomodo (fondo vs frente) y evita vueltas innecesarias a Apizaco.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select id="drv-date-mode" class="min-h-[40px] px-3 py-1.5 text-xs rounded-xl bg-slate-900 border border-white/15 text-white">
            <option value="all">Todas las entregas pendientes</option>
            <option value="custom">Filtrar fecha específica</option>
          </select>
          <input id="drv-date-input" type="date" class="hidden min-h-[40px] px-3 py-1.5 text-xs rounded-xl bg-slate-900 border border-white/15 text-white" />
          <button type="button" id="drv-btn-fuel" class="btn-secondary min-h-[40px] px-3 py-1.5 rounded-xl text-xs font-bold">⛽ Cargar Gasolina</button>
          <button type="button" id="drv-btn-refresh" class="btn-neon min-h-[40px] px-3.5 py-1.5 text-xs font-extrabold">↻ Actualizar</button>
        </div>
      </div>

      <!-- ALERTAS INTELIGENTES: VIDRIOS EN EXISTENCIA ATOTONILCO & RUTA -->
      <div id="drv-alerts-zone" class="space-y-2.5"></div>

      <!-- CONFIRMACIÓN OBLIGATORIA DE DISPONIBILIDAD POR ENTREGA -->
      <div class="card p-5 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h3 class="text-sm sm:text-base font-bold text-white">✅ 1. Confirmación Obligatoria de Entregas (Avisa en vivo a Matriz y Administradora)</h3>
            <p class="text-xs text-slate-400">Confirma si puedes entregar en la fecha solicitada o propón otro día/horario.</p>
          </div>
          <span id="drv-del-count" class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40">0 entregas</span>
        </div>
        <div id="drv-deliveries-list" class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs"></div>
      </div>

      <!-- MANIFIESTO POR BODEGA/TALLER + PLAN DE CARGA LIFO NISSAN 14.5 m³ -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-5 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">📍 2. Dónde Cargar Cada Mueble (Orden desde Atotonilco)</h3>
          <p class="text-xs text-slate-400">Bodega Atotonilco → Bodega Tlaloc → Taller MSF Tlaloc → Matriz → Sucursal Centro.</p>
          <div id="drv-manifest-list" class="space-y-2.5 text-xs"></div>
        </div>

        <div class="lg:col-span-7 card p-5 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 class="text-sm font-bold text-white">📦 3. Acomodo Óptimo en Caja Seca (LIFO · Peso · Medidas)</h3>
              <p class="text-xs text-slate-400">2.10m alto × 3.20m largo · Hasta atrás (pesados/últimas paradas) · Hasta enfrente (primera parada).</p>
            </div>
            <div class="flex gap-2 text-xs font-mono">
              <span id="drv-vol-badge" class="px-2.5 py-1 rounded-lg bg-cyan-500/20 text-cyan-200 border border-cyan-400/30 font-bold">0/14.5 m³</span>
              <span id="drv-kg-badge" class="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-200 border border-amber-400/30 font-bold">0/1250 kg</span>
            </div>
          </div>
          <div id="drv-warnings-box" class="space-y-1.5 text-xs"></div>
          <div id="drv-load-zones" class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"></div>
        </div>
      </div>

      <!-- RENDIMIENTO COMBUSTIBLE + COPILOTO AGENTE CHOFER -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-4 card p-5 space-y-2.5 text-xs">
          <h3 class="text-sm font-bold text-white">⛽ Rendimiento Nissan Pickup</h3>
          <div id="drv-fuel-box" class="space-y-1.5 text-slate-300"></div>
        </div>
        <div class="lg:col-span-8 card p-5 space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-bold text-white">🤖 Copiloto de Ruta y Carga (<code>agente_chofer</code>)</h3>
            <button type="button" id="drv-agent-quick" class="btn-neon min-h-[38px] px-3 py-1.5 text-xs">🚚 Plan del Día</button>
          </div>
          <form id="drv-agent-form" class="flex gap-2">
            <input id="drv-agent-in" type="text" placeholder="Ej: ¿Qué cargo primero si salgo de San Antonio Atotonilco rumbo a Apizaco?" class="flex-1 min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
            <button type="submit" class="btn-neon min-h-[42px] px-4 py-2 text-xs font-extrabold">Consultar</button>
          </form>
          <div id="drv-agent-out" class="p-3 rounded-xl bg-slate-950/70 border border-white/10 text-xs text-slate-200 whitespace-pre-line">Presiona "🚚 Plan del Día" para recibir el resumen de ruta, carga y ahorro de gasolina.</div>
        </div>
      </div>
    `;

    bindDriverEvents();
    return container;
  }

  function bindDriverEvents() {
    document.getElementById('drv-btn-refresh')?.addEventListener('click', renderDriverCopilot);
    document.getElementById('drv-btn-fuel')?.addEventListener('click', () => {
      document.getElementById('btn-open-fuel')?.click();
    });
    document.getElementById('drv-date-mode')?.addEventListener('change', (e) => {
      const inp = document.getElementById('drv-date-input');
      if (e.target.value === 'custom') {
        inp?.classList.remove('hidden');
        if (inp && !inp.value) inp.value = getTlaxcalaDateStr();
        activeDriverDate = inp?.value || '';
      } else {
        inp?.classList.add('hidden');
        activeDriverDate = 'all';
      }
      renderDriverCopilot();
    });
    document.getElementById('drv-date-input')?.addEventListener('change', (e) => {
      activeDriverDate = e.target.value || 'all';
      renderDriverCopilot();
    });

    document.getElementById('drv-deliveries-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.drv-avail-btn');
      if (!btn) return;
      const evId = btn.dataset.evId;
      const status = btn.dataset.status;
      let proposed_date = '';
      let proposed_time = '';
      let note = '';

      if (status !== 'Confirmado') {
        const card = btn.closest('[data-drv-card]');
        proposed_date = card?.querySelector('.drv-prop-date')?.value || '';
        proposed_time = card?.querySelector('.drv-prop-time')?.value || '';
        note = card?.querySelector('.drv-prop-note')?.value?.trim() || '';
        if (!note && status === 'Propuesta_Alternativa') {
          note = 'Propuesta de horario alterno desde app Chofer';
        }
      }

      btn.disabled = true;
      try {
        const res = await api(`/api/entregas/${encodeURIComponent(evId)}/disponibilidad`, {
          method: 'PUT',
          body: JSON.stringify({ status, proposed_date, proposed_time, note })
        });
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        toast(status === 'Confirmado' ? '✅ Entrega confirmada — Matriz y Administradora notificadas.' : '⚠️ Disponibilidad actualizada y enviada a Matriz.', 'success');
        renderDriverCopilot();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    const runDriverAgent = async (prompt) => {
      const out = document.getElementById('drv-agent-out');
      if (out) out.textContent = '⏳ Calculando ruta óptima, acomodo LIFO y existencias locales...';
      try {
        const res = await api('/api/role-agents/agente_chofer/run', {
          method: 'POST',
          body: JSON.stringify({ prompt, date: activeDriverDate || 'all' })
        });
        if (out) out.textContent = res.summary || 'Plan listo.';
      } catch (err) {
        if (out) out.textContent = `Error: ${err.message}`;
      }
    };
    document.getElementById('drv-agent-quick')?.addEventListener('click', () => runDriverAgent(''));
    document.getElementById('drv-agent-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = document.getElementById('drv-agent-in');
      const v = inp.value.trim();
      inp.value = '';
      runDriverAgent(v);
    });
  }

  async function renderDriverCopilot() {
    ensureDriverShell();
    const dateQuery = activeDriverDate || 'all';
    const drv = currentUserRef && currentUserRef.rol === 'CHOFER_LOGISTICA' ? currentUserRef.username : 'todos';
    try {
      const data = await api(`/api/chofer/copiloto?date=${encodeURIComponent(dateQuery)}&driver=${encodeURIComponent(drv)}`);
      const deliveries = data.deliveries || [];
      const lp = data.loadPlan || {};

      // 1. Smart Nearby Stock & Route Alerts
      const alertsZone = document.getElementById('drv-alerts-zone');
      if (alertsZone) {
        const stockAlerts = (data.nearbyStockAlerts || []).map((a) => `
          <div class="rounded-2xl border-2 border-amber-400/70 bg-amber-500/15 p-3.5 text-xs text-amber-100 space-y-1">
            <div class="font-extrabold text-amber-300">${esc(a.title)}</div>
            <p>${esc(a.message)}</p>
          </div>
        `).join('');
        const routeAlerts = (data.routeBatchAlerts || []).map((r) => `
          <div class="rounded-2xl border border-cyan-400/50 bg-cyan-500/15 p-3 text-xs text-cyan-100">
            ${esc(r.message)}
          </div>
        `).join('');
        alertsZone.innerHTML = stockAlerts + routeAlerts;
      }

      // 2. Delivery availability confirmation cards
      const cntEl = document.getElementById('drv-del-count');
      if (cntEl) cntEl.textContent = `${deliveries.length} entrega(s)`;
      const delList = document.getElementById('drv-deliveries-list');
      if (delList) {
        delList.innerHTML = deliveries.length ? deliveries.map((d) => {
          const st = d.driver_availability_status || 'Pendiente';
          const badgeCls = st === 'Confirmado'
            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40'
            : st === 'No_Disponible'
            ? 'bg-rose-500/20 text-rose-300 border-rose-400/40'
            : st === 'Propuesta_Alternativa'
            ? 'bg-amber-500/20 text-amber-300 border-amber-400/40'
            : 'bg-slate-700/60 text-slate-200 border-white/15';
          return `
            <div data-drv-card="${esc(d.id)}" class="p-3.5 rounded-xl bg-slate-900/70 border border-white/10 space-y-2.5">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="font-bold text-white">Parada #${d.stopOrder || '-'} · ${esc(d.client)}</div>
                  <div class="text-cyan-300 font-semibold">${esc(d.title)}</div>
                  <div class="text-slate-400">📅 ${esc(d.date)} · Zona: ${esc(d.zone)} · 📍 Cargar en: <strong class="text-amber-300">${esc(d.pickupLocation)}</strong></div>
                  <div class="text-slate-400 truncate">${esc(d.address)}</div>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[11px] font-bold border shrink-0 ${badgeCls}">${esc(st)}</span>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
                <span>⚖️ ~${d.weightKg} kg</span>
                <span>📦 ${d.volumeM3} m³</span>
                ${d.hasGlass ? '<span class="text-amber-300 font-bold">🪞 Con vidrio</span>' : ''}
                ${Number(d.balance_to_collect) > 0 && !d.balance_collected ? `<span class="text-rose-300 font-bold">💰 Cobrar ${esc(mxn(d.balance_to_collect))}</span>` : '<span class="text-emerald-300">✓ Pagado</span>'}
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                <input type="date" value="${esc(d.driver_proposed_date || d.date)}" class="drv-prop-date min-h-[34px] px-2 py-1 rounded-lg bg-slate-950 border border-white/15 text-white text-[11px]" />
                <input type="time" value="${esc(d.driver_proposed_time || '10:00')}" class="drv-prop-time min-h-[34px] px-2 py-1 rounded-lg bg-slate-950 border border-white/15 text-white text-[11px]" />
                <input type="text" value="${esc(d.driver_proposed_note || '')}" placeholder="Nota (opcional)" class="drv-prop-note min-h-[34px] px-2 py-1 rounded-lg bg-slate-950 border border-white/15 text-white text-[11px]" />
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-ev-id="${esc(d.id)}" data-status="Confirmado" class="drv-avail-btn flex-1 min-h-[40px] px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold cursor-pointer">✅ Sí puedo ese día</button>
                <button type="button" data-ev-id="${esc(d.id)}" data-status="Propuesta_Alternativa" class="drv-avail-btn min-h-[40px] px-3 py-1.5 rounded-lg bg-amber-500/25 border border-amber-400/50 text-amber-200 font-bold cursor-pointer">⚠️ Proponer otro</button>
                <button type="button" data-ev-id="${esc(d.id)}" data-status="No_Disponible" class="drv-avail-btn min-h-[40px] px-2.5 py-1.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 font-bold cursor-pointer">🚫 No puedo</button>
                <a href="/delivery_order_a4.html?eventId=${encodeURIComponent(d.id)}" target="_blank" class="inline-flex items-center justify-center min-h-[40px] px-2.5 py-1.5 rounded-lg bg-cyan-500/20 border border-cyan-400/40 text-cyan-200 font-bold hover:bg-cyan-500/30">📄 Orden A4</a>
              </div>
            </div>
          `;
        }).join('') : `<div class="col-span-full p-6 rounded-xl bg-slate-900/50 border border-white/10 text-center text-slate-400">Sin entregas pendientes para este filtro.</div>`;
      }

      // 3. Manifest by exact pickup location
      const manEl = document.getElementById('drv-manifest-list');
      if (manEl) {
        const man = data.manifestByLocation || [];
        manEl.innerHTML = man.length ? man.map((loc) => `
          <div class="p-3 rounded-xl bg-slate-900/70 border border-white/10 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <strong class="text-white">${esc(loc.icon)} ${esc(loc.location)}</strong>
              <span class="px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-200 font-bold">${loc.count} pza(s) · ~${loc.totalWeightKg} kg</span>
            </div>
            <ul class="space-y-1 pl-3 list-disc text-slate-300">
              ${loc.items.map((it) => `<li><strong>${esc(it.title)}</strong> (${esc(it.client)}) · ${it.weightKg}kg / ${it.volumeM3}m³</li>`).join('')}
            </ul>
          </div>
        `).join('') : `<p class="text-slate-400">No hay piezas pendientes de carga.</p>`;
      }

      // 4. Visual Nissan 14.5m3 LIFO Load Plan
      const volBadge = document.getElementById('drv-vol-badge');
      const kgBadge = document.getElementById('drv-kg-badge');
      if (volBadge) volBadge.textContent = `${lp.totalVolM3 || 0}/${lp.capacityM3 || 14.5} m³ (${lp.pctVolume || 0}%)`;
      if (kgBadge) kgBadge.textContent = `${lp.totalWeightKg || 0}/${lp.maxWeightKg || 1250} kg (${lp.pctWeight || 0}%)`;

      const warnBox = document.getElementById('drv-warnings-box');
      if (warnBox) {
        const wHtml = (lp.warnings || []).map((w) => `<div class="p-2.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 font-semibold">${esc(w)}</div>`).join('');
        const gHtml = (lp.glassRackNotes || []).map((g) => `<div class="p-2.5 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-200">${esc(g)}</div>`).join('');
        warnBox.innerHTML = wHtml + gHtml;
      }

      const zonesEl = document.getElementById('drv-load-zones');
      if (zonesEl) {
        const zoneDefs = [
          { title: '⬇️ Hasta atrás (Fondo / Cabina)', sub: 'Cargar PRIMERO: muebles pesados y últimas paradas', cls: 'border-indigo-400/40 bg-indigo-500/10', list: lp.fondo || [] },
          { title: '📦 Centro de Caja', sub: 'Paradas intermedias sujetas con eslingas', cls: 'border-cyan-400/40 bg-cyan-500/10', list: lp.centro || [] },
          { title: '🚪 Hasta enfrente (Puerta Trasera)', sub: 'Cargar AL FINAL: primera parada (descarga rápida)', cls: 'border-emerald-400/40 bg-emerald-500/10', list: lp.frentePuerta || [] },
          { title: '⬆️ Copete Superior (0.50 × 0.40m)', sub: 'Piezas ligeras, cojines y accesorios con cobija (SIN vidrios ni espejos)', cls: 'border-amber-400/40 bg-amber-500/10', list: lp.copete || [] }
        ];
        zonesEl.innerHTML = zoneDefs.map((z) => `
          <div class="p-3 rounded-xl border ${z.cls} space-y-1.5">
            <div class="font-bold text-white">${z.title}</div>
            <div class="text-[11px] text-slate-300">${z.sub}</div>
            ${z.list.length
              ? `<div class="space-y-1.5 pt-1">${z.list.map((it) => `
                  <div class="p-2 rounded-lg bg-slate-950/75 border border-white/10">
                    <div class="font-bold text-white">Parada #${it.stopOrder || '-'} · ${esc(it.title)}</div>
                    <div class="text-[11px] text-slate-300">${esc(it.rationale)}</div>
                  </div>
                `).join('')}</div>`
              : `<div class="text-[11px] text-slate-400 italic">Sin piezas asignadas a esta zona.</div>`
            }
          </div>
        `).join('');
      }

      // 5. Fuel summary
      const fuelBox = document.getElementById('drv-fuel-box');
      if (fuelBox) {
        const f = data.fuelSummary || {};
        fuelBox.innerHTML = `
          <div class="flex justify-between"><span>Cargas registradas:</span><strong class="text-white">${f.logsCount || 0}</strong></div>
          <div class="flex justify-between"><span>Rendimiento promedio:</span><strong class="text-cyan-300">${f.avgKmPerLiter || 0} km/L (${esc(f.efficiencyStatus || '')})</strong></div>
          <div class="flex justify-between"><span>Litros totales:</span><strong class="text-white">${f.totalLiters || 0} L</strong></div>
          <p class="pt-2 border-t border-white/10 text-slate-300">💡 ${esc(f.tip || '')}</p>
        `;
      }
    } catch (err) {
      toast(`Error cargando Copiloto Chofer: ${err.message}`, 'error');
    }
  }

  // =========================================================================
  // PUBLIC API CONTRACT (window.ADG_ROLE_PROFILES)
  // =========================================================================
  window.ADG_ROLE_PROFILES = {
    onUserLoaded(user) {
      currentUserRef = user || null;
    },
    renderAdminExec,
    renderMatrizCopilot,
    renderDriverCopilot,
    onTabChange(tabId) {
      if (tabId === 'admin_exec') renderAdminExec();
      else if (tabId === 'matriz_copilot') renderMatrizCopilot();
      else if (tabId === 'driver_copilot') renderDriverCopilot();
    },
    onStateUpdated() {
      const tab = bridge()?.getActiveTab?.();
      if (tab === 'admin_exec') renderAdminExec();
      else if (tab === 'matriz_copilot') renderMatrizCopilot();
      else if (tab === 'driver_copilot') renderDriverCopilot();
    },
    onUnitChanged() {
      const tab = bridge()?.getActiveTab?.();
      if (tab === 'admin_exec') renderAdminExec();
    },
    reset
  };
})();
