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

  function sanitizeJarvisHtml(rawHtml) {
    const tmp = document.createElement('div');
    tmp.innerHTML = String(rawHtml == null ? '' : rawHtml);
    const allowedTags = new Set(['STRONG', 'B', 'EM', 'I', 'BR', 'CODE', 'SPAN', 'A', 'P', 'UL', 'LI']);
    const walk = (node) => {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 1) {
          const tag = child.tagName.toUpperCase();
          if (!allowedTags.has(tag)) {
            const txt = document.createTextNode(child.textContent || '');
            node.replaceChild(txt, child);
            continue;
          }
          for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            if (tag === 'A' && name === 'href') {
              const val = String(attr.value || '').trim();
              if (!/^https?:\/\//i.test(val)) child.removeAttribute(attr.name);
            } else if (tag === 'A' && (name === 'target' || name === 'rel')) {
              // safe link attributes
            } else if (name === 'class') {
              // safe styling classes
            } else {
              child.removeAttribute(attr.name);
            }
          }
          walk(child);
        }
      }
    };
    walk(tmp);
    return tmp.innerHTML;
  }

  const DEFAULT_JARVIS_WELCOME = {
    who: 'jarvis',
    text: 'Listo, César. Estoy conectado en vivo a SQLite (Matriz, Sucursal Centro, Bodega Atotonilco y Taller MSF Tlaloc), tus <strong>651 precios ADG</strong>, tus <strong>7+ Agentes 24/7</strong> y tus vidrios en existencia. Toda acción de escritura o dinero pedirá <strong>Confirmación de 2 pasos</strong>.'
  };

  let ownerUnit = 'Consolidado';
  let ownerSubTab = 'command'; // command | agents | jarvis | batch | sim
  let lastSummary = null;
  let lastAgentsData = { agents: [], runs: [] };
  let ownerChartInstance = null;
  let batchRows = [];
  let priceCat = 'ALL';
  let priceQuery = '';
  let jarvisHistory = [DEFAULT_JARVIS_WELCOME];
  let jarvisLoaded = false;

  function bridge() {
    return window.ADG_BRIDGE || null;
  }

  function toast(msg, type = 'success') {
    const b = bridge();
    if (b && b.showToast) b.showToast(msg, type);
  }

  async function api(url, opts = {}) {
    const b = bridge();
    if (b && b.apiCall) return b.apiCall(url, opts);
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

  function resetOwnerModule() {
    ownerUnit = 'Consolidado';
    ownerSubTab = 'command';
    lastSummary = null;
    lastAgentsData = { agents: [], runs: [] };
    batchRows = [];
    priceCat = 'ALL';
    priceQuery = '';
    jarvisHistory = [DEFAULT_JARVIS_WELCOME];
    jarvisLoaded = false;
    if (ownerChartInstance) {
      try { ownerChartInstance.destroy(); } catch (_) {}
      ownerChartInstance = null;
    }
    const container = document.getElementById('view-owner');
    if (container) {
      container.innerHTML = '';
      delete container.dataset.initialized;
    }
    document.getElementById('own-agent-modal')?.remove();
  }
  window.resetOwnerModule = resetOwnerModule;

  function ensureShell() {
    const container = document.getElementById('view-owner');
    if (!container || container.dataset.initialized === '1') return container;
    container.dataset.initialized = '1';

    container.innerHTML = `
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold text-white">⚡ Modo Dueño · Command Center, Estudio de Agentes &amp; Jarvis ADG v2</h2>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">SQLite + Gemini Live</span>
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Control financiero privado del dueño, 7+ Agentes 24/7 (hora Tlaxcala), Jarvis con memoria y confirmación de 2 pasos.</p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5" id="own-unit-pills">
          <button type="button" data-own-unit="Consolidado" class="own-unit-btn btn-neon min-h-[40px] px-3 py-1.5 text-xs">Consolidado</button>
          <button type="button" data-own-unit="Matriz" class="own-unit-btn btn-secondary min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold">Matriz</button>
          <button type="button" data-own-unit="Sucursal" class="own-unit-btn btn-secondary min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold">Sucursal</button>
          <button type="button" data-own-unit="Bodega" class="own-unit-btn btn-secondary min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold">Bodega</button>
        </div>
      </div>

      <!-- Sub-navegación Modo Dueño -->
      <div class="flex items-center gap-2 overflow-x-auto pb-1">
        <button type="button" data-own-sub="command" class="own-sub-btn btn-neon min-h-[42px] px-3.5 py-2 text-xs whitespace-nowrap">⚡ Command Center</button>
        <button type="button" data-own-sub="agents" id="own-tab-agents-btn" class="own-sub-btn btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🧠 Agentes 24/7 (<span id="own-agents-count-badge">11</span>)</button>
        <button type="button" data-own-sub="jarvis" class="own-sub-btn btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🤖 Jarvis ADG v2</button>
        <button type="button" data-own-sub="batch" class="own-sub-btn btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">📒 Escáner Libreta (Batch)</button>
        <button type="button" data-own-sub="sim" class="own-sub-btn btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🧮 Simulador &amp; 651 Precios</button>
      </div>

      <!-- SUB 1: COMMAND CENTER -->
      <div id="own-panel-command" class="space-y-5">
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div class="card p-4 space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs text-slate-400 font-semibold">Dinero Libre Real</span>
              <span id="own-margin-badge" class="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">0%</span>
            </div>
            <div id="own-free-cash" class="text-2xl font-bold text-white tabular-nums">$0</div>
            <p class="text-xs text-slate-400">Descontando reposición a taller, gasolina, gastos y pagos.</p>
          </div>
          <div class="card p-4 space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs text-slate-400 font-semibold">Ingresos Cobrados</span>
              <span id="own-tx-count" class="px-2 py-0.5 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">0 movs</span>
            </div>
            <div id="own-gross-sales" class="text-2xl font-bold text-white tabular-nums">$0</div>
            <p id="own-pay-split" class="text-xs text-slate-400">Efec · SPEI · Tarjeta</p>
          </div>
          <div class="card p-4 space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs text-slate-400 font-semibold">Por Cobrar (Sin Duplicar)</span>
              <span id="own-overdue-badge" class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">0 alertas</span>
            </div>
            <div id="own-receivables" class="text-2xl font-bold text-white tabular-nums">$0</div>
            <p class="text-xs text-slate-400">Apartados activos y saldos contra entrega deduplicados.</p>
          </div>
          <div class="card p-4 space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs text-slate-400 font-semibold">Reserva Taller + Flete</span>
              <span class="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">Intocable</span>
            </div>
            <div id="own-reserve" class="text-2xl font-bold text-white tabular-nums">$0</div>
            <p id="own-reserve-detail" class="text-xs text-slate-400">Costo reposición + combustible Nissan.</p>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div class="lg:col-span-7 card p-5 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 class="text-sm font-bold text-white">Split Automático del Dinero + Comparativa Sedes</h3>
                <p class="text-xs text-slate-400">Calculado en vivo desde tu base SQLite.</p>
              </div>
              <button type="button" id="own-btn-quick-sale" class="btn-neon min-h-[40px] px-3 py-1.5 text-xs">+ Venta Rápida Comedor Carla ($21,380)</button>
            </div>
            <div id="own-split-bars" class="space-y-3"></div>
            <div class="pt-3 border-t border-white/10">
              <canvas id="own-finance-chart" height="140"></canvas>
            </div>
          </div>

          <div class="lg:col-span-5 card p-5 space-y-3">
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-sm font-bold text-white">Decisiones Pendientes (Confirmación Manual)</h3>
                <p class="text-xs text-slate-400">Precios, descuentos y pagos siempre requieren tu autorización.</p>
              </div>
              <span id="own-dec-count" class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">0</span>
            </div>
            <div id="own-decisions-list" class="space-y-2.5 max-h-96 overflow-y-auto pr-1"></div>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div class="lg:col-span-7 card p-5 space-y-3">
            <div class="flex items-center justify-between">
              <h3 class="text-sm font-bold text-white">🧾 Últimos Movimientos en SQLite</h3>
              <button type="button" id="own-btn-refresh" class="btn-secondary min-h-[38px] px-3 py-1 rounded-lg text-xs font-semibold">↻ Actualizar</button>
            </div>
            <div id="own-recent-tx" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-72 overflow-y-auto pr-1"></div>
          </div>
          <div class="lg:col-span-5 card p-5 space-y-3">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h3 class="text-sm font-bold text-white">🏭 Cuentas por Pagar a Talleres</h3>
                <p id="own-freight-prorate" class="text-xs text-slate-400">Flete prorrateado: $0 / entrega</p>
              </div>
              <span id="own-payables-total" class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">$0</span>
            </div>
            <div id="own-payables-list" class="space-y-2 max-h-60 overflow-y-auto pr-1"></div>
          </div>
        </div>
      </div>

      <!-- SUB 2: JARVIS ADG v2 (MOBILE-FIRST + MEMORIA SQLITE + 2-STEP CONFIRM) -->
      <div id="own-panel-jarvis" class="hidden grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="order-1 lg:order-2 lg:col-span-8 card p-4 sm:p-5 flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/10 text-xs">
            <span class="font-bold text-cyan-300">🤖 Jarvis ADG v2 · Gemini 3.8 + Memoria SQLite</span>
            <div class="flex items-center gap-2">
              <span class="text-slate-400 hidden sm:inline">Confirmación 2 pasos activa</span>
              <button type="button" id="own-jarvis-clear" class="btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-semibold">🗑️ Limpiar chat</button>
            </div>
          </div>
          <div id="own-jarvis-chat" class="space-y-3 max-h-[55vh] sm:max-h-96 overflow-y-auto pr-1"></div>
          <form id="own-jarvis-form" class="flex flex-col sm:flex-row gap-2 pt-2 border-t border-white/10">
            <input id="own-jarvis-input" type="text" placeholder="Ej: ¿Cómo cerró Sucursal vs Matriz? o Eché $1,450 de gasolina..." class="flex-1 min-h-[44px] px-3.5 py-2.5 text-base sm:text-xs rounded-xl bg-slate-900/80 border border-white/15 text-white" />
            <div class="flex gap-2">
              <button type="button" id="own-btn-mic" title="Dictar por voz" class="btn-secondary min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold shrink-0">🎤 Voz</button>
              <button type="submit" id="own-jarvis-submit" class="btn-neon min-h-[44px] flex-1 sm:flex-none px-4 py-2 text-xs font-extrabold">Enviar</button>
            </div>
          </form>
        </div>

        <div class="order-2 lg:order-1 lg:col-span-4 card p-4 sm:p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">🎙️ Comandos Rápidos Jarvis</h3>
          <p class="text-xs text-slate-400">Consultas SQLite exactas y acciones con confirmación obligatoria.</p>
          <div class="flex lg:flex-col gap-2 overflow-x-auto pb-1 lg:overflow-visible">
            <button type="button" data-jp="¿Cómo cerró Sucursal vs Matriz?" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">📊 ¿Cómo cerró Sucursal vs Matriz?</button>
            <button type="button" data-jp="¿Quién debe apartados vencidos?" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">⏰ Apartados vencidos (WhatsApp)</button>
            <button type="button" data-jp="¿Qué reposiciones pendientes hay para Taller MSF?" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">🏭 Reposiciones Taller MSF Tlaloc</button>
            <button type="button" data-jp="¿Qué vidrios tenemos en existencia y en pedido Navisa?" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">🪞 Vidrios en existencia / Navisa</button>
            <button type="button" data-jp="Estado de mis agentes 24/7" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">🧠 Estado de los 7 Agentes</button>
            <button type="button" data-jp="Detecta errores de precio en lista ADG" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">🚨 Anomalías de precio</button>
            <button type="button" data-jp="Eché $1,450 de gasolina para la Nissan Pickup" class="own-j-chip btn-secondary min-h-[44px] lg:w-full text-left px-3 py-2 rounded-xl text-xs whitespace-nowrap lg:whitespace-normal shrink-0">⛽ Probar 2-pasos: Gasolina $1,450</button>
          </div>
        </div>
      </div>

      <!-- SUB 3: ESCÁNER DE LIBRETA COMPLETA (BATCH OCR) -->
      <div id="own-panel-batch" class="hidden card p-5 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-bold text-white">📒 Escáner de Libreta Semanal Completa (Batch OCR)</h3>
            <p class="text-xs text-slate-400">Sube una foto real de la hoja de Sucursal/Matriz (Gemini Flash) o carga la muestra Semana 49.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <select id="own-batch-unit" class="min-h-[40px] px-2.5 py-1.5 text-xs rounded-lg bg-slate-900 border border-white/15 text-white">
              <option value="Sucursal">Sucursal Centro</option>
              <option value="Matriz">Sucursal Matriz</option>
            </select>
            <label class="btn-secondary min-h-[40px] inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer">
              📷 Subir Foto Hoja
              <input id="own-batch-file" type="file" accept="image/*" class="hidden" />
            </label>
            <button type="button" id="own-btn-batch-sample" class="btn-neon min-h-[40px] px-3 py-1.5 text-xs">⚡ Escanear Muestra Sem 49</button>
            <button type="button" id="own-btn-batch-commit" disabled class="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 text-slate-950 disabled:opacity-40 cursor-pointer">✅ Inyectar a SQLite</button>
          </div>
        </div>
        <div class="overflow-x-auto border border-white/10 rounded-xl">
          <table class="w-full text-left border-collapse min-w-[600px]">
            <thead>
              <tr class="bg-slate-900/70 border-b border-white/10 text-xs text-slate-400">
                <th class="p-2.5">Nota</th>
                <th class="p-2.5">Tipo</th>
                <th class="p-2.5">SKU</th>
                <th class="p-2.5">Concepto</th>
                <th class="p-2.5">Método</th>
                <th class="p-2.5">Monto</th>
                <th class="p-2.5">Validación ADG</th>
              </tr>
            </thead>
            <tbody id="own-batch-tbody" class="text-xs divide-y divide-white/10">
              <tr><td colspan="7" class="p-6 text-center text-slate-400">Sube una foto de libreta o presiona <strong>"⚡ Escanear Muestra Sem 49"</strong>.</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- SUB 4: SIMULADOR GEMELO DIGITAL + 651 PRECIOS -->
      <div id="own-panel-sim" class="hidden grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-4 card p-5 space-y-4">
          <h3 class="text-sm font-bold text-white">🧮 Simulador Gemelo Digital (90 días)</h3>
          <div class="space-y-3 text-xs">
            <div>
              <div class="flex justify-between mb-1"><span>Descuento promocional</span><strong id="own-sim-disc-v">5%</strong></div>
              <input id="own-sim-disc" type="range" min="0" max="20" value="5" class="w-full" />
            </div>
            <div>
              <div class="flex justify-between mb-1"><span>Compra stock Bodega Atotonilco</span><strong id="own-sim-stock-v">$25,000</strong></div>
              <input id="own-sim-stock" type="range" min="0" max="80000" step="5000" value="25000" class="w-full" />
            </div>
            <div>
              <div class="flex justify-between mb-1"><span>Ventas por semana</span><strong id="own-sim-units-v">16 pzas/sem</strong></div>
              <input id="own-sim-units" type="range" min="6" max="32" value="16" class="w-full" />
            </div>
          </div>
          <div class="grid grid-cols-2 gap-2 pt-2 border-t border-white/10">
            <div class="p-3 rounded-xl bg-slate-900/60 border border-white/10">
              <div class="text-xs text-slate-400">Utilidad 90d</div>
              <div id="own-sim-profit" class="text-lg font-bold text-emerald-300 tabular-nums">$0</div>
            </div>
            <div class="p-3 rounded-xl bg-slate-900/60 border border-white/10">
              <div class="text-xs text-slate-400">Liquidez</div>
              <div id="own-sim-risk" class="text-sm font-bold text-emerald-300 mt-1">Sana</div>
            </div>
          </div>
        </div>

        <div class="lg:col-span-8 card p-5 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-sm font-bold text-white">💲 Explorador Oficial: 651 Precios ADG 2026</h3>
            <input id="own-price-search" type="search" placeholder="Buscar clave, modelo, línea (CARLA, ONIX, CHO)..." class="min-h-[40px] px-3 py-1.5 text-base sm:text-xs rounded-xl bg-slate-900 border border-white/15 text-white w-full sm:w-64" />
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button type="button" data-pcat="ALL" class="own-pcat-btn btn-neon px-2.5 py-1 text-xs">Todos</button>
            <button type="button" data-pcat="COM" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Comedores/Cómodas</button>
            <button type="button" data-pcat="CAB" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Cabeceras</button>
            <button type="button" data-pcat="LIB" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Libreros</button>
            <button type="button" data-pcat="BUR" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Burós</button>
            <button type="button" data-pcat="ANOM" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">⚠️ Anomalías / Revisión</button>
          </div>
          <div class="overflow-x-auto border border-white/10 rounded-xl max-h-96 overflow-y-auto">
            <table class="w-full text-left border-collapse min-w-[520px]">
              <thead class="sticky top-0 bg-slate-950 border-b border-white/10 text-xs text-slate-400">
                <tr>
                  <th class="p-2.5">Clave</th>
                  <th class="p-2.5">Mueble &amp; Medidas</th>
                  <th class="p-2.5">Línea</th>
                  <th class="p-2.5">Precio Tienda</th>
                  <th class="p-2.5">Est. Costo (62%)</th>
                </tr>
              </thead>
              <tbody id="own-price-tbody" class="text-xs divide-y divide-white/10"></tbody>
            </table>
          </div>
          <div id="own-price-foot" class="text-xs text-slate-400"></div>
        </div>
      </div>

      <!-- SUB 5: ESTUDIO DE AGENTES AUTÓNOMOS 24/7 (7 INTEGRADOS + VENDEDOR PÚBLICO IA + 3 COPILOTOS DE PERFIL + PERSONALIZADOS CRUD) -->
      <div id="own-panel-agents" class="hidden space-y-5">
        <div class="card p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm sm:text-base font-bold text-white">🧠 Estudio de Agentes 24/7 · <span id="own-agents-title-count">11</span> Agentes Especializados (Hora Tlaxcala)</h3>
            <p class="text-xs text-slate-400">Edita en vivo horarios, prompts de Gemini, umbrales, IA activa y canales de los 7 agentes operativos, el Vendedor Público IA (Catálogo Digital), los 3 copilotos de perfil (Administradora, Matriz, Chofer David) y tus agentes personalizados. Precios, descuentos y dinero siempre requieren tu confirmación manual.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <button type="button" id="own-btn-new-agent" class="btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-bold border border-cyan-400/40 text-cyan-200">+ Crear Agente Personalizado</button>
            <button type="button" id="own-btn-run-all-agents" class="btn-neon min-h-[42px] px-4 py-2 text-xs">⚡ Ejecutar Todos Ahora</button>
          </div>
        </div>

        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <h4 class="text-xs sm:text-sm font-bold text-cyan-300 uppercase tracking-wider">⚡ Agentes Operativos 24/7 y Personalizados</h4>
          </div>
          <div id="own-agents-grid" class="grid grid-cols-1 md:grid-cols-2 gap-4"></div>
        </div>

        <div class="space-y-3 pt-2 border-t border-white/10">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 class="text-xs sm:text-sm font-bold text-amber-300 uppercase tracking-wider">👥 Copilotos de Perfiles Especializados (Editables en Vivo)</h4>
              <p class="text-xs text-slate-400">Lo que modifiques aquí (prompt, umbrales, activar/pausar) se aplica al instante en las pantallas de la Lic. Administradora, Vendedora Matriz y David Altamirano — manteniendo el bloqueo total de utilidades privadas.</p>
            </div>
          </div>
          <div id="own-role-agents-grid" class="grid grid-cols-1 md:grid-cols-3 gap-4"></div>
        </div>

        <div class="card p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-bold text-white">📜 Historial Enriquecido de Ejecuciones (<code>agent_runs</code>)</h3>
            <button type="button" id="own-btn-refresh-agents" class="btn-secondary min-h-[38px] px-3 py-1 rounded-lg text-xs">↻ Actualizar</button>
          </div>
          <div id="own-agent-runs-list" class="space-y-2 max-h-96 overflow-y-auto pr-1 text-xs"></div>
        </div>
      </div>
    `;

    mountAgentEditorModal();
    bindEvents();
    return container;
  }

  function mountAgentEditorModal() {
    if (document.getElementById('own-agent-modal')) return;
    const modal = document.createElement('div');
    modal.id = 'own-agent-modal';
    modal.className = 'hidden fixed inset-0 z-[9800] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto';
    modal.innerHTML = `
      <form id="own-agent-form" class="bg-slate-900 border border-white/15 rounded-2xl max-w-xl w-full p-5 space-y-4 my-auto max-h-[92vh] overflow-y-auto text-white">
        <div class="flex items-center justify-between border-b border-white/10 pb-3">
          <div>
            <h3 id="own-ag-modal-title" class="text-base font-bold">⚙️ Configurar Agente</h3>
            <p class="text-xs text-slate-400">Zona horaria: America/Mexico_City (Tlaxcala). Precios, dinero y privacidad de márgenes están siempre protegidos.</p>
          </div>
          <button type="button" id="own-ag-modal-close" class="min-h-[40px] px-3 py-1.5 rounded-lg bg-white/10 text-xs font-bold cursor-pointer">✕</button>
        </div>

        <input type="hidden" id="own-ag-id" />
        <div class="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
          <div>
            <label class="block text-slate-300 font-semibold mb-1">Ícono</label>
            <input id="own-ag-icon" type="text" value="🤖" maxlength="4" class="w-full min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
          <div class="sm:col-span-3">
            <label class="block text-slate-300 font-semibold mb-1">Nombre del Agente *</label>
            <input id="own-ag-name" type="text" required placeholder="Ej: Agente Promos Temporada" class="w-full min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
        </div>

        <div class="text-xs">
          <label class="block text-slate-300 font-semibold mb-1">Rol / Objetivo *</label>
          <input id="own-ag-role" type="text" required placeholder="Qué revisa y qué alertas genera..." class="w-full min-h-[42px] px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div>
            <label class="block text-slate-300 font-semibold mb-1">Autonomía</label>
            <select id="own-ag-autonomy" class="w-full min-h-[42px] px-2.5 py-2 rounded-xl bg-slate-950 border border-white/15 text-white">
              <option value="Solo Informe">Solo Informe</option>
              <option value="Supervisado">Supervisado</option>
              <option value="Autónomo">Autónomo (seguro)</option>
            </select>
          </div>
          <div>
            <label class="block text-slate-300 font-semibold mb-1">Horario (Etiqueta)</label>
            <input id="own-ag-sched-label" type="text" value="Diario 09:00" class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
          <div>
            <label class="block text-slate-300 font-semibold mb-1">Cron (Hora Tlaxcala)</label>
            <input id="own-ag-sched-cron" type="text" value="0 9 * * *" class="w-full min-h-[42px] px-3 py-2 font-mono rounded-xl bg-slate-950 border border-white/15 text-white" />
          </div>
        </div>

        <div id="own-ag-scope-wrap" class="text-xs">
          <label class="block text-slate-300 font-semibold mb-1">Área de Datos (Scope)</label>
          <select id="own-ag-scope" class="w-full min-h-[42px] px-2.5 py-2 rounded-xl bg-slate-950 border border-white/15 text-white">
            <option value="custom">General / Operativo ERP</option>
            <option value="finanzas">Finanzas y Utilidad</option>
            <option value="ventas">Ventas y Marketing</option>
            <option value="inventario">Inventario y Traspasos</option>
            <option value="logistica">Logística Nissan Pickup</option>
            <option value="catalogo">Catálogo y 651 Precios</option>
            <option value="cobranza">Cobranza y Apartados</option>
            <option value="taller">Taller MSF, Bodega y Vidrios</option>
            <option value="perfil_admin">Copiloto Lic. Administradora</option>
            <option value="perfil_matriz">Copiloto Vendedora Matriz</option>
            <option value="perfil_chofer">Copiloto Chofer David</option>
            <option value="public_advisor">Vendedor Público IA (Catálogo Digital)</option>
          </select>
        </div>

        <div id="own-pub-fields-wrap" class="hidden p-3.5 rounded-xl bg-cyan-500/10 border border-cyan-400/35 space-y-3 text-xs">
          <div class="font-bold text-cyan-300">🛍️ Configuración en Vivo · Vendedor Público IA (Catálogo Digital)</div>
          <div>
            <label class="block text-slate-200 font-semibold mb-1">Mensaje de Bienvenida Público</label>
            <textarea id="own-pub-welcome" rows="2" placeholder="Consulta nuestros 651 Precios de Tienda oficiales, aparta con 30% o visualiza un mueble en tu habitación." class="w-full px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white"></textarea>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div>
              <label class="block text-slate-200 font-semibold mb-1">% Apartado Público</label>
              <input id="own-pub-layaway-pct" type="number" min="5" max="90" value="30" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white font-bold" />
            </div>
            <div>
              <label class="block text-slate-200 font-semibold mb-1">WhatsApp Comercial</label>
              <input id="own-pub-whatsapp" type="text" placeholder="522411234567" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white font-mono" />
            </div>
            <div>
              <label class="block text-slate-200 font-semibold mb-1">Máx. Recomendaciones</label>
              <input id="own-pub-max-recs" type="number" min="1" max="12" value="6" class="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-950 border border-white/15 text-white font-bold" />
            </div>
          </div>
          <label class="inline-flex items-center gap-2 font-semibold text-emerald-300">
            <input id="own-pub-try-in-room" type="checkbox" checked /> 🏠 Activar "Pruébalo en tu Sala" (Try-in-Room) en el catálogo público
          </label>
          <div class="pt-2 border-t border-white/10 space-y-1.5">
            <label class="block text-[11px] font-semibold text-slate-300">🧪 Probar consulta en vivo como cliente</label>
            <div class="flex gap-2">
              <input id="own-pub-test-q" type="text" placeholder="Ej: Busco Buffet Carla Melamina" class="flex-1 min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white text-xs" />
              <button type="button" id="own-pub-test-btn" class="btn-secondary min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-bold">Probar</button>
            </div>
            <div id="own-pub-test-out" class="hidden p-2.5 rounded-lg bg-slate-950 border border-white/10 text-[11px] text-slate-200"></div>
          </div>
        </div>

        <div class="text-xs">
          <label class="block text-slate-300 font-semibold mb-1">Instrucciones / Prompt Personalizado para Gemini</label>
          <textarea id="own-ag-prompt" rows="4" placeholder="Instrucciones específicas de tono, prioridad, reglas del negocio o enfoque..." class="w-full px-3 py-2 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white"></textarea>
        </div>

        <div class="text-xs">
          <label class="block text-slate-300 font-semibold mb-1">Umbrales / Parámetros (JSON opcional)</label>
          <textarea id="own-ag-thresholds" rows="2" placeholder='{"priceToleranceMxn": 0}' class="w-full px-3 py-2 font-mono text-xs rounded-xl bg-slate-950 border border-white/15 text-cyan-200"></textarea>
          <p class="text-[11px] text-slate-400 mt-1">Ej: <code>{"maxVolM3": 14.5, "minKmPerLiter": 7.5}</code> o <code>{"priceToleranceMxn": 0}</code></p>
        </div>

        <div class="text-xs space-y-2">
          <label class="inline-flex items-center gap-2 font-semibold text-cyan-300">
            <input id="own-ag-ai-enabled" type="checkbox" checked /> ✨ Activar síntesis con Gemini IA (si se desactiva, usa solo resumen SQLite exacto)
          </label>
          <span class="block text-slate-300 font-semibold">Canales de Notificación</span>
          <div class="flex flex-wrap gap-3">
            <label class="inline-flex items-center gap-1.5"><input id="own-ag-ch-push" type="checkbox" checked /> 🔔 Web Push</label>
            <label class="inline-flex items-center gap-1.5"><input id="own-ag-ch-email" type="checkbox" /> 📧 Correo</label>
            <label class="inline-flex items-center gap-1.5"><input id="own-ag-ch-decisions" type="checkbox" checked /> ⚡ Tarjetas Decisión</label>
            <label class="inline-flex items-center gap-1.5"><input id="own-ag-ch-wa" type="checkbox" /> 📲 Enlaces WhatsApp</label>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
          <button type="button" id="own-ag-cancel" class="btn-secondary min-h-[42px] px-4 py-2 rounded-xl text-xs font-semibold">Cancelar</button>
          <button type="submit" id="own-ag-save" class="btn-neon min-h-[42px] px-5 py-2 text-xs font-extrabold">💾 Guardar Agente</button>
        </div>
      </form>
    `;
    document.body.appendChild(modal);

    const closeModal = () => modal.classList.add('hidden');
    document.getElementById('own-ag-modal-close').addEventListener('click', closeModal);
    document.getElementById('own-ag-cancel').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal(); });

    document.getElementById('own-pub-test-btn')?.addEventListener('click', async () => {
      const q = (document.getElementById('own-pub-test-q')?.value || '').trim() || 'Buffet Carla Melamina';
      const out = document.getElementById('own-pub-test-out');
      if (!out) return;
      out.classList.remove('hidden');
      out.textContent = '⏳ Probando respuesta en vivo del Vendedor Público IA...';
      try {
        const r = await fetch('/api/public/ai-advisor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: q })
        });
        const data = await r.json();
        const recs = Array.isArray(data.recommendations) ? data.recommendations : [];
        out.innerHTML = `<div class="text-white font-semibold">${esc(data.reply || '')}</div>` +
          (recs.length ? `<div class="mt-1 text-cyan-300">${recs.slice(0, 3).map((x) => `${esc(x.clave)} (${esc(mxn(x.precio))} · Aparta ${x.layawayPct || 30}%: ${esc(mxn(x.layawayDeposit || x.layaway30))})`).join(' | ')}</div>` : '');
      } catch (err) {
        out.textContent = `Error: ${err.message}`;
      }
    });

    document.getElementById('own-agent-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById('own-ag-save');
      const id = document.getElementById('own-ag-id').value.trim();
      let parsedThresholds = {};
      const rawThr = (document.getElementById('own-ag-thresholds')?.value || '').trim();
      if (rawThr) {
        try {
          parsedThresholds = JSON.parse(rawThr);
          if (!parsedThresholds || typeof parsedThresholds !== 'object' || Array.isArray(parsedThresholds)) {
            throw new Error('Los umbrales deben ser un objeto JSON válido.');
          }
        } catch (parseErr) {
          toast(`JSON inválido en Umbrales: ${parseErr.message}`, 'error');
          return;
        }
      }
      if (id === 'public_advisor') {
        parsedThresholds = {
          ...parsedThresholds,
          welcomeMessage: (document.getElementById('own-pub-welcome')?.value || '').trim(),
          layawayPct: Math.min(90, Math.max(5, Number(document.getElementById('own-pub-layaway-pct')?.value) || 30)),
          whatsappPhone: (document.getElementById('own-pub-whatsapp')?.value || '').replace(/\D/g, ''),
          maxRecommendations: Math.min(12, Math.max(1, Number(document.getElementById('own-pub-max-recs')?.value) || 6)),
          enableTryInRoom: !!document.getElementById('own-pub-try-in-room')?.checked
        };
      }
      const payload = {
        icon: document.getElementById('own-ag-icon').value.trim() || '🤖',
        name: document.getElementById('own-ag-name').value.trim(),
        role: document.getElementById('own-ag-role').value.trim(),
        autonomy_mode: document.getElementById('own-ag-autonomy').value,
        schedule_label: document.getElementById('own-ag-sched-label').value.trim(),
        schedule_cron: document.getElementById('own-ag-sched-cron').value.trim(),
        data_scope: document.getElementById('own-ag-scope').value,
        system_prompt: document.getElementById('own-ag-prompt').value.trim(),
        thresholds: parsedThresholds,
        ai_enabled: document.getElementById('own-ag-ai-enabled').checked,
        channels: {
          push: document.getElementById('own-ag-ch-push').checked,
          email: document.getElementById('own-ag-ch-email').checked,
          decisions: document.getElementById('own-ag-ch-decisions').checked,
          whatsapp: document.getElementById('own-ag-ch-wa').checked
        }
      };
      if (saveBtn) saveBtn.disabled = true;
      try {
        const res = id
          ? await api(`/api/agents/${encodeURIComponent(id)}/config`, { method: 'PUT', body: JSON.stringify(payload) })
          : await api('/api/agents', { method: 'POST', body: JSON.stringify(payload) });
        renderAgents(res);
        if (id === 'public_advisor') window.ADG_PUBLIC_AI?.refreshConfig?.();
        closeModal();
        toast(id ? '✅ Configuración de agente actualizada en vivo.' : '✅ Agente personalizado creado y programado en hora Tlaxcala.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function openAgentModal(agent = null) {
    mountAgentEditorModal();
    const modal = document.getElementById('own-agent-modal');
    const isEdit = !!agent;
    const isPub = isEdit && agent.agent_id === 'public_advisor';
    document.getElementById('own-ag-modal-title').textContent = isEdit ? `⚙️ Editar: ${agent.name}` : '➕ Crear Agente Personalizado';
    document.getElementById('own-ag-id').value = isEdit ? agent.agent_id : '';
    document.getElementById('own-ag-icon').value = isEdit ? (agent.icon || '🤖') : '🎯';
    document.getElementById('own-ag-name').value = isEdit ? (agent.name || '') : '';
    document.getElementById('own-ag-role').value = isEdit ? (agent.role || '') : '';
    document.getElementById('own-ag-autonomy').value = isEdit ? (agent.autonomy_mode || 'Supervisado') : 'Supervisado';
    document.getElementById('own-ag-sched-label').value = isEdit ? (agent.schedule_label || 'Diario 09:00') : 'Diario 11:00';
    document.getElementById('own-ag-sched-cron').value = isEdit ? (agent.schedule_cron || '0 9 * * *') : '0 11 * * *';
    document.getElementById('own-ag-scope').value = isEdit ? (agent.data_scope || 'custom') : 'custom';
    document.getElementById('own-ag-scope-wrap').classList.toggle('hidden', isEdit && !agent.is_custom);
    document.getElementById('own-ag-prompt').value = isEdit ? (agent.system_prompt || '') : '';
    const thr = (isEdit && agent.thresholds) || {};
    document.getElementById('own-ag-thresholds').value = isEdit ? JSON.stringify(thr, null, 0) : '{}';
    document.getElementById('own-ag-ai-enabled').checked = isEdit ? agent.ai_enabled !== false : true;

    const pubWrap = document.getElementById('own-pub-fields-wrap');
    if (pubWrap) {
      pubWrap.classList.toggle('hidden', !isPub);
      if (isPub) {
        const wEl = document.getElementById('own-pub-welcome');
        const pEl = document.getElementById('own-pub-layaway-pct');
        const waEl = document.getElementById('own-pub-whatsapp');
        const mrEl = document.getElementById('own-pub-max-recs');
        const tryEl = document.getElementById('own-pub-try-in-room');
        const outEl = document.getElementById('own-pub-test-out');
        if (wEl) wEl.value = thr.welcomeMessage || 'Consulta nuestros 651 Precios de Tienda oficiales, aparta con 30% o visualiza un mueble en tu habitación.';
        if (pEl) pEl.value = Number(thr.layawayPct) || 30;
        if (waEl) waEl.value = thr.whatsappPhone || '';
        if (mrEl) mrEl.value = Number(thr.maxRecommendations) || 6;
        if (tryEl) tryEl.checked = thr.enableTryInRoom !== false;
        if (outEl) { outEl.classList.add('hidden'); outEl.innerHTML = ''; }
      }
    }

    const ch = (isEdit && agent.channels) || { push: true, email: false, decisions: true, whatsapp: false };
    document.getElementById('own-ag-ch-push').checked = !!ch.push;
    document.getElementById('own-ag-ch-email').checked = !!ch.email;
    document.getElementById('own-ag-ch-decisions').checked = ch.decisions !== false;
    document.getElementById('own-ag-ch-wa').checked = !!ch.whatsapp;
    modal.classList.remove('hidden');
  }

  function switchOwnerSubTab(sub) {
    ownerSubTab = sub;
    document.querySelectorAll('.own-sub-btn').forEach((b) => {
      const act = b.dataset.ownSub === sub;
      b.className = act
        ? 'own-sub-btn btn-neon min-h-[42px] px-3.5 py-2 text-xs whitespace-nowrap'
        : 'own-sub-btn btn-secondary min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap';
    });
    ['command', 'agents', 'jarvis', 'batch', 'sim'].forEach((k) => {
      const el = document.getElementById('own-panel-' + k);
      if (el) el.classList.toggle('hidden', k !== ownerSubTab);
    });
    if (ownerSubTab === 'agents') loadAgents();
    if (ownerSubTab === 'jarvis') loadJarvisHistory();
    if (ownerSubTab === 'sim') { updateSim(); loadPrices(); }
  }

  function bindEvents() {
    document.querySelectorAll('.own-unit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ownerUnit = btn.dataset.ownUnit;
        document.querySelectorAll('.own-unit-btn').forEach((b) => {
          b.className = b === btn
            ? 'own-unit-btn btn-neon min-h-[40px] px-3 py-1.5 text-xs'
            : 'own-unit-btn btn-secondary min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold';
        });
        loadSummary();
      });
    });

    document.querySelectorAll('.own-sub-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchOwnerSubTab(btn.dataset.ownSub));
    });

    document.getElementById('own-btn-new-agent')?.addEventListener('click', () => openAgentModal(null));
    document.getElementById('own-btn-refresh-agents')?.addEventListener('click', loadAgents);
    document.getElementById('own-btn-run-all-agents')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        toast('Ejecutando todos los agentes activos (SQLite + Gemini)...', 'info');
        const res = await api('/api/agents/run-all', { method: 'POST', body: '{}' });
        renderAgents(res);
        loadSummary();
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        toast(`✅ ${(res.results || []).length} agentes completaron su auditoría.`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('own-panel-agents')?.addEventListener('click', async (e) => {
      const runBtn = e.target.closest('.own-agent-run');
      if (runBtn) {
        const id = runBtn.dataset.agentId;
        runBtn.disabled = true;
        try {
          const res = await api(`/api/agents/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
          renderAgents(res);
          loadSummary();
          if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
          toast(`✅ ${res.result.name}: ${res.result.findings} hallazgo(s).`, 'success');
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          runBtn.disabled = false;
        }
        return;
      }

      const editBtn = e.target.closest('.own-agent-edit');
      if (editBtn) {
        const agent = (lastAgentsData.agents || []).find((a) => a.agent_id === editBtn.dataset.agentId);
        if (agent) openAgentModal(agent);
        return;
      }

      const delBtn = e.target.closest('.own-agent-delete');
      if (delBtn) {
        const id = delBtn.dataset.agentId;
        if (!window.confirm('¿Eliminar este agente personalizado?')) return;
        try {
          const res = await api(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
          renderAgents(res);
          toast('Agente personalizado eliminado.', 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const toggleBtn = e.target.closest('.own-agent-toggle');
      if (toggleBtn) {
        const id = toggleBtn.dataset.agentId;
        const nextEnabled = toggleBtn.dataset.nextEnabled === '1';
        try {
          const res = await api(`/api/agents/${encodeURIComponent(id)}/config`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: nextEnabled })
          });
          renderAgents(res);
          toast(`Agente ${nextEnabled ? 'activado' : 'pausado'}.`, 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const modeBtn = e.target.closest('.own-agent-mode');
      if (modeBtn) {
        const id = modeBtn.dataset.agentId;
        const modes = ['Solo Informe', 'Supervisado', 'Autónomo'];
        const curIdx = modes.indexOf(modeBtn.dataset.curMode);
        const nextMode = modes[(curIdx + 1) % modes.length];
        try {
          const res = await api(`/api/agents/${encodeURIComponent(id)}/config`, {
            method: 'PUT',
            body: JSON.stringify({ autonomy_mode: nextMode })
          });
          renderAgents(res);
          toast(`Modo cambiado a ${nextMode}.`, 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      // 1-Click Actionable Findings
      const findBtn = e.target.closest('.own-finding-act');
      if (findBtn) {
        const type = findBtn.dataset.actType;
        let payload = {};
        try { payload = JSON.parse(decodeURIComponent(findBtn.dataset.actPayload || '%7B%7D')); } catch (_) {}
        if (type === 'copy_text' && payload.text) {
          navigator.clipboard?.writeText(payload.text).catch(() => {});
          toast('📋 Copy copiado al portapapeles.', 'success');
        } else if (type === 'whatsapp' && payload.url) {
          window.open(payload.url, '_blank', 'noopener');
        } else if (type === 'ask_jarvis' && payload.prompt) {
          switchOwnerSubTab('jarvis');
          sendJarvis(payload.prompt);
        } else if (type === 'edit_price') {
          switchOwnerSubTab('command');
          toast(`Revisa la tarjeta de precio para ${payload.clave || ''} en Decisiones Pendientes.`, 'info');
        } else if (type === 'edit_agent') {
          const targetId = payload.agent_id || payload.agentId || 'public_advisor';
          const ag = (lastAgentsData.agents || []).find((a) => a.agent_id === targetId);
          if (ag) openAgentModal(ag);
        } else if (type === 'open_catalog') {
          bridge()?.switchTab?.('catalogs');
        } else if (type === 'open_replenishments') {
          bridge()?.switchTab?.('admin_exec');
        } else if (type === 'open_matriz') {
          bridge()?.switchTab?.('matriz_copilot');
        } else if (type === 'open_driver') {
          bridge()?.switchTab?.('driver_copilot');
        } else if (type === 'create_transfer') {
          switchOwnerSubTab('jarvis');
          sendJarvis(`Crea traspaso ${payload.sku || ''}`);
        }
      }
    });

    document.getElementById('own-btn-refresh')?.addEventListener('click', loadSummary);
    document.getElementById('own-btn-quick-sale')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await api('/api/owner/quick-sale', {
          method: 'POST',
          body: JSON.stringify({
            unit: ownerUnit === 'Matriz' ? 'Matriz' : 'Sucursal',
            summaryUnit: ownerUnit,
            amount: 21380,
            cost: 13800,
            title: 'COM-N-107 · Comedor Carla CON 6 Sillas',
            method: 'Transferencia'
          })
        });
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        renderSummary(res.summary);
        toast('Venta registrada en SQLite y repartida en tus 4 bolsas.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('own-decisions-list')?.addEventListener('click', async (e) => {
      const resBtn = e.target.closest('.own-dec-resolve');
      if (resBtn) {
        const decId = resBtn.dataset.decId;
        const card = resBtn.closest('[data-dec-card]');
        const priceInp = card?.querySelector('.own-dec-new-price');
        const bodyObj = priceInp ? { newPrice: Number(priceInp.value) || 0, summaryUnit: ownerUnit } : { summaryUnit: ownerUnit };
        resBtn.disabled = true;
        try {
          const res = await api(`/api/owner/decisions/${encodeURIComponent(decId)}/resolve`, {
            method: 'POST',
            body: JSON.stringify(bodyObj)
          });
          if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
          renderSummary(res.summary);
          toast(res.feedback || 'Decisión aplicada en SQLite.', 'success');
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          resBtn.disabled = false;
        }
        return;
      }
      const rejBtn = e.target.closest('.own-dec-reject');
      if (rejBtn) {
        const decId = rejBtn.dataset.decId;
        rejBtn.disabled = true;
        try {
          const res = await api(`/api/owner/decisions/${encodeURIComponent(decId)}/reject`, {
            method: 'POST',
            body: JSON.stringify({ reason: 'Rechazada por el dueño desde Command Center', summaryUnit: ownerUnit })
          });
          if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
          renderSummary(res.summary);
          toast(res.feedback || 'Decisión rechazada.', 'info');
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          rejBtn.disabled = false;
        }
      }
    });

    // Jarvis v2
    document.querySelectorAll('.own-j-chip').forEach((c) => {
      c.addEventListener('click', () => sendJarvis(c.dataset.jp));
    });
    document.getElementById('own-jarvis-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = document.getElementById('own-jarvis-input');
      const val = inp.value.trim();
      if (!val) return;
      inp.value = '';
      sendJarvis(val);
    });
    document.getElementById('own-jarvis-clear')?.addEventListener('click', async () => {
      try {
        await api('/api/owner/jarvis/history', { method: 'DELETE' });
        jarvisHistory = [DEFAULT_JARVIS_WELCOME];
        renderJarvis();
        toast('Historial de Jarvis limpiado.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    document.getElementById('own-jarvis-chat')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.own-j-confirm-btn');
      if (!btn) return;
      const actionId = btn.dataset.actionId;
      const confirm = btn.dataset.confirm === '1';
      btn.disabled = true;
      try {
        const res = await api('/api/owner/jarvis/confirm', {
          method: 'POST',
          body: JSON.stringify({ actionId, confirm, unit: ownerUnit })
        });
        if (Array.isArray(res.history)) jarvisHistory = [DEFAULT_JARVIS_WELCOME, ...res.history];
        renderJarvis();
        if (res.summary) renderSummary(res.summary);
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        toast(confirm ? '✅ Acción confirmada y guardada.' : 'Acción cancelada sin cambios.', confirm ? 'success' : 'info');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
    document.getElementById('own-btn-mic')?.addEventListener('click', () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        toast('Tu navegador no soporta dictado directo; escribe tu consulta abajo.', 'info');
        return;
      }
      const rec = new SR();
      rec.lang = 'es-MX';
      toast('🎤 Escuchando... dicta tu comando (se previsualizará antes de enviar).', 'info');
      rec.onresult = (ev) => {
        const txt = ev.results?.[0]?.[0]?.transcript || '';
        const inp = document.getElementById('own-jarvis-input');
        if (txt && inp) {
          inp.value = txt;
          inp.focus();
          toast('Dictado listo en la caja: revisa y presiona Enviar.', 'success');
        }
      };
      rec.onerror = () => toast('No se pudo capturar audio.', 'error');
      rec.start();
    });

    // Batch OCR
    document.getElementById('own-btn-batch-sample')?.addEventListener('click', () => runBatchScan(null));
    document.getElementById('own-batch-file')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) runBatchScan(f);
    });
    document.getElementById('own-btn-batch-commit')?.addEventListener('click', commitBatchRows);

    // Simulator & Prices
    ['own-sim-disc', 'own-sim-stock', 'own-sim-units'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', updateSim);
    });
    document.getElementById('own-price-search')?.addEventListener('input', (e) => {
      priceQuery = e.target.value;
      loadPrices();
    });
    document.querySelectorAll('.own-pcat-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        priceCat = btn.dataset.pcat;
        document.querySelectorAll('.own-pcat-btn').forEach((b) => {
          b.className = b === btn ? 'own-pcat-btn btn-neon px-2.5 py-1 text-xs' : 'own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs';
        });
        loadPrices();
      });
    });
  }

  async function loadSummary() {
    try {
      const res = await api(`/api/owner/summary?unit=${encodeURIComponent(ownerUnit)}`);
      renderSummary(res.summary);
    } catch (err) {
      toast(`Error cargando Modo Dueño: ${err.message}`, 'error');
    }
  }

  function renderSummary(s) {
    if (!s) return;
    lastSummary = s;
    const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    setTxt('own-free-cash', mxn(s.freeCash));
    setTxt('own-margin-badge', `${s.netMarginPct}% neto`);
    setTxt('own-gross-sales', mxn(s.grossIn));
    setTxt('own-tx-count', `${s.txCount} movs`);
    setTxt('own-pay-split', `Efec ${mxn(s.paymentSplit.cashIn)} · SPEI ${mxn(s.paymentSplit.speiIn)} · Tarj ${mxn(s.paymentSplit.cardIn)}`);
    setTxt('own-receivables', mxn(s.receivables));
    setTxt('own-overdue-badge', `${s.overdueCount} alertas`);
    setTxt('own-reserve', mxn(s.totalReserve));
    setTxt('own-reserve-detail', `Taller ${mxn(s.workshopCost)} · Gas ${mxn(s.fuelTotal)} · Res ${mxn(s.taxReserve)}`);

    const base = Math.max(s.grossIn, 1);
    const bars = [
      { label: '1. Ganancia Libre Real (Tu bolsillo)', val: s.freeCash, cls: 'bg-emerald-400' },
      { label: '2. Reposición a Talleres / Carpinteros', val: s.workshopCost, cls: 'bg-cyan-400' },
      { label: '3. Gastos Operativos + Gasolina Nissan', val: s.opExpenses + s.fuelTotal, cls: 'bg-amber-400' },
      { label: '4. Reserva Fiscal / Contingencia (4%)', val: s.taxReserve, cls: 'bg-indigo-400' }
    ];
    const barsEl = document.getElementById('own-split-bars');
    if (barsEl) {
      barsEl.innerHTML = bars.map((b) => {
        const pct = Math.min(100, Math.round((b.val / base) * 100));
        return `
          <div class="space-y-1">
            <div class="flex justify-between text-xs text-slate-200">
              <span>${esc(b.label)}</span>
              <strong class="tabular-nums">${esc(mxn(b.val))} (${pct}%)</strong>
            </div>
            <div class="w-full h-2 rounded-full bg-white/10 overflow-hidden">
              <div class="h-full ${b.cls} rounded-full" style="width:${pct}%"></div>
            </div>
          </div>
        `;
      }).join('');
    }

    // Decisions (editable price + Approve + Reject)
    const decs = s.decisions || [];
    setTxt('own-dec-count', `${decs.length} pendientes`);
    const decList = document.getElementById('own-decisions-list');
    if (decList) {
      decList.innerHTML = !decs.length
        ? `<div class="p-4 rounded-xl bg-slate-900/50 border border-white/10 text-xs text-center text-slate-400">🎉 Cero pendientes por aprobar.</div>`
        : decs.map((d) => {
          let payload = {};
          try { payload = JSON.parse(d.payload_json || '{}'); } catch (_) {}
          const priceInputHtml = d.effect_type === 'fix_price'
            ? `<div class="flex items-center gap-2 pt-1">
                <label class="text-[11px] text-slate-300 shrink-0">Nuevo Precio Oficial:</label>
                <input type="number" min="100" step="10" value="${Number(payload.newPrice) || 0}" class="own-dec-new-price flex-1 min-h-[36px] px-2.5 py-1 text-xs font-bold rounded-lg bg-slate-950 border border-cyan-400/40 text-white" />
              </div>`
            : '';
          return `
            <div data-dec-card="${esc(d.id)}" class="p-3 rounded-xl bg-slate-900/60 border border-white/10 space-y-2">
              <div class="flex items-start justify-between gap-2">
                <span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">${esc(d.badge)}</span>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-dec-id="${esc(d.id)}" class="own-dec-resolve btn-neon min-h-[34px] px-2.5 py-1 text-xs">${esc(d.action_label)}</button>
                  <button type="button" data-dec-id="${esc(d.id)}" class="own-dec-reject min-h-[34px] px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/35 border border-rose-500/40 text-rose-200 text-xs font-bold cursor-pointer">✕ Rechazar</button>
                </div>
              </div>
              <div class="text-xs font-bold text-white">${esc(d.title)}</div>
              <p class="text-xs text-slate-400">${esc(d.detail)}</p>
              ${priceInputHtml}
            </div>
          `;
        }).join('');
    }

    // Recent transactions
    const txEl = document.getElementById('own-recent-tx');
    if (txEl) {
      txEl.innerHTML = (s.recentTransactions || []).map((t) => {
        const isPos = t.amount >= 0;
        return `
          <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <div class="font-bold text-white truncate">${esc(t.type)} · ${esc(t.client)}</div>
              <div class="text-slate-400 truncate">${esc(t.unit)} · ${esc(t.desc)} · ${esc(t.date)}</div>
            </div>
            <div class="font-bold tabular-nums shrink-0 ${isPos ? 'text-emerald-400' : 'text-rose-400'}">${isPos ? '+' : ''}${esc(mxn(t.amount))}</div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-400">Sin movimientos registrados aún.</p>`;
    }

    // Payables
    setTxt('own-payables-total', mxn(s.payablesPendingTotal || 0));
    setTxt('own-freight-prorate', `Flete prorrateado: ${mxn(s.freightPerDelivery || 0)} / entrega`);
    const payListEl = document.getElementById('own-payables-list');
    if (payListEl) {
      const pays = s.payables || [];
      payListEl.innerHTML = pays.map((p) => {
        const isPaid = p.status === 'Pagado';
        return `
          <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <div class="font-bold text-white truncate">${esc(p.supplier)}</div>
              <div class="text-slate-400 truncate">${esc(p.concept)} · Vence ${esc(p.due_date || '-')}</div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <strong class="tabular-nums ${isPaid ? 'text-emerald-400' : 'text-rose-300'}">${esc(mxn(p.amount))}</strong>
              ${!isPaid ? `<button type="button" data-pay-id="${esc(p.id)}" class="own-pay-btn min-h-[34px] px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-bold cursor-pointer">Pagar</button>` : '<span class="text-emerald-400 font-bold">✓</span>'}
            </div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-400">Sin cuentas por pagar registradas.</p>`;
      payListEl.querySelectorAll('.own-pay-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const r = await api(`/api/owner/payables/${encodeURIComponent(btn.dataset.payId)}/pay`, {
              method: 'PUT',
              body: JSON.stringify({ summaryUnit: ownerUnit })
            });
            renderSummary(r.summary);
            if (r.state && bridge()?.applyServerState) bridge().applyServerState(r.state);
            toast('Cuenta por pagar liquidada y registrada en gastos.', 'success');
          } catch (err) {
            toast(err.message, 'error');
          } finally {
            btn.disabled = false;
          }
        });
      });
    }

    // Chart.js bar chart
    const canvas = document.getElementById('own-finance-chart');
    if (canvas && window.Chart) {
      if (ownerChartInstance) ownerChartInstance.destroy();
      const bd = s.unitBreakdown || [];
      ownerChartInstance = new window.Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels: bd.map((x) => x.unit),
          datasets: [
            { label: 'Ingreso Cobrado', data: bd.map((x) => x.gross), backgroundColor: '#00f2fe', borderRadius: 6 },
            { label: 'Utilidad Libre', data: bd.map((x) => x.net), backgroundColor: '#10b981', borderRadius: 6 }
          ]
        },
        options: {
          responsive: true,
          plugins: { legend: { labels: { color: '#cbd5e1', font: { size: 11 } } } },
          scales: {
            x: { ticks: { color: '#cbd5e1' }, grid: { color: 'rgba(255,255,255,0.06)' } },
            y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.06)' } }
          }
        }
      });
    }
  }

  async function loadJarvisHistory() {
    renderJarvis();
    if (!jarvisLoaded) {
      try {
        const res = await api('/api/owner/jarvis/history');
        jarvisLoaded = true;
        jarvisHistory = Array.isArray(res.history) && res.history.length
          ? [DEFAULT_JARVIS_WELCOME, ...res.history]
          : [DEFAULT_JARVIS_WELCOME];
      } catch (_) {}
    }
    renderJarvis();
  }

  function renderJarvis() {
    const box = document.getElementById('own-jarvis-chat');
    if (!box) return;
    const list = jarvisHistory.length ? jarvisHistory : [DEFAULT_JARVIS_WELCOME];
    box.innerHTML = list.map((m) => {
      const isUser = m.who === 'user';
      const bodyHtml = isUser ? esc(m.text) : sanitizeJarvisHtml(m.text || esc(m.raw || ''));
      const pa = m.pendingAction;
      const pendingControls = pa && m.actionStatus === 'pending'
        ? `<div class="mt-2.5 pt-2 border-t border-white/15 flex flex-wrap gap-2">
            <button type="button" data-action-id="${esc(pa.actionId)}" data-confirm="1" class="own-j-confirm-btn min-h-[40px] px-3.5 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs cursor-pointer">✅ Confirmar (${esc(pa.label)})</button>
            <button type="button" data-action-id="${esc(pa.actionId)}" data-confirm="0" class="own-j-confirm-btn min-h-[40px] px-3.5 py-1.5 rounded-xl bg-rose-500/25 hover:bg-rose-500/40 border border-rose-400/50 text-rose-200 font-bold text-xs cursor-pointer">❌ Cancelar</button>
          </div>`
        : '';
      return `
        <div class="flex ${isUser ? 'justify-end' : 'justify-start'}">
          <div class="max-w-[90%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${isUser ? 'bg-cyan-400 text-slate-950 font-semibold' : 'bg-slate-900/80 border border-white/10 text-slate-100'}">
            ${!isUser ? `<div class="flex items-center justify-between gap-2 mb-1"><span class="font-bold text-cyan-300">🤖 Jarvis ADG</span>${m.model ? `<span class="text-[10px] text-slate-400">${esc(m.model)}</span>` : ''}</div>` : ''}
            <div>${bodyHtml}</div>
            ${pendingControls}
          </div>
        </div>
      `;
    }).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function sendJarvis(prompt) {
    const submitBtn = document.getElementById('own-jarvis-submit');
    jarvisHistory.push({ who: 'user', text: prompt });
    renderJarvis();
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await api('/api/owner/jarvis', {
        method: 'POST',
        body: JSON.stringify({ prompt, unit: ownerUnit })
      });
      if (Array.isArray(res.history) && res.history.length) {
        jarvisHistory = [DEFAULT_JARVIS_WELCOME, ...res.history];
      } else {
        jarvisHistory.push({ who: 'jarvis', text: res.reply, pendingAction: res.pendingAction, actionStatus: res.pendingAction ? 'pending' : '' });
      }
      renderJarvis();
      if (res.summary) renderSummary(res.summary);
      if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
    } catch (err) {
      jarvisHistory.push({ who: 'jarvis', text: `Error: ${esc(err.message)}` });
      renderJarvis();
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  async function runBatchScan(file) {
    const unit = document.getElementById('own-batch-unit')?.value || 'Sucursal';
    const tbody = document.getElementById('own-batch-tbody');
    tbody.innerHTML = `<tr><td colspan="7" class="p-6 text-center text-cyan-300 font-semibold">⏳ Leyendo hoja completa y validando contra 651 precios ADG...</td></tr>`;
    try {
      let res;
      if (file) {
        const fd = new FormData();
        fd.append('hoja', file);
        fd.append('unit', unit);
        res = await api('/api/owner/ocr-batch', { method: 'POST', body: fd });
      } else {
        res = await api('/api/owner/ocr-batch', { method: 'POST', body: JSON.stringify({ unit }) });
      }
      batchRows = res.rows || [];
      renderEditableBatchRows();
      toast(`Extraídos ${batchRows.length} renglones (${res.source}). Puedes editar antes de inyectar.`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderEditableBatchRows() {
    const tbody = document.getElementById('own-batch-tbody');
    const commitBtn = document.getElementById('own-btn-batch-commit');
    if (commitBtn) commitBtn.disabled = !batchRows.length;
    if (!batchRows.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="p-6 text-center text-slate-400">Sin renglones pendientes.</td></tr>`;
      return;
    }
    tbody.innerHTML = batchRows.map((r, idx) => {
      const badge = r.status === 'ok'
        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
        : r.status === 'warn'
        ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
        : 'bg-rose-500/20 text-rose-300 border-rose-500/30';
      return `
        <tr>
          <td class="p-2 font-semibold text-white">${esc(r.nota)}</td>
          <td class="p-2">${esc(r.type)}</td>
          <td class="p-2 font-mono text-cyan-300">${esc(r.sku || '-')}</td>
          <td class="p-2"><input data-b-idx="${idx}" data-b-field="desc" type="text" value="${esc(r.desc || '')}" class="own-batch-edit w-full px-2 py-1 text-xs rounded bg-slate-900 border border-white/10 text-white" /></td>
          <td class="p-2">${esc(r.method)}</td>
          <td class="p-2"><input data-b-idx="${idx}" data-b-field="amount" type="number" value="${Number(r.amount) || 0}" class="own-batch-edit w-24 px-2 py-1 text-xs font-bold rounded bg-slate-900 border border-white/10 text-white tabular-nums" /></td>
          <td class="p-2 flex items-center justify-between gap-1.5">
            <span class="px-2 py-0.5 rounded-full border font-semibold ${badge}">${esc(r.msg)}</span>
            <button type="button" data-b-del="${idx}" class="own-batch-del text-rose-400 font-bold px-1.5 cursor-pointer" title="Quitar renglón">✕</button>
          </td>
        </tr>
      `;
    }).join('');
    tbody.querySelectorAll('.own-batch-edit').forEach((inp) => {
      inp.addEventListener('change', () => {
        const i = Number(inp.dataset.bIdx);
        const f = inp.dataset.bField;
        if (!batchRows[i]) return;
        batchRows[i][f] = f === 'amount' ? Number(inp.value) || 0 : inp.value;
      });
    });
    tbody.querySelectorAll('.own-batch-del').forEach((btn) => {
      btn.addEventListener('click', () => {
        batchRows.splice(Number(btn.dataset.bDel), 1);
        renderEditableBatchRows();
      });
    });
  }

  async function commitBatchRows() {
    if (!batchRows.length) return;
    const unit = document.getElementById('own-batch-unit')?.value || 'Sucursal';
    const commitBtn = document.getElementById('own-btn-batch-commit');
    if (commitBtn) commitBtn.disabled = true;
    try {
      const res = await api('/api/owner/ocr-batch/commit', {
        method: 'POST',
        body: JSON.stringify({ unit, summaryUnit: ownerUnit, rows: batchRows })
      });
      if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
      if (res.summary) renderSummary(res.summary);
      batchRows = [];
      renderEditableBatchRows();
      toast(`✅ ${res.inserted} movimientos inyectados a SQLite (${unit}).`, 'success');
    } catch (err) {
      if (commitBtn) commitBtn.disabled = false;
      toast(err.message, 'error');
    }
  }

  function updateSim() {
    const disc = Number(document.getElementById('own-sim-disc')?.value || 5);
    const stockBuy = Number(document.getElementById('own-sim-stock')?.value || 25000);
    const units = Number(document.getElementById('own-sim-units')?.value || 16);
    const setT = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setT('own-sim-disc-v', `${disc}%`);
    setT('own-sim-stock-v', mxn(stockBuy));
    setT('own-sim-units-v', `${units} pzas/sem`);

    const avgTicket = 12800 * (1 - disc / 100);
    const netWeekly = units * (avgTicket - 8200) - 8500;
    const profit90 = Math.round(netWeekly * 12 - stockBuy * 0.25);
    setT('own-sim-profit', mxn(profit90));

    const riskEl = document.getElementById('own-sim-risk');
    if (riskEl) {
      const lowCash = 35000 - stockBuy + netWeekly * 2;
      if (lowCash < 0 || profit90 <= 0) {
        riskEl.textContent = 'Alto (Falta flujo)';
        riskEl.className = 'text-sm font-bold text-rose-400 mt-1';
      } else if (disc >= 13 || lowCash < 15000) {
        riskEl.textContent = 'Medio';
        riskEl.className = 'text-sm font-bold text-amber-300 mt-1';
      } else {
        riskEl.textContent = 'Sana';
        riskEl.className = 'text-sm font-bold text-emerald-300 mt-1';
      }
    }
  }

  async function loadPrices() {
    try {
      const res = await api(`/api/owner/prices?cat=${encodeURIComponent(priceCat)}&q=${encodeURIComponent(priceQuery)}`);
      const tbody = document.getElementById('own-price-tbody');
      if (!tbody) return;
      tbody.innerHTML = (res.items || []).map((p) => {
        const warn = Number(p.precio) > 50000 || Number(p.precio) < 500;
        const estCost = Math.round(Number(p.precio) * 0.62);
        return `
          <tr>
            <td class="p-2.5 font-mono font-bold text-cyan-300">${esc(p.clave || '-')}</td>
            <td class="p-2.5"><div class="font-semibold text-white">${esc(p.nombre || '')}</div><div class="text-slate-400">${esc(p.medidas || '-')} cm</div></td>
            <td class="p-2.5">${esc(p.linea || '-')}</td>
            <td class="p-2.5 font-bold tabular-nums ${warn ? 'text-rose-400' : 'text-emerald-300'}">${esc(mxn(p.precio))}</td>
            <td class="p-2.5 tabular-nums text-slate-400">${warn ? '⚠️ Revisar' : esc(mxn(estCost))}</td>
          </tr>
        `;
      }).join('');
      const foot = document.getElementById('own-price-foot');
      if (foot) foot.textContent = `Mostrando ${res.items.length} de ${res.filteredCount} coincidencias (Total: ${res.total} SKUs oficiales).`;
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAgents() {
    try {
      const res = await api('/api/agents/status');
      renderAgents(res);
    } catch (err) {
      toast(`Error cargando agentes: ${err.message}`, 'error');
    }
  }

  function renderAgents(data) {
    lastAgentsData = data || { agents: [], runs: [] };
    const grid = document.getElementById('own-agents-grid');
    const roleGrid = document.getElementById('own-role-agents-grid');
    const runsList = document.getElementById('own-agent-runs-list');
    if (!grid || !runsList) return;

    const agents = lastAgentsData.agents || [];
    const runs = lastAgentsData.runs || [];
    const ROLE_BADGES = {
      agente_admin: 'Perfil: Lic. Administradora',
      agente_matriz: 'Perfil: Vendedora Matriz',
      agente_chofer: 'Perfil: Conductor David'
    };

    const countBadge = document.getElementById('own-agents-count-badge');
    const titleCount = document.getElementById('own-agents-title-count');
    if (countBadge) countBadge.textContent = String(agents.length);
    if (titleCount) titleCount.textContent = String(agents.length);

    const renderCard = (a, isRoleCopilot) => {
      const active = !!a.enabled;
      const isPublicAdvisor = a.agent_id === 'public_advisor';
      const lastRun = a.last_run_at ? String(a.last_run_at).slice(0, 16).replace('T', ' ') : 'Sin ejecutar aún';
      const findings = Array.isArray(a.latest_findings) ? a.latest_findings : [];
      const details = Array.isArray(a.latest_details) ? a.latest_details : [];

      const findingButtonsHtml = findings.slice(0, 3).map((f) => {
        const sevBorder = f.severity === 'high' ? 'border-rose-500/40 bg-rose-500/10' : f.severity === 'medium' ? 'border-amber-500/40 bg-amber-500/10' : 'border-cyan-500/30 bg-cyan-500/10';
        const encPayload = encodeURIComponent(JSON.stringify(f.actionPayload || {}));
        return `
          <div class="p-2 rounded-lg border ${sevBorder} flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-bold text-white text-[11px] break-words">${esc(f.title)}</div>
              <div class="text-[10px] text-slate-300 break-words">${esc(f.detail)}</div>
            </div>
            ${f.actionType ? `<button type="button" data-act-type="${esc(f.actionType)}" data-act-payload="${encPayload}" class="own-finding-act min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-bold shrink-0 cursor-pointer">${esc(f.actionLabel || 'Abrir')}</button>` : ''}
          </div>
        `;
      }).join('');

      const roleTag = isRoleCopilot
        ? ` <span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 border border-amber-400/30">${esc(ROLE_BADGES[a.agent_id] || 'Copiloto')}</span>`
        : isPublicAdvisor
        ? ' <span class="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/25 text-cyan-200 border border-cyan-400/40">Catálogo Público 24/7</span>'
        : (a.is_custom ? ' <span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200">Custom</span>' : '');

      return `
        <div class="card p-4 space-y-3 flex flex-col justify-between ${isRoleCopilot ? 'border-amber-400/25' : (isPublicAdvisor ? 'border-cyan-400/40' : '')}">
          <div class="space-y-2.5">
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="text-2xl shrink-0">${esc(a.icon || '🤖')}</span>
                <div class="min-w-0">
                  <div class="text-sm font-bold text-white leading-snug">${esc(a.name)}${roleTag}</div>
                  <div class="text-[11px] text-slate-400">🕒 ${esc(a.schedule_label)} (Tlaxcala) · ${Number(a.runs_count) || 0} usos${a.ai_enabled === false ? ' · Solo SQL' : ' · ✨ Gemini'}</div>
                </div>
              </div>
              <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold shrink-0 ${active ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-700/60 text-slate-300 border border-white/10'}">
                ${active ? (isRoleCopilot ? 'Activo' : '24/7 Activo') : 'Pausado'}
              </span>
            </div>
            <p class="text-xs text-slate-300">${esc(a.role)}</p>
            <div class="p-3 rounded-xl bg-slate-900/70 border border-white/10 space-y-2 text-xs">
              <div class="flex items-center justify-between text-slate-400 text-[11px]">
                <span>Último reporte (${esc(lastRun)})${a.latest_ai_used ? ` · ✨ ${esc(a.latest_model || 'Gemini')}` : ''}</span>
                <span class="font-bold text-cyan-300">${Number(a.last_findings_count) || 0} hallazgo(s)</span>
              </div>
              <div class="text-white font-medium">${esc(a.last_summary)}</div>
              ${findingButtonsHtml ? `<div class="space-y-1.5 pt-1">${findingButtonsHtml}</div>` : (details.length ? `<ul class="pt-1 space-y-1 text-slate-300 list-disc pl-4">${details.slice(0, 3).map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '')}
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/10">
            <button type="button" data-agent-id="${esc(a.agent_id)}" class="own-agent-run btn-neon min-h-[36px] px-3 py-1 text-xs">▶ ${isRoleCopilot ? 'Probar' : 'Ejecutar'}</button>
            <button type="button" data-agent-id="${esc(a.agent_id)}" class="own-agent-edit btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-xs border border-cyan-400/35 text-cyan-200">⚙️ ${isRoleCopilot || isPublicAdvisor ? 'Editar Prompt / Reglas' : 'Editar'}</button>
            ${!isRoleCopilot ? `<button type="button" data-agent-id="${esc(a.agent_id)}" data-cur-mode="${esc(a.autonomy_mode)}" class="own-agent-mode btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-xs">Modo: ${esc(a.autonomy_mode)}</button>` : ''}
            <button type="button" data-agent-id="${esc(a.agent_id)}" data-next-enabled="${active ? '0' : '1'}" class="own-agent-toggle btn-secondary min-h-[36px] px-2.5 py-1 rounded-lg text-xs">${active ? '⏸ Pausar' : '▶ Activar'}</button>
            ${a.is_custom ? `<button type="button" data-agent-id="${esc(a.agent_id)}" class="own-agent-delete min-h-[36px] px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 text-xs font-bold cursor-pointer">🗑️</button>` : ''}
          </div>
        </div>
      `;
    };

    const roleCopilots = agents.filter((a) => ROLE_BADGES[a.agent_id]);
    const mainAgents = agents.filter((a) => !ROLE_BADGES[a.agent_id]);

    grid.innerHTML = mainAgents.map((a) => renderCard(a, false)).join('');
    if (roleGrid) {
      roleGrid.innerHTML = roleCopilots.map((a) => renderCard(a, true)).join('');
    }

    runsList.innerHTML = runs.length
      ? runs.map((r) => `
        <details class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10">
          <summary class="cursor-pointer flex items-center justify-between gap-2">
            <span class="font-bold text-cyan-300">${esc(r.agent_name)} · <span class="text-slate-400 font-normal">${esc(r.trigger_type)} · ${esc(r.autonomy_mode || '')}${r.ai_used ? ` · ✨ ${esc(r.model || 'Gemini')}` : ''}</span></span>
            <span class="text-slate-400 shrink-0">${esc(String(r.created_at || '').slice(0, 16).replace('T', ' '))}</span>
          </summary>
          <div class="pt-2 mt-2 border-t border-white/10 space-y-1.5">
            <div class="text-white">${esc(r.summary)}</div>
            ${Array.isArray(r.details) && r.details.length ? `<ul class="list-disc pl-4 text-slate-300 space-y-0.5">${r.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
            ${Array.isArray(r.actions_taken) && r.actions_taken.length ? `<div class="text-emerald-300 font-semibold">Acciones: ${r.actions_taken.map((x) => esc(x)).join(' · ')}</div>` : ''}
          </div>
        </details>
      `).join('')
      : `<p class="text-slate-400">Aún no se han ejecutado agentes. Presiona <strong>"⚡ Ejecutar Todos Ahora"</strong>.</p>`;
  }

  window.renderOwnerModule = function (initialSubTab) {
    ensureShell();
    loadSummary();
    loadAgents();
    if (initialSubTab && ['command', 'agents', 'jarvis', 'batch', 'sim'].includes(initialSubTab)) {
      switchOwnerSubTab(initialSubTab);
    } else if (ownerSubTab === 'jarvis') {
      loadJarvisHistory();
    } else if (ownerSubTab === 'sim') {
      updateSim();
      loadPrices();
    }
  };

  // Studio 1B -> Máquina de Marketing en 1 Clic (usando IDs REALES de public/index.html)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('#btn-studio-gen-copy');
    if (!btn) return;
    const rawTitle = document.getElementById('st-title')?.value?.trim() || '';
    const note = document.getElementById('st-note')?.value?.trim() || '';
    const code = document.getElementById('st-article-code')?.value?.trim() || 'B70';
    const priceVal = Number(document.getElementById('st-price')?.value) || 0;
    const largo = document.getElementById('st-dim-largo')?.value?.trim() || '';
    const alto = document.getElementById('st-dim-alto')?.value?.trim() || '';
    const fondo = document.getElementById('st-dim-fondo')?.value?.trim() || '';
    const dims = [largo, alto, fondo].filter(Boolean).join(' × ');
    let heading = rawTitle || note || 'Mueble A.D.G. Muebles';
    if (/comedor/i.test(heading) && !/\bcon\b/i.test(heading)) {
      heading = heading.replace(/(\d+)\s*sillas/i, 'CON $1 SILLAS');
    }
    const dep = priceVal > 0 ? Math.round(priceVal * 0.3) : 0;

    const copy =
      `✨ ${heading} (${code}) — A.D.G. Muebles & Artesanías\n` +
      (note && rawTitle ? `📝 ${note}\n` : '') +
      (dims ? `📏 Medidas (L × A × F): ${dims} cm\n` : '') +
      (priceVal > 0 ? `💰 Precio de Tienda: ${mxn(priceVal)} MXN · ¡Apártalo hoy con 30% (${mxn(dep)})!\n` : `💬 Pregunta por nuestro Precio de Tienda.\n`) +
      `🚚 Entregas en Apizaco, Atotonilco y todo Tlaxcala.\n` +
      `📍 Sucursal Matriz (Av. Juárez esq. 2 de Abril) & Sucursal Centro (Xicohténcatl 701).\n` +
      `#ADGMuebles #MueblesApizaco #Tlaxcala #Hogar`;

    const out = document.getElementById('st-marketing-copy');
    if (out) out.value = copy;
    navigator.clipboard?.writeText(copy).catch(() => {});
    toast('📣 Copy para FB Marketplace, Instagram y WhatsApp copiado con medidas y código reales.', 'success');
  });
})();
