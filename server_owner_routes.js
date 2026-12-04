const fs = require('fs');
const path = require('path');

module.exports = function registerOwnerRoutes(app, deps) {
  const {
    db,
    runTransaction,
    requireAuth,
    requirePermission,
    requireAnyPermission,
    upload,
    recordActivityAndNotify,
    buildFrontendState,
    getPriceList,
    setPriceList,
    detectPriceAnomalies,
    getExpiringLayaways,
    aiClient,
    agentsBridge,
    getTlaxcalaDateStr
  } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  function getPriceAudit(list) {
    if (!detectPriceAnomalies) return { anomalies: [], reviewFlags: [] };
    const res = detectPriceAnomalies(list);
    if (Array.isArray(res)) return { anomalies: res, reviewFlags: [] };
    return {
      anomalies: Array.isArray(res?.anomalies) ? res.anomalies : [],
      reviewFlags: Array.isArray(res?.reviewFlags) ? res.reviewFlags : []
    };
  }

  // Seed default workshop payables if empty
  if (db.prepare('SELECT COUNT(*) AS c FROM payables').get().c === 0) {
    const nowIso = new Date().toISOString();
    const insPay = db.prepare(`
      INSERT OR IGNORE INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insPay.run('PAY-001', 'Taller MSF — Muebles San Francisco (Tlaloc)', 'Reposición Sala Houston 3-2-1 + Tapiz', 14200, '2026-12-08', 'Pendiente', 'admin', nowIso);
    insPay.run('PAY-002', 'Carpintería Atotonilco', 'Lote 2 Comedores Carla Melamina', 19500, '2026-12-12', 'Pendiente', 'admin', nowIso);
  }

  function seedDefaultDecisionsIfEmpty() {
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM owner_decisions').get().c;
    if (cnt > 0) return;
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT OR IGNORE INTO owner_decisions
      (id, badge, tone, title, detail, action_label, effect_type, payload_json, resolved, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    const { anomalies } = getPriceAudit(getPriceList());
    if (anomalies[0]) {
      const a = anomalies[0];
      ins.run(
        `DEC-PRICE-${a.clave}`,
        'Precio Atípico',
        'error',
        `Revisar precio ${a.clave} (${a.nombre}): ${mxn(a.precio)}`,
        `${a.reason}. Requiere confirmación manual del dueño.`,
        a.suggestedPrice ? `🛠 Ajustar a ${mxn(a.suggestedPrice)}` : '🛠 Editar Precio',
        'fix_price',
        JSON.stringify({ clave: a.clave, newPrice: a.suggestedPrice || a.precio }),
        now
      );
    }
    ins.run(
      'DEC-DISC-CARLA',
      'Descuento 8%',
      'warning',
      'Autorizar descuento en MES-20CAR (Comedor Carla CON 8 Sillas)',
      'Sucursal 1 solicita bajar de $26,230 a $24,130 para cerrar hoy. Tu margen neto seguiría en 30%.',
      '✅ Autorizar',
      'approve_discount',
      JSON.stringify({ sku: 'MES-20CAR', item_description: 'COMEDOR CARLA CON 8 SILLAS', official_price: 26230, authorized_price: 24130, discount_pct: 8 }),
      now
    );
  }
  seedDefaultDecisionsIfEmpty();

  // =========================================================
  // 1. RESUMEN FINANCIERO REAL DEL DUEÑO (EXCLUSIVO verModoDueno)
  // =========================================================
  function computeOwnerSummary(unitFilter = 'Consolidado') {
    const allTx = db.prepare('SELECT * FROM transactions ORDER BY rowid DESC').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC').all();
    const expensesRows = db.prepare('SELECT * FROM expenses ORDER BY created_at DESC').all();
    const catalogLayaways = db.prepare("SELECT * FROM catalog_items WHERE folder_status = 'Apartado'").all();
    const expiringLayaways = typeof getExpiringLayaways === 'function' ? getExpiringLayaways() : [];
    const deliveries = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' ORDER BY date DESC, rowid DESC LIMIT 60").all();
    const decisions = db.prepare('SELECT * FROM owner_decisions WHERE resolved = 0 ORDER BY rowid ASC').all();

    function txUnitBucket(tx) {
      const orig = String(tx.origin_location || '').toLowerCase();
      if (orig.includes('bodega') || orig.includes('atotonilco') || orig.includes('tlaloc')) return 'Bodega';
      return tx.location_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    }

    const filteredTx = unitFilter === 'Consolidado'
      ? allTx
      : allTx.filter((t) => txUnitBucket(t) === unitFilter);

    let grossIn = 0;
    let workshopCost = 0;
    let opExpenses = 0;
    let cashIn = 0;
    let speiIn = 0;
    let cardIn = 0;

    for (const tx of filteredTx) {
      if (tx.movement_type === 'Gasto') {
        const det = `${tx.client || ''} ${tx.decoracion_detalle || ''}`.toLowerCase();
        // Exclude gasoline entries already counted in fuel_logs to prevent double-counting
        if (!det.includes('gasolina') && !det.includes('combustible')) {
          opExpenses += Math.abs(Number(tx.total_venta) || 0);
        }
      } else if (tx.movement_type === 'Venta' || tx.movement_type === 'Apartado') {
        const collected = tx.movement_type === 'Apartado'
          ? (Number(tx.deposit_amount) || Number(tx.total_venta) || 0)
          : (Number(tx.total_venta) || 0);
        grossIn += collected;
        const estCost = Number(tx.cost_total) > 0 ? Number(tx.cost_total) : Math.round(collected * 0.62);
        workshopCost += estCost;
        if (tx.payment_method === 'Efectivo') cashIn += collected;
        else if (tx.payment_method === 'Transferencia') speiIn += collected;
        else cardIn += collected;
      }
    }

    // Add non-duplicated expenses (e.g., settled payables / Pago Taller)
    for (const ex of expensesRows) {
      if (ex.category === 'Libreta Semanal') continue; // already counted in transactions Gasto
      const exUnit = ex.unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
      if (unitFilter === 'Consolidado' || unitFilter === exUnit) {
        opExpenses += Math.abs(Number(ex.amount) || 0);
      }
    }

    const fuelTotal = unitFilter === 'Consolidado' || unitFilter === 'Matriz'
      ? fuelLogs.reduce((acc, f) => acc + (Number(f.cost) || 0), 0)
      : 0;

    const taxReserve = Math.round(grossIn * 0.04);
    const totalReserve = workshopCost + fuelTotal + taxReserve;
    const freeCash = Math.max(0, grossIn - totalReserve - opExpenses);
    const netMarginPct = grossIn > 0 ? Number(((freeCash / grossIn) * 100).toFixed(1)) : 0;

    // Deduplicated receivables: track layaway note numbers so delivery balances don't double-count
    let receivables = 0;
    const countedNotes = new Set();
    for (const item of catalogLayaways) {
      const paidRow = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM layaway_payments WHERE catalog_item_id = ?').get(item.id);
      const paid = Number(paidRow?.s) > 0 ? Number(paidRow.s) : (Number(item.layaway_deposit) || 0);
      const bal = Math.max(0, (Number(item.price) || 0) - paid);
      receivables += bal;
      if (item.layaway_note_no) countedNotes.add(String(item.layaway_note_no).trim().toLowerCase());
    }
    for (const ev of deliveries) {
      const noteKey = String(ev.note_number || '').trim().toLowerCase();
      if (!ev.delivered && !ev.balance_collected && Number(ev.balance_to_collect) > 0 && (!noteKey || !countedNotes.has(noteKey))) {
        receivables += Number(ev.balance_to_collect);
      }
    }

    const unitBreakdown = ['Matriz', 'Sucursal', 'Bodega'].map((u) => {
      const list = allTx.filter((t) => txUnitBucket(t) === u && (t.movement_type === 'Venta' || t.movement_type === 'Apartado'));
      const g = list.reduce((a, t) => a + (t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : (Number(t.total_venta) || 0)), 0);
      const c = list.reduce((a, t) => {
        const val = t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : (Number(t.total_venta) || 0);
        return a + (Number(t.cost_total) > 0 ? Number(t.cost_total) : Math.round(val * 0.62));
      }, 0);
      const net = Math.max(0, g - c - Math.round(g * 0.04));
      return { unit: u, gross: g, net };
    });

    const priceList = getPriceList();
    const { anomalies: priceAnomalies, reviewFlags: priceReviewFlags } = getPriceAudit(priceList);
    const payables = db.prepare('SELECT * FROM payables ORDER BY status DESC, due_date ASC').all();
    const payablesPendingTotal = payables.filter((p) => p.status === 'Pendiente').reduce((a, b) => a + Number(b.amount || 0), 0);
    const freightPerDelivery = Math.round(fuelTotal / Math.max(1, deliveries.length));

    const expiringWithWa = expiringLayaways.map((e) => {
      const digits = String(e.layaway_phone || '').replace(/\D/g, '');
      const waMsg = encodeURIComponent(`Hola ${e.layaway_client || ''}, te escribimos de A.D.G. Muebles & Artesanías para recordarte tu apartado de ${e.title || 'tu mueble'} (saldo pendiente ${mxn(e.balance)} MXN). ¿Te apoyamos con datos para liquidar o programar entrega?`);
      return { ...e, waUrl: `https://wa.me/${digits ? (digits.length === 10 ? '52' + digits : digits) : ''}?text=${waMsg}` };
    });

    return {
      unitFilter,
      grossIn,
      workshopCost,
      opExpenses,
      fuelTotal,
      freightPerDelivery,
      taxReserve,
      totalReserve,
      freeCash,
      netMarginPct,
      receivables,
      payablesPendingTotal,
      payables,
      overdueCount: expiringWithWa.length,
      expiringLayaways: expiringWithWa,
      paymentSplit: { cashIn, speiIn, cardIn },
      txCount: filteredTx.length,
      unitBreakdown,
      decisions,
      priceAnomaliesCount: priceAnomalies.length,
      priceReviewFlagsCount: priceReviewFlags.length,
      totalPricesCount: priceList.length,
      recentTransactions: filteredTx.slice(0, 20).map((t) => ({
        id: t.id,
        unit: txUnitBucket(t),
        type: t.movement_type,
        method: t.payment_method,
        client: t.client,
        desc: t.decoracion_detalle || t.note_number || t.movement_type,
        amount: t.movement_type === 'Gasto' ? -Math.abs(Number(t.total_venta) || 0) : (t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : Number(t.total_venta) || 0),
        date: String(t.timestamp || '').slice(0, 16).replace('T', ' ')
      }))
    };
  }

  // =========================================================
  // 2. ENDPOINTS FINANCIEROS Y PRECIOS
  // =========================================================
  app.get('/api/owner/summary', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const unit = String(req.query.unit || 'Consolidado');
    res.json({ ok: true, summary: computeOwnerSummary(unit) });
  });

  app.get('/api/owner/prices', requireAuth, (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const cat = String(req.query.cat || 'ALL').toUpperCase();
    const list = getPriceList();
    const { anomalies, reviewFlags } = getPriceAudit(list);
    const anomSet = new Set([...anomalies.map((a) => a.clave), ...reviewFlags.map((r) => r.clave)]);
    const filtered = list.filter((p) => {
      const clave = String(p.clave || '');
      const catOk = cat === 'ALL'
        ? true
        : cat === 'ANOM'
        ? anomSet.has(clave)
        : clave.toUpperCase().startsWith(cat);
      const qOk = !q || `${clave} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`.toLowerCase().includes(q);
      return catOk && qOk;
    });
    const canSeeCost = !!(req.user && req.user.permissions && req.user.permissions.verModoDueno);
    res.json({
      ok: true,
      total: list.length,
      filteredCount: filtered.length,
      canSeeCost,
      items: filtered.slice(0, 150)
    });
  });

  // =========================================================
  // 3. JARVIS ADG v2 (GEMINI 3.8 + MEMORIA SQLITE + CONFIRMACIÓN 2 PASOS)
  // =========================================================
  function getJarvisHistory(username, limit = 30) {
    const rows = db.prepare(`
      SELECT id, role, content, reply_html, pending_action_json, action_status, model, created_at
      FROM jarvis_messages
      WHERE username = ?
      ORDER BY id DESC LIMIT ?
    `).all(username, limit).reverse();
    return rows.map((r) => {
      let pendingAction = null;
      try { pendingAction = r.pending_action_json ? JSON.parse(r.pending_action_json) : null; } catch (_) {}
      return {
        id: r.id,
        who: r.role === 'user' ? 'user' : 'jarvis',
        text: r.reply_html || r.content,
        raw: r.content,
        pendingAction,
        actionStatus: r.action_status || '',
        model: r.model || '',
        created_at: r.created_at
      };
    });
  }

  function searchPricesRanked(query, limit = 7) {
    const stop = new Set(['busca', 'precio', 'precios', 'lista', 'cuanto', 'cuesta', 'vale', 'para', 'con', 'los', 'las', 'del', 'adg', 'skus', 'dime', 'sobre', 'hay', 'tienen']);
    const tokens = query.toLowerCase().replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ').split(/\s+/).filter((w) => w.length >= 2 && !stop.has(w));
    if (!tokens.length) return [];
    const list = getPriceList();
    const scored = [];
    for (const p of list) {
      const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`.toLowerCase();
      let score = 0;
      for (const tk of tokens) {
        if (hay.includes(tk)) score += 10;
      }
      if (score === tokens.length * 10) score += 25; // full AND bonus
      if (score > 0) scored.push({ p, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.p);
  }

  function detectPendingWriteIntent(prompt, unit) {
    const low = prompt.toLowerCase();
    // 1. Expense / Gasoline write intent (requires explicit verb + amount, never fires on pure question like "¿cuánto gasté?")
    const isQuestion = /^(?:cu[aá]nto|qu[eé]|c[oó]mo|dime|muestra|ver|lista|\?)/i.test(prompt.trim());
    const expMatch = !isQuestion && prompt.match(/(?:registra|anota|agrega|ech[eé]|gast[eé]|pagu[eé]|compra|gasto|flete|gasolina).*?\$?\s*([\d,]{2,8})/i);
    if (expMatch) {
      const amt = Number(expMatch[1].replace(/,/g, '')) || 0;
      if (amt > 0) {
        const targetUnit = low.includes('sucursal') ? 'Sucursal' : (unit === 'Sucursal' ? 'Sucursal' : 'Matriz');
        const isFuel = low.includes('gasolina') || low.includes('combustible') || low.includes('diesel');
        return {
          type: 'record_expense',
          label: isFuel ? `Registrar Gasolina (${mxn(amt)})` : `Registrar Gasto (${mxn(amt)})`,
          summary: `${isFuel ? 'Combustible Nissan Pickup' : 'Gasto operativo'} por ${mxn(amt)} en ${targetUnit}: "${prompt}"`,
          payload: { amount: amt, unit: targetUnit, isFuel, description: prompt }
        };
      }
    }

    // 2. Run agent(s) intent
    if (/(?:ejecuta|corre|lanza|dispara).*(?:agente|todos los agentes|cfo|ventas|compras|logistica|catalogo|cobranza|taller)/i.test(low)) {
      const targetId = ['cfo', 'ventas', 'compras', 'logistica', 'catalogo', 'cobranza', 'taller'].find((id) => low.includes(id)) || 'all';
      return {
        type: 'run_agent',
        label: targetId === 'all' ? 'Ejecutar los 7 Agentes' : `Ejecutar Agente ${targetId.toUpperCase()}`,
        summary: targetId === 'all' ? 'Ejecutar auditoría completa de todos los agentes activos.' : `Ejecutar auditoría inmediata del agente "${targetId}".`,
        payload: { agentId: targetId }
      };
    }

    // 3. Create transfer intent
    if (/(?:crea|programa|haz|manda).*(?:traspaso|mover)/i.test(low)) {
      const skuM = prompt.match(/\b([A-Z]{2,4}-[A-Z0-9-]+)\b/i);
      const sku = skuM ? skuM[1].toUpperCase() : 'SAL-002';
      return {
        type: 'create_transfer',
        label: `Programar Traspaso ${sku}`,
        summary: `Crear orden de traspaso para ${sku} (Sucursal Centro → Sucursal Matriz) asignada a David Altamirano.`,
        payload: { sku, item_description: `Traspaso ${sku} (${prompt})`, from_location: 'Sucursal Centro', to_location: 'Sucursal Matriz' }
      };
    }

    // 4. Pay payable intent
    if (/(?:paga|liquida|salda).*(?:pay-\d+|taller|msf|carpinter)/i.test(low)) {
      const idM = prompt.match(/(PAY-\d+)/i);
      const pending = idM
        ? db.prepare("SELECT * FROM payables WHERE id = ? AND status = 'Pendiente'").get(idM[1].toUpperCase())
        : db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC LIMIT 1").get();
      if (pending) {
        return {
          type: 'pay_payable',
          label: `Liquidar ${pending.id} (${mxn(pending.amount)})`,
          summary: `Marcar como PAGADA la cuenta ${pending.id} de ${pending.supplier} (${pending.concept}) por ${mxn(pending.amount)}.`,
          payload: { payableId: pending.id, supplier: pending.supplier, amount: pending.amount }
        };
      }
    }

    return null;
  }

  app.get('/api/owner/jarvis/history', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    res.json({ ok: true, history: getJarvisHistory(req.user.username) });
  });

  app.delete('/api/owner/jarvis/history', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    db.prepare('DELETE FROM jarvis_messages WHERE username = ?').run(req.user.username);
    res.json({ ok: true, history: [] });
  });

  app.post('/api/owner/jarvis', requireAuth, requirePermission('verModoDueno'), async (req, res) => {
    const prompt = String(req.body?.prompt || '').trim();
    const unit = String(req.body?.unit || 'Consolidado');
    if (!prompt) return res.status(400).json({ ok: false, error: 'Escribe o dicta una consulta.' });

    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO jarvis_messages (session_id, username, role, content, created_at)
      VALUES ('default', ?, 'user', ?, ?)
    `).run(req.user.username, prompt, nowIso);

    // 1. Check for write intent -> NEVER mutate directly; stage 2-step confirmation!
    const staged = detectPendingWriteIntent(prompt, unit);
    if (staged) {
      const actionId = `ACT-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
      const pendingAction = { actionId, ...staged };
      const replyHtml = `⚠️ <strong>Confirmación requerida (2 pasos):</strong><br>${staged.summary}<br><span class="text-slate-400">Presiona <strong>✅ Confirmar</strong> para aplicarlo en SQLite o <strong>❌ Cancelar</strong>.</span>`;
      const ins = db.prepare(`
        INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, pending_action_json, action_status, model, created_at)
        VALUES ('default', ?, 'assistant', ?, ?, ?, 'pending', 'guard-2step', ?)
      `).run(req.user.username, staged.summary, replyHtml, JSON.stringify(pendingAction), new Date().toISOString());

      return res.json({
        ok: true,
        reply: replyHtml,
        replyText: staged.summary,
        messageId: Number(ins.lastInsertRowid),
        pendingAction,
        mutated: false,
        history: getJarvisHistory(req.user.username)
      });
    }

    // 2. Gather exact SQLite tool context for read queries
    const low = prompt.toLowerCase();
    const summary = computeOwnerSummary(unit);
    const toolResults = {};
    let deterministicReply = '';

    if (low.includes('sucursal') || low.includes('matriz') || low.includes('cerr') || low.includes('sede') || low.includes('libre') || low.includes('utilidad') || low.includes('ganancia')) {
      toolResults.summary = { grossIn: summary.grossIn, freeCash: summary.freeCash, netMarginPct: summary.netMarginPct, receivables: summary.receivables, payablesPendingTotal: summary.payablesPendingTotal, unitBreakdown: summary.unitBreakdown };
      const rows = summary.unitBreakdown.map((u) => `• <strong>${u.unit}:</strong> ${mxn(u.gross)} cobrados · ~${mxn(u.net)} libres`).join('<br>');
      deterministicReply = `Comparativa real en SQLite:<br>${rows}<br>Dinero Libre Real: <strong>${mxn(summary.freeCash)} (${summary.netMarginPct}%)</strong> · Por pagar a talleres: <strong>${mxn(summary.payablesPendingTotal)}</strong>.`;
    } else if (low.includes('apartado') || low.includes('vencid') || low.includes('debe') || low.includes('cobran')) {
      toolResults.layaways = summary.expiringLayaways;
      deterministicReply = summary.expiringLayaways.length
        ? `Apartados urgentes (${summary.expiringLayaways.length}):<br>` + summary.expiringLayaways.slice(0, 8).map((e) => `• <strong>${e.layaway_client}</strong> — ${e.title} · Saldo <strong>${mxn(e.balance)}</strong> <a href="${e.waUrl}" target="_blank" rel="noopener" style="color:#34d399;text-decoration:underline;font-weight:700;">[📲 WhatsApp]</a>`).join('<br>')
        : `Tienes <strong>${mxn(summary.receivables)}</strong> por cobrar entre apartados y saldos contra entrega, sin vencimientos críticos hoy.`;
    } else if (low.includes('30 d') || low.includes('sin vender') || low.includes('estancad') || low.includes('real_catalog')) {
      const cat = db.prepare("SELECT id, sku, title, price FROM catalog_items WHERE folder_status = 'Disponible'").all();
      const soldIds = new Set(db.prepare('SELECT DISTINCT catalog_item_id FROM transactions WHERE catalog_item_id IS NOT NULL').all().map((r) => r.catalog_item_id));
      const stale = cat.filter((c) => !soldIds.has(c.id));
      toolResults.staleCount = stale.length;
      deterministicReply = `Productos de <code>real_catalog.json</code> sin venta registrada (${stale.length} de ${cat.length}):<br>` +
        stale.slice(0, 7).map((c) => `• <strong>${c.sku || c.id}</strong> · ${c.title} (${Number(c.price) > 0 ? mxn(c.price) : 'Sin precio'})`).join('<br>');
    } else if (low.includes('vidrio') || low.includes('navisa')) {
      const vidrios = db.prepare('SELECT * FROM vidrios_inventory ORDER BY section ASC').all();
      toolResults.vidriosCount = vidrios.length;
      const avail = vidrios.filter((v) => v.section === 'existencia' && v.qty_available > 0);
      const nav = vidrios.filter((v) => v.section === 'pedido_navisa');
      deterministicReply = `<strong>Vidrios en existencia (${avail.length} modelos):</strong><br>` +
        avail.slice(0, 6).map((v) => `• ${v.modelo} (${v.medidas}) — <strong>${v.qty_available} pzas</strong> en ${v.location_label}`).join('<br>') +
        `<br><strong>Pedidos Navisa:</strong> ${nav.length} modelos en tránsito.`;
    } else if (low.includes('msf') || low.includes('taller') || low.includes('reposici')) {
      const repl = db.prepare("SELECT * FROM workshop_replenishments ORDER BY created_at DESC LIMIT 10").all();
      toolResults.replenishments = repl.length;
      deterministicReply = repl.length
        ? `<strong>Reposiciones Taller MSF (Tlaloc, Tlaxcala):</strong><br>` + repl.map((r) => `• [${r.status}] ${r.item_description} ×${r.quantity} (${r.sale_unit})`).join('<br>')
        : 'No hay reposiciones pendientes para Taller MSF en este momento.';
    } else if (low.includes('agente') || low.includes('estado')) {
      const snap = agentsBridge && agentsBridge.getAgentsSnapshot ? agentsBridge.getAgentsSnapshot() : { agents: [] };
      toolResults.agents = snap.agents.map((a) => ({ id: a.agent_id, name: a.name, findings: a.last_findings_count }));
      deterministicReply = `<strong>Estado de tus ${snap.agents.length} Agentes 24/7:</strong><br>` +
        snap.agents.map((a) => `• ${a.icon} <strong>${a.name}</strong> (${a.enabled ? a.autonomy_mode : 'Pausado'}): ${a.last_findings_count} hallazgo(s)`).join('<br>');
    } else if (low.includes('error') || low.includes('anomal')) {
      const { anomalies: bad, reviewFlags } = getPriceAudit(getPriceList());
      toolResults.anomalies = bad;
      toolResults.reviewFlags = reviewFlags;
      const lines = [];
      if (bad.length) {
        lines.push(`🚨 Anomalías detectadas (${bad.length}):<br>` + bad.map((b) => `• <strong>${b.clave}</strong> (${b.nombre}): ${mxn(b.precio)} — ${b.reason}`).join('<br>'));
      } else {
        lines.push('✅ Ninguna anomalía crítica de precio en los 651 SKUs oficiales.');
      }
      if (reviewFlags.length) {
        lines.push(`🔍 Revisiones de hoja oficial (${reviewFlags.length}):<br>` + reviewFlags.map((r) => `• <strong>${r.clave}</strong>: ${r.reason}`).join('<br>'));
      }
      deterministicReply = lines.join('<br><br>');
    } else if (low.includes('sala') || low.includes('houston') || low.includes('inventario') || low.includes('stock')) {
      const inv = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega FROM inventory ORDER BY sku ASC').all();
      const kw = ['houston', 'tokio', 'milan', 'denver', 'california', 'monaco'].find((w) => low.includes(w)) || '';
      const hits = kw ? inv.filter((i) => i.description.toLowerCase().includes(kw)) : inv.slice(0, 8);
      toolResults.inventory = hits.slice(0, 8);
      deterministicReply = `Inventario real (${hits.length} de ${inv.length}):<br>` +
        hits.slice(0, 8).map((i) => `• <strong>${i.sku}</strong> ${i.description} — M:<strong>${i.stock_matriz}</strong> · S:<strong>${i.stock_sucursal}</strong> · B:<strong>${i.stock_bodega || 0}</strong>`).join('<br>');
    } else {
      const hits = searchPricesRanked(prompt, 7);
      toolResults.prices = hits;
      if (hits.length) {
        deterministicReply = `Resultados en <strong>LISTA DE PRECIOS ADG (${getPriceList().length} SKUs)</strong>:<br>` +
          hits.map((p) => `• <strong>${p.clave}</strong> · ${p.nombre} (${p.medidas || '-'} cm · ${p.linea || '-'}) → <strong>${mxn(p.precio)}</strong>`).join('<br>');
      } else {
        deterministicReply = `Resumen <strong>${unit}</strong>: <strong>${mxn(summary.grossIn)}</strong> cobrados, <strong>${mxn(summary.freeCash)}</strong> libres (${summary.netMarginPct}%), <strong>${mxn(summary.receivables)}</strong> por cobrar y <strong>${mxn(summary.payablesPendingTotal)}</strong> por pagar a talleres.`;
      }
    }

    // 3. Optional Gemini 3.8 synthesis grounded strictly on verified SQLite data
    let finalReply = deterministicReply;
    let modelUsed = 'sqlite-exact';
    const apiKey = process.env.VISION_API_KEY;
    if (apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText && !low.includes('apartado')) {
      const recentHist = getJarvisHistory(req.user.username, 6).slice(0, -1).map((m) => `${m.who === 'user' ? 'César' : 'Jarvis'}: ${m.raw}`).join('\n');
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        modelChain: aiClient.JARVIS_MODEL_CHAIN,
        systemInstruction: 'Eres Jarvis ADG, copiloto privado del dueño César en A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Responde en español claro y conciso usando ÚNICAMENTE los datos verificados de SQLite entregados abajo. Nunca inventes precios ni cifras.',
        prompt: `${recentHist ? `Conversación previa:\n${recentHist}\n\n` : ''}Pregunta actual de César: ${prompt}\n\nDatos verificados de SQLite:\n${deterministicReply.replace(/<[^>]+>/g, ' ')}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 12) {
        finalReply = aiRes.text.trim().replace(/\n/g, '<br>');
        modelUsed = aiRes.model || 'gemini-3.8-flash';
      }
    }

    const ins = db.prepare(`
      INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, tool_calls_json, model, created_at)
      VALUES ('default', ?, 'assistant', ?, ?, ?, ?, ?)
    `).run(req.user.username, finalReply.replace(/<[^>]+>/g, ' '), finalReply, JSON.stringify(toolResults), modelUsed, new Date().toISOString());

    res.json({
      ok: true,
      reply: finalReply,
      replyText: finalReply.replace(/<[^>]+>/g, ' '),
      messageId: Number(ins.lastInsertRowid),
      pendingAction: null,
      toolResults,
      mutated: false,
      model: modelUsed,
      summary,
      history: getJarvisHistory(req.user.username)
    });
  });

  app.post('/api/owner/jarvis/confirm', requireAuth, requirePermission('verModoDueno'), async (req, res) => {
    const actionId = String(req.body?.actionId || '').trim();
    const confirm = req.body?.confirm === true;
    if (!actionId) return res.status(400).json({ ok: false, error: 'Falta actionId.' });

    const msgRow = db.prepare(`
      SELECT * FROM jarvis_messages
      WHERE username = ? AND action_status = 'pending' AND pending_action_json LIKE ?
      ORDER BY id DESC LIMIT 1
    `).get(req.user.username, `%${actionId}%`);
    if (!msgRow) return res.status(404).json({ ok: false, error: 'Acción pendiente no encontrada o ya procesada.' });

    const pending = JSON.parse(msgRow.pending_action_json);
    const nowIso = new Date().toISOString();

    if (!confirm) {
      db.prepare("UPDATE jarvis_messages SET action_status = 'cancelled' WHERE id = ?").run(msgRow.id);
      const cancelMsg = `❌ Acción cancelada: ${pending.label}. No se modificó ningún dato.`;
      db.prepare(`
        INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, action_status, created_at)
        VALUES ('default', ?, 'assistant', ?, ?, 'cancelled', ?)
      `).run(req.user.username, cancelMsg, cancelMsg, nowIso);
      return res.json({ ok: true, cancelled: true, reply: cancelMsg, history: getJarvisHistory(req.user.username) });
    }

    let resultMsg = '';
    const p = pending.payload || {};

    if (pending.type === 'record_expense') {
      const txId = `JRV-${Date.now()}`;
      runTransaction(() => {
        if (p.isFuel) {
          db.prepare(`
            INSERT INTO fuel_logs (driver_username, driver_name, vehicle, km_start, km_end, liters, cost, km_per_liter, station_notes, created_at)
            VALUES (?, ?, 'Nissan Pickup Caja Seca', 0, 0, ?, ?, 0, ?, ?)
          `).run(req.user.username, req.user.display_name, Number((p.amount / 24.5).toFixed(1)), p.amount, p.description, nowIso);
        }
        db.prepare(`
          INSERT INTO transactions (
            id, timestamp, receipt_image_url, location_unit, client, movement_type, payment_method,
            subtotal_muebles, subtotal_artesanias, total_venta, deposit_amount, note_number,
            decoracion_detalle, requires_delivery, origin_location, created_by
          ) VALUES (?, ?, '', ?, 'Registro Confirmado Jarvis ADG', 'Gasto', 'Efectivo', 0, 0, ?, 0, ?, ?, 0, ?, ?)
        `).run(
          txId, nowIso, p.unit || 'Matriz', p.amount, txId, p.description || 'Gasto Jarvis',
          p.unit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
          req.user.username
        );
      });
      recordActivityAndNotify(req.user, {
        unit: p.unit || 'Matriz',
        action: 'jarvis.gasto',
        entityType: 'transaction',
        entityId: txId,
        detail: `Jarvis confirmó gasto por ${mxn(p.amount)} (${p.description})`,
        sendEmail: false
      });
      resultMsg = `✅ Confirmado: gasto por <strong>${mxn(p.amount)}</strong> registrado en SQLite (${p.unit || 'Matriz'}) sin doble conteo.`;
    } else if (pending.type === 'run_agent' && agentsBridge) {
      if (p.agentId === 'all' && agentsBridge.runAllAgents) {
        const rs = await agentsBridge.runAllAgents(req.user);
        resultMsg = `✅ Confirmado: se ejecutaron ${rs.length} agentes activos.`;
      } else if (agentsBridge.runAgentById) {
        const r = await agentsBridge.runAgentById(p.agentId, req.user);
        resultMsg = `✅ Confirmado: <strong>${r.name}</strong> ejecutado (${r.findings} hallazgos).`;
      }
    } else if (pending.type === 'create_transfer') {
      const trfId = `TRF-${Date.now()}`;
      db.prepare(`
        INSERT INTO transfers (id, sku, item_description, quantity, from_location, to_location, assigned_driver, status, notes, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?, 'conductor1', 'Solicitado', 'Confirmado en Jarvis ADG', ?, ?, ?)
      `).run(trfId, p.sku || '', p.item_description || 'Traspaso', p.from_location || 'Sucursal Centro', p.to_location || 'Sucursal Matriz', req.user.username, nowIso, nowIso);
      resultMsg = `✅ Confirmado: traspaso <strong>${trfId}</strong> (${p.sku}) asignado a David Altamirano.`;
    } else if (pending.type === 'pay_payable') {
      const row = db.prepare('SELECT * FROM payables WHERE id = ?').get(p.payableId);
      if (row && row.status === 'Pendiente') {
        runTransaction(() => {
          db.prepare("UPDATE payables SET status = 'Pagado', paid_at = ? WHERE id = ?").run(nowIso, row.id);
          db.prepare(`
            INSERT INTO expenses (id, unit, category, description, amount, payment_method, created_by, created_at)
            VALUES (?, 'Matriz', 'Pago Taller', ?, ?, 'Transferencia', ?, ?)
          `).run(`EXP-${Date.now()}`, `${row.supplier}: ${row.concept}`, row.amount, req.user.username, nowIso);
        });
        resultMsg = `✅ Confirmado: cuenta <strong>${row.id}</strong> (${row.supplier} · ${mxn(row.amount)}) liquidada.`;
      } else {
        resultMsg = '⚠️ La cuenta por pagar ya estaba liquidada.';
      }
    }

    db.prepare("UPDATE jarvis_messages SET action_status = 'confirmed' WHERE id = ?").run(msgRow.id);
    db.prepare(`
      INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, action_status, created_at)
      VALUES ('default', ?, 'assistant', ?, ?, 'confirmed', ?)
    `).run(req.user.username, resultMsg.replace(/<[^>]+>/g, ' '), resultMsg, nowIso);

    res.json({
      ok: true,
      confirmed: true,
      reply: resultMsg,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user),
      history: getJarvisHistory(req.user.username)
    });
  });

  // =========================================================
  // 4. ESCÁNER LIBRETA COMPLETA (BATCH OCR — subirNotas)
  // =========================================================
  app.post('/api/owner/ocr-batch', requireAuth, requirePermission('subirNotas'), upload.single('hoja'), async (req, res) => {
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const priceList = getPriceList();

    function validateRow(row) {
      const q = String(row.sku || row.desc || '').toLowerCase();
      const match = priceList.find((p) =>
        (row.sku && String(p.clave || '').toLowerCase() === String(row.sku).toLowerCase()) ||
        (q.length >= 4 && String(p.nombre || '').toLowerCase().includes(q.slice(0, 12)))
      );
      if (row.type === 'Gasto') return { ...row, status: 'err', msg: 'Descuenta de corte efectivo' };
      if (match && row.type === 'Venta' && Math.abs(Number(row.amount) - Number(match.precio)) > 500) {
        const diff = Number(row.amount) - Number(match.precio);
        return { ...row, sku: match.clave, status: 'warn', msg: `Lista ADG: ${mxn(match.precio)} (${diff >= 0 ? '+' : ''}${mxn(diff)})` };
      }
      return { ...row, status: 'ok', msg: match ? `Validado ${match.clave}` : 'Listo para SQLite' };
    }

    if (req.file && process.env.VISION_API_KEY && !process.env.VISION_API_KEY.startsWith('TU_API_KEY') && aiClient) {
      try {
        const base64Data = fs.readFileSync(req.file.path).toString('base64');
        const prompt = `Eres el escáner contable de A.D.G. Muebles & Artesanías.
Extrae TODOS los renglones de esta hoja de libreta semanal (${unit}) en un arreglo JSON puro (sin markdown):
[{ "nota": "Nota 412", "type": "Venta" | "Apartado" | "Gasto", "sku": "CLAVE o vacío", "desc": "descripción", "client": "nombre o Cliente Mostrador", "method": "Efectivo" | "Transferencia" | "Tarjeta", "amount": 7350 }]`;
        const aiRes = await aiClient.callGeminiVisionWithFallback(process.env.VISION_API_KEY, [
          { text: prompt },
          { inline_data: { mime_type: req.file.mimetype || 'image/jpeg', data: base64Data } }
        ]);
        if (aiRes && aiRes.ok && aiRes.text) {
          const cleaned = aiRes.text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
          const parsed = JSON.parse(cleaned);
          if (Array.isArray(parsed) && parsed.length) {
            return res.json({ ok: true, source: aiRes.model || 'gemini_flash_live', unit, rows: parsed.map(validateRow) });
          }
        }
      } catch (err) {
        console.warn('[Batch OCR] Fallback a muestra:', err.message);
      }
    }

    const sampleRows = [
      { nota: 'Nota 412', type: 'Venta', sku: 'COM-10CAR', desc: 'Buffet Carla Melamina (B69)', client: 'Ana Karen Morales', method: 'Efectivo', amount: 7350 },
      { nota: 'Nota 413', type: 'Apartado', sku: 'BUR-02MAZ', desc: 'Buró Mazatlán x2 CHO (Anticipo)', client: 'Carlos Rivera', method: 'Transferencia', amount: 2000 },
      { nota: 'Nota 414', type: 'Venta', sku: 'VIT-01MIC', desc: 'Vitrina Despencero CHO (B47)', client: 'Familia Ortiz', method: 'Tarjeta', amount: 6200 },
      { nota: 'Nota 415', type: 'Venta', sku: 'MES-04MON-153', desc: 'Mesa Montse CON 6 sillas', client: 'Roberto Sánchez', method: 'Efectivo', amount: 15500 },
      { nota: 'Nota 389', type: 'Apartado', sku: 'BAS-01AKZ', desc: 'Abono Apartado Base Apolo KZ', client: 'Patricia López', method: 'Efectivo', amount: 1500 },
      { nota: 'Caja Sem49', type: 'Gasto', sku: 'OP-EMP', desc: 'Emplaye y maniobra descarga', client: 'Gasto Operativo', method: 'Efectivo', amount: -480 }
    ].map(validateRow);

    res.json({ ok: true, source: req.file ? 'assisted_fallback' : 'sample_semana_49', unit, rows: sampleRows });
  });

  app.post('/api/owner/ocr-batch/commit', requireAuth, requirePermission('subirNotas'), (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    if (!rows.length) return res.status(400).json({ ok: false, error: 'No hay renglones para guardar.' });

    const nowIso = new Date().toISOString();
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : nowIso.slice(0, 10);
    runTransaction(() => {
      const ins = db.prepare(`
        INSERT INTO transactions (
          id, timestamp, receipt_image_url, location_unit, client, movement_type, payment_method,
          subtotal_muebles, subtotal_artesanias, total_venta, deposit_amount, cost_total,
          note_number, decoracion_detalle, requires_delivery, origin_location, created_by
        ) VALUES (?, ?, '', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?)
      `);
      const insExp = db.prepare(`
        INSERT INTO expenses (id, unit, category, description, amount, payment_method, created_by, created_at)
        VALUES (?, ?, 'Libreta Semanal', ?, ?, ?, ?, ?)
      `);
      let netCashDelta = 0;
      rows.forEach((r, idx) => {
        const type = ['Venta', 'Apartado', 'Gasto'].includes(r.type) ? r.type : (Number(r.amount) < 0 ? 'Gasto' : 'Venta');
        const method = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(r.method) ? r.method : 'Efectivo';
        const absAmt = Math.abs(Number(r.amount) || 0);
        const dep = type === 'Apartado' ? absAmt : 0;
        const estCost = type === 'Gasto' ? 0 : Math.round(absAmt * 0.62);
        const id = `BATCH-${Date.now()}-${idx}`;
        ins.run(
          id, nowIso, unit, r.client || r.nota || 'Cliente Libreta', type, method,
          type === 'Gasto' ? 0 : absAmt, absAmt, dep, estCost,
          r.nota || id, `${r.sku ? r.sku + ' · ' : ''}${r.desc || ''}`,
          unit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
          req.user.username
        );
        if (type === 'Gasto') {
          insExp.run(`EXP-${Date.now()}-${idx}`, unit, r.desc || r.nota || 'Gasto libreta', absAmt, method, req.user.username, nowIso);
          if (method === 'Efectivo') netCashDelta -= absAmt;
        } else if (method === 'Efectivo') {
          netCashDelta += absAmt;
        }
      });
      if (netCashDelta !== 0) {
        const curCash = db.prepare('SELECT * FROM cash_register_days WHERE unit = ? AND date = ?').get(unit, today);
        if (curCash) {
          const nextCounted = (Number(curCash.efectivo_contado) || Number(curCash.fondo_inicial) || 0) + netCashDelta;
          db.prepare('UPDATE cash_register_days SET efectivo_contado = ? WHERE unit = ? AND date = ?').run(nextCounted, unit, today);
        } else {
          const baseFondo = unit === 'Sucursal' ? 3000 : 5000;
          db.prepare('INSERT INTO cash_register_days (unit, date, fondo_inicial, efectivo_contado) VALUES (?, ?, ?, ?)').run(unit, today, baseFondo, baseFondo + netCashDelta);
        }
      }
    });

    recordActivityAndNotify(req.user, {
      unit,
      action: 'ocr.batch_commit',
      entityType: 'transaction',
      entityId: `BATCH-${rows.length}`,
      detail: `${req.user.display_name} inyectó ${rows.length} movimientos de libreta semanal (${unit}) a SQLite.`,
      sendEmail: false
    });

    const isOwner = !!(req.user && req.user.permissions && req.user.permissions.verModoDueno);
    res.json({
      ok: true,
      inserted: rows.length,
      summary: isOwner ? computeOwnerSummary('Consolidado') : null,
      state: buildFrontendState(req.user)
    });
  });

  // =========================================================
  // 5. DECISIONES DEL DUEÑO (APROBAR + EDITAR PRECIO + RECHAZAR)
  // =========================================================
  app.post('/api/owner/decisions/:id/resolve', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const id = req.params.id;
    const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);
    if (!dec) return res.status(404).json({ ok: false, error: 'Decisión no encontrada.' });

    let payload = {};
    try { payload = JSON.parse(dec.payload_json || '{}'); } catch (_) {}
    const nowIso = new Date().toISOString();
    let feedback = `Decisión "${dec.title}" aprobada.`;

    if (dec.effect_type === 'fix_price' && payload.clave) {
      const targetPrice = Number(req.body?.newPrice) > 0 ? Number(req.body.newPrice) : Number(payload.newPrice);
      if (!targetPrice || targetPrice <= 0) {
        return res.status(400).json({ ok: false, error: 'Indica un Precio de Tienda válido (> $0).' });
      }
      const list = getPriceList();
      const idx = list.findIndex((p) => p.clave === payload.clave);
      if (idx !== -1) {
        list[idx].precio = targetPrice;
        setPriceList(list);
        if (process.env.DB_PATH !== ':memory:') {
          try { fs.writeFileSync(path.join(__dirname, 'data', 'price_list_adg.json'), JSON.stringify(list, null, 2)); } catch (_) {}
        }
        feedback = `Precio de ${payload.clave} actualizado a ${mxn(targetPrice)} en lista oficial ADG.`;
      }
    } else if (dec.effect_type === 'approve_discount') {
      const authId = payload.auth_id || `DISC-${Date.now()}`;
      const existingAuth = db.prepare('SELECT id FROM discount_authorizations WHERE id = ? OR decision_id = ?').get(authId, id);
      if (existingAuth) {
        db.prepare("UPDATE discount_authorizations SET status = 'Aprobado', approved_by = ?, resolved_at = ? WHERE id = ?")
          .run(req.user.username, nowIso, existingAuth.id);
      } else {
        db.prepare(`
          INSERT INTO discount_authorizations (id, decision_id, sku, item_description, official_price, authorized_price, discount_pct, requested_by, approved_by, status, reason, created_at, resolved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Aprobado', ?, ?, ?)
        `).run(
          authId, id, payload.sku || '', payload.item_description || dec.title,
          Number(payload.official_price) || 0, Number(payload.authorized_price || payload.requested_price) || 0,
          Number(payload.discount_pct) || 0, payload.requested_by || 'sucursal1',
          req.user.username, payload.reason || 'Aprobado desde Modo Dueño', nowIso, nowIso
        );
      }
      feedback = `Descuento autorizado (${payload.sku || dec.title}) y guardado en discount_authorizations.`;
    } else if (dec.effect_type === 'create_transfer') {
      const trfId = `TRF-${Date.now()}`;
      db.prepare(`
        INSERT INTO transfers (id, sku, item_description, quantity, from_location, to_location, assigned_driver, status, notes, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?, 'conductor1', 'Solicitado', 'Autorizado desde Modo Dueño', ?, ?, ?)
      `).run(
        trfId, payload.sku || 'SAL-002', payload.item_description || 'Sala en traspaso',
        payload.from_location || 'Sucursal Centro', payload.to_location || 'Sucursal Matriz',
        req.user.username, nowIso, nowIso
      );
      feedback = `Traspaso ${trfId} creado y asignado a David Altamirano (conductor1).`;
    }

    db.prepare('UPDATE owner_decisions SET resolved = 1, resolved_at = ?, resolved_by = ? WHERE id = ?')
      .run(nowIso, req.user.username, id);

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'owner.decision_resolved',
      entityType: 'decision',
      entityId: id,
      detail: feedback,
      sendEmail: false
    });

    res.json({
      ok: true,
      feedback,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user)
    });
  });

  app.post('/api/owner/decisions/:id/reject', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const id = req.params.id;
    const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);
    if (!dec) return res.status(404).json({ ok: false, error: 'Decisión no encontrada.' });
    const reason = String(req.body?.reason || 'Descartada por el dueño').trim();
    const nowIso = new Date().toISOString();

    db.prepare('UPDATE owner_decisions SET resolved = 2, resolved_at = ?, resolved_by = ? WHERE id = ?')
      .run(nowIso, req.user.username, id);

    if (dec.effect_type === 'approve_discount') {
      db.prepare("UPDATE discount_authorizations SET status = 'Rechazado', approved_by = ?, resolved_at = ? WHERE decision_id = ?")
        .run(req.user.username, nowIso, id);
    }

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'owner.decision_rejected',
      entityType: 'decision',
      entityId: id,
      detail: `Decisión rechazada (${dec.title}): ${reason}`,
      sendEmail: false
    });

    res.json({
      ok: true,
      feedback: `Decisión rechazada: ${dec.title}`,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user)
    });
  });

  // Venta rápida desde Modo Dueño
  app.post('/api/owner/quick-sale', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const amount = Number(req.body?.amount) || 21380;
    const cost = Number(req.body?.cost) || Math.round(amount * 0.62);
    const title = String(req.body?.title || 'MES-09CAR · Comedor Carla CON 6 Sillas');
    const client = String(req.body?.client || 'Venta Rápida Modo Dueño');
    const method = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(req.body?.method) ? req.body.method : 'Transferencia';
    const nowIso = new Date().toISOString();
    const txId = `OWN-${Date.now()}`;

    db.prepare(`
      INSERT INTO transactions (
        id, timestamp, receipt_image_url, location_unit, client, movement_type, payment_method,
        subtotal_muebles, subtotal_artesanias, total_venta, deposit_amount, cost_total,
        note_number, decoracion_detalle, requires_delivery, origin_location, created_by
      ) VALUES (?, ?, '', ?, ?, 'Venta', ?, ?, 0, ?, 0, ?, ?, ?, 0, ?, ?)
    `).run(
      txId, nowIso, unit, client, method, amount, amount, cost, txId, title,
      unit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
      req.user.username
    );

    recordActivityAndNotify(req.user, {
      unit,
      action: 'venta.rapida_dueno',
      entityType: 'transaction',
      entityId: txId,
      detail: `Venta rápida registrada: ${title} (${mxn(amount)} · ${method})`,
      sendEmail: false
    });

    res.json({
      ok: true,
      id: txId,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user)
    });
  });

  // =========================================================
  // 6. CUENTAS POR PAGAR A TALLERES (Dueño + Lic. Administradora)
  // =========================================================
  app.get('/api/owner/payables', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), (req, res) => {
    const payables = db.prepare('SELECT * FROM payables ORDER BY status DESC, due_date ASC').all();
    const pendingTotal = payables.filter((p) => p.status === 'Pendiente').reduce((a, b) => a + Number(b.amount || 0), 0);
    res.json({ ok: true, payables, pendingTotal });
  });

  app.post('/api/owner/payables', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), (req, res) => {
    const supplier = String(req.body?.supplier || '').trim();
    const concept = String(req.body?.concept || '').trim();
    const amount = Number(req.body?.amount) || 0;
    const dueDate = String(req.body?.due_date || '').trim();
    if (!supplier || amount <= 0) return res.status(400).json({ ok: false, error: 'Proveedor y monto son obligatorios.' });
    const id = `PAY-${Date.now()}`;
    db.prepare(`
      INSERT INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, 'Pendiente', ?, ?)
    `).run(id, supplier, concept || 'Reposición taller', amount, dueDate, req.user.username, new Date().toISOString());
    const isOwner = !!(req.user && req.user.permissions && req.user.permissions.verModoDueno);
    res.json({ ok: true, id, summary: isOwner ? computeOwnerSummary('Consolidado') : null });
  });

  app.put('/api/owner/payables/:id/pay', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), (req, res) => {
    const id = req.params.id;
    const row = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Cuenta por pagar no encontrada.' });
    const nowIso = new Date().toISOString();
    runTransaction(() => {
      db.prepare("UPDATE payables SET status = 'Pagado', paid_at = ? WHERE id = ?").run(nowIso, id);
      db.prepare(`
        INSERT INTO expenses (id, unit, category, description, amount, payment_method, created_by, created_at)
        VALUES (?, 'Matriz', 'Pago Taller', ?, ?, 'Transferencia', ?, ?)
      `).run(`EXP-${Date.now()}`, `${row.supplier}: ${row.concept}`, row.amount, req.user.username, nowIso);
    });
    recordActivityAndNotify(req.user, {
      unit: 'Matriz',
      action: 'payables.pagado',
      entityType: 'payable',
      entityId: id,
      detail: `Pagado a ${row.supplier} (${row.concept}) por ${mxn(row.amount)}`,
      sendEmail: false
    });
    const isOwner = !!(req.user && req.user.permissions && req.user.permissions.verModoDueno);
    res.json({
      ok: true,
      summary: isOwner ? computeOwnerSummary('Consolidado') : null,
      state: buildFrontendState(req.user)
    });
  });
};
