const cron = require('node-cron');

module.exports = function registerAgentsEngine(app, deps) {
  const {
    db,
    requireAuth,
    requirePermission,
    recordActivityAndNotify,
    buildFrontendState,
    getPriceList,
    detectPriceAnomalies,
    getExpiringLayaways,
    aiClient,
    agentsBridge,
    getTlaxcalaDateStr,
    sendNotificationEmail,
    dispatchWebPushForEvent,
    REPORT_COPY_EMAIL
  } = deps;

  const TZ = 'America/Mexico_City';
  const BUILTIN_IDS = new Set([
    'cfo', 'ventas', 'compras', 'logistica', 'catalogo', 'cobranza', 'taller',
    'agente_admin', 'agente_matriz', 'agente_chofer'
  ]);
  const cronJobs = new Map();

  // =========================================================
  // 1. 7 AGENTES 24/7 + 3 COPILOTOS DE PERFIL EDITABLES (HORA TLAXCALA)
  // =========================================================
  const DEFAULT_AGENTS = [
    {
      agent_id: 'cfo',
      name: 'Agente CFO (Finanzas & Utilidad)',
      role: 'Audita ingresos, gastos, cuentas por pagar, gasolina y anomalías de precios.',
      icon: '💰',
      schedule_label: 'Diario 08:30',
      schedule_cron: '30 8 * * *',
      data_scope: 'finanzas',
      thresholds: { maxPriceAnomaly: 80000, minPriceAnomaly: 200, minMarginPct: 22 },
      channels: { push: true, email: true, decisions: true, whatsapp: false },
      system_prompt: 'Eres el CFO virtual de A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Resume la salud financiera en 2-3 frases concretas usando exclusivamente los números verificados.'
    },
    {
      agent_id: 'ventas',
      name: 'Agente Studio & Ventas',
      role: 'Genera copys variados para FB Marketplace, Instagram y WhatsApp (Precio de Tienda + COMEDOR CON N SILLAS).',
      icon: '🎨',
      schedule_label: 'Diario 10:00',
      schedule_cron: '0 10 * * *',
      data_scope: 'ventas',
      thresholds: { layawayPct: 30, copiesCount: 3 },
      channels: { push: false, email: false, decisions: true, whatsapp: true },
      system_prompt: 'Eres el estratega comercial digital de A.D.G. Muebles. Genera copys persuasivos en español mexicano usando únicamente Precio de Tienda y la regla COMEDOR CON N SILLAS.'
    },
    {
      agent_id: 'compras',
      name: 'Agente Compras e Inventario',
      role: 'Vigila Matriz, Sucursal Centro, Bodega Atotonilco y Tlaloc; detecta desbalanceo y traspasos sin duplicados.',
      icon: '📦',
      schedule_label: 'Diario 08:45',
      schedule_cron: '45 8 * * *',
      data_scope: 'inventario',
      thresholds: { minGeneralStock: 2, ignoreUniqueSalas: true },
      channels: { push: true, email: false, decisions: true, whatsapp: false },
      system_prompt: 'Eres el coordinador de compras e inventario de A.D.G. Muebles. Prioriza balanceo entre Matriz, Sucursal Centro y Bodega Atotonilco excluyendo piezas apartadas o en traspaso activo.'
    },
    {
      agent_id: 'logistica',
      name: 'Agente Logístico (Nissan Pickup)',
      role: 'Audita entregas reales por fecha y chofer (14.5 m³), saldos contra entrega, incidencias y rendimiento km/L.',
      icon: '🚚',
      schedule_label: 'Diario 08:00',
      schedule_cron: '0 8 * * *',
      data_scope: 'logistica',
      thresholds: { maxVolM3: 14.5, minKmPerLiter: 7.5 },
      channels: { push: true, email: false, decisions: true, whatsapp: false },
      system_prompt: 'Eres el coordinador logístico de A.D.G. Muebles para la Nissan Pickup Caja Seca (14.5 m³, 2.10m alto, 3.20m largo). Da recomendaciones claras de carga, cobro contra entrega y combustible.'
    },
    {
      agent_id: 'catalogo',
      name: 'Agente Catálogo & Precios',
      role: 'Audita los 67 artículos B## sin precio/título y los 651 SKUs oficiales proponiendo Precio de Tienda en 1 clic.',
      icon: '🏷️',
      schedule_label: 'Diario 09:15',
      schedule_cron: '15 9 * * *',
      data_scope: 'catalogo',
      thresholds: { maxPriceAnomaly: 80000, minPriceAnomaly: 200 },
      channels: { push: false, email: false, decisions: true, whatsapp: false },
      system_prompt: 'Eres el auditor de catálogo y precios de A.D.G. Muebles. Solo sugiere Precios de Tienda (nunca costo taller) y señala piezas B## pendientes de nombrar o cotizar.'
    },
    {
      agent_id: 'cobranza',
      name: 'Agente Cobranza & Apartados',
      role: 'Monitorea apartados vencidos, por vencer o sin fecha límite y saldos de entrega con enlaces WhatsApp por urgencia.',
      icon: '📲',
      schedule_label: 'Diario 09:00',
      schedule_cron: '0 9 * * *',
      data_scope: 'cobranza',
      thresholds: { warnDaysBeforeDue: 3 },
      channels: { push: true, email: true, decisions: true, whatsapp: true },
      system_prompt: 'Eres el coordinador de cobranza amable de A.D.G. Muebles. Prioriza cuentas vencidas y genera mensajes respetuosos de seguimiento para WhatsApp.'
    },
    {
      agent_id: 'taller',
      name: 'Agente Taller MSF, Bodega & Vidrios',
      role: 'Controla reposiciones a Taller MSF (Tlaloc), existencias de vidrios en Atotonilco y cuentas por pagar a talleres.',
      icon: '🏭',
      schedule_label: 'Diario 09:30',
      schedule_cron: '30 9 * * *',
      data_scope: 'taller',
      thresholds: { minGlassQty: 1, pendingReplenishWarn: 3 },
      channels: { push: true, email: false, decisions: true, whatsapp: true },
      system_prompt: 'Eres el enlace con Taller MSF (Muebles San Francisco, Tlaloc, Tlaxcala) y Bodega San Antonio Atotonilco. Vigila reposiciones pendientes, vidrios disponibles y pagos a talleres.'
    },
    {
      agent_id: 'agente_admin',
      name: 'Copiloto Lic. Administradora',
      role: 'Asiste a la Lic. Administradora con órdenes de entrega en Excel, reposiciones a Taller MSF (Tlaloc) y pagos a talleres.',
      icon: '📋',
      schedule_label: 'Diario 08:15',
      schedule_cron: '15 8 * * *',
      data_scope: 'perfil_admin',
      thresholds: { pendingReplenishWarn: 2 },
      channels: { push: true, email: false, decisions: false, whatsapp: true },
      system_prompt: 'Eres el Agente Copiloto de la Lic. Administradora de Empresas de A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Ayudas a organizar órdenes de entrega en Excel, lista de reposiciones al Taller MSF (Muebles San Francisco, Tlaloc), seguimiento de cuentas por pagar y checklist administrativo diario. Responde en español profesional, conciso y accionable.'
    },
    {
      agent_id: 'agente_matriz',
      name: 'Copiloto Vendedora Matriz (Anti-Olvidos)',
      role: 'Cuida precios oficiales, ordena notas, verifica stock/entregas mañana y recuerda correos de pedido sin enviar en Matriz.',
      icon: '🛍️',
      schedule_label: 'Diario 10:30',
      schedule_cron: '30 10 * * *',
      data_scope: 'perfil_matriz',
      thresholds: { priceToleranceMxn: 50, minFreeVolM3: 2.0 },
      channels: { push: true, email: false, decisions: false, whatsapp: true },
      system_prompt: 'Eres el Copiloto Anti-Olvidos y Ventas Digitales de Sucursal Matriz (A.D.G. Muebles, Apizaco). Respondes dudas rápidas de stock, entrega mañana y precio oficial exacto para que la vendedora no necesite llamar al dueño. Sé amable, claro y recuerda cualquier correo de pedido pendiente.'
    },
    {
      agent_id: 'agente_chofer',
      name: 'Copiloto Chofer David (Ruta & Carga LIFO)',
      role: 'Optimiza ruta desde San Antonio Atotonilco, carga Nissan 14.5 m³ (fondo vs frente), alertas de vidrios locales y km/L.',
      icon: '🧭',
      schedule_label: 'Diario 07:45',
      schedule_cron: '45 7 * * *',
      data_scope: 'perfil_chofer',
      thresholds: { maxVolM3: 14.5, maxWeightKg: 1250, minKmPerLiter: 7.5 },
      channels: { push: true, email: false, decisions: false, whatsapp: false },
      system_prompt: 'Eres el Copiloto Logístico de David Altamirano (conductor Nissan Pickup Caja Seca 14.5 m³, base San Antonio Atotonilco, Tlaxcala). Da instrucciones claras y prácticas en español sobre qué cargar hasta atrás vs hasta enfrente, vidrios disponibles en Atotonilco para no ir de balde a Apizaco, y optimización de ruta y gasolina.'
    }
  ];

  const nowInit = new Date().toISOString();
  const insCfg = db.prepare(`
    INSERT OR IGNORE INTO agent_configs (
      agent_id, name, role, icon, enabled, autonomy_mode, schedule_label, schedule_cron, timezone,
      system_prompt, thresholds_json, channels_json, data_scope, is_custom, ai_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, 'Supervisado', ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
  `);
  for (const a of DEFAULT_AGENTS) {
    insCfg.run(
      a.agent_id, a.name, a.role, a.icon, a.schedule_label, a.schedule_cron, TZ,
      a.system_prompt, JSON.stringify(a.thresholds), JSON.stringify(a.channels), a.data_scope, nowInit, nowInit
    );
    // Ensure upgraded metadata on existing DB rows without wiping custom user edits
    db.prepare(`
      UPDATE agent_configs
      SET timezone = COALESCE(NULLIF(timezone, ''), ?),
          schedule_cron = COALESCE(NULLIF(schedule_cron, ''), ?),
          data_scope = COALESCE(NULLIF(data_scope, ''), ?),
          system_prompt = COALESCE(NULLIF(system_prompt, ''), ?)
      WHERE agent_id = ?
    `).run(TZ, a.schedule_cron, a.data_scope, a.system_prompt, a.agent_id);
  }

  function safeJsonParse(str, fallback) {
    try { return JSON.parse(str || ''); } catch (_) { return fallback; }
  }

  function normalizeAgentRow(row, latestRun) {
    return {
      ...row,
      enabled: !!row.enabled,
      is_custom: !!row.is_custom,
      ai_enabled: row.ai_enabled !== 0,
      thresholds: safeJsonParse(row.thresholds_json, {}),
      channels: safeJsonParse(row.channels_json, { push: true, email: false, decisions: true, whatsapp: false }),
      latest_details: latestRun ? latestRun.details : [],
      latest_findings: latestRun ? latestRun.findings : [],
      latest_ai_used: latestRun ? !!latestRun.ai_used : false,
      latest_model: latestRun ? latestRun.model : ''
    };
  }

  function upsertDecision({ id, badge, tone, title, detail, actionLabel, effectType, payload }) {
    const existing = db.prepare('SELECT id, resolved FROM owner_decisions WHERE id = ?').get(id);
    if (existing) return false;
    db.prepare(`
      INSERT INTO owner_decisions (id, badge, tone, title, detail, action_label, effect_type, payload_json, resolved, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, badge, tone, title, detail, actionLabel, effectType, JSON.stringify(payload || {}), new Date().toISOString());
    return true;
  }

  function buildWaLink(phone, text) {
    const digits = String(phone || '').replace(/\D/g, '');
    const full = digits ? (digits.length === 10 ? '52' + digits : digits) : '';
    return `https://wa.me/${full}?text=${encodeURIComponent(text)}`;
  }

  function mxn(n) {
    return '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
  }

  function getPriceAudit(list) {
    if (!detectPriceAnomalies) return { anomalies: [], reviewFlags: [] };
    const res = detectPriceAnomalies(list);
    if (Array.isArray(res)) return { anomalies: res, reviewFlags: [] };
    return {
      anomalies: Array.isArray(res?.anomalies) ? res.anomalies : [],
      reviewFlags: Array.isArray(res?.reviewFlags) ? res.reviewFlags : []
    };
  }

  // =========================================================
  // 2. ANALIZADORES DETERMINISTAS (SQL EXACTO + DATOS REALES)
  // =========================================================
  function analyzeScope(cfg) {
    const scope = cfg.data_scope || cfg.agent_id;
    const thresholds = safeJsonParse(cfg.thresholds_json, {});
    const autonomy = cfg.autonomy_mode || 'Supervisado';
    const channels = safeJsonParse(cfg.channels_json, { push: true, email: false, decisions: true, whatsapp: false });
    const allowDecisions = autonomy !== 'Solo Informe' && channels.decisions !== false;
    const allowAutoSafe = autonomy === 'Autónomo';

    const details = [];
    const findings = [];
    const actionsTaken = [];
    let summary = '';
    const todayTlax = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);

    if (scope === 'finanzas' || cfg.agent_id === 'cfo') {
      const txs = db.prepare('SELECT * FROM transactions').all();
      const fuel = db.prepare('SELECT COALESCE(SUM(cost), 0) AS s FROM fuel_logs').get().s || 0;
      const expenses = db.prepare('SELECT * FROM expenses').all();
      const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente'").all();
      const priceList = getPriceList();
      const { anomalies } = getPriceAudit(priceList);

      let gross = 0;
      let costEst = 0;
      let txGastos = 0;
      for (const t of txs) {
        if (t.movement_type === 'Gasto') {
          // Avoid double-counting gasoline already stored in fuel_logs
          const det = `${t.client || ''} ${t.decoracion_detalle || ''}`.toLowerCase();
          if (!det.includes('gasolina') && !det.includes('combustible')) {
            txGastos += Math.abs(Number(t.total_venta) || 0);
          }
        } else if (t.movement_type === 'Venta' || t.movement_type === 'Apartado') {
          const collected = t.movement_type === 'Apartado'
            ? (Number(t.deposit_amount) || Number(t.total_venta) || 0)
            : (Number(t.total_venta) || 0);
          gross += collected;
          costEst += Number(t.cost_total) > 0 ? Number(t.cost_total) : Math.round(collected * 0.62);
        }
      }
      const extraExpenses = expenses
        .filter((e) => e.category !== 'Libreta Semanal')
        .reduce((a, b) => a + Math.abs(Number(b.amount) || 0), 0);
      const payablesPending = payables.reduce((a, b) => a + Number(b.amount || 0), 0);
      const taxReserve = Math.round(gross * 0.04);
      const freeCash = Math.max(0, gross - costEst - taxReserve - txGastos - extraExpenses - fuel);
      const marginPct = gross > 0 ? Number(((freeCash / gross) * 100).toFixed(1)) : 0;

      details.push(`Ingresos cobrados: ${mxn(gross)} · Costo reposición: ${mxn(costEst)} · Gasolina: ${mxn(fuel)} · Gastos: ${mxn(txGastos + extraExpenses)}.`);
      details.push(`Dinero libre estimado: ${mxn(freeCash)} (${marginPct}%) · Cuentas por pagar pendientes: ${mxn(payablesPending)} (${payables.length}).`);

      if (payablesPending > 0) {
        findings.push({
          id: 'cfo-payables',
          severity: payablesPending > freeCash ? 'high' : 'medium',
          title: `${payables.length} cuenta(s) por pagar a talleres por ${mxn(payablesPending)}`,
          detail: payables.slice(0, 3).map((p) => `${p.supplier}: ${mxn(p.amount)} (vence ${p.due_date || 'sin fecha'})`).join(' | '),
          actionType: 'ask_jarvis',
          actionLabel: '🤖 Revisar con Jarvis',
          actionPayload: { prompt: '¿Cómo están mis cuentas por pagar vs dinero libre?' }
        });
      }

      anomalies.slice(0, 5).forEach((a) => {
        const decId = `DEC-PRICE-${a.clave}`;
        const suggested = Number(a.suggestedPrice) || 0;
        details.push(`⚠️ Precio atípico ${a.clave} (${a.nombre}): ${mxn(a.precio)} (${a.reason}).`);
        findings.push({
          id: decId,
          severity: 'high',
          title: `Precio atípico: ${a.clave} (${mxn(a.precio)})`,
          detail: `${a.nombre} · ${a.reason}${suggested > 0 ? ` · Sugerido: ${mxn(suggested)}` : ''}. Requiere confirmación manual del dueño.`,
          actionType: 'edit_price',
          actionLabel: '🛠 Revisar precio',
          actionPayload: { decisionId: decId, clave: a.clave, currentPrice: a.precio, suggestedPrice: suggested }
        });
        // Price fixes NEVER auto-execute even in Autónomo mode — always create supervised decision
        if (allowDecisions) {
          upsertDecision({
            id: decId,
            badge: 'Precio Atípico',
            tone: 'error',
            title: `Revisar precio ${a.clave} (${a.nombre}): ${mxn(a.precio)}`,
            detail: `${a.reason}. ${suggested > 0 ? `Sugerido estimado: ${mxn(suggested)}` : 'Ingresa el Precio de Tienda oficial.'} (Confirmación manual obligatoria).`,
            actionLabel: suggested > 0 ? `🛠 Ajustar a ${mxn(suggested)}` : '🛠 Editar Precio',
            effectType: 'fix_price',
            payload: { clave: a.clave, newPrice: suggested > 0 ? suggested : a.precio }
          });
        }
      });

      summary = `Auditó ${txs.length} movs, ${payables.length} cuentas por pagar (${mxn(payablesPending)}) y ${priceList.length} SKUs. Libre: ${mxn(freeCash)} (${marginPct}%). Hallazgos: ${findings.length}.`;
    } else if (scope === 'ventas' || cfg.agent_id === 'ventas') {
      const cat = db.prepare('SELECT * FROM catalog_items').all();
      const prices = getPriceList().filter((p) => Number(p.precio) >= 500 && Number(p.precio) <= 80000);
      const ready = cat.filter((c) => Number(c.price) > 0 && c.folder_status === 'Disponible');
      const missingPrice = cat.filter((c) => !c.price || Number(c.price) <= 0);
      const daySeed = Number(todayTlax.replace(/-/g, '')) % Math.max(1, prices.length);
      const featured = [];
      if (ready[0]) featured.push({ sku: ready[0].sku || ready[0].id, nombre: ready[0].title, medidas: '', precio: Number(ready[0].price) });
      for (let i = 0; i < 2 && prices.length > 0; i++) {
        const pick = prices[(daySeed + i * 37) % prices.length];
        featured.push({ sku: pick.clave, nombre: pick.nombre, medidas: pick.medidas || '', precio: Number(pick.precio) });
      }

      details.push(`Catálogo digital: ${cat.length} artículos (${ready.length} con Precio de Tienda, ${missingPrice.length} sin precio público).`);
      featured.forEach((f, idx) => {
        const dep = Math.round(f.precio * ((Number(thresholds.layawayPct) || 30) / 100));
        const nombreFmt = /comedor/i.test(f.nombre) && !/\bcon\b/i.test(f.nombre)
          ? f.nombre.replace(/(\d+)\s*sillas/i, 'CON $1 SILLAS')
          : f.nombre;
        const copyText = `✨ ${nombreFmt} (${f.sku})${f.medidas ? ` · ${f.medidas} cm` : ''} — Precio de Tienda: ${mxn(f.precio)} MXN. ¡Apártalo hoy con 30% (${mxn(dep)})! Entregas en Apizaco y Tlaxcala. A.D.G. Muebles.`;
        details.push(`📣 Copy #${idx + 1}: ${copyText}`);
        findings.push({
          id: `ventas-copy-${idx}-${f.sku}`,
          severity: 'info',
          title: `Copy listo #${idx + 1}: ${nombreFmt} (${mxn(f.precio)})`,
          detail: copyText,
          actionType: 'copy_text',
          actionLabel: '📋 Copiar Copy',
          actionPayload: { text: copyText }
        });
      });

      summary = `Generó ${featured.length} copys variados con Precio de Tienda y detectó ${missingPrice.length} artículos B## pendientes de precio.`;
    } else if (scope === 'inventario' || cfg.agent_id === 'compras') {
      const inv = db.prepare('SELECT * FROM inventory').all();
      const activeTransfers = db.prepare("SELECT sku FROM transfers WHERE status IN ('Solicitado', 'En Camino')").all();
      const activeSkus = new Set(activeTransfers.map((t) => String(t.sku || '').toUpperCase()));

      const availableInv = inv.filter((i) => !/\[APARTAD|APARTADA|VENDID/i.test(i.description || ''));
      const onlySuc = availableInv.filter((i) => Number(i.stock_matriz) === 0 && Number(i.stock_sucursal) > 0 && !activeSkus.has(String(i.sku || '').toUpperCase()));
      const onlyBodega = availableInv.filter((i) => Number(i.stock_matriz) === 0 && Number(i.stock_sucursal) === 0 && (Number(i.stock_bodega) > 0 || Number(i.stock_tlaloc) > 0));
      const trueLowStock = availableInv.filter((i) => {
        const tot = Number(i.stock_matriz) + Number(i.stock_sucursal) + Number(i.stock_bodega || 0) + Number(i.stock_tlaloc || 0);
        const isUniqueSala = thresholds.ignoreUniqueSalas !== false && /^SAL-/i.test(i.sku || '') && tot === 1;
        return tot === 0 || (!isUniqueSala && tot < (Number(i.min_stock) || 1));
      });

      details.push(`Inventario activo (sin apartadas): ${availableInv.length}/${inv.length} SKUs · Traspasos en curso: ${activeTransfers.length}.`);
      details.push(`Balanceo disponible: ${onlySuc.length} solo en Sucursal Centro · ${onlyBodega.length} solo en Bodega Atotonilco/Tlaloc · ${trueLowStock.length} en quiebre/bajo real.`);

      onlySuc.slice(0, 3).forEach((s) => {
        const decId = `DEC-TRF-${s.sku}`;
        findings.push({
          id: decId,
          severity: 'medium',
          title: `Traspaso sugerido: ${s.sku} (Sucursal → Matriz)`,
          detail: `${s.description} · Matriz: 0, Sucursal: ${s.stock_sucursal}.`,
          actionType: 'create_transfer',
          actionLabel: '🚚 Crear traspaso',
          actionPayload: { sku: s.sku, item_description: s.description, from_location: 'Sucursal Centro', to_location: 'Sucursal Matriz' }
        });
        if (allowAutoSafe) {
          // Safe autonomous action: create draft transfer Solicitado if not already open
          const trfId = `TRF-AUTO-${s.sku}-${Date.now().toString().slice(-4)}`;
          db.prepare(`
            INSERT INTO transfers (id, sku, item_description, quantity, from_location, to_location, assigned_driver, status, notes, created_by, created_at, updated_at)
            VALUES (?, ?, ?, 1, 'Sucursal Centro', 'Sucursal Matriz', 'conductor1', 'Solicitado', 'Borrador automático por Agente Compras', 'agente_compras', ?, ?)
          `).run(trfId, s.sku, s.description, new Date().toISOString(), new Date().toISOString());
          activeSkus.add(String(s.sku).toUpperCase());
          actionsTaken.push(`Creó borrador de traspaso ${trfId} (${s.sku}) para David Altamirano.`);
        } else if (allowDecisions) {
          upsertDecision({
            id: decId,
            badge: 'Traspaso Sugerido',
            tone: 'primary',
            title: `Mover ${s.sku} de Sucursal Centro a Matriz`,
            detail: `${s.description} (0 en Matriz, ${s.stock_sucursal} en Sucursal).`,
            actionLabel: '🚚 Programar traspaso',
            effectType: 'create_transfer',
            payload: { sku: s.sku, item_description: s.description, from_location: 'Sucursal Centro', to_location: 'Sucursal Matriz' }
          });
        }
      });

      trueLowStock.slice(0, 3).forEach((l) => {
        findings.push({
          id: `low-${l.sku}`,
          severity: 'high',
          title: `Stock crítico: ${l.sku}`,
          detail: `${l.description} — 0 disponibles entre Matriz, Sucursal y Bodegas.`,
          actionType: 'open_replenishments',
          actionLabel: '🏭 Pedir a Taller MSF',
          actionPayload: { sku: l.sku, item_description: l.description }
        });
      });

      summary = `Auditó ${availableInv.length} SKUs activos (excluyó apartadas y ${activeTransfers.length} traspasos en curso). ${onlySuc.length} candidatos a traspaso y ${trueLowStock.length} en quiebre real.`;
    } else if (scope === 'logistica' || cfg.agent_id === 'logistica') {
      const maxVol = Number(thresholds.maxVolM3) || 14.5;
      const minKml = Number(thresholds.minKmPerLiter) || 7.5;
      const pendingDeliveries = db.prepare("SELECT * FROM calendar_events WHERE delivered = 0 AND type = 'Entrega' ORDER BY date ASC").all();
      const openTransfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino')").all();
      const fuelRows = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 10').all();
      const incidents = pendingDeliveries.filter((e) => e.incident_reason && e.incident_reason.trim());

      // Group deliveries by date + assigned_driver
      const groups = new Map();
      for (const ev of pendingDeliveries) {
        const key = `${ev.date || todayTlax}::${ev.assigned_driver || 'conductor1'}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(ev);
      }

      details.push(`Entregas pendientes reales (type='Entrega'): ${pendingDeliveries.length} en ${groups.size} ruta(s) · Traspasos abiertos: ${openTransfers.length}.`);
      for (const [key, list] of groups.entries()) {
        const [dt, drv] = key.split('::');
        const vol = list.reduce((a, b) => a + (Number(b.cargo_volume_m3) || 3.5), 0);
        const pct = Math.round((vol / maxVol) * 100);
        const unconfirmed = list.filter((e) => !e.driver_availability_status || e.driver_availability_status === 'Pendiente').length;
        const unpaid = list.filter((e) => !e.balance_collected && Number(e.balance_to_collect) > 0);
        details.push(`📅 ${dt} (${drv}): ${list.length} entrega(s) · ${vol.toFixed(1)}/${maxVol} m³ (${pct}%) · Sin confirmar chofer: ${unconfirmed}.`);
        if (vol > maxVol) {
          findings.push({
            id: `log-over-${key}`,
            severity: 'high',
            title: `Sobrecarga Nissan Pickup el ${dt} (${drv}): ${vol.toFixed(1)} m³`,
            detail: `Supera los ${maxVol} m³ (${pct}%). Conviene dividir en 2 viajes o asignar apoyo a conductor2.`,
            actionType: 'ask_jarvis',
            actionLabel: '🚚 Optimizar ruta',
            actionPayload: { prompt: `¿Cómo van las entregas del ${dt}?` }
          });
        }
        if (unpaid.length) {
          const sumBal = unpaid.reduce((a, b) => a + Number(b.balance_to_collect || 0), 0);
          findings.push({
            id: `log-bal-${key}`,
            severity: 'medium',
            title: `Candado de cobro ${dt}: ${unpaid.length} entrega(s) por ${mxn(sumBal)}`,
            detail: unpaid.map((u) => `${u.client}: ${mxn(u.balance_to_collect)}`).join(' | '),
            actionType: 'ask_jarvis',
            actionLabel: '💰 Ver saldos',
            actionPayload: { prompt: '¿Quién tiene saldo contra entrega pendiente?' }
          });
        }
      }

      if (incidents.length) {
        findings.push({
          id: 'log-incidents',
          severity: 'high',
          title: `${incidents.length} incidencia(s) abierta(s) en entregas`,
          detail: incidents.map((i) => `${i.client}: ${i.incident_reason}`).join(' | '),
          actionType: 'ask_jarvis',
          actionLabel: '🚨 Revisar incidencias',
          actionPayload: { prompt: 'Resumen de incidencias de entrega' }
        });
      }

      const validKml = fuelRows.filter((f) => Number(f.km_per_liter) > 0);
      if (validKml.length) {
        const avgKml = validKml.reduce((a, b) => a + Number(b.km_per_liter), 0) / validKml.length;
        details.push(`⛽ Rendimiento promedio reciente: ${avgKml.toFixed(1)} km/L (${fuelRows.length} cargas).`);
        if (avgKml < minKml) {
          findings.push({
            id: 'log-fuel-low',
            severity: 'medium',
            title: `Rendimiento bajo de gasolina: ${avgKml.toFixed(1)} km/L`,
            detail: `Por debajo del umbral configurado (${minKml} km/L). Revisar rutas y mantenimiento Nissan.`,
            actionType: 'ask_jarvis',
            actionLabel: '⛽ Analizar gasolina',
            actionPayload: { prompt: '¿Cuánto llevamos gastado en gasolina?' }
          });
        }
      } else {
        details.push(`⛽ Cargas de gasolina registradas: ${fuelRows.length} (sin odómetro km/L aún).`);
      }

      summary = `Auditó ${pendingDeliveries.length} entregas reales en ${groups.size} ruta(s), ${openTransfers.length} traspasos y ${fuelRows.length} cargas de gasolina. Hallazgos: ${findings.length}.`;
    } else if (scope === 'catalogo' || cfg.agent_id === 'catalogo') {
      const cat = db.prepare('SELECT * FROM catalog_items').all();
      const prices = getPriceList();
      const missingPrice = cat.filter((c) => !c.price || Number(c.price) <= 0);
      const { anomalies, reviewFlags } = getPriceAudit(prices);

      details.push(`Catálogo B##: ${cat.length} piezas (${missingPrice.length} en $0) · Lista oficial: ${prices.length} SKUs (${anomalies.length} anomalías, ${reviewFlags.length} revisiones de hoja).`);
      missingPrice.slice(0, 5).forEach((item) => {
        findings.push({
          id: `cat-zero-${item.id}`,
          severity: 'medium',
          title: `Sin Precio de Tienda: ${item.title || item.sku || item.id}`,
          detail: `Artículo ${item.sku || item.id} aparece en $0 en el catálogo digital. Asignar Precio de Tienda oficial.`,
          actionType: 'ask_jarvis',
          actionLabel: '🏷️ Buscar precio oficial',
          actionPayload: { prompt: `Busca precio oficial para ${item.sku || item.title}` }
        });
      });
      anomalies.slice(0, 4).forEach((a) => {
        findings.push({
          id: `cat-anom-${a.clave}`,
          severity: 'high',
          title: `SKU anómalo ${a.clave}: ${mxn(a.precio)}`,
          detail: `${a.nombre} · ${a.reason}`,
          actionType: 'edit_price',
          actionLabel: '🛠 Corregir precio',
          actionPayload: { decisionId: `DEC-PRICE-${a.clave}`, clave: a.clave, currentPrice: a.precio, suggestedPrice: a.suggestedPrice || 0 }
        });
      });
      reviewFlags.slice(0, 3).forEach((rf) => {
        findings.push({
          id: `cat-rev-${rf.clave}`,
          severity: 'info',
          title: `Revisión hoja oficial ${rf.clave}${rf.precio ? `: ${mxn(rf.precio)}` : ''}`,
          detail: `${rf.nombre || rf.clave} · ${rf.reason}`,
          actionType: 'edit_price',
          actionLabel: '🔍 Revisar con César',
          actionPayload: { decisionId: `DEC-PRICE-${rf.clave}`, clave: rf.clave, currentPrice: rf.precio || 0, suggestedPrice: rf.expectedPrice || 0 }
        });
      });
      summary = `Detectó ${missingPrice.length} artículos B## sin Precio de Tienda, ${anomalies.length} anomalías y ${reviewFlags.length} puntos de revisión en los ${prices.length} SKUs oficiales.`;
    } else if (scope === 'cobranza' || cfg.agent_id === 'cobranza') {
      const expiring = getExpiringLayaways ? getExpiringLayaways() : [];
      const noDateLayaways = db.prepare("SELECT * FROM catalog_items WHERE folder_status = 'Apartado' AND (layaway_due_date IS NULL OR layaway_due_date = '')").all();
      const unpaidDeliveries = db.prepare("SELECT * FROM calendar_events WHERE delivered = 0 AND type = 'Entrega' AND balance_collected = 0 AND balance_to_collect > 0").all();

      const totalExp = expiring.reduce((a, b) => a + Number(b.balance || 0), 0);
      const totalDel = unpaidDeliveries.reduce((a, b) => a + Number(b.balance_to_collect || 0), 0);
      details.push(`Apartados por vencer/vencidos: ${expiring.length} (${mxn(totalExp)}) · Apartados sin fecha límite: ${noDateLayaways.length} · Saldos contra entrega: ${unpaidDeliveries.length} (${mxn(totalDel)}).`);

      expiring.slice(0, 5).forEach((e) => {
        const msg = `Hola ${e.layaway_client || ''}, te saludamos de A.D.G. Muebles & Artesanías para recordarte tu apartado de ${e.title || 'tu mueble'} (saldo ${mxn(e.balance)} MXN, vencimiento ${e.layaway_due_date || 'próximo'}). ¿Te apoyamos con datos para liquidar o agendar entrega?`;
        findings.push({
          id: `cob-lay-${e.id}`,
          severity: e.daysLeft <= 0 ? 'high' : 'medium',
          title: `${e.daysLeft <= 0 ? 'VENCIDO' : `Vence en ${e.daysLeft}d`}: ${e.layaway_client} (${mxn(e.balance)})`,
          detail: `${e.title} · Nota ${e.layaway_note_no || e.id}`,
          actionType: 'whatsapp',
          actionLabel: '📲 Cobrar WhatsApp',
          actionPayload: { url: buildWaLink(e.layaway_phone, msg), text: msg }
        });
      });

      noDateLayaways.slice(0, 3).forEach((l) => {
        const msg = `Hola ${l.layaway_client || ''}, te escribimos de A.D.G. Muebles para confirmar la fecha de liquidación de tu apartado ${l.title}.`;
        findings.push({
          id: `cob-nodate-${l.id}`,
          severity: 'medium',
          title: `Apartado sin fecha límite: ${l.layaway_client || l.title}`,
          detail: `${l.title} · Definir fecha de vencimiento y seguimiento.`,
          actionType: 'whatsapp',
          actionLabel: '📲 Confirmar WhatsApp',
          actionPayload: { url: buildWaLink(l.layaway_phone, msg), text: msg }
        });
      });

      summary = `Monitoreó ${expiring.length} apartados urgentes (${mxn(totalExp)}), ${noDateLayaways.length} sin fecha límite y ${unpaidDeliveries.length} saldos contra entrega (${mxn(totalDel)}).`;
    } else if (scope === 'taller' || cfg.agent_id === 'taller') {
      const repl = db.prepare("SELECT * FROM workshop_replenishments WHERE status IN ('Pendiente', 'Pedido a MSF', 'En Producción') ORDER BY created_at DESC").all();
      const pendingMsf = repl.filter((r) => r.status === 'Pendiente');
      const unsentEmails = repl.filter((r) => !r.email_sent && r.status === 'Pendiente');
      const vidrios = db.prepare('SELECT * FROM vidrios_inventory').all();
      const availVidrios = vidrios.filter((v) => v.section === 'existencia' && Number(v.qty_available) > 0);
      const navisaOrders = vidrios.filter((v) => v.section === 'pedido_navisa');
      const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente'").all();

      details.push(`Taller MSF (Tlaloc, Tlaxcala): ${pendingMsf.length} reposiciones pendientes de pedir (${unsentEmails.length} sin correo enviado), ${repl.length} activas en total.`);
      details.push(`Vidrios Bodega Atotonilco/Oficina: ${availVidrios.length} modelos disponibles (${availVidrios.reduce((a, b) => a + Number(b.qty_available || 0), 0)} pzas) · Pedidos Navisa: ${navisaOrders.length}.`);
      details.push(`Cuentas por pagar a talleres: ${payables.length} por ${mxn(payables.reduce((a, b) => a + Number(b.amount || 0), 0))}.`);

      if (pendingMsf.length) {
        findings.push({
          id: 'taller-msf-pending',
          severity: pendingMsf.length >= (Number(thresholds.pendingReplenishWarn) || 3) ? 'high' : 'medium',
          title: `${pendingMsf.length} reposición(es) pendiente(s) para Taller MSF Tlaloc`,
          detail: pendingMsf.slice(0, 4).map((r) => `${r.item_description} (×${r.quantity}, ${r.sale_unit})`).join(' | '),
          actionType: 'open_replenishments',
          actionLabel: '🏭 Ver lista MSF',
          actionPayload: {}
        });
      }
      if (navisaOrders.length) {
        findings.push({
          id: 'taller-vidrios-navisa',
          severity: 'info',
          title: `${navisaOrders.length} pedido(s) de vidrio en seguimiento (Navisa)`,
          detail: navisaOrders.map((v) => `${v.modelo} ${v.medidas} (×${v.qty_total})`).join(' | '),
          actionType: 'ask_jarvis',
          actionLabel: '🪞 Ver vidrios',
          actionPayload: { prompt: '¿Qué vidrios tenemos en existencia y en pedido Navisa?' }
        });
      }
      summary = `Taller MSF Tlaloc: ${pendingMsf.length} reposiciones por pedir. Bodega Atotonilco: ${availVidrios.length} modelos de vidrio en existencia y ${payables.length} pagos a taller pendientes.`;
    } else if (scope === 'perfil_admin' || cfg.agent_id === 'agente_admin') {
      const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0").all();
      const unconf = pendingDel.filter((d) => !d.driver_availability_status || d.driver_availability_status === 'Pendiente');
      const pendingMsf = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente'").all();
      const unsentMsf = pendingMsf.filter((r) => !r.email_sent);
      const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente'").all();
      const paySum = payables.reduce((a, b) => a + Number(b.amount || 0), 0);

      details.push(`Órdenes de entrega pendientes: ${pendingDel.length} (${unconf.length} sin confirmación de chofer).`);
      details.push(`Reposiciones Taller MSF Tlaloc pendientes: ${pendingMsf.length} (${unsentMsf.length} correos sin enviar) · Cuentas por pagar: ${payables.length} (${mxn(paySum)}).`);
      if (pendingMsf.length) {
        findings.push({
          id: 'padmin-msf',
          severity: unsentMsf.length ? 'high' : 'medium',
          title: `${pendingMsf.length} reposición(es) MSF listas para Lic. Administradora`,
          detail: `${unsentMsf.length} correo(s) sin enviar a Taller MSF (Tlaloc, Tlaxcala).`,
          actionType: 'open_replenishments',
          actionLabel: '📋 Abrir Administración',
          actionPayload: {}
        });
      }
      summary = `Copiloto Lic. Administradora: ${pendingDel.length} entregas por exportar a Excel, ${pendingMsf.length} reposiciones MSF Tlaloc y ${payables.length} cuentas por pagar (${mxn(paySum)}).`;
    } else if (scope === 'perfil_matriz' || cfg.agent_id === 'agente_matriz') {
      const unsent = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente' AND email_sent = 0").all();
      const pendDisc = db.prepare("SELECT * FROM discount_authorizations WHERE status = 'Pendiente'").all();
      const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0").all();
      details.push(`Anti-olvidos Matriz: ${unsent.length} correo(s) de pedido de mercancía sin enviar · ${pendDisc.length} solicitud(es) de autorización de precio.`);
      details.push(`Entregas activas en agenda: ${pendingDel.length} · Tolerancia candado precio oficial: ±${mxn(thresholds.priceToleranceMxn || 50)}.`);
      if (unsent.length) {
        findings.push({
          id: 'pmatriz-unsent',
          severity: 'high',
          title: `${unsent.length} correo(s) de pedido pendientes en Matriz`,
          detail: unsent.slice(0, 3).map((u) => `${u.item_description} (Nota ${u.note_number || u.id})`).join(' | '),
          actionType: 'open_matriz',
          actionLabel: '🛍️ Abrir Copiloto Matriz',
          actionPayload: {}
        });
      }
      summary = `Copiloto Matriz: ${unsent.length} correo(s) sin enviar (recordatorio anti-olvidos), ${pendDisc.length} solicitudes de precio y candado oficial activo.`;
    } else if (scope === 'perfil_chofer' || cfg.agent_id === 'agente_chofer') {
      const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0").all();
      const unconf = pendingDel.filter((d) => !d.driver_availability_status || d.driver_availability_status === 'Pendiente');
      const vidAvail = db.prepare("SELECT COUNT(*) AS c FROM vidrios_inventory WHERE section = 'existencia' AND qty_available > 0").get().c;
      const totVol = pendingDel.reduce((a, b) => a + (Number(b.cargo_volume_m3) || 3.5), 0);
      details.push(`Entregas activas para David: ${pendingDel.length} (${unconf.length} sin confirmar disponibilidad) · Volumen estimado: ${totVol.toFixed(1)}/${thresholds.maxVolM3 || 14.5} m³.`);
      details.push(`Vidrios disponibles en Bodega Atotonilco para alertas de ahorro: ${vidAvail} modelos.`);
      if (unconf.length) {
        findings.push({
          id: 'pchofer-unconf',
          severity: 'medium',
          title: `${unconf.length} entrega(s) esperando confirmación de David`,
          detail: unconf.slice(0, 3).map((u) => `${u.client} (${u.date})`).join(' | '),
          actionType: 'open_driver',
          actionLabel: '🚚 Abrir Copiloto Chofer',
          actionPayload: {}
        });
      }
      summary = `Copiloto Chofer David: ${pendingDel.length} entregas activas (${unconf.length} por confirmar), ${totVol.toFixed(1)} m³ en Nissan Pickup y ${vidAvail} modelos de vidrio monitoreados en Atotonilco.`;
    } else {
      // Custom agent generic analyzer over real SQLite snapshot
      const txCount = db.prepare('SELECT COUNT(*) AS c FROM transactions').get().c;
      const invCount = db.prepare('SELECT COUNT(*) AS c FROM inventory').get().c;
      const delCount = db.prepare("SELECT COUNT(*) AS c FROM calendar_events WHERE delivered = 0 AND type = 'Entrega'").get().c;
      const replCount = db.prepare("SELECT COUNT(*) AS c FROM workshop_replenishments WHERE status = 'Pendiente'").get().c;
      details.push(`Snapshot ERP (${todayTlax}): ${txCount} movimientos, ${invCount} SKUs en inventario, ${delCount} entregas pendientes, ${replCount} reposiciones Taller MSF.`);
      findings.push({
        id: `custom-${cfg.agent_id}-pulse`,
        severity: 'info',
        title: `Pulso operativo (${cfg.name})`,
        detail: `${delCount} entregas pendientes · ${replCount} reposiciones MSF · ${invCount} SKUs monitoreados.`,
        actionType: 'ask_jarvis',
        actionLabel: '🤖 Profundizar',
        actionPayload: { prompt: `Resume el estado del área ${cfg.name}` }
      });
      summary = `Agente personalizado "${cfg.name}" auditó el estado operativo (${txCount} movs, ${delCount} entregas, ${replCount} reposiciones MSF).`;
    }

    return { details, findings, actionsTaken, summary };
  }

  // =========================================================
  // 3. MOTOR HÍBRIDO ASÍNCRONO (SQL EXACTO + GEMINI FLASH)
  // =========================================================
  async function executeAgent(agentId, triggerType = 'manual', actorUser = null) {
    const cfg = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    if (!cfg) throw new Error(`Agente desconocido: ${agentId}`);

    const nowIso = new Date().toISOString();
    const channels = safeJsonParse(cfg.channels_json, { push: true, email: false, decisions: true, whatsapp: false });

    try {
      const analysis = analyzeScope(cfg);
      let finalSummary = analysis.summary;
      let aiUsed = false;
      let aiModel = '';

      const apiKey = process.env.VISION_API_KEY;
      if (cfg.ai_enabled !== 0 && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
        const aiPrompt = [
          `Agente: ${cfg.name} (${cfg.role})`,
          `Modo de autonomía: ${cfg.autonomy_mode}`,
          `Instrucciones del dueño: ${cfg.system_prompt || 'Sé claro, ejecutivo y preciso en español de México.'}`,
          `DATOS VERIFICADOS DE SQLITE (NO inventes cifras fuera de estos datos):`,
          analysis.details.map((d) => `- ${d}`).join('\n'),
          `HALLAZGOS (${analysis.findings.length}):`,
          analysis.findings.slice(0, 6).map((f) => `- [${f.severity}] ${f.title}: ${f.detail}`).join('\n'),
          `Escribe un resumen ejecutivo breve (máximo 3 líneas, en español) con la acción prioritaria para César.`
        ].join('\n');

        const aiRes = await aiClient.callGeminiText({
          apiKey,
          systemInstruction: 'Eres un agente ejecutivo de A.D.G. Muebles & Artesanías. Responde en español mexicano sin inventar precios ni cifras. Usa siempre Precio de Tienda y COMEDOR CON N SILLAS.',
          prompt: aiPrompt,
          timeoutMs: 8000
        });
        if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 10) {
          finalSummary = aiRes.text.trim().slice(0, 500);
          aiUsed = true;
          aiModel = aiRes.model || '';
        }
      }

      const findingsCount = analysis.findings.length;
      db.prepare(`
        UPDATE agent_configs
        SET last_run_at = ?, last_summary = ?, last_findings_count = ?, runs_count = runs_count + 1, updated_at = ?
        WHERE agent_id = ?
      `).run(nowIso, finalSummary, findingsCount, nowIso, agentId);

      db.prepare(`
        INSERT INTO agent_runs (
          agent_id, agent_name, trigger_type, status, findings_count, summary,
          details_json, findings_json, ai_used, model, autonomy_mode, actions_taken_json, error_message, created_at
        ) VALUES (?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
      `).run(
        agentId, cfg.name, triggerType, findingsCount, finalSummary,
        JSON.stringify(analysis.details), JSON.stringify(analysis.findings),
        aiUsed ? 1 : 0, aiModel, cfg.autonomy_mode || 'Supervisado',
        JSON.stringify(analysis.actionsTaken), nowIso
      );

      // Private owner audit log + channels (strictly owner-scoped via canUserSeeAction)
      const actionCode = `agente.${agentId}.run`;
      const isUrgent = analysis.findings.some((f) => f.severity === 'high');
      const shouldEmail = triggerType === 'cron_24_7' && channels.email && (isUrgent || findingsCount > 0) && REPORT_COPY_EMAIL;

      recordActivityAndNotify(actorUser || { username: `agente_${agentId}`, display_name: cfg.name, role: 'SYSTEM_AGENT', unit: 'Global' }, {
        unit: 'Global',
        action: actionCode,
        entityType: 'agent',
        entityId: agentId,
        detail: `${cfg.name} (${triggerType}): ${finalSummary}`,
        sendEmail: false
      });

      if (triggerType === 'cron_24_7' && channels.push && dispatchWebPushForEvent && findingsCount > 0) {
        dispatchWebPushForEvent({
          unit: 'Global',
          action: actionCode,
          title: `${cfg.icon} ${cfg.name}`,
          body: finalSummary.slice(0, 160),
          url: '/#owner-agents',
          actorUsername: null
        }).catch(() => {});
      }

      if (shouldEmail && sendNotificationEmail) {
        sendNotificationEmail({
          to: REPORT_COPY_EMAIL,
          subject: `[A.D.G. Agente ${cfg.icon}] ${cfg.name} — ${findingsCount} hallazgo(s)`,
          html: `<h3>${cfg.icon} ${cfg.name}</h3><p>${finalSummary}</p><ul>${analysis.details.map((d) => `<li>${d}</li>`).join('')}</ul>`
        }).catch(() => {});
      }

      return {
        agent_id: agentId,
        name: cfg.name,
        summary: finalSummary,
        findings: findingsCount,
        finding_cards: analysis.findings,
        details: analysis.details,
        actions_taken: analysis.actionsTaken,
        ai_used: aiUsed,
        model: aiModel,
        ran_at: nowIso
      };
    } catch (err) {
      db.prepare(`
        INSERT INTO agent_runs (
          agent_id, agent_name, trigger_type, status, findings_count, summary,
          details_json, findings_json, ai_used, model, autonomy_mode, actions_taken_json, error_message, created_at
        ) VALUES (?, ?, ?, 'error', 0, ?, '[]', '[]', 0, '', ?, '[]', ?, ?)
      `).run(agentId, cfg.name, triggerType, `Error ejecutando ${cfg.name}: ${err.message}`, cfg.autonomy_mode || 'Supervisado', err.message, nowIso);
      throw err;
    }
  }

  function getAgentsPayload() {
    const rawRuns = db.prepare('SELECT * FROM agent_runs ORDER BY id DESC LIMIT 40').all();
    const runs = rawRuns.map((r) => ({
      ...r,
      ai_used: !!r.ai_used,
      details: safeJsonParse(r.details_json, []),
      findings: safeJsonParse(r.findings_json, []),
      actions_taken: safeJsonParse(r.actions_taken_json, [])
    }));
    const latestByAgent = new Map();
    for (const r of runs) {
      if (!latestByAgent.has(r.agent_id)) latestByAgent.set(r.agent_id, r);
    }
    const agents = db.prepare('SELECT * FROM agent_configs ORDER BY is_custom ASC, rowid ASC').all()
      .map((row) => normalizeAgentRow(row, latestByAgent.get(row.agent_id)));
    return { agents, runs };
  }

  // =========================================================
  // 4. PROGRAMACIÓN CRON DINÁMICA EN VIVO (America/Mexico_City)
  // =========================================================
  function stopAgentCron(agentId) {
    const job = cronJobs.get(agentId);
    if (job) {
      try { job.stop(); } catch (_) {}
      cronJobs.delete(agentId);
    }
  }

  function scheduleAgentCron(cfg) {
    stopAgentCron(cfg.agent_id);
    if (process.env.DISABLE_CRON === '1') return;
    if (!cfg || !cfg.enabled) return;
    const expr = String(cfg.schedule_cron || '').trim();
    if (!expr || !cron.validate(expr)) return;
    const job = cron.schedule(expr, () => {
      const fresh = db.prepare('SELECT enabled FROM agent_configs WHERE agent_id = ?').get(cfg.agent_id);
      if (fresh && fresh.enabled) {
        executeAgent(cfg.agent_id, 'cron_24_7', null).catch((e) => console.error(`[Agent Cron ${cfg.agent_id}]`, e.message));
      }
    }, { timezone: cfg.timezone || TZ });
    cronJobs.set(cfg.agent_id, job);
  }

  function scheduleAllEnabledCrons() {
    const all = db.prepare('SELECT * FROM agent_configs').all();
    all.forEach(scheduleAgentCron);
  }
  scheduleAllEnabledCrons();

  function stopAllAgentCrons() {
    for (const id of [...cronJobs.keys()]) stopAgentCron(id);
  }

  function updateAgentConfigById(agentId, patch, actorUser) {
    const cfg = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    if (!cfg) throw new Error('Agente no encontrado.');

    const name = patch.name !== undefined && String(patch.name).trim() ? String(patch.name).trim() : cfg.name;
    const role = patch.role !== undefined && String(patch.role).trim() ? String(patch.role).trim() : cfg.role;
    const icon = patch.icon !== undefined && String(patch.icon).trim() ? String(patch.icon).trim() : cfg.icon;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cfg.enabled;
    const autonomy_mode = ['Solo Informe', 'Supervisado', 'Autónomo'].includes(patch.autonomy_mode)
      ? patch.autonomy_mode
      : cfg.autonomy_mode;
    const schedule_label = patch.schedule_label !== undefined ? String(patch.schedule_label).trim() : cfg.schedule_label;
    let schedule_cron = cfg.schedule_cron;
    if (patch.schedule_cron !== undefined && String(patch.schedule_cron).trim()) {
      const cand = String(patch.schedule_cron).trim();
      if (!cron.validate(cand)) throw new Error(`Expresión cron inválida: ${cand}`);
      schedule_cron = cand;
    }
    const system_prompt = patch.system_prompt !== undefined ? String(patch.system_prompt) : cfg.system_prompt;
    const thresholds_json = patch.thresholds !== undefined ? JSON.stringify(patch.thresholds) : cfg.thresholds_json;
    const channels_json = patch.channels !== undefined ? JSON.stringify(patch.channels) : cfg.channels_json;
    const ai_enabled = patch.ai_enabled !== undefined ? (patch.ai_enabled ? 1 : 0) : cfg.ai_enabled;
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE agent_configs
      SET name = ?, role = ?, icon = ?, enabled = ?, autonomy_mode = ?, schedule_label = ?,
          schedule_cron = ?, system_prompt = ?, thresholds_json = ?, channels_json = ?,
          ai_enabled = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(name, role, icon, enabled, autonomy_mode, schedule_label, schedule_cron, system_prompt, thresholds_json, channels_json, ai_enabled, nowIso, agentId);

    const updated = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    scheduleAgentCron(updated);

    if (actorUser) {
      recordActivityAndNotify(actorUser, {
        unit: 'Global',
        action: 'agente.config',
        entityType: 'agent',
        entityId: agentId,
        detail: `${name}: ${enabled ? 'Activo' : 'Pausado'} · Modo ${autonomy_mode} · Horario ${schedule_label} (${TZ})`,
        sendEmail: false
      });
    }
    return updated;
  }

  // Expose bridge to Jarvis ADG v2 & server.js stopAllCrons
  if (agentsBridge) {
    agentsBridge.runAgentById = (id, actor) => executeAgent(id, 'jarvis', actor);
    agentsBridge.runAllAgents = async (actor) => {
      const enabled = db.prepare('SELECT agent_id FROM agent_configs WHERE enabled = 1 ORDER BY rowid ASC').all();
      const results = [];
      for (const a of enabled) results.push(await executeAgent(a.agent_id, 'jarvis_all', actor));
      return results;
    };
    agentsBridge.getAgentsSnapshot = () => getAgentsPayload();
    agentsBridge.updateAgentConfig = (id, patch, actor) => updateAgentConfigById(id, patch, actor);
    agentsBridge.stopAllCrons = stopAllAgentCrons;
  }

  // =========================================================
  // 5. ENDPOINTS REST (ESTRICTO verModoDueno)
  // =========================================================
  app.get('/api/agents/status', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    res.json({ ok: true, ...getAgentsPayload() });
  });

  app.post('/api/agents', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const role = String(b.role || '').trim();
    if (!name || !role) return res.status(400).json({ ok: false, error: 'Nombre y rol son obligatorios.' });

    const slugBase = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'custom';
    const agentId = `custom_${slugBase}_${Date.now().toString().slice(-4)}`;
    const icon = String(b.icon || '🤖').trim().slice(0, 4);
    const schedule_cron = String(b.schedule_cron || '0 11 * * *').trim();
    if (!cron.validate(schedule_cron)) {
      return res.status(400).json({ ok: false, error: `Expresión cron inválida: ${schedule_cron}` });
    }
    const schedule_label = String(b.schedule_label || 'Diario 11:00').trim();
    const autonomy_mode = ['Solo Informe', 'Supervisado', 'Autónomo'].includes(b.autonomy_mode) ? b.autonomy_mode : 'Supervisado';
    const data_scope = ['finanzas', 'ventas', 'inventario', 'logistica', 'catalogo', 'cobranza', 'taller', 'perfil_admin', 'perfil_matriz', 'perfil_chofer', 'custom'].includes(b.data_scope)
      ? b.data_scope
      : 'custom';
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO agent_configs (
        agent_id, name, role, icon, enabled, autonomy_mode, schedule_label, schedule_cron, timezone,
        system_prompt, thresholds_json, channels_json, data_scope, is_custom, ai_enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    `).run(
      agentId, name, role, icon, autonomy_mode, schedule_label, schedule_cron, TZ,
      String(b.system_prompt || ''), JSON.stringify(b.thresholds || {}),
      JSON.stringify(b.channels || { push: true, email: false, decisions: true, whatsapp: false }),
      data_scope, nowIso, nowIso
    );

    const created = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    scheduleAgentCron(created);

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'agente.custom_created',
      entityType: 'agent',
      entityId: agentId,
      detail: `${req.user.display_name} creó el agente personalizado "${name}" (${schedule_label}).`,
      sendEmail: false
    });

    res.status(201).json({ ok: true, agent_id: agentId, ...getAgentsPayload() });
  });

  app.put('/api/agents/:agentId/config', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    try {
      updateAgentConfigById(req.params.agentId, req.body || {}, req.user);
      res.json({ ok: true, ...getAgentsPayload() });
    } catch (err) {
      const code = err.message.includes('no encontrado') ? 404 : 400;
      res.status(code).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/agents/:agentId', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const { agentId } = req.params;
    if (BUILTIN_IDS.has(agentId)) {
      return res.status(400).json({ ok: false, error: 'Los 10 agentes integrados (7 operativos + 3 copilotos de perfil) no se pueden eliminar; puedes editarlos o pausarlos.' });
    }
    const cfg = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    if (!cfg) return res.status(404).json({ ok: false, error: 'Agente no encontrado.' });
    stopAgentCron(agentId);
    db.prepare('DELETE FROM agent_configs WHERE agent_id = ?').run(agentId);
    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'agente.custom_deleted',
      entityType: 'agent',
      entityId: agentId,
      detail: `${req.user.display_name} eliminó el agente personalizado "${cfg.name}".`,
      sendEmail: false
    });
    res.json({ ok: true, deleted: agentId, ...getAgentsPayload() });
  });

  app.post('/api/agents/run-all', requireAuth, requirePermission('verModoDueno'), async (req, res) => {
    try {
      const enabledAgents = db.prepare('SELECT agent_id FROM agent_configs WHERE enabled = 1 ORDER BY is_custom ASC, rowid ASC').all();
      const results = [];
      for (const a of enabledAgents) {
        results.push(await executeAgent(a.agent_id, 'manual_all', req.user));
      }
      res.json({
        ok: true,
        results,
        ...getAgentsPayload(),
        state: buildFrontendState(req.user)
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/agents/:agentId/run', requireAuth, requirePermission('verModoDueno'), async (req, res) => {
    try {
      const result = await executeAgent(req.params.agentId, 'manual', req.user);
      res.json({
        ok: true,
        result,
        ...getAgentsPayload(),
        state: buildFrontendState(req.user)
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });
};
