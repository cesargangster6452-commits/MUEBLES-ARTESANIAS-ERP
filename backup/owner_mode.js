(function () {
  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  let ownerUnit = 'Consolidado';
  let ownerSubTab = 'command'; // command | jarvis | batch | sim
  let lastSummary = null;
  let ownerChartInstance = null;
  let batchRows = [];
  let priceCat = 'ALL';
  let priceQuery = '';
  let jarvisHistory = [
    {
      who: 'jarvis',
      text: 'Listo, César. Estoy conectado en vivo a tu SQLite (Matriz, Sucursal Centro, Bodega Atotonilco), tus <strong>651 precios ADG</strong> y tus <strong>44 salas de inventario</strong>. Pregúntame o dicta un gasto.'
    }
  ];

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

  function ensureShell() {
    const container = document.getElementById('view-owner');
    if (!container || container.dataset.initialized === '1') return container;
    container.dataset.initialized = '1';

    container.innerHTML = `
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold text-white">⚡ Modo Dueño · Command Center &amp; Jarvis ADG</h2>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">SQLite en Vivo</span>
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Control financiero real, asistente Jarvis por voz/chat, escáner de libreta completa y simulador 90 días.</p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5" id="own-unit-pills">
          <button type="button" data-own-unit="Consolidado" class="own-unit-btn btn-neon px-3 py-1.5 text-xs">Consolidado</button>
          <button type="button" data-own-unit="Matriz" class="own-unit-btn btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold">Matriz</button>
          <button type="button" data-own-unit="Sucursal" class="own-unit-btn btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold">Sucursal</button>
          <button type="button" data-own-unit="Bodega" class="own-unit-btn btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold">Bodega</button>
        </div>
      </div>

      <!-- Sub-navegación Modo Dueño -->
      <div class="flex items-center gap-2 overflow-x-auto pb-1">
        <button type="button" data-own-sub="command" class="own-sub-btn btn-neon px-3.5 py-2 text-xs whitespace-nowrap">⚡ Command Center</button>
        <button type="button" data-own-sub="agents" class="own-sub-btn btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🧠 Agentes 24/7 (4)</button>
        <button type="button" data-own-sub="jarvis" class="own-sub-btn btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🤖 Jarvis ADG (Voz/Chat)</button>
        <button type="button" data-own-sub="batch" class="own-sub-btn btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">📒 Escáner Libreta (Batch)</button>
        <button type="button" data-own-sub="sim" class="own-sub-btn btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap">🧮 Simulador &amp; 651 Precios</button>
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
            <p class="text-xs text-slate-400">Descontando reposición a taller, gasolina y gastos.</p>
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
              <span class="text-xs text-slate-400 font-semibold">Por Cobrar (Apartados)</span>
              <span id="own-overdue-badge" class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">0 alertas</span>
            </div>
            <div id="own-receivables" class="text-2xl font-bold text-white tabular-nums">$0</div>
            <p class="text-xs text-slate-400">Apartados activos y saldos contra entrega.</p>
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
              <button type="button" id="own-btn-quick-sale" class="btn-neon px-3 py-1.5 text-xs">+ Registrar Venta Comedor Carla ($21,380)</button>
            </div>
            <div id="own-split-bars" class="space-y-3"></div>
            <div class="pt-3 border-t border-white/10">
              <canvas id="own-finance-chart" height="140"></canvas>
            </div>
          </div>

          <div class="lg:col-span-5 card p-5 space-y-3">
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-sm font-bold text-white">Decisiones Pendientes (1 Clic)</h3>
                <p class="text-xs text-slate-400">Al aprobar, se ejecuta directo en SQLite / JSON.</p>
              </div>
              <span id="own-dec-count" class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">0</span>
            </div>
            <div id="own-decisions-list" class="space-y-2.5"></div>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div class="lg:col-span-7 card p-5 space-y-3">
            <div class="flex items-center justify-between">
              <h3 class="text-sm font-bold text-white">🧾 Últimos Movimientos en SQLite</h3>
              <button type="button" id="own-btn-refresh" class="btn-secondary px-3 py-1 rounded-lg text-xs font-semibold">↻ Actualizar</button>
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

      <!-- SUB 2: JARVIS ADG -->
      <div id="own-panel-jarvis" class="hidden grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-4 card p-5 space-y-3">
          <h3 class="text-sm font-bold text-white">🎙️ Comandos Rápidos Jarvis ADG</h3>
          <p class="text-xs text-slate-400">Consulta datos reales o dicta gastos que se guardan en SQLite.</p>
          <div class="space-y-2">
            <button type="button" data-jp="¿Cómo cerró Sucursal vs Matriz?" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">📊 ¿Cómo cerró Sucursal vs Matriz?</button>
            <button type="button" data-jp="¿Quién debe apartados vencidos?" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">⏰ ¿Quién debe apartados vencidos? (WhatsApp)</button>
            <button type="button" data-jp="¿Qué productos de real_catalog.json llevan más de 30 días sin venderse?" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">🕒 Productos sin venderse (+30 días)</button>
            <button type="button" data-jp="Busca precio de ONIX o CARLA" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">🔎 Busca ONIX o CARLA en 651 SKUs</button>
            <button type="button" data-jp="¿Qué salas Houston hay en inventario?" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">🛋️ ¿Qué salas Houston hay en stock?</button>
            <button type="button" data-jp="Detecta errores de precio en lista ADG" class="own-j-chip btn-secondary w-full text-left px-3 py-2 rounded-xl text-xs">🚨 Detectar anomalías de precio</button>
          </div>
          <div class="pt-2 border-t border-white/10 space-y-2">
            <button type="button" id="own-btn-mic" class="btn-neon w-full py-2 text-xs">🎤 Dictar por Micrófono</button>
            <button type="button" data-jp="Eché $1,450 de gasolina para la Nissan Pickup" class="own-j-chip btn-secondary w-full py-2 rounded-xl text-xs">⛽ Probar gasto: "Eché $1,450 gasolina"</button>
          </div>
        </div>
        <div class="lg:col-span-8 card p-5 flex flex-col gap-3">
          <div class="flex items-center justify-between pb-2 border-b border-white/10 text-xs">
            <span class="font-bold text-cyan-300">🤖 Jarvis ADG · Conectado a SQLite + 651 Precios</span>
            <span class="text-slate-400">Modo Dueño</span>
          </div>
          <div id="own-jarvis-chat" class="space-y-3 max-h-96 overflow-y-auto pr-1"></div>
          <form id="own-jarvis-form" class="flex flex-col sm:flex-row gap-2 pt-2 border-t border-white/10">
            <input id="own-jarvis-input" type="text" placeholder="Ej: Precio de Zapatera Ocotlán, o Gasto $900 flete..." class="flex-1 px-3 py-2 text-xs rounded-xl bg-slate-900/80 border border-white/15 text-white" />
            <button type="submit" class="btn-neon px-4 py-2 text-xs">Enviar a Jarvis</button>
          </form>
        </div>
      </div>

      <!-- SUB 3: ESCÁNER DE LIBRETA COMPLETA (BATCH OCR) -->
      <div id="own-panel-batch" class="hidden card p-5 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-bold text-white">📒 Escáner de Libreta Semanal Completa (Batch OCR)</h3>
            <p class="text-xs text-slate-400">Sube una foto real de la hoja de Sucursal/Matriz (usa Gemini 2.5 Flash) o carga la muestra Semana 49 para inyectar todos los renglones en SQLite.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <select id="own-batch-unit" class="px-2.5 py-1.5 text-xs rounded-lg bg-slate-900 border border-white/15 text-white">
              <option value="Sucursal">Sucursal Centro</option>
              <option value="Matriz">Sucursal Matriz</option>
            </select>
            <label class="btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer">
              📷 Subir Foto Hoja
              <input id="own-batch-file" type="file" accept="image/*" class="hidden" />
            </label>
            <button type="button" id="own-btn-batch-sample" class="btn-neon px-3 py-1.5 text-xs">⚡ Escanear Muestra Sem 49</button>
            <button type="button" id="own-btn-batch-commit" disabled class="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 text-slate-950 disabled:opacity-40">✅ Inyectar a SQLite</button>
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
            <input id="own-price-search" type="search" placeholder="Buscar clave, modelo, línea (CARLA, ONIX, CHO)..." class="px-3 py-1.5 text-xs rounded-xl bg-slate-900 border border-white/15 text-white w-full sm:w-64" />
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button type="button" data-pcat="ALL" class="own-pcat-btn btn-neon px-2.5 py-1 text-xs">Todos</button>
            <button type="button" data-pcat="COM" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Comedores/Cómodas</button>
            <button type="button" data-pcat="CAB" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Cabeceras</button>
            <button type="button" data-pcat="LIB" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Libreros</button>
            <button type="button" data-pcat="BUR" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">Burós</button>
            <button type="button" data-pcat="ANOM" class="own-pcat-btn btn-secondary px-2.5 py-1 rounded-lg text-xs">⚠️ Anomalías</button>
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

      <!-- SUB 5: LOS 4 AGENTES AUTÓNOMOS 24/7 -->
      <div id="own-panel-agents" class="hidden space-y-5">
        <div class="card p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 class="text-sm sm:text-base font-bold text-white">🧠 Fuerza de Trabajo Autónoma · 4 Agentes Especializados 24/7</h3>
            <p class="text-xs text-slate-400">Auditan SQLite, 651 precios, 44 salas y entregas en automático (Cron diario) o cuando tú los dispares.</p>
          </div>
          <button type="button" id="own-btn-run-all-agents" class="btn-neon px-4 py-2 text-xs shrink-0">⚡ Ejecutar los 4 Agentes Ahora</button>
        </div>

        <div id="own-agents-grid" class="grid grid-cols-1 md:grid-cols-2 gap-4"></div>

        <div class="card p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-bold text-white">📜 Historial de Ejecuciones de Agentes (<code>agent_runs</code>)</h3>
            <button type="button" id="own-btn-refresh-agents" class="btn-secondary px-3 py-1 rounded-lg text-xs">↻ Actualizar</button>
          </div>
          <div id="own-agent-runs-list" class="space-y-2 max-h-72 overflow-y-auto pr-1 text-xs"></div>
        </div>
      </div>
    `;

    bindEvents();
    return container;
  }

  function bindEvents() {
    document.querySelectorAll('.own-unit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ownerUnit = btn.dataset.ownUnit;
        document.querySelectorAll('.own-unit-btn').forEach((b) => {
          b.className = b === btn
            ? 'own-unit-btn btn-neon px-3 py-1.5 text-xs'
            : 'own-unit-btn btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold';
        });
        loadSummary();
      });
    });

    document.querySelectorAll('.own-sub-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ownerSubTab = btn.dataset.ownSub;
        document.querySelectorAll('.own-sub-btn').forEach((b) => {
          b.className = b === btn
            ? 'own-sub-btn btn-neon px-3.5 py-2 text-xs whitespace-nowrap'
            : 'own-sub-btn btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap';
        });
        ['command', 'agents', 'jarvis', 'batch', 'sim'].forEach((k) => {
          const el = document.getElementById('own-panel-' + k);
          if (el) el.classList.toggle('hidden', k !== ownerSubTab);
        });
        if (ownerSubTab === 'agents') loadAgents();
        if (ownerSubTab === 'jarvis') renderJarvis();
        if (ownerSubTab === 'sim') { updateSim(); loadPrices(); }
      });
    });

    document.getElementById('own-btn-refresh-agents')?.addEventListener('click', loadAgents);
    document.getElementById('own-btn-run-all-agents')?.addEventListener('click', async () => {
      try {
        toast('Ejecutando los 4 agentes contra SQLite...', 'info');
        const res = await api('/api/agents/run-all', { method: 'POST' });
        renderAgents(res);
        loadSummary();
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        toast(`✅ ${res.results.length} agentes completaron su auditoría.`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('own-agents-grid')?.addEventListener('click', async (e) => {
      const runBtn = e.target.closest('.own-agent-run');
      if (runBtn) {
        const id = runBtn.dataset.agentId;
        try {
          const res = await api(`/api/agents/${encodeURIComponent(id)}/run`, { method: 'POST' });
          renderAgents(res);
          loadSummary();
          if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
          toast(`✅ ${res.result.name}: ${res.result.findings} hallazgo(s).`, 'success');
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
        const nextMode = modeBtn.dataset.nextMode;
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
      }
    });

    document.getElementById('own-btn-refresh')?.addEventListener('click', loadSummary);
    document.getElementById('own-btn-quick-sale')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/owner/quick-sale', {
          method: 'POST',
          body: JSON.stringify({
            unit: ownerUnit === 'Matriz' ? 'Matriz' : 'Sucursal',
            amount: 21380,
            cost: 13800,
            title: 'MES-09CAR · Comedor Carla con 6 Sillas',
            method: 'Transferencia'
          })
        });
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        renderSummary(res.summary);
        toast('Venta registrada en SQLite y repartida en tus 4 bolsas.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('own-decisions-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.own-dec-resolve');
      if (!btn) return;
      try {
        const res = await api(`/api/owner/decisions/${encodeURIComponent(btn.dataset.decId)}/resolve`, { method: 'POST' });
        if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
        renderSummary(res.summary);
        toast(res.feedback || 'Decisión aplicada en SQLite.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Jarvis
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
    document.getElementById('own-btn-mic')?.addEventListener('click', () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        toast('Tu navegador no soporta micrófono directo; escribe tu comando o usa los botones rápidos.', 'info');
        return;
      }
      const rec = new SR();
      rec.lang = 'es-MX';
      toast('Escuchando... habla ahora.', 'info');
      rec.onresult = (ev) => {
        const txt = ev.results?.[0]?.[0]?.transcript || '';
        if (txt) sendJarvis(txt);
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
    document.getElementById('own-free-cash').textContent = mxn(s.freeCash);
    document.getElementById('own-margin-badge').textContent = `${s.netMarginPct}% neto`;
    document.getElementById('own-gross-sales').textContent = mxn(s.grossIn);
    document.getElementById('own-tx-count').textContent = `${s.txCount} movs`;
    document.getElementById('own-pay-split').textContent = `Efec ${mxn(s.paymentSplit.cashIn)} · SPEI ${mxn(s.paymentSplit.speiIn)} · Tarj ${mxn(s.paymentSplit.cardIn)}`;
    document.getElementById('own-receivables').textContent = mxn(s.receivables);
    document.getElementById('own-overdue-badge').textContent = `${s.overdueCount} alertas`;
    document.getElementById('own-reserve').textContent = mxn(s.totalReserve);
    document.getElementById('own-reserve-detail').textContent = `Taller ${mxn(s.workshopCost)} · Gas ${mxn(s.fuelTotal)} · Res ${mxn(s.taxReserve)}`;

    const base = Math.max(s.grossIn, 1);
    const bars = [
      { label: '1. Ganancia Libre Real (Tu bolsillo)', val: s.freeCash, cls: 'bg-emerald-400' },
      { label: '2. Reposición a Talleres / Carpinteros', val: s.workshopCost, cls: 'bg-cyan-400' },
      { label: '3. Gastos Operativos + Gasolina Nissan', val: s.opExpenses + s.fuelTotal, cls: 'bg-amber-400' },
      { label: '4. Reserva Fiscal / Contingencia (4%)', val: s.taxReserve, cls: 'bg-indigo-400' }
    ];
    document.getElementById('own-split-bars').innerHTML = bars.map((b) => {
      const pct = Math.min(100, Math.round((b.val / base) * 100));
      return `
        <div class="space-y-1">
          <div class="flex justify-between text-xs text-slate-200">
            <span>${b.label}</span>
            <strong class="tabular-nums">${mxn(b.val)} (${pct}%)</strong>
          </div>
          <div class="w-full h-2 rounded-full bg-white/10 overflow-hidden">
            <div class="h-full ${b.cls} rounded-full" style="width:${pct}%"></div>
          </div>
        </div>
      `;
    }).join('');

    // Decisions
    const decs = s.decisions || [];
    document.getElementById('own-dec-count').textContent = `${decs.length} pendientes`;
    document.getElementById('own-decisions-list').innerHTML = !decs.length
      ? `<div class="p-4 rounded-xl bg-slate-900/50 border border-white/10 text-xs text-center text-slate-400">🎉 Cero pendientes por aprobar.</div>`
      : decs.map((d) => `
        <div class="p-3 rounded-xl bg-slate-900/60 border border-white/10 space-y-1.5">
          <div class="flex items-start justify-between gap-2">
            <span class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">${d.badge}</span>
            <button type="button" data-dec-id="${d.id}" class="own-dec-resolve btn-neon px-2.5 py-1 text-xs shrink-0">${d.action_label}</button>
          </div>
          <div class="text-xs font-bold text-white">${d.title}</div>
          <p class="text-xs text-slate-400">${d.detail}</p>
        </div>
      `).join('');

    // Recent transactions
    document.getElementById('own-recent-tx').innerHTML = (s.recentTransactions || []).map((t) => {
      const isPos = t.amount >= 0;
      return `
        <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="font-bold text-white truncate">${t.type} · ${t.client}</div>
            <div class="text-slate-400 truncate">${t.unit} · ${t.desc} · ${t.date}</div>
          </div>
          <div class="font-bold tabular-nums shrink-0 ${isPos ? 'text-emerald-400' : 'text-rose-400'}">${isPos ? '+' : ''}${mxn(t.amount)}</div>
        </div>
      `;
    }).join('') || `<p class="text-xs text-slate-400">Sin movimientos registrados aún.</p>`;

    // Payables & freight prorating
    const payTotalEl = document.getElementById('own-payables-total');
    const freightEl = document.getElementById('own-freight-prorate');
    const payListEl = document.getElementById('own-payables-list');
    if (payTotalEl) payTotalEl.textContent = mxn(s.payablesPendingTotal || 0);
    if (freightEl) freightEl.textContent = `Flete prorrateado: ${mxn(s.freightPerDelivery || 0)} / entrega`;
    if (payListEl) {
      const pays = s.payables || [];
      payListEl.innerHTML = pays.map((p) => {
        const isPaid = p.status === 'Pagado';
        return `
          <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <div class="font-bold text-white truncate">${p.supplier}</div>
              <div class="text-slate-400 truncate">${p.concept} · Vence ${p.due_date || '-'}</div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <strong class="tabular-nums ${isPaid ? 'text-emerald-400' : 'text-rose-300'}">${mxn(p.amount)}</strong>
              ${!isPaid ? `<button type="button" data-pay-id="${p.id}" class="own-pay-btn px-2 py-1 rounded-lg bg-emerald-500 text-slate-950 font-bold cursor-pointer">Pagar</button>` : '<span class="text-emerald-400 font-bold">✓</span>'}
            </div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-400">Sin cuentas por pagar registradas.</p>`;
      payListEl.querySelectorAll('.own-pay-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const r = await api(`/api/owner/payables/${encodeURIComponent(btn.dataset.payId)}/pay`, { method: 'PUT' });
            renderSummary(r.summary);
            if (r.state && bridge()?.applyServerState) bridge().applyServerState(r.state);
            toast('Cuenta por pagar liquidada y registrada en gastos.', 'success');
          } catch (err) {
            toast(err.message, 'error');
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

  function renderJarvis() {
    const box = document.getElementById('own-jarvis-chat');
    if (!box) return;
    box.innerHTML = jarvisHistory.map((m) => `
      <div class="flex ${m.who === 'user' ? 'justify-end' : 'justify-start'}">
        <div class="max-w-[88%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${m.who === 'user' ? 'bg-cyan-400 text-slate-950 font-semibold' : 'bg-slate-900/80 border border-white/10 text-slate-100'}">
          ${m.who !== 'user' ? '<div class="font-bold text-cyan-300 mb-1">🤖 Jarvis ADG</div>' : ''}
          <div>${m.text}</div>
        </div>
      </div>
    `).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function sendJarvis(prompt) {
    jarvisHistory.push({ who: 'user', text: prompt });
    renderJarvis();
    try {
      const res = await api('/api/owner/jarvis', {
        method: 'POST',
        body: JSON.stringify({ prompt, unit: ownerUnit })
      });
      jarvisHistory.push({ who: 'jarvis', text: res.reply });
      renderJarvis();
      if (res.summary) renderSummary(res.summary);
      if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
      if (res.mutated) toast('Jarvis guardó el movimiento en SQLite.', 'success');
    } catch (err) {
      jarvisHistory.push({ who: 'jarvis', text: `Error: ${err.message}` });
      renderJarvis();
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
    document.getElementById('own-btn-batch-commit').disabled = !batchRows.length;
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
          <td class="p-2 font-semibold text-white">${r.nota}</td>
          <td class="p-2">${r.type}</td>
          <td class="p-2 font-mono text-cyan-300">${r.sku || '-'}</td>
          <td class="p-2"><input data-b-idx="${idx}" data-b-field="desc" type="text" value="${String(r.desc || '').replace(/"/g, '&quot;')}" class="own-batch-edit w-full px-2 py-1 text-xs rounded bg-slate-900 border border-white/10 text-white" /></td>
          <td class="p-2">${r.method}</td>
          <td class="p-2"><input data-b-idx="${idx}" data-b-field="amount" type="number" value="${Number(r.amount) || 0}" class="own-batch-edit w-24 px-2 py-1 text-xs font-bold rounded bg-slate-900 border border-white/10 text-white tabular-nums" /></td>
          <td class="p-2 flex items-center justify-between gap-1.5">
            <span class="px-2 py-0.5 rounded-full border font-semibold ${badge}">${r.msg}</span>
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
    try {
      const res = await api('/api/owner/ocr-batch/commit', {
        method: 'POST',
        body: JSON.stringify({ unit, rows: batchRows })
      });
      if (res.state && bridge()?.applyServerState) bridge().applyServerState(res.state);
      renderSummary(res.summary);
      document.getElementById('own-btn-batch-commit').disabled = true;
      toast(`✅ ${res.inserted} movimientos inyectados a SQLite (${unit}).`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function updateSim() {
    const disc = Number(document.getElementById('own-sim-disc')?.value || 5);
    const stockBuy = Number(document.getElementById('own-sim-stock')?.value || 25000);
    const units = Number(document.getElementById('own-sim-units')?.value || 16);
    document.getElementById('own-sim-disc-v').textContent = `${disc}%`;
    document.getElementById('own-sim-stock-v').textContent = mxn(stockBuy);
    document.getElementById('own-sim-units-v').textContent = `${units} pzas/sem`;

    const avgTicket = 12800 * (1 - disc / 100);
    const netWeekly = units * (avgTicket - 8200) - 8500;
    const profit90 = Math.round(netWeekly * 12 - stockBuy * 0.25);
    document.getElementById('own-sim-profit').textContent = mxn(profit90);

    const riskEl = document.getElementById('own-sim-risk');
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

  async function loadPrices() {
    try {
      const res = await api(`/api/owner/prices?cat=${encodeURIComponent(priceCat)}&q=${encodeURIComponent(priceQuery)}`);
      const tbody = document.getElementById('own-price-tbody');
      tbody.innerHTML = (res.items || []).map((p) => {
        const warn = Number(p.precio) > 80000;
        const estCost = Math.round(Number(p.precio) * 0.62);
        return `
          <tr>
            <td class="p-2.5 font-mono font-bold text-cyan-300">${p.clave || '-'}</td>
            <td class="p-2.5"><div class="font-semibold text-white">${p.nombre || ''}</div><div class="text-slate-400">${p.medidas || '-'} cm</div></td>
            <td class="p-2.5">${p.linea || '-'}</td>
            <td class="p-2.5 font-bold tabular-nums ${warn ? 'text-rose-400' : 'text-emerald-300'}">${mxn(p.precio)}</td>
            <td class="p-2.5 tabular-nums text-slate-400">${warn ? '⚠️ Revisar' : mxn(estCost)}</td>
          </tr>
        `;
      }).join('');
      document.getElementById('own-price-foot').textContent = `Mostrando ${res.items.length} de ${res.filteredCount} coincidencias (Total: ${res.total} SKUs oficiales).`;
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
    const grid = document.getElementById('own-agents-grid');
    const runsList = document.getElementById('own-agent-runs-list');
    if (!grid || !runsList) return;

    const agents = data.agents || [];
    const runs = data.runs || [];

    grid.innerHTML = agents.map((a) => {
      const active = !!a.enabled;
      const nextMode = a.autonomy_mode === 'Autónomo' ? 'Supervisado' : 'Autónomo';
      const lastRun = a.last_run_at ? String(a.last_run_at).slice(0, 16).replace('T', ' ') : 'Sin ejecutar aún';
      const lastDetails = (runs.find((r) => r.agent_id === a.agent_id)?.details || []);
      return `
        <div class="card p-4 space-y-3">
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="text-2xl shrink-0">${a.icon || '🤖'}</span>
              <div class="min-w-0">
                <div class="text-sm font-bold text-white truncate">${a.name}</div>
                <div class="text-xs text-slate-400">${a.schedule_label} · ${a.runs_count} ejecuciones</div>
              </div>
            </div>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-bold shrink-0 ${active ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-700/60 text-slate-300 border border-white/10'}">
              ${active ? '24/7 Activo' : 'Pausado'}
            </span>
          </div>
          <p class="text-xs text-slate-300">${a.role}</p>
          <div class="p-3 rounded-xl bg-slate-900/70 border border-white/10 space-y-1 text-xs">
            <div class="flex items-center justify-between text-slate-400">
              <span>Último reporte (${lastRun})</span>
              <span class="font-bold text-cyan-300">${a.last_findings_count} hallazgo(s)</span>
            </div>
            <div class="text-white font-medium">${a.last_summary}</div>
            ${lastDetails.length ? `<ul class="pt-1 space-y-1 text-slate-300 list-disc pl-4">${lastDetails.map((d) => `<li>${d}</li>`).join('')}</ul>` : ''}
          </div>
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button type="button" data-agent-id="${a.agent_id}" class="own-agent-run btn-neon px-3 py-1.5 text-xs">▶ Ejecutar ahora</button>
            <button type="button" data-agent-id="${a.agent_id}" data-next-mode="${nextMode}" class="own-agent-mode btn-secondary px-2.5 py-1.5 rounded-lg text-xs">Modo: ${a.autonomy_mode}</button>
            <button type="button" data-agent-id="${a.agent_id}" data-next-enabled="${active ? '0' : '1'}" class="own-agent-toggle btn-secondary px-2.5 py-1.5 rounded-lg text-xs">${active ? '⏸ Pausar' : '▶ Activar'}</button>
          </div>
        </div>
      `;
    }).join('');

    runsList.innerHTML = runs.length
      ? runs.map((r) => `
        <div class="p-2.5 rounded-xl bg-slate-900/60 border border-white/10 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="font-bold text-cyan-300">${r.agent_name} · <span class="text-slate-400 font-normal">${r.trigger_type}</span></span>
            <span class="text-slate-400">${String(r.created_at || '').slice(0, 16).replace('T', ' ')}</span>
          </div>
          <div class="text-white">${r.summary}</div>
        </div>
      `).join('')
      : `<p class="text-slate-400">Aún no se han ejecutado agentes. Presiona <strong>"⚡ Ejecutar los 4 Agentes Ahora"</strong>.</p>`;
  }

  window.renderOwnerModule = function () {
    ensureShell();
    loadSummary();
    if (ownerSubTab === 'agents') loadAgents();
    if (ownerSubTab === 'jarvis') renderJarvis();
    if (ownerSubTab === 'sim') { updateSim(); loadPrices(); }
  };

  // Studio 1B -> Máquina de Marketing en 1 Clic (FB Marketplace, Instagram, WhatsApp)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('#btn-studio-gen-copy');
    if (!btn) return;
    const note = document.getElementById('st-note')?.value?.trim() || 'Mueble A.D.G. Muebles';
    const priceVal = Number(document.getElementById('st-price')?.value) || 0;
    const largo = document.getElementById('st-dim-l')?.value?.trim() || '';
    const alto = document.getElementById('st-dim-h')?.value?.trim() || '';
    const fondo = document.getElementById('st-dim-w')?.value?.trim() || '';
    const dims = [largo, alto, fondo].filter(Boolean).join(' × ');
    const seq = document.getElementById('st-seq-preview')?.textContent?.trim() || 'B##';
    const dep = priceVal > 0 ? Math.round(priceVal * 0.3) : 0;

    const copy =
      `✨ ${note} (${seq}) — A.D.G. Muebles & Artesanías\n` +
      (dims ? `📏 Medidas: ${dims} cm\n` : '') +
      (priceVal > 0 ? `💰 Precio de Tienda: ${mxn(priceVal)} MXN · ¡Apártalo hoy con 30% (${mxn(dep)})!\n` : `💬 Pregunta por precio especial de tienda.\n`) +
      `🚚 Entregas en Apizaco, Tlaxcala y alrededores.\n` +
      `📍 Sucursal Matriz (Av. Juárez esq. 2 de Abril) & Sucursal Centro (Xicohténcatl 701).\n` +
      `#ADGMuebles #MueblesApizaco #Tlaxcala #Hogar`;

    const out = document.getElementById('st-marketing-copy');
    if (out) out.value = copy;
    navigator.clipboard?.writeText(copy).catch(() => {});
    toast('📣 Copy para FB Marketplace, Instagram y WhatsApp copiado.', 'success');
  });
})();
