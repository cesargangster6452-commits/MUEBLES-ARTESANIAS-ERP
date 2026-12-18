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
    matchOfficialPriceItem,
    autoQueueWorkshopReplenishments,
    escapeHtml,
    aiClient,
    agentsBridge,
    getTlaxcalaDateStr,
    getTlaxcalaTimestampStr
  } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
  const esc = typeof escapeHtml === 'function'
    ? escapeHtml
    : (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const nowTs = () => (typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString());
  const isOwnerUser = (user) => !!(user && user.permisos && user.permisos.verModoDueno === true);
  const resolveSummaryUnit = (req, fallback = 'Consolidado') => {
    const raw = String(req.body?.summaryUnit || req.query?.unit || req.body?.unit || fallback || 'Consolidado').trim();
    return ['Consolidado', 'Matriz', 'Sucursal', 'Bodega'].includes(raw) ? raw : 'Consolidado';
  };

  function normText(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[¿¡?!.,;:()"']/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function safeMarkdownToHtml(text) {
    const escaped = esc(text);
    return escaped
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\n/g, '<br>');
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

  function applyOfficialPriceUpdate(clave, newPrice, nombreHint = '') {
    const list = getPriceList();
    const targetClave = String(clave || '').trim().toUpperCase();
    const matches = [];
    list.forEach((p, idx) => {
      if (String(p.clave || '').trim().toUpperCase() === targetClave) matches.push(idx);
    });
    if (!matches.length) return null;

    let chosenIdx = matches[0];
    if (matches.length > 1 && nombreHint) {
      const hintNorm = normText(nombreHint);
      const better = matches.find((i) => normText(list[i].nombre || '').includes(hintNorm) || hintNorm.includes(normText(list[i].nombre || '')));
      if (better !== undefined) chosenIdx = better;
    }

    const oldPrice = Number(list[chosenIdx].precio) || 0;
    list[chosenIdx].precio = newPrice;
    setPriceList(list);
    if (process.env.DB_PATH !== ':memory:') {
      try { fs.writeFileSync(path.join(__dirname, 'data', 'price_list_adg.json'), JSON.stringify(list, null, 2)); } catch (_) {}
    }

    // Sync matching catalog_items and inventory prices
    try {
      db.prepare('UPDATE catalog_items SET price = ?, updated_at = ? WHERE UPPER(TRIM(COALESCE(sku, \'\'))) = ?').run(newPrice, nowTs(), targetClave);
      db.prepare('UPDATE inventory SET unit_price = ? WHERE UPPER(TRIM(COALESCE(sku, \'\'))) = ?').run(newPrice, targetClave);
    } catch (_) {}

    return { item: list[chosenIdx], oldPrice, newPrice };
  }

  // =========================================================
  // 0. SEED + F09 LIVE DB SELF-HEALING MIGRATIONS
  // =========================================================
  if (db.prepare('SELECT COUNT(*) AS c FROM payables').get().c === 0) {
    const ts = nowTs();
    const insPay = db.prepare(`
      INSERT OR IGNORE INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insPay.run('PAY-001', 'Taller MSF — Muebles San Francisco (Tlaloc)', 'Reposición Sala Houston 3-2-1 + Tapiz', 14200, '2026-12-08', 'Pendiente', 'admin', ts);
    insPay.run('PAY-002', 'Carpintería Atotonilco', 'Lote 2 Comedores Carla Melamina', 19500, '2026-12-12', 'Pendiente', 'admin', ts);
  } else {
    // Normalize legacy PAY-001 supplier name
    db.prepare(`
      UPDATE payables
      SET supplier = 'Taller MSF — Muebles San Francisco (Tlaloc)'
      WHERE id = 'PAY-001' AND supplier != 'Taller MSF — Muebles San Francisco (Tlaloc)' AND LOWER(supplier) LIKE '%san francisco%' OR (id = 'PAY-001' AND LOWER(supplier) LIKE '%taller%')
    `).run();
  }

  function seedDefaultDecisionsIfEmpty() {
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM owner_decisions').get().c;
    if (cnt > 0) return;
    const now = nowTs();
    const ins = db.prepare(`
      INSERT OR IGNORE INTO owner_decisions
      (id, badge, tone, title, detail, action_label, effect_type, payload_json, resolved, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)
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
        JSON.stringify({ clave: a.clave, nombre: a.nombre, newPrice: a.suggestedPrice || a.precio }),
        now
      );
    }
    ins.run(
      'DEC-DISC-CARLA',
      'Descuento 8%',
      'warning',
      'Autorizar descuento en COM-N-116 (Comedor Mesa Carla CON 8 Sillas)',
      'Sucursal 1 solicita bajar de $26,230 a $24,130 para cerrar hoy. Tu margen neto seguiría en 30%.',
      '✅ Autorizar',
      'approve_discount',
      JSON.stringify({ sku: 'COM-N-116', item_description: 'COMEDOR MESA CARLA CON 8 SILLAS', official_price: 26230, authorized_price: 24130, discount_pct: 8 }),
      now
    );
  }
  seedDefaultDecisionsIfEmpty();

  // F09 Live DB self-healing migrations on owner_decisions
  try {
    const tsMig = nowTs();
    // 1. Auto-close stale DEC-ANOM-BAN-09BKZ
    db.prepare(`
      UPDATE owner_decisions
      SET resolved = 1, status = 'approved', resolved_at = ?, resolved_by = 'system_migration'
      WHERE id = 'DEC-ANOM-BAN-09BKZ' AND resolved = 0
    `).run(tsMig);

    // 2. Deduplicate DEC-TRF-HOUSTON if DEC-TRF-SAL-002 exists or close duplicate
    const hasSal002 = db.prepare("SELECT id FROM owner_decisions WHERE id = 'DEC-TRF-SAL-002'").get();
    if (hasSal002) {
      db.prepare(`
        UPDATE owner_decisions
        SET resolved = 2, status = 'rejected', rejection_reason = 'Duplicado de DEC-TRF-SAL-002', resolved_at = ?, resolved_by = 'system_migration'
        WHERE id = 'DEC-TRF-HOUSTON' AND resolved = 0
      `).run(tsMig);
    }

    // 3. Replace legacy fake SKUs in unresolved owner_decisions
    const fakeSkuMap = [
      ['MES-20CAR', 'COM-N-116'],
      ['MES-09CAR', 'COM-N-107'],
      ['MES-04MON-153', 'COM-N-125']
    ];
    const pendingDecs = db.prepare('SELECT id, title, detail, payload_json FROM owner_decisions WHERE resolved = 0').all();
    for (const d of pendingDecs) {
      let title = d.title || '';
      let detail = d.detail || '';
      let payload = d.payload_json || '{}';
      let changed = false;
      for (const [oldSku, realSku] of fakeSkuMap) {
        if (title.includes(oldSku) || detail.includes(oldSku) || payload.includes(oldSku)) {
          title = title.split(oldSku).join(realSku);
          detail = detail.split(oldSku).join(realSku);
          payload = payload.split(oldSku).join(realSku);
          changed = true;
        }
      }
      if (changed) {
        db.prepare('UPDATE owner_decisions SET title = ?, detail = ?, payload_json = ? WHERE id = ?').run(title, detail, payload, d.id);
      }
    }
  } catch (_) {}

  // =========================================================
  // 1. RESUMEN FINANCIERO REAL DEL DUEÑO (EXCLUSIVO verModoDueno)
  // =========================================================
  function computeOwnerSummary(unitFilter = 'Consolidado') {
    const allTx = db.prepare('SELECT * FROM transactions ORDER BY rowid DESC').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC').all();
    const expensesRows = db.prepare('SELECT * FROM expenses ORDER BY created_at DESC').all();
    const catalogLayaways = db.prepare("SELECT * FROM catalog_items WHERE folder_status = 'Apartado'").all();
    const allLayawayPays = db.prepare('SELECT * FROM layaway_payments ORDER BY id ASC').all();
    const expiringLayaways = typeof getExpiringLayaways === 'function' ? getExpiringLayaways() : [];
    const deliveries = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' ORDER BY date DESC, rowid DESC").all();
    const decisions = db.prepare('SELECT * FROM owner_decisions WHERE resolved = 0 ORDER BY rowid ASC').all();

    function txUnitBucket(tx) {
      const orig = String(tx.origin_location || '').toLowerCase();
      if (orig.includes('bodega') || orig.includes('atotonilco') || orig.includes('tlaloc')) return 'Bodega';
      return tx.location_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    }

    function deliveryUnitBucket(ev) {
      const orig = String(ev.pickup_location || ev.dispatch_origin || '').toLowerCase();
      if (orig.includes('bodega') || orig.includes('atotonilco') || orig.includes('tlaloc')) return 'Bodega';
      return ev.unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    }

    function expenseUnitBucket(ex) {
      const u = String(ex.unit || '').toLowerCase();
      if (u.includes('bodega') || u.includes('atotonilco') || u.includes('tlaloc')) return 'Bodega';
      return u === 'sucursal' ? 'Sucursal' : 'Matriz';
    }

    function fuelUnitBucket(f) {
      const notes = String(f.station_notes || '').toLowerCase();
      if (notes.includes('sucursal')) return 'Sucursal';
      if (notes.includes('bodega') || notes.includes('atotonilco') || notes.includes('tlaloc')) return 'Bodega';
      return 'Matriz';
    }

    // Map catalog item id -> unit bucket (from its Apartado transaction or pickup_location)
    const catUnitById = new Map();
    const txWithCostById = new Set();
    for (const tx of allTx) {
      if (Number(tx.cost_total) > 0) txWithCostById.add(tx.id);
      if (tx.catalog_item_id && !catUnitById.has(tx.catalog_item_id)) {
        catUnitById.set(tx.catalog_item_id, txUnitBucket(tx));
      }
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

    function addMethod(method, amt) {
      if (method === 'Efectivo') cashIn += amt;
      else if (method === 'Transferencia') speiIn += amt;
      else cardIn += amt;
    }

    for (const tx of filteredTx) {
      if (tx.movement_type === 'Gasto') {
        const det = `${tx.client || ''} ${tx.decoracion_detalle || ''}`.toLowerCase();
        // Exclude gasoline/diesel entries already counted in fuel_logs to prevent double-counting
        if (!/gasolina|combustible|di[eé]sel/i.test(det)) {
          opExpenses += Math.abs(Number(tx.total_venta) || 0);
        }
      } else if (tx.movement_type === 'Venta' || tx.movement_type === 'Apartado') {
        const collected = tx.movement_type === 'Apartado'
          ? (Number(tx.deposit_amount) || Number(tx.total_venta) || 0)
          : (Number(tx.total_venta) || 0);
        grossIn += collected;
        const estCost = Number(tx.cost_total) > 0 ? Number(tx.cost_total) : Math.round(collected * 0.62);
        workshopCost += estCost;
        addMethod(tx.payment_method, collected);
      }
    }

    // Include additional layaway payments (/abono) beyond initial deposit already stored in transactions
    for (const lp of allLayawayPays) {
      if (/^Anticipo inicial/i.test(String(lp.note || '').trim())) continue;
      const lpUnit = catUnitById.get(lp.catalog_item_id) || 'Matriz';
      if (unitFilter !== 'Consolidado' && lpUnit !== unitFilter) continue;
      const amt = Math.abs(Number(lp.amount) || 0);
      if (amt > 0) {
        grossIn += amt;
        workshopCost += Math.round(amt * 0.62);
        addMethod(lp.payment_method || 'Efectivo', amt);
      }
    }

    // Include collected COD balances on finalized deliveries (not duplicated in transactions)
    for (const ev of deliveries) {
      if (!ev.balance_collected || Number(ev.balance_to_collect) <= 0) continue;
      if (unitFilter !== 'Consolidado' && deliveryUnitBucket(ev) !== unitFilter) continue;
      const bal = Number(ev.balance_to_collect) || 0;
      grossIn += bal;
      if (!ev.transaction_id || !txWithCostById.has(ev.transaction_id)) {
        workshopCost += Math.round(bal * 0.62);
      }
      addMethod(ev.balance_payment_method || 'Efectivo', bal);
    }

    // Add non-duplicated operating expenses (exclude Libreta Semanal already in transactions, Pago Taller already covered by 62% workshopCost reserve, and fuel already in fuel_logs)
    for (const ex of expensesRows) {
      if (ex.category === 'Libreta Semanal') continue;
      if (ex.category === 'Pago Taller') continue;
      if (/gasolina|combustible|di[eé]sel/i.test(`${ex.category || ''} ${ex.description || ''}`)) continue;
      const exUnit = expenseUnitBucket(ex);
      if (unitFilter === 'Consolidado' || unitFilter === exUnit) {
        opExpenses += Math.abs(Number(ex.amount) || 0);
      }
    }

    const filteredFuel = unitFilter === 'Consolidado'
      ? fuelLogs
      : fuelLogs.filter((f) => fuelUnitBucket(f) === unitFilter);
    const fuelTotal = filteredFuel.reduce((acc, f) => acc + (Number(f.cost) || 0), 0);

    const taxReserve = Math.round(grossIn * 0.04);
    const totalReserve = workshopCost + opExpenses + fuelTotal + taxReserve;
    const freeCash = grossIn - totalReserve;
    const netMarginPct = grossIn > 0 ? Number(((freeCash / grossIn) * 100).toFixed(1)) : 0;

    // Deduplicated receivables across ALL unpaid deliveries (no LIMIT 60) + Apartado catalog items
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
      let g = list.reduce((a, t) => a + (t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : (Number(t.total_venta) || 0)), 0);
      let c = list.reduce((a, t) => {
        const val = t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : (Number(t.total_venta) || 0);
        return a + (Number(t.cost_total) > 0 ? Number(t.cost_total) : Math.round(val * 0.62));
      }, 0);
      for (const ev of deliveries) {
        if (ev.balance_collected && Number(ev.balance_to_collect) > 0 && deliveryUnitBucket(ev) === u) {
          const bal = Number(ev.balance_to_collect);
          g += bal;
          if (!ev.transaction_id || !txWithCostById.has(ev.transaction_id)) c += Math.round(bal * 0.62);
        }
      }
      const net = g - c - Math.round(g * 0.04);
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
    const unit = resolveSummaryUnit(req, 'Consolidado');
    res.json({ ok: true, summary: computeOwnerSummary(unit) });
  });

  app.get('/api/owner/prices', requireAuth, (req, res) => {
    const q = normText(req.query.q || '');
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
      const qOk = !q || normText(`${clave} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`).includes(q);
      return catOk && qOk;
    });
    const canSeeCost = isOwnerUser(req.user);
    res.json({
      ok: true,
      total: list.length,
      filteredCount: filtered.length,
      canSeeCost,
      items: filtered.slice(0, 150)
    });
  });

  // =========================================================
  // 3. JARVIS ADG v2 (GEMINI + MEMORIA SQLITE + CONFIRMACIÓN 2 PASOS + ANTI-XSS)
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
        text: r.reply_html || esc(r.content),
        raw: r.content,
        pendingAction,
        actionStatus: r.action_status || '',
        model: r.model || '',
        created_at: r.created_at
      };
    });
  }

  const PRICE_STOP_WORDS = new Set([
    'busca', 'buscar', 'precio', 'precios', 'lista', 'oficial', 'tienda', 'cuanto', 'cuantos', 'cuantas',
    'cuesta', 'cuestan', 'vale', 'valen', 'para', 'con', 'sin', 'los', 'las', 'del', 'una', 'uno', 'unos',
    'unas', 'que', 'quien', 'donde', 'cuando', 'como', 'cual', 'cuales', 'adg', 'skus', 'sku', 'dime',
    'muestra', 'muestrame', 'dame', 'sobre', 'hay', 'tienen', 'tenemos', 'llevamos', 'gastado', 'gaste',
    'van', 'esta', 'este', 'estos', 'estas', 'hoy', 'manana', 'ayer', 'por', 'favor', 'quiero', 'ver',
    'revisar', 'estado', 'total', 'resumen', 'reporte', 'del', 'de', 'la', 'el', 'en', 'un', 'al', 'es',
    'son', 'fue', 'fueron', 'mis', 'nuestros', 'nuestras', 'todo', 'todos', 'todas', 'aqui', 'alla',
    'script', 'alert', 'img', 'onerror', 'src', 'svg', 'onload', 'iframe', 'html'
  ]);

  function searchPricesRanked(query, limit = 7) {
    // Strip HTML tags before tokenizing so XSS payloads don't pollute search
    const cleanQ = String(query || '').replace(/<[^>]*>/g, ' ');
    const tokens = normText(cleanQ)
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !PRICE_STOP_WORDS.has(w) && !/^\d+$/.test(w));
    if (!tokens.length) return [];

    // Try unified matcher first for single-item precision
    const list = getPriceList();
    const scored = [];
    for (const p of list) {
      const claveNorm = normText(p.clave || '');
      const hay = normText(`${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`);
      const hayWords = new Set(hay.split(/\s+/));
      let score = 0;
      let matchedTokens = 0;
      for (const tk of tokens) {
        if (claveNorm === tk) {
          score += 50;
          matchedTokens++;
        } else if (hayWords.has(tk)) {
          score += 15;
          matchedTokens++;
        } else if (tk.length >= 4 && hay.includes(tk)) {
          score += 8;
          matchedTokens++;
        }
      }
      if (matchedTokens === 0) continue;
      if (matchedTokens === tokens.length && tokens.length >= 2) score += 25;
      if (score >= 10) scored.push({ p, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.p);
  }

  function resolveLocationFromPhrase(phrase, fallback) {
    const n = normText(phrase);
    if (n.includes('atotonilco') || n.includes('bodega')) return 'Bodega San Antonio Atotonilco';
    if (n.includes('tlaloc') || n.includes('msf')) return 'Bodega Tlaloc';
    if (n.includes('sucursal') || n.includes('centro')) return 'Sucursal Centro';
    if (n.includes('matriz') || n.includes('apizaco')) return 'Sucursal Matriz';
    return fallback;
  }

  function resolveAgentIdFromPrompt(lowNorm) {
    const aliasMap = [
      { id: 'public_advisor', kw: ['public_advisor', 'vendedor publico', 'catalogo digital', 'asesor publico', 'publico'] },
      { id: 'agente_admin', kw: ['agente_admin', 'administradora', 'copiloto admin'] },
      { id: 'agente_matriz', kw: ['agente_matriz', 'vendedora matriz', 'copiloto matriz', 'anti olvidos'] },
      { id: 'agente_chofer', kw: ['agente_chofer', 'chofer', 'david', 'copiloto chofer'] },
      { id: 'cfo', kw: ['cfo', 'finanzas'] },
      { id: 'ventas', kw: ['ventas', 'studio'] },
      { id: 'compras', kw: ['compras', 'inventario'] },
      { id: 'logistica', kw: ['logistica', 'rutas'] },
      { id: 'catalogo', kw: ['catalogo', 'precios'] },
      { id: 'cobranza', kw: ['cobranza', 'apartados'] },
      { id: 'taller', kw: ['taller', 'msf', 'vidrios'] }
    ];
    for (const a of aliasMap) {
      if (a.kw.some((k) => lowNorm.includes(k))) return a.id;
    }
    // Check custom agents in SQLite
    const customs = db.prepare('SELECT agent_id, name FROM agent_configs WHERE is_custom = 1').all();
    for (const c of customs) {
      if (lowNorm.includes(normText(c.agent_id)) || lowNorm.includes(normText(c.name))) return c.agent_id;
    }
    return null;
  }

  function detectPendingWriteIntent(prompt, unit) {
    const trimmed = String(prompt || '').trim();
    const lowNorm = normText(trimmed);

    // Pure questions (Spanish ¿ / ? / interrogative starters) MUST NEVER stage writes!
    const isQuestion = /^[¿?]/.test(trimmed) ||
      /\?\s*$/.test(trimmed) ||
      /^(?:cuanto|cuantos|cuantas|que|como|donde|quien|quienes|cual|cuales|cuando|dime|muestra|muestrame|ver|lista|resumen|reporte|hay|tenemos|tienen|llevamos)\b/i.test(lowNorm);
    if (isQuestion) return null;

    // 1. Fix official price intent: "Actualiza el precio oficial de SIL-15ROM a $2250"
    if (/(?:actualiza|cambia|ajusta|pon|modifica|corrige|fija|sube|baja).*(?:precio)/i.test(lowNorm)) {
      const skuMatch = trimmed.match(/\b([A-Z]{2,5}-[A-Z0-9-]+)\b/i);
      const priceMatch = trimmed.match(/(?:a|en|por|precio(?: oficial)?(?: de)?)\s*\$?\s*([\d,]{3,8})(?:\.\d{1,2})?\b/i) ||
        trimmed.match(/\$\s*([\d,]{3,8})/);
      if (skuMatch && priceMatch) {
        const clave = skuMatch[1].toUpperCase();
        const newPrice = Number(priceMatch[1].replace(/,/g, '')) || 0;
        const found = getPriceList().find((p) => String(p.clave || '').toUpperCase() === clave);
        if (found && newPrice > 0) {
          return {
            type: 'fix_price',
            label: `Actualizar precio ${clave} → ${mxn(newPrice)}`,
            summary: `Actualizar Precio de Tienda oficial de ${clave} (${found.nombre}) de ${mxn(found.precio)} a ${mxn(newPrice)}.`,
            payload: { clave, nombre: found.nombre, oldPrice: found.precio, newPrice }
          };
        }
      }
    }

    // 2. Resolve or Reject owner decision intent
    const decIdMatch = trimmed.match(/\b(DEC-[A-Z0-9-]+)\b/i);
    if (decIdMatch && /(?:aprueba|autoriza|resuelve|rechaza|descarta)/i.test(lowNorm)) {
      const decisionId = decIdMatch[1].toUpperCase();
      const decRow = db.prepare('SELECT * FROM owner_decisions WHERE id = ? AND resolved = 0').get(decisionId);
      if (decRow) {
        const isReject = /(?:rechaza|descarta)/i.test(lowNorm);
        return {
          type: isReject ? 'reject_decision' : 'resolve_decision',
          label: `${isReject ? 'Rechazar' : 'Aprobar'} ${decisionId}`,
          summary: `${isReject ? 'Rechazar' : 'Aprobar'} la decisión ${decisionId}: "${decRow.title}".`,
          payload: { decisionId, reason: isReject ? 'Rechazada vía Jarvis ADG' : '' }
        };
      }
    }

    // 3. Toggle agent pause/resume intent
    if (/(?:pausa|desactiva|apaga|deten|activa|enciende|reanuda).*(?:agente|copiloto|vendedor)/i.test(lowNorm)) {
      const targetId = resolveAgentIdFromPrompt(lowNorm);
      if (targetId) {
        const enable = /(?:activa|enciende|reanuda)/i.test(lowNorm) && !/(?:desactiva|pausa|apaga|deten)/i.test(lowNorm);
        const agRow = db.prepare('SELECT name FROM agent_configs WHERE agent_id = ?').get(targetId);
        return {
          type: 'toggle_agent',
          label: `${enable ? 'Activar' : 'Pausar'} ${agRow?.name || targetId}`,
          summary: `${enable ? 'Activar' : 'Pausar'} el agente "${agRow?.name || targetId}" (${targetId}).`,
          payload: { agentId: targetId, enabled: enable }
        };
      }
    }

    // 4. Create payable intent
    if (/(?:registra|agrega|crea|anota).*(?:cuenta por pagar|adeudo|por pagar|factura taller)/i.test(lowNorm)) {
      const amtM = trimmed.match(/\$?\s*([\d,]{3,8})/);
      const amt = amtM ? Number(amtM[1].replace(/,/g, '')) : 0;
      if (amt > 0) {
        const supM = trimmed.match(/(?:a|de|proveedor)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ0-9\s.-]{3,45}?)(?:\s+por\s|\s+\$|$)/i);
        const supplier = supM ? supM[1].trim() : 'Taller MSF — Muebles San Francisco (Tlaloc)';
        return {
          type: 'create_payable',
          label: `Crear cuenta por pagar (${mxn(amt)})`,
          summary: `Registrar cuenta por pagar a ${supplier} por ${mxn(amt)}: "${trimmed}".`,
          payload: { supplier, concept: trimmed, amount: amt, due_date: getTlaxcalaDateStr ? getTlaxcalaDateStr() : '' }
        };
      }
    }

    // 5. Pay payable intent (matches PAY-### or supplier/concept keywords)
    if (/(?:paga|liquida|salda).*(?:pay-\d+|cuenta|taller|msf|carpinter|proveedor|san francisco|atotonilco)/i.test(lowNorm)) {
      const idM = trimmed.match(/(PAY-\d+)/i);
      let pending = null;
      if (idM) {
        pending = db.prepare("SELECT * FROM payables WHERE id = ? AND status = 'Pendiente'").get(idM[1].toUpperCase());
      } else {
        const allPending = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC").all();
        pending = allPending.find((p) => {
          const hay = normText(`${p.supplier} ${p.concept}`);
          return (lowNorm.includes('msf') && hay.includes('msf')) ||
            (lowNorm.includes('san francisco') && hay.includes('san francisco')) ||
            (lowNorm.includes('carpinter') && hay.includes('carpinter')) ||
            (lowNorm.includes('atotonilco') && hay.includes('atotonilco'));
        }) || allPending[0];
      }
      if (pending) {
        return {
          type: 'pay_payable',
          label: `Liquidar ${pending.id} (${mxn(pending.amount)})`,
          summary: `Marcar como PAGADA la cuenta ${pending.id} de ${pending.supplier} (${pending.concept}) por ${mxn(pending.amount)}.`,
          payload: { payableId: pending.id, supplier: pending.supplier, amount: pending.amount }
        };
      }
    }

    // 6. Run agent(s) intent (accent-normalized)
    if (/(?:ejecuta|corre|lanza|dispara).*(?:agente|todos los agentes|copiloto|vendedor|cfo|ventas|compras|logistica|catalogo|cobranza|taller)/i.test(lowNorm)) {
      const targetId = /todos/.test(lowNorm) ? 'all' : (resolveAgentIdFromPrompt(lowNorm) || 'all');
      return {
        type: 'run_agent',
        label: targetId === 'all' ? 'Ejecutar todos los Agentes' : `Ejecutar Agente ${targetId.toUpperCase()}`,
        summary: targetId === 'all' ? 'Ejecutar auditoría completa de todos los agentes activos.' : `Ejecutar auditoría inmediata del agente "${targetId}".`,
        payload: { agentId: targetId }
      };
    }

    // 7. Create transfer intent (dynamic SKU + dynamic from/to locations)
    if (/(?:crea|programa|haz|manda|genera).*(?:traspaso|mover)/i.test(lowNorm)) {
      const skuM = trimmed.match(/\b([A-Z]{2,5}-[A-Z0-9-]+)\b/i);
      let sku = skuM ? skuM[1].toUpperCase() : '';
      let itemDesc = '';
      if (sku) {
        const invRow = db.prepare('SELECT description FROM inventory WHERE UPPER(sku) = ?').get(sku);
        itemDesc = invRow ? invRow.description : `Traspaso ${sku}`;
      } else {
        // Match by product keyword in inventory
        const invAll = db.prepare('SELECT sku, description FROM inventory').all();
        const hit = invAll.find((r) => normText(r.description).split(/\s+/).some((w) => w.length >= 4 && lowNorm.includes(w)));
        sku = hit ? hit.sku : 'SAL-002';
        itemDesc = hit ? hit.description : `Traspaso ${sku}`;
      }
      const routeM = lowNorm.match(/\bde\s+([a-z0-9\s]+?)\s+(?:a|hacia|para)\s+([a-z0-9\s]+)/i);
      const fromLoc = routeM ? resolveLocationFromPhrase(routeM[1], 'Sucursal Centro') : 'Sucursal Centro';
      const toLoc = routeM ? resolveLocationFromPhrase(routeM[2], 'Sucursal Matriz') : 'Sucursal Matriz';
      return {
        type: 'create_transfer',
        label: `Programar Traspaso ${sku}`,
        summary: `Crear orden de traspaso para ${sku} (${itemDesc}: ${fromLoc} → ${toLoc}) asignada a David Altamirano.`,
        payload: { sku, item_description: itemDesc, from_location: fromLoc, to_location: toLoc }
      };
    }

    // 8. Expense / Gasoline / Diesel write intent
    const expMatch = trimmed.match(/(?:registra|anota|agrega|ech[eé]|gast[eé]|pagu[eé]|compra|gasto|flete|gasolina|di[eé]sel|combustible).*?\$?\s*([\d,]{2,8})/i);
    if (expMatch) {
      const amt = Number(expMatch[1].replace(/,/g, '')) || 0;
      if (amt > 0) {
        const targetUnit = lowNorm.includes('sucursal') ? 'Sucursal' : (unit === 'Sucursal' ? 'Sucursal' : 'Matriz');
        const isFuel = /gasolina|combustible|diesel/.test(lowNorm);
        return {
          type: 'record_expense',
          label: isFuel ? `Registrar Combustible (${mxn(amt)})` : `Registrar Gasto (${mxn(amt)})`,
          summary: `${isFuel ? 'Combustible Nissan Pickup' : 'Gasto operativo'} por ${mxn(amt)} en ${targetUnit}: "${trimmed}"`,
          payload: { amount: amt, unit: targetUnit, isFuel, description: trimmed }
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
    const unit = resolveSummaryUnit(req, 'Consolidado');
    if (!prompt) return res.status(400).json({ ok: false, error: 'Escribe o dicta una consulta.' });

    const nowIso = nowTs();
    db.prepare(`
      INSERT INTO jarvis_messages (session_id, username, role, content, created_at)
      VALUES ('default', ?, 'user', ?, ?)
    `).run(req.user.username, prompt, nowIso);

    // 1. Check for write intent -> NEVER mutate directly; stage 2-step confirmation!
    const staged = detectPendingWriteIntent(prompt, unit);
    if (staged) {
      const actionId = `ACT-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
      const pendingAction = { actionId, ...staged };
      const replyHtml = `⚠️ <strong>Confirmación requerida (2 pasos):</strong><br>${esc(staged.summary)}<br><span class="text-slate-400">Presiona <strong>✅ Confirmar</strong> para aplicarlo en SQLite o <strong>❌ Cancelar</strong>.</span>`;
      const ins = db.prepare(`
        INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, pending_action_json, action_status, model, created_at)
        VALUES ('default', ?, 'assistant', ?, ?, ?, 'pending', 'guard-2step', ?)
      `).run(req.user.username, staged.summary, replyHtml, JSON.stringify(pendingAction), nowTs());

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

    // 2. Gather exact SQLite tool context for read queries (accent-normalized, comprehensive domain routing)
    const lowNorm = normText(prompt);
    const summary = computeOwnerSummary(unit);
    const toolResults = {};
    let deterministicReply = '';
    let skipGeminiRewrite = false;

    if (/(?:gasolina|diesel|combustible|rendimiento|km\/l|odometro|litros)/.test(lowNorm)) {
      const fuelRows = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 15').all();
      const totalSpent = fuelRows.reduce((a, b) => a + (Number(b.cost) || 0), 0);
      const totalLiters = fuelRows.reduce((a, b) => a + (Number(b.liters) || 0), 0);
      let totKm = 0; let kmLiters = 0;
      for (const f of fuelRows) {
        if (Number(f.km_end) > Number(f.km_start) && Number(f.liters) > 0) {
          totKm += (Number(f.km_end) - Number(f.km_start));
          kmLiters += Number(f.liters);
        }
      }
      const avgKml = kmLiters > 0 ? Number((totKm / kmLiters).toFixed(2)) : 0;
      toolResults.fuel = { count: fuelRows.length, totalSpent, totalLiters: Number(totalLiters.toFixed(1)), avgKml };
      deterministicReply = `⛽ <strong>Combustible (Gasolina / Diésel) en SQLite:</strong><br>` +
        `• Total gastado: <strong>${mxn(totalSpent)}</strong> en ${fuelRows.length} carga(s) (${totalLiters.toFixed(1)} L${avgKml ? ` · rendimiento ${avgKml} km/L` : ''}).` +
        (fuelRows.length
          ? '<br>' + fuelRows.slice(0, 5).map((f) => `• ${esc(String(f.created_at || '').slice(0, 10))} — ${esc(f.driver_name || f.driver_username)}: <strong>${mxn(f.cost)}</strong> (${Number(f.liters || 0)} L${f.station_notes ? ` · ${esc(f.station_notes)}` : ''})`).join('<br>')
          : '<br>Sin cargas registradas aún.');
    } else if (/(?:entrega|entregas|ruta|rutas|chofer|david|incidencia|contra entrega|saldo.*entrega|camioneta|nissan)/.test(lowNorm)) {
      const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC").all();
      const unpaidCod = pendingDel.filter((e) => !e.balance_collected && Number(e.balance_to_collect) > 0);
      const incidents = pendingDel.filter((e) => e.incident_reason && e.incident_reason.trim());
      const codSum = unpaidCod.reduce((a, b) => a + Number(b.balance_to_collect || 0), 0);
      toolResults.deliveries = { pending: pendingDel.length, unpaidCodCount: unpaidCod.length, codSum, incidentsCount: incidents.length };
      deterministicReply = pendingDel.length
        ? `🚚 <strong>Entregas pendientes (${pendingDel.length}):</strong> · Saldos contra entrega: <strong>${mxn(codSum)}</strong> · Incidencias: <strong>${incidents.length}</strong><br>` +
          pendingDel.slice(0, 8).map((d) => `• <strong>${esc(d.date)}</strong> · ${esc(d.client)} — ${esc(d.title)}${Number(d.balance_to_collect) > 0 && !d.balance_collected ? ` · COD <strong>${mxn(d.balance_to_collect)}</strong>` : ''}${d.incident_reason ? ` · ⚠️ ${esc(d.incident_reason)}` : ''}`).join('<br>')
        : '🚚 No hay entregas pendientes en agenda en este momento.';
    } else if (/(?:por pagar|cuentas por pagar|adeudo|debemos|pagos a taller|proveedores)/.test(lowNorm)) {
      const pendingPay = summary.payables.filter((p) => p.status === 'Pendiente');
      const paidPay = summary.payables.filter((p) => p.status === 'Pagado');
      toolResults.payables = { pending: pendingPay, pendingTotal: summary.payablesPendingTotal, paidCount: paidPay.length };
      deterministicReply = `🏭 <strong>Cuentas por pagar a talleres:</strong> <strong>${mxn(summary.payablesPendingTotal)}</strong> pendientes (${pendingPay.length}) · ${paidPay.length} liquidadas<br>` +
        (pendingPay.length
          ? pendingPay.map((p) => `• <strong>${esc(p.id)}</strong> · ${esc(p.supplier)} — ${esc(p.concept)}: <strong>${mxn(p.amount)}</strong> (vence ${esc(p.due_date || 'sin fecha')})`).join('<br>')
          : '✅ Todas las cuentas por pagar a talleres están liquidadas.');
    } else if (/(?:traspaso|traspasos|mover mercancia)/.test(lowNorm)) {
      const trfs = db.prepare('SELECT * FROM transfers ORDER BY created_at DESC LIMIT 12').all();
      toolResults.transfers = trfs;
      deterministicReply = trfs.length
        ? `🔄 <strong>Traspasos registrados (${trfs.length}):</strong><br>` +
          trfs.slice(0, 8).map((t) => `• [${esc(t.status)}] <strong>${esc(t.sku || t.id)}</strong> ${esc(t.item_description)} (×${t.quantity}): ${esc(t.from_location)} → ${esc(t.to_location)}`).join('<br>')
        : '🔄 No hay traspasos registrados en este momento.';
    } else if (/(?:decision|decisiones|pendiente.*aprobar|autorizacion|descuento)/.test(lowNorm)) {
      const decs = summary.decisions || [];
      const discs = db.prepare("SELECT * FROM discount_authorizations WHERE status = 'Pendiente'").all();
      toolResults.decisions = { pendingDecisions: decs.length, pendingDiscounts: discs.length };
      deterministicReply = decs.length
        ? `⚡ <strong>Decisiones pendientes del dueño (${decs.length}):</strong><br>` +
          decs.slice(0, 8).map((d) => `• <strong>${esc(d.id)}</strong> [${esc(d.badge)}] ${esc(d.title)}`).join('<br>')
        : '✅ No tienes decisiones pendientes por resolver en este momento.';
    } else if (/(?:apartado|vencid|debe|cobran|por cobrar)/.test(lowNorm)) {
      toolResults.layaways = summary.expiringLayaways;
      skipGeminiRewrite = true;
      deterministicReply = summary.expiringLayaways.length
        ? `Apartados urgentes (${summary.expiringLayaways.length}):<br>` + summary.expiringLayaways.slice(0, 8).map((e) => `• <strong>${esc(e.layaway_client)}</strong> — ${esc(e.title)} · Saldo <strong>${mxn(e.balance)}</strong> <a href="${esc(e.waUrl)}" target="_blank" rel="noopener" style="color:#34d399;text-decoration:underline;font-weight:700;">[📲 WhatsApp]</a>`).join('<br>')
        : `Tienes <strong>${mxn(summary.receivables)}</strong> por cobrar entre apartados y saldos contra entrega, sin vencimientos críticos hoy.`;
    } else if (/(?:gasto|gastos|gaste|egreso|costos operativos)/.test(lowNorm)) {
      const txG = db.prepare("SELECT * FROM transactions WHERE movement_type = 'Gasto' ORDER BY rowid DESC LIMIT 10").all();
      const expG = db.prepare('SELECT * FROM expenses ORDER BY created_at DESC LIMIT 10').all();
      toolResults.expenses = { opExpenses: summary.opExpenses, fuelTotal: summary.fuelTotal, txGastos: txG.length, expensesCount: expG.length };
      deterministicReply = `💸 <strong>Resumen de gastos (${esc(unit)}):</strong><br>` +
        `• Gastos operativos: <strong>${mxn(summary.opExpenses)}</strong> · Combustible: <strong>${mxn(summary.fuelTotal)}</strong> · Por pagar a talleres: <strong>${mxn(summary.payablesPendingTotal)}</strong>.` +
        (txG.length ? '<br>' + txG.slice(0, 5).map((g) => `• ${esc(String(g.timestamp || '').slice(0, 10))} · ${esc(g.decoracion_detalle || g.client)}: <strong>${mxn(Math.abs(g.total_venta))}</strong>`).join('<br>') : '');
    } else if (/(?:30 d|sin vender|estancad|real_catalog)/.test(lowNorm)) {
      const cat = db.prepare("SELECT id, sku, title, price FROM catalog_items WHERE folder_status = 'Disponible'").all();
      const soldIds = new Set(db.prepare('SELECT DISTINCT catalog_item_id FROM transactions WHERE catalog_item_id IS NOT NULL').all().map((r) => r.catalog_item_id));
      const stale = cat.filter((c) => !soldIds.has(c.id));
      toolResults.staleCount = stale.length;
      deterministicReply = `Productos del catálogo sin venta registrada (${stale.length} de ${cat.length}):<br>` +
        stale.slice(0, 7).map((c) => `• <strong>${esc(c.sku || c.id)}</strong> · ${esc(c.title)} (${Number(c.price) > 0 ? mxn(c.price) : 'Sin precio'})`).join('<br>');
    } else if (/(?:vidrio|vidrios|navisa)/.test(lowNorm)) {
      const vidrios = db.prepare('SELECT * FROM vidrios_inventory ORDER BY section ASC').all();
      toolResults.vidriosCount = vidrios.length;
      const avail = vidrios.filter((v) => v.section === 'existencia' && v.qty_available > 0);
      const nav = vidrios.filter((v) => v.section === 'pedido_navisa');
      deterministicReply = `<strong>Vidrios en existencia (${avail.length} modelos):</strong><br>` +
        avail.slice(0, 6).map((v) => `• ${esc(v.modelo)} (${esc(v.medidas)}) — <strong>${v.qty_available} pzas</strong> en ${esc(v.location_label)}`).join('<br>') +
        `<br><strong>Pedidos Navisa:</strong> ${nav.length} modelos en tránsito.`;
    } else if (/(?:msf|taller|reposici)/.test(lowNorm)) {
      const repl = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC LIMIT 10').all();
      toolResults.replenishments = repl.length;
      deterministicReply = repl.length
        ? `<strong>Reposiciones Taller MSF (Tlaloc, Tlaxcala):</strong><br>` + repl.map((r) => `• [${esc(r.status)}] ${esc(r.item_description)} ×${r.quantity} (${esc(r.sale_unit)})`).join('<br>')
        : 'No hay reposiciones pendientes para Taller MSF en este momento.';
    } else if (/(?:agente|agentes|copiloto|auditoria)/.test(lowNorm)) {
      const snap = agentsBridge && agentsBridge.getAgentsSnapshot ? agentsBridge.getAgentsSnapshot() : { agents: [] };
      toolResults.agents = snap.agents.map((a) => ({ id: a.agent_id, name: a.name, findings: a.last_findings_count }));
      deterministicReply = `<strong>Estado de tus ${snap.agents.length} Agentes 24/7:</strong><br>` +
        snap.agents.map((a) => `• ${esc(a.icon)} <strong>${esc(a.name)}</strong> (${a.enabled ? esc(a.autonomy_mode) : 'Pausado'}): ${a.last_findings_count} hallazgo(s)`).join('<br>');
    } else if (/(?:error|anomal)/.test(lowNorm)) {
      const { anomalies: bad, reviewFlags } = getPriceAudit(getPriceList());
      toolResults.anomalies = bad;
      toolResults.reviewFlags = reviewFlags;
      const lines = [];
      if (bad.length) {
        lines.push(`🚨 Anomalías detectadas (${bad.length}):<br>` + bad.map((b) => `• <strong>${esc(b.clave)}</strong> (${esc(b.nombre)}): ${mxn(b.precio)} — ${esc(b.reason)}`).join('<br>'));
      } else {
        lines.push('✅ Ninguna anomalía crítica de precio en los 651 SKUs oficiales.');
      }
      if (reviewFlags.length) {
        lines.push(`🔍 Revisiones de hoja oficial (${reviewFlags.length}):<br>` + reviewFlags.map((r) => `• <strong>${esc(r.clave)}</strong>: ${esc(r.reason)}`).join('<br>'));
      }
      deterministicReply = lines.join('<br><br>');
    } else if (/(?:sala|salas|houston|tokio|milan|denver|california|monaco|inventario|stock|existencia)/.test(lowNorm)) {
      const inv = db.prepare("SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc FROM inventory WHERE UPPER(sku) NOT LIKE 'VID-%' ORDER BY sku ASC").all();
      const kw = ['houston', 'tokio', 'milan', 'denver', 'california', 'monaco'].find((w) => lowNorm.includes(w)) || '';
      const wantsSalas = lowNorm.includes('sala');
      const hits = kw
        ? inv.filter((i) => normText(i.description).includes(kw))
        : wantsSalas
        ? inv.filter((i) => /^SAL-/i.test(i.sku) || normText(i.description).includes('sala'))
        : inv.slice(0, 8);
      toolResults.inventory = hits.slice(0, 8);
      deterministicReply = `Inventario real (${hits.length} de ${inv.length}):<br>` +
        hits.slice(0, 8).map((i) => `• <strong>${esc(i.sku)}</strong> ${esc(i.description)} — M:<strong>${i.stock_matriz}</strong> · S:<strong>${i.stock_sucursal}</strong> · B:<strong>${i.stock_bodega || 0}</strong> · T:<strong>${i.stock_tlaloc || 0}</strong>`).join('<br>');
    } else if (/(?:sucursal|matriz|cerr|sede|libre|utilidad|ganancia|margen|resumen|ingresos|cuanto vend)/.test(lowNorm)) {
      toolResults.summary = { grossIn: summary.grossIn, freeCash: summary.freeCash, netMarginPct: summary.netMarginPct, receivables: summary.receivables, payablesPendingTotal: summary.payablesPendingTotal, unitBreakdown: summary.unitBreakdown };
      const rows = summary.unitBreakdown.map((u) => `• <strong>${esc(u.unit)}:</strong> ${mxn(u.gross)} cobrados · ~${mxn(u.net)} libres`).join('<br>');
      deterministicReply = `Comparativa real en SQLite:<br>${rows}<br>Dinero Libre Real: <strong>${mxn(summary.freeCash)} (${summary.netMarginPct}%)</strong> · Por pagar a talleres: <strong>${mxn(summary.payablesPendingTotal)}</strong>.`;
    } else {
      const hits = searchPricesRanked(prompt, 7);
      toolResults.prices = hits;
      if (hits.length) {
        deterministicReply = `Resultados en <strong>LISTA DE PRECIOS ADG (${getPriceList().length} SKUs)</strong>:<br>` +
          hits.map((p) => `• <strong>${esc(p.clave)}</strong> · ${esc(p.nombre)} (${esc(p.medidas || '-')} cm · ${esc(p.linea || '-')}) → <strong>${mxn(p.precio)}</strong>`).join('<br>');
      } else {
        deterministicReply = `Resumen <strong>${esc(unit)}</strong>: <strong>${mxn(summary.grossIn)}</strong> cobrados, <strong>${mxn(summary.freeCash)}</strong> libres (${summary.netMarginPct}%), <strong>${mxn(summary.receivables)}</strong> por cobrar y <strong>${mxn(summary.payablesPendingTotal)}</strong> por pagar a talleres.`;
      }
    }

    // 3. Optional Gemini synthesis grounded strictly on verified SQLite data (HTML-escaped!)
    let finalReply = deterministicReply;
    let modelUsed = 'sqlite-exact';
    const apiKey = process.env.VISION_API_KEY;
    if (!skipGeminiRewrite && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const recentHist = getJarvisHistory(req.user.username, 6).slice(0, -1).map((m) => `${m.who === 'user' ? 'César' : 'Jarvis'}: ${m.raw}`).join('\n');
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        modelChain: aiClient.JARVIS_MODEL_CHAIN,
        systemInstruction: 'Eres Jarvis ADG, copiloto privado del dueño César en A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Responde en español claro y conciso usando ÚNICAMENTE los datos verificados de SQLite entregados abajo. Nunca inventes precios ni cifras ni incluyas HTML crudo.',
        prompt: `${recentHist ? `Conversación previa:\n${recentHist}\n\n` : ''}Pregunta actual de César: ${prompt}\n\nDatos verificados de SQLite:\n${deterministicReply.replace(/<[^>]+>/g, ' ')}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 12) {
        finalReply = safeMarkdownToHtml(aiRes.text.trim());
        modelUsed = aiRes.model || 'gemini-flash';
      }
    }

    const ins = db.prepare(`
      INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, tool_calls_json, model, created_at)
      VALUES ('default', ?, 'assistant', ?, ?, ?, ?, ?)
    `).run(req.user.username, finalReply.replace(/<[^>]+>/g, ' '), finalReply, JSON.stringify(toolResults), modelUsed, nowTs());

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
    try {
      const actionId = String(req.body?.actionId || '').trim();
      const confirm = req.body?.confirm === true;
      const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
      if (!actionId) return res.status(400).json({ ok: false, error: 'Falta actionId.' });

      // Exact actionId match (never loose substring LIKE)
      const pendingRows = db.prepare(`
        SELECT * FROM jarvis_messages
        WHERE username = ? AND action_status = 'pending' AND pending_action_json IS NOT NULL
        ORDER BY id DESC LIMIT 30
      `).all(req.user.username);
      let msgRow = null;
      let pending = null;
      for (const r of pendingRows) {
        try {
          const parsed = JSON.parse(r.pending_action_json);
          if (parsed && parsed.actionId === actionId) {
            msgRow = r;
            pending = parsed;
            break;
          }
        } catch (_) {}
      }
      if (!msgRow || !pending) return res.status(404).json({ ok: false, error: 'Acción pendiente no encontrada o ya procesada.' });

      const nowIso = nowTs();

      if (!confirm) {
        db.prepare("UPDATE jarvis_messages SET action_status = 'cancelled' WHERE id = ?").run(msgRow.id);
        const cancelMsg = `❌ Acción cancelada: ${esc(pending.label)}. No se modificó ningún dato.`;
        db.prepare(`
          INSERT INTO jarvis_messages (session_id, username, role, content, reply_html, action_status, created_at)
          VALUES ('default', ?, 'assistant', ?, ?, 'cancelled', ?)
        `).run(req.user.username, cancelMsg.replace(/<[^>]+>/g, ' '), cancelMsg, nowIso);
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
        resultMsg = `✅ Confirmado: ${p.isFuel ? 'combustible' : 'gasto'} por <strong>${mxn(p.amount)}</strong> registrado en SQLite (${esc(p.unit || 'Matriz')}) sin doble conteo.`;
      } else if (pending.type === 'run_agent' && agentsBridge) {
        if (p.agentId === 'all' && agentsBridge.runAllAgents) {
          const rs = await agentsBridge.runAllAgents(req.user);
          resultMsg = `✅ Confirmado: se ejecutaron ${rs.length} agentes activos.`;
        } else if (agentsBridge.runAgentById) {
          const r = await agentsBridge.runAgentById(p.agentId, req.user);
          resultMsg = `✅ Confirmado: <strong>${esc(r.name)}</strong> ejecutado (${r.findings} hallazgos).`;
        }
        recordActivityAndNotify(req.user, {
          unit: 'Global',
          action: 'jarvis.run_agent',
          entityType: 'agent',
          entityId: p.agentId || 'all',
          detail: `Jarvis confirmó ejecución de agente (${p.agentId || 'all'})`,
          sendEmail: false
        });
      } else if (pending.type === 'create_transfer') {
        const trfId = `TRF-${Date.now()}`;
        db.prepare(`
          INSERT INTO transfers (id, sku, item_description, quantity, from_location, to_location, assigned_driver, status, notes, created_by, created_at, updated_at)
          VALUES (?, ?, ?, 1, ?, ?, 'conductor1', 'Solicitado', 'Confirmado en Jarvis ADG', ?, ?, ?)
        `).run(trfId, p.sku || '', p.item_description || 'Traspaso', p.from_location || 'Sucursal Centro', p.to_location || 'Sucursal Matriz', req.user.username, nowIso, nowIso);
        recordActivityAndNotify(req.user, {
          unit: 'Global',
          action: 'jarvis.transfer',
          entityType: 'transfer',
          entityId: trfId,
          detail: `Jarvis creó traspaso ${trfId} (${p.sku}: ${p.from_location} → ${p.to_location})`,
          sendEmail: false
        });
        resultMsg = `✅ Confirmado: traspaso <strong>${esc(trfId)}</strong> (${esc(p.sku)}: ${esc(p.from_location)} → ${esc(p.to_location)}) asignado a David Altamirano.`;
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
          recordActivityAndNotify(req.user, {
            unit: 'Matriz',
            action: 'jarvis.pay_payable',
            entityType: 'payable',
            entityId: row.id,
            detail: `Jarvis liquidó cuenta ${row.id} (${row.supplier} · ${mxn(row.amount)})`,
            sendEmail: false
          });
          resultMsg = `✅ Confirmado: cuenta <strong>${esc(row.id)}</strong> (${esc(row.supplier)} · ${mxn(row.amount)}) liquidada.`;
        } else {
          resultMsg = '⚠️ La cuenta por pagar ya estaba liquidada.';
        }
      } else if (pending.type === 'fix_price') {
        const updated = applyOfficialPriceUpdate(p.clave, Number(p.newPrice), p.nombre);
        if (updated) {
          recordActivityAndNotify(req.user, {
            unit: 'Global',
            action: 'jarvis.fix_price',
            entityType: 'price',
            entityId: p.clave,
            detail: `Jarvis actualizó precio oficial de ${p.clave} (${updated.item.nombre}) a ${mxn(updated.newPrice)}`,
            sendEmail: false
          });
          resultMsg = `✅ Confirmado: precio oficial de <strong>${esc(p.clave)}</strong> (${esc(updated.item.nombre)}) actualizado a <strong>${mxn(updated.newPrice)}</strong>.`;
        } else {
          resultMsg = `⚠️ No se encontró el SKU ${esc(p.clave)} en la lista oficial.`;
        }
      } else if (pending.type === 'create_payable') {
        const payId = `PAY-${Date.now()}`;
        db.prepare(`
          INSERT INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, 'Pendiente', ?, ?)
        `).run(payId, p.supplier || 'Taller MSF', p.concept || 'Reposición', Number(p.amount) || 0, p.due_date || '', req.user.username, nowIso);
        recordActivityAndNotify(req.user, {
          unit: 'Matriz',
          action: 'jarvis.create_payable',
          entityType: 'payable',
          entityId: payId,
          detail: `Jarvis creó cuenta por pagar ${payId} (${p.supplier} · ${mxn(p.amount)})`,
          sendEmail: false
        });
        resultMsg = `✅ Confirmado: cuenta por pagar <strong>${esc(payId)}</strong> (${esc(p.supplier)} · ${mxn(p.amount)}) registrada.`;
      } else if (pending.type === 'toggle_agent' && agentsBridge && agentsBridge.updateAgentConfig) {
        agentsBridge.updateAgentConfig(p.agentId, { enabled: !!p.enabled }, req.user);
        resultMsg = `✅ Confirmado: agente <strong>${esc(p.agentId)}</strong> ${p.enabled ? 'activado' : 'pausado'}.`;
      } else if (pending.type === 'resolve_decision' || pending.type === 'reject_decision') {
        const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(p.decisionId);
        if (dec && Number(dec.resolved) === 0) {
          const isRej = pending.type === 'reject_decision';
          db.prepare('UPDATE owner_decisions SET resolved = ?, status = ?, rejection_reason = ?, resolved_at = ?, resolved_by = ? WHERE id = ?')
            .run(isRej ? 2 : 1, isRej ? 'rejected' : 'approved', isRej ? (p.reason || 'Rechazada vía Jarvis') : '', nowIso, req.user.username, dec.id);
          recordActivityAndNotify(req.user, {
            unit: 'Global',
            action: isRej ? 'owner.decision_rejected' : 'owner.decision_resolved',
            entityType: 'decision',
            entityId: dec.id,
            detail: `Jarvis ${isRej ? 'rechazó' : 'aprobó'} decisión ${dec.id}`,
            sendEmail: false
          });
          resultMsg = `✅ Confirmado: decisión <strong>${esc(dec.id)}</strong> ${isRej ? 'rechazada' : 'aprobada'}.`;
        } else {
          resultMsg = '⚠️ La decisión ya había sido procesada.';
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
        summary: computeOwnerSummary(summaryUnit),
        state: buildFrontendState(req.user),
        history: getJarvisHistory(req.user.username)
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // =========================================================
  // 4. ESCÁNER LIBRETA COMPLETA (BATCH OCR — Solo Dueño / Administradora)
  // =========================================================
  app.post('/api/owner/ocr-batch', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), upload.single('hoja'), async (req, res) => {
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const priceList = getPriceList();

    function validateRow(row) {
      let match = null;
      if (typeof matchOfficialPriceItem === 'function') {
        const m = matchOfficialPriceItem({ sku: row.sku, description: row.desc, unit_price: row.amount }, priceList);
        if (m && m.matched && m.item) match = m.item;
      } else {
        const q = normText(row.sku || row.desc || '');
        match = priceList.find((p) =>
          (row.sku && String(p.clave || '').toLowerCase() === String(row.sku).toLowerCase()) ||
          (q.length >= 4 && normText(p.nombre || '').includes(q.slice(0, 12)))
        );
      }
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
          const parsed = typeof aiClient.tryParseJson === 'function'
            ? aiClient.tryParseJson(aiRes.text)
            : JSON.parse(aiRes.text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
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
      { nota: 'Nota 415', type: 'Venta', sku: 'COM-N-125', desc: 'Mesa Montse CON 6 sillas', client: 'Roberto Sánchez', method: 'Efectivo', amount: 15500 },
      { nota: 'Nota 389', type: 'Apartado', sku: 'BAS-01AKZ', desc: 'Abono Apartado Base Apolo KZ', client: 'Patricia López', method: 'Efectivo', amount: 1500 },
      { nota: 'Caja Sem49', type: 'Gasto', sku: 'OP-EMP', desc: 'Emplaye y maniobra descarga', client: 'Gasto Operativo', method: 'Efectivo', amount: -480 }
    ].map(validateRow);

    res.json({ ok: true, source: req.file ? 'assisted_fallback' : 'sample_semana_49', unit, rows: sampleRows });
  });

  app.post('/api/owner/ocr-batch/commit', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const summaryUnit = resolveSummaryUnit(req, unit);
    if (!rows.length) return res.status(400).json({ ok: false, error: 'No hay renglones para guardar.' });

    const nowIso = nowTs();
    const insertedForMsf = [];

    runTransaction(() => {
      const ins = db.prepare(`
        INSERT INTO transactions (
          id, timestamp, receipt_image_url, location_unit, client, movement_type, payment_method,
          subtotal_muebles, subtotal_artesanias, total_venta, deposit_amount, cost_total,
          note_number, decoracion_detalle, requires_delivery, origin_location, created_by
        ) VALUES (?, ?, '', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?)
      `);
      const insItem = db.prepare(`
        INSERT INTO transaction_items (transaction_id, category, description, quantity, unit_price)
        VALUES (?, 'Muebles', ?, 1, ?)
      `);
      const insExp = db.prepare(`
        INSERT INTO expenses (id, unit, category, description, amount, payment_method, created_by, created_at)
        VALUES (?, ?, 'Libreta Semanal', ?, ?, ?, ?, ?)
      `);

      rows.forEach((r, idx) => {
        const type = ['Venta', 'Apartado', 'Gasto'].includes(r.type) ? r.type : (Number(r.amount) < 0 ? 'Gasto' : 'Venta');
        const method = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(r.method) ? r.method : 'Efectivo';
        const absAmt = Math.abs(Number(r.amount) || 0);
        const dep = type === 'Apartado' ? absAmt : 0;
        const estCost = type === 'Gasto' ? 0 : Math.round(absAmt * 0.62);
        const id = `BATCH-${Date.now()}-${idx}`;
        const descStr = `${r.sku ? r.sku + ' · ' : ''}${r.desc || ''}`.trim() || r.nota || type;
        ins.run(
          id, nowIso, unit, r.client || r.nota || 'Cliente Libreta', type, method,
          type === 'Gasto' ? 0 : absAmt, absAmt, dep, estCost,
          r.nota || id, descStr,
          unit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
          req.user.username
        );
        insItem.run(id, descStr, absAmt);

        if (type === 'Gasto') {
          insExp.run(`EXP-${Date.now()}-${idx}`, unit, r.desc || r.nota || 'Gasto libreta', absAmt, method, req.user.username, nowIso);
        } else {
          insertedForMsf.push({
            txId: id,
            noteNumber: r.nota || id,
            client: r.client || 'Cliente Libreta',
            unit,
            items: [{ category: 'Muebles', sku: r.sku || '', description: r.desc || descStr, quantity: 1, unit_price: absAmt }]
          });
        }
      });
    });

    if (typeof autoQueueWorkshopReplenishments === 'function') {
      for (const entry of insertedForMsf) {
        try {
          autoQueueWorkshopReplenishments({
            transactionId: entry.txId,
            noteNumber: entry.noteNumber,
            client: entry.client,
            saleUnit: entry.unit,
            items: entry.items,
            actor: req.user
          });
        } catch (_) {}
      }
    }

    recordActivityAndNotify(req.user, {
      unit,
      action: 'ocr.batch_commit',
      entityType: 'transaction',
      entityId: `BATCH-${rows.length}`,
      detail: `${req.user.display_name} inyectó ${rows.length} movimientos de libreta semanal (${unit}) a SQLite.`,
      sendEmail: false
    });

    res.json({
      ok: true,
      inserted: rows.length,
      summary: isOwnerUser(req.user) ? computeOwnerSummary(summaryUnit) : null,
      state: buildFrontendState(req.user)
    });
  });

  // =========================================================
  // 5. DECISIONES DEL DUEÑO (APROBAR + EDITAR PRECIO + RECHAZAR + 409 IDEMPOTENCIA)
  // =========================================================
  app.post('/api/owner/decisions/:id/resolve', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const id = req.params.id;
    const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
    const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);
    if (!dec) return res.status(404).json({ ok: false, error: 'Decisión no encontrada.' });
    if (Number(dec.resolved) !== 0) {
      return res.status(409).json({ ok: false, error: 'Esta decisión ya fue procesada anteriormente.' });
    }

    let payload = {};
    try { payload = JSON.parse(dec.payload_json || '{}'); } catch (_) {}
    const nowIso = nowTs();
    let feedback = `Decisión "${dec.title}" aprobada.`;

    if (dec.effect_type === 'fix_price' && payload.clave) {
      const targetPrice = Number(req.body?.newPrice) > 0 ? Number(req.body.newPrice) : Number(payload.newPrice);
      if (!targetPrice || targetPrice <= 0) {
        return res.status(400).json({ ok: false, error: 'Indica un Precio de Tienda válido (> $0).' });
      }
      const updatedPrice = applyOfficialPriceUpdate(payload.clave, targetPrice, payload.nombre || dec.title);
      if (updatedPrice) {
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

    db.prepare("UPDATE owner_decisions SET resolved = 1, status = 'approved', resolved_at = ?, resolved_by = ? WHERE id = ?")
      .run(nowIso, req.user.username, id);
    const updatedDec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);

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
      decision: updatedDec,
      summary: computeOwnerSummary(summaryUnit),
      state: buildFrontendState(req.user)
    });
  });

  app.post('/api/owner/decisions/:id/reject', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const id = req.params.id;
    const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
    const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);
    if (!dec) return res.status(404).json({ ok: false, error: 'Decisión no encontrada.' });
    if (Number(dec.resolved) !== 0) {
      return res.status(409).json({ ok: false, error: 'Esta decisión ya fue procesada anteriormente.' });
    }

    const reason = String(req.body?.reason || 'Descartada por el dueño').trim();
    const nowIso = nowTs();

    db.prepare("UPDATE owner_decisions SET resolved = 2, status = 'rejected', rejection_reason = ?, resolved_at = ?, resolved_by = ? WHERE id = ?")
      .run(reason, nowIso, req.user.username, id);
    const updatedDec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);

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
      decision: updatedDec,
      summary: computeOwnerSummary(summaryUnit),
      state: buildFrontendState(req.user)
    });
  });

  // Venta rápida desde Modo Dueño
  app.post('/api/owner/quick-sale', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
    const amount = Number(req.body?.amount) || 21380;
    const cost = Number(req.body?.cost) || Math.round(amount * 0.62);
    const title = String(req.body?.title || 'COM-N-107 · Comedor Mesa Carla CON 6 Sillas');
    const client = String(req.body?.client || 'Venta Rápida Modo Dueño');
    const method = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(req.body?.method) ? req.body.method : 'Transferencia';
    const nowIso = nowTs();
    const txId = `OWN-${Date.now()}`;

    runTransaction(() => {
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
      db.prepare(`
        INSERT INTO transaction_items (transaction_id, category, description, quantity, unit_price)
        VALUES (?, 'Muebles', ?, 1, ?)
      `).run(txId, title, amount);
    });

    if (typeof autoQueueWorkshopReplenishments === 'function') {
      try {
        const skuM = title.match(/\b([A-Z]{2,5}-[A-Z0-9-]+)\b/i);
        autoQueueWorkshopReplenishments({
          transactionId: txId,
          noteNumber: txId,
          client,
          saleUnit: unit,
          items: [{ category: 'Muebles', sku: skuM ? skuM[1].toUpperCase() : '', description: title, quantity: 1, unit_price: amount }],
          actor: req.user
        });
      } catch (_) {}
    }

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
      summary: computeOwnerSummary(summaryUnit),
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
    const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
    if (!supplier || amount <= 0) return res.status(400).json({ ok: false, error: 'Proveedor y monto son obligatorios.' });
    const id = `PAY-${Date.now()}`;
    db.prepare(`
      INSERT INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, 'Pendiente', ?, ?)
    `).run(id, supplier, concept || 'Reposición taller', amount, dueDate, req.user.username, nowTs());
    res.json({ ok: true, id, summary: isOwnerUser(req.user) ? computeOwnerSummary(summaryUnit) : null });
  });

  app.put('/api/owner/payables/:id/pay', requireAuth, requireAnyPermission('verModoDueno', 'panelAdministracion'), (req, res) => {
    const id = req.params.id;
    const summaryUnit = resolveSummaryUnit(req, 'Consolidado');
    const row = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Cuenta por pagar no encontrada.' });
    if (row.status === 'Pagado') {
      return res.status(409).json({ ok: false, error: 'Esta cuenta por pagar ya fue liquidada anteriormente.' });
    }
    const nowIso = nowTs();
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
    res.json({
      ok: true,
      summary: isOwnerUser(req.user) ? computeOwnerSummary(summaryUnit) : null,
      state: buildFrontendState(req.user)
    });
  });
};
