const cron = require('node-cron');

module.exports = function registerAgentsEngine(app, deps) {
  const {
    db,
    requireAuth,
    requirePermission,
    recordActivityAndNotify,
    buildFrontendState,
    getPriceList,
    getExpiringLayaways
  } = deps;

  // =========================================================
  // 1. TABLAS SQLITE PARA LOS 4 AGENTES AUTÓNOMOS 24/7
  // =========================================================
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_configs (
      agent_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT '🤖',
      enabled INTEGER NOT NULL DEFAULT 1,
      autonomy_mode TEXT NOT NULL DEFAULT 'Supervisado',
      schedule_label TEXT NOT NULL DEFAULT 'Diario 08:30',
      last_run_at TEXT DEFAULT '',
      last_summary TEXT DEFAULT 'Pendiente de primera ejecución.',
      last_findings_count INTEGER NOT NULL DEFAULT 0,
      runs_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'ok',
      findings_count INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      details_json TEXT DEFAULT '[]',
      created_at TEXT NOT NULL
    );
  `);

  const DEFAULT_AGENTS = [
    {
      agent_id: 'cfo',
      name: 'Agente CFO (Finanzas & Cobranza)',
      role: 'Audita utilidad real, anomalías de precios, gasolina y apartados vencidos.',
      icon: '💰',
      schedule_label: 'Diario 08:30'
    },
    {
      agent_id: 'ventas',
      name: 'Agente Studio & Ventas',
      role: 'Detecta catálogo sin precio, genera copys para FB/WhatsApp y cotizaciones 30%.',
      icon: '🎨',
      schedule_label: 'Diario 10:00'
    },
    {
      agent_id: 'compras',
      name: 'Agente Compras e Inventario',
      role: 'Vigila las 44 salas e inventario Matriz/Sucursal y sugiere traspasos o compras.',
      icon: '📦',
      schedule_label: 'Diario 08:45'
    },
    {
      agent_id: 'logistica',
      name: 'Agente Logístico (Nissan Pickup)',
      role: 'Optimiza carga (14.5 m³), bloquea entregas con saldo pendiente y audita combustible.',
      icon: '🚚',
      schedule_label: 'Diario 08:00'
    }
  ];

  const insCfg = db.prepare(`
    INSERT OR IGNORE INTO agent_configs (agent_id, name, role, icon, enabled, autonomy_mode, schedule_label)
    VALUES (?, ?, ?, ?, 1, 'Supervisado', ?)
  `);
  for (const a of DEFAULT_AGENTS) {
    insCfg.run(a.agent_id, a.name, a.role, a.icon, a.schedule_label);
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

  // =========================================================
  // 2. LÓGICA REAL DE CADA AGENTE CONTRA SQLITE + 651 SKUs
  // =========================================================
  function executeAgent(agentId, triggerType = 'manual', actorUser = null) {
    const cfg = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    if (!cfg) throw new Error(`Agente desconocido: ${agentId}`);

    const nowIso = new Date().toISOString();
    const details = [];
    let summary = '';
    let findings = 0;

    if (agentId === 'cfo') {
      const txs = db.prepare('SELECT * FROM transactions').all();
      const fuel = db.prepare('SELECT COALESCE(SUM(cost), 0) AS s FROM fuel_logs').get().s || 0;
      const expiring = typeof getExpiringLayaways === 'function' ? getExpiringLayaways() : [];
      const priceList = getPriceList();
      const anomalies = priceList.filter((p) => Number(p.precio) > 80000);

      let gross = 0;
      let gastos = 0;
      for (const t of txs) {
        if (t.movement_type === 'Gasto') gastos += Math.abs(Number(t.total_venta) || 0);
        else if (t.movement_type === 'Venta' || t.movement_type === 'Apartado') {
          gross += t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : (Number(t.total_venta) || 0);
        }
      }
      const freeEst = Math.max(0, gross - Math.round(gross * 0.66) - gastos - fuel);
      details.push(`Ingresos cobrados en SQLite: $${Math.round(gross).toLocaleString('es-MX')} · Gastos: $${Math.round(gastos).toLocaleString('es-MX')} · Gasolina: $${Math.round(fuel).toLocaleString('es-MX')}`);
      details.push(`Utilidad libre estimada protegida: $${Math.round(freeEst).toLocaleString('es-MX')}`);

      if (anomalies.length) {
        findings += anomalies.length;
        anomalies.forEach((a) => {
          details.push(`🚨 Anomalía de precio: ${a.clave} (${a.nombre}) en $${Number(a.precio).toLocaleString('es-MX')}`);
          upsertDecision({
            id: `AG-CFO-ANOM-${a.clave}`,
            badge: 'Agente CFO',
            tone: 'error',
            title: `Corregir precio atípico ${a.clave} ($${Number(a.precio).toLocaleString('es-MX')})`,
            detail: `Detectado automáticamente por Agente CFO en price_list_adg.json.`,
            actionLabel: '🛠 Corregir a $4,500',
            effectType: 'fix_price',
            payload: { clave: a.clave, newPrice: 4500 }
          });
        });
      }
      if (expiring.length) {
        findings += expiring.length;
        expiring.slice(0, 3).forEach((e) => {
          details.push(`📲 Cobranza sugerida: ${e.layaway_client} debe $${Number(e.balance || 0).toLocaleString('es-MX')} (${e.title})`);
        });
      }
      summary = `Auditó ${txs.length} movimientos y ${priceList.length} SKUs. Hallazgos: ${findings} (${anomalies.length} anomalías, ${expiring.length} apartados por vencer).`;
    } else if (agentId === 'ventas') {
      const cat = db.prepare('SELECT * FROM catalog_items').all();
      const missingPrice = cat.filter((c) => !c.price || Number(c.price) <= 0);
      const readyItems = cat.filter((c) => Number(c.price) > 0 && c.folder_status === 'Disponible');
      findings = missingPrice.length;

      details.push(`Catálogo SQLite: ${cat.length} artículos totales · ${readyItems.length} listos con precio · ${missingPrice.length} sin precio público.`);
      const star = readyItems[0] || { title: 'B69 · Buffet Carla Melamina', price: 7350, sku: 'COM-10CAR' };
      const dep = Math.round((Number(star.price) || 7350) * 0.3);
      details.push(`📣 Copy generado (FB/WhatsApp): "✨ ${star.title} — $${Number(star.price).toLocaleString('es-MX')} MXN. Apártalo con $${dep.toLocaleString('es-MX')} (30%) y recíbelo en Apizaco/Tlaxcala. A.D.G. Muebles."`);
      if (missingPrice.length > 0) {
        details.push(`⚠️ Primeros artículos B## sin precio asignado: ${missingPrice.slice(0, 5).map((m) => m.sku || m.id).join(', ')}`);
      }
      summary = `Revisó ${cat.length} piezas del catálogo. Generó copy comercial y detectó ${missingPrice.length} artículos B## sin precio de tienda.`;
    } else if (agentId === 'compras') {
      const inv = db.prepare('SELECT * FROM inventory').all();
      const lowStock = inv.filter((i) => (Number(i.stock_matriz) + Number(i.stock_sucursal)) <= (Number(i.min_stock) || 1));
      const onlySuc = inv.filter((i) => Number(i.stock_matriz) === 0 && Number(i.stock_sucursal) > 0);
      const onlyMat = inv.filter((i) => Number(i.stock_matriz) > 0 && Number(i.stock_sucursal) === 0);
      findings = lowStock.length;

      details.push(`Inventario auditado: ${inv.length} SKUs · ${onlyMat.length} solo en Matriz · ${onlySuc.length} solo en Sucursal Centro.`);
      if (onlySuc.length) {
        const s = onlySuc[0];
        details.push(`🔄 Sugerencia de balanceo: ${s.sku} (${s.description.slice(0, 55)}) está solo en Sucursal.`);
        upsertDecision({
          id: `AG-COMP-TRF-${s.sku}`,
          badge: 'Agente Compras',
          tone: 'primary',
          title: `Traspaso sugerido: ${s.sku} hacia Sucursal Matriz`,
          detail: `${s.description} tiene 0 unidades en Matriz y ${s.stock_sucursal} en Sucursal Centro.`,
          actionLabel: '🚚 Crear traspaso',
          effectType: 'create_transfer',
          payload: { sku: s.sku, item_description: s.description, from_location: 'Sucursal Centro', to_location: 'Sucursal Matriz' }
        });
      }
      details.push(`📉 Artículos en nivel mínimo/única pieza: ${lowStock.length} de ${inv.length} (requieren seguimiento con talleres).`);
      summary = `Auditó ${inv.length} artículos de inventario. Detectó ${lowStock.length} en stock mínimo/único y ${onlySuc.length} candidatos a traspaso.`;
    } else if (agentId === 'logistica') {
      const pending = db.prepare('SELECT * FROM calendar_events WHERE delivered = 0 ORDER BY date ASC').all();
      const unpaid = pending.filter((e) => !e.balance_collected && Number(e.balance_to_collect) > 0);
      const totalVol = pending.reduce((acc, e) => acc + (Number(e.cargo_volume_m3) || 3.5), 0);
      const loadPct = Math.round((totalVol / 14.5) * 100);
      findings = unpaid.length + (totalVol > 14.5 ? 1 : 0);

      details.push(`Entregas pendientes en calendario: ${pending.length} · Volumen estimado: ${totalVol.toFixed(1)} m³ / 14.5 m³ (${loadPct}% Nissan Pickup).`);
      if (unpaid.length) {
        const totalCobrar = unpaid.reduce((a, b) => a + Number(b.balance_to_collect || 0), 0);
        details.push(`🛑 Candado de cobro activo: ${unpaid.length} entrega(s) requieren cobrar $${totalCobrar.toLocaleString('es-MX')} contra entrega antes de bajar mercancía.`);
      } else {
        details.push('✅ Todas las entregas pendientes están liquidadas o listas para ruta con David Altamirano.');
      }
      if (totalVol > 14.5) {
        details.push('⚠️ Sobrecarga detectada (>14.5 m³): dividir en 2 viajes o asignar apoyo a Conductor 2.');
      }
      summary = `Evaluó ${pending.length} entregas (${loadPct}% de capacidad Nissan). ${unpaid.length} con cobro contra entrega protegido.`;
    }

    db.prepare(`
      UPDATE agent_configs
      SET last_run_at = ?, last_summary = ?, last_findings_count = ?, runs_count = runs_count + 1
      WHERE agent_id = ?
    `).run(nowIso, summary, findings, agentId);

    db.prepare(`
      INSERT INTO agent_runs (agent_id, agent_name, trigger_type, status, findings_count, summary, details_json, created_at)
      VALUES (?, ?, ?, 'ok', ?, ?, ?, ?)
    `).run(agentId, cfg.name, triggerType, findings, summary, JSON.stringify(details), nowIso);

    if (actorUser) {
      recordActivityAndNotify(actorUser, {
        unit: 'Global',
        action: `agente.${agentId}.run`,
        entityType: 'agent',
        entityId: agentId,
        detail: `${cfg.name} ejecutado (${triggerType}): ${summary}`,
        sendEmail: false
      });
    }

    return { agent_id: agentId, name: cfg.name, summary, findings, details, ran_at: nowIso };
  }

  function getAgentsPayload() {
    const agents = db.prepare('SELECT * FROM agent_configs ORDER BY rowid ASC').all();
    const runs = db.prepare('SELECT * FROM agent_runs ORDER BY id DESC LIMIT 20').all().map((r) => {
      let details = [];
      try { details = JSON.parse(r.details_json || '[]'); } catch (_) {}
      return { ...r, details };
    });
    return { agents, runs };
  }

  // =========================================================
  // 3. ENDPOINTS DE AGENTES AUTÓNOMOS
  // =========================================================
  app.get('/api/agents/status', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    res.json({ ok: true, ...getAgentsPayload() });
  });

  app.put('/api/agents/:agentId/config', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
    const { agentId } = req.params;
    const cfg = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    if (!cfg) return res.status(404).json({ ok: false, error: 'Agente no encontrado.' });

    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : cfg.enabled;
    const autonomy_mode = ['Supervisado', 'Autónomo'].includes(req.body?.autonomy_mode)
      ? req.body.autonomy_mode
      : cfg.autonomy_mode;

    db.prepare('UPDATE agent_configs SET enabled = ?, autonomy_mode = ? WHERE agent_id = ?')
      .run(enabled, autonomy_mode, agentId);

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'agente.config',
      entityType: 'agent',
      entityId: agentId,
      detail: `${cfg.name}: ${enabled ? 'Activado' : 'Pausado'} · Modo ${autonomy_mode}`,
      sendEmail: false
    });

    res.json({ ok: true, ...getAgentsPayload() });
  });

  app.post('/api/agents/run-all', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const enabledAgents = db.prepare('SELECT agent_id FROM agent_configs WHERE enabled = 1 ORDER BY rowid ASC').all();
    const results = enabledAgents.map((a) => executeAgent(a.agent_id, 'manual_all', req.user));
    res.json({
      ok: true,
      results,
      ...getAgentsPayload(),
      state: buildFrontendState(req.user)
    });
  });

  app.post('/api/agents/:agentId/run', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    try {
      const result = executeAgent(req.params.agentId, 'manual', req.user);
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

  // =========================================================
  // 4. PROGRAMACIÓN AUTOMÁTICA 24/7 (CRON)
  // =========================================================
  cron.schedule('0 8 * * *', () => {
    const a = db.prepare("SELECT enabled FROM agent_configs WHERE agent_id = 'logistica'").get();
    if (a && a.enabled) executeAgent('logistica', 'cron_24_7', null);
  });
  cron.schedule('30 8 * * *', () => {
    const a = db.prepare("SELECT enabled FROM agent_configs WHERE agent_id = 'cfo'").get();
    if (a && a.enabled) executeAgent('cfo', 'cron_24_7', null);
  });
  cron.schedule('45 8 * * *', () => {
    const a = db.prepare("SELECT enabled FROM agent_configs WHERE agent_id = 'compras'").get();
    if (a && a.enabled) executeAgent('compras', 'cron_24_7', null);
  });
  cron.schedule('0 10 * * *', () => {
    const a = db.prepare("SELECT enabled FROM agent_configs WHERE agent_id = 'ventas'").get();
    if (a && a.enabled) executeAgent('ventas', 'cron_24_7', null);
  });
};
