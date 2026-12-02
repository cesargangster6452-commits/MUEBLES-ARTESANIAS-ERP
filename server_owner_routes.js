const fs = require('fs');
const path = require('path');

module.exports = function registerOwnerRoutes(app, deps) {
  const {
    db,
    runTransaction,
    requireAuth,
    requirePermission,
    upload,
    recordActivityAndNotify,
    buildFrontendState,
    getPriceList,
    setPriceList,
    getExpiringLayaways
  } = deps;

  // =========================================================
  // 1. AUTO-MIGRACIÓN SEGURA PARA MODO DUEÑO (v5 Pro)
  // =========================================================
  function ensureCol(table, colDef) {
    const colName = colDef.split(/\s+/)[0];
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(colName)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef};`);
    }
  }

  ensureCol('inventory', 'cost_price REAL NOT NULL DEFAULT 0');
  ensureCol('transactions', 'cost_total REAL NOT NULL DEFAULT 0');

  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_decisions (
      id TEXT PRIMARY KEY,
      badge TEXT NOT NULL,
      tone TEXT NOT NULL DEFAULT 'warning',
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      action_label TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      payload_json TEXT DEFAULT '{}',
      resolved INTEGER NOT NULL DEFAULT 0,
      resolved_at TEXT,
      resolved_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payables (
      id TEXT PRIMARY KEY,
      supplier TEXT NOT NULL,
      concept TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      due_date TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Pendiente' CHECK (status IN ('Pendiente', 'Pagado')),
      paid_at TEXT,
      created_by TEXT DEFAULT 'admin',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      unit TEXT NOT NULL DEFAULT 'Matriz',
      category TEXT NOT NULL DEFAULT 'Operativo',
      description TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'Efectivo',
      created_by TEXT DEFAULT 'admin',
      created_at TEXT NOT NULL
    );
  `);

  if (db.prepare('SELECT COUNT(*) AS c FROM payables').get().c === 0) {
    const nowIso = new Date().toISOString();
    const insPay = db.prepare('INSERT OR IGNORE INTO payables (id, supplier, concept, amount, due_date, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insPay.run('PAY-001', 'Taller MSF Salas', 'Reposición Sala Houston 3-2-1 + Tapiz', 14200, '2026-12-08', 'Pendiente', 'admin', nowIso);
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
    const list = getPriceList();
    const anomaly = list.find((p) => Number(p.precio) > 80000);
    if (anomaly) {
      ins.run(
        'DEC-ANOM-' + (anomaly.clave || 'SKU'),
        'Error en JSON',
        'error',
        `Anomalía en ${anomaly.clave} (${anomaly.nombre}): $${Number(anomaly.precio).toLocaleString('es-MX')}`,
        'price_list_adg.json tiene un precio atípico muy alto. Corregir a $4,500 antes de cotizar o publicar.',
        '🛠 Corregir a $4,500',
        'fix_price',
        JSON.stringify({ clave: anomaly.clave, newPrice: 4500 }),
        now
      );
    }
    ins.run(
      'DEC-DISC-CARLA',
      'Descuento 8%',
      'warning',
      'Autorizar descuento en MES-20CAR (Comedor Carla 8 Sillas)',
      'Sucursal 1 solicita bajar de $26,230 a $24,130 para cerrar hoy. Tu margen neto seguiría en 30%.',
      '✅ Autorizar',
      'approve_discount',
      JSON.stringify({ sku: 'MES-20CAR', discountPct: 8 }),
      now
    );
    ins.run(
      'DEC-TRF-HOUSTON',
      'Traspaso sugerido',
      'primary',
      'Mover SAL-002 Sala Houston de Sucursal a Matriz',
      'Genera orden de traspaso asignada a David Altamirano (conductor1) para equilibrar exhibición.',
      '🚚 Programar traspaso',
      'create_transfer',
      JSON.stringify({
        sku: 'SAL-002',
        item_description: 'SALA 3-2-1 HOUSTON · Tapiz INDONESIA · AHSGREY',
        from_location: 'Sucursal Centro',
        to_location: 'Sucursal Matriz'
      }),
      now
    );
  }
  seedDefaultDecisionsIfEmpty();

  // =========================================================
  // 2. MOTOR DE RESUMEN FINANCIERO REAL (SQLITE)
  // =========================================================
  function computeOwnerSummary(unitFilter = 'Consolidado') {
    const allTx = db.prepare('SELECT * FROM transactions ORDER BY rowid DESC').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC').all();
    const catalogLayaways = db.prepare(`SELECT * FROM catalog_items WHERE folder_status = 'Apartado'`).all();
    const expiringLayaways = typeof getExpiringLayaways === 'function' ? getExpiringLayaways() : [];
    const deliveries = db.prepare('SELECT * FROM calendar_events ORDER BY date DESC, rowid DESC LIMIT 40').all();
    const decisions = db.prepare('SELECT * FROM owner_decisions WHERE resolved = 0 ORDER BY rowid ASC').all();

    function txUnitBucket(tx) {
      const orig = String(tx.origin_location || '').toLowerCase();
      if (orig.includes('bodega') || orig.includes('atotonilco')) return 'Bodega';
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
      const isGasto = tx.movement_type === 'Gasto';
      const isSaleOrLayaway = tx.movement_type === 'Venta' || tx.movement_type === 'Apartado';
      const collected = tx.movement_type === 'Apartado'
        ? (Number(tx.deposit_amount) || Number(tx.total_venta) || 0)
        : (Number(tx.total_venta) || 0);

      if (isGasto) {
        opExpenses += Math.abs(Number(tx.total_venta) || 0);
      } else if (isSaleOrLayaway) {
        grossIn += collected;
        const estCost = Number(tx.cost_total) > 0 ? Number(tx.cost_total) : Math.round(collected * 0.62);
        workshopCost += estCost;
        if (tx.payment_method === 'Efectivo') cashIn += collected;
        else if (tx.payment_method === 'Transferencia') speiIn += collected;
        else cardIn += collected;
      }
    }

    const fuelTotal = unitFilter === 'Consolidado' || unitFilter === 'Matriz'
      ? fuelLogs.reduce((acc, f) => acc + (Number(f.cost) || 0), 0)
      : 0;

    const taxReserve = Math.round(grossIn * 0.04);
    const totalReserve = workshopCost + fuelTotal + taxReserve;
    const freeCash = Math.max(0, grossIn - totalReserve - opExpenses);
    const netMarginPct = grossIn > 0 ? Number(((freeCash / grossIn) * 100).toFixed(1)) : 0;

    // Receivables from Apartados + pending delivery balances
    let receivables = 0;
    for (const item of catalogLayaways) {
      const paidRow = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM layaway_payments WHERE catalog_item_id = ?').get(item.id);
      const bal = Math.max(0, (Number(item.price) || 0) - (Number(paidRow?.s) || 0));
      receivables += bal;
    }
    for (const ev of deliveries) {
      if (!ev.delivered && !ev.balance_collected && Number(ev.balance_to_collect) > 0) {
        receivables += Number(ev.balance_to_collect);
      }
    }

    // Breakdown by sede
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
    const priceAnomalies = priceList.filter((p) => Number(p.precio) > 80000);
    const payables = db.prepare('SELECT * FROM payables ORDER BY status DESC, due_date ASC').all();
    const payablesPendingTotal = payables.filter((p) => p.status === 'Pendiente').reduce((a, b) => a + Number(b.amount || 0), 0);
    const deliveriesCount = Math.max(1, deliveries.length);
    const freightPerDelivery = Math.round(fuelTotal / deliveriesCount);

    const expiringWithWa = expiringLayaways.map((e) => {
      const digits = String(e.layaway_phone || '').replace(/\D/g, '');
      const waMsg = encodeURIComponent(`Hola ${e.layaway_client || ''}, te escribimos de A.D.G. Muebles & Artesanías para recordarte tu apartado de ${e.title || 'tu mueble'} (saldo pendiente $${Number(e.balance || 0).toLocaleString('es-MX')} MXN). ¿Te apoyamos con datos para liquidar o programar entrega?`);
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
  // 3. ENDPOINTS DEL MODO DUEÑO
  // =========================================================
  app.get('/api/owner/summary', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const unit = String(req.query.unit || 'Consolidado');
    res.json({ ok: true, summary: computeOwnerSummary(unit) });
  });

  app.get('/api/owner/prices', requireAuth, (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const cat = String(req.query.cat || 'ALL').toUpperCase();
    const list = getPriceList();
    const filtered = list.filter((p) => {
      const clave = String(p.clave || '');
      const catOk = cat === 'ALL'
        ? true
        : cat === 'ANOM'
        ? Number(p.precio) > 80000
        : clave.toUpperCase().startsWith(cat);
      const qOk = !q || `${clave} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`.toLowerCase().includes(q);
      return catOk && qOk;
    });
    res.json({
      ok: true,
      total: list.length,
      filteredCount: filtered.length,
      items: filtered.slice(0, 150)
    });
  });

  // Jarvis ADG: consultas en vivo a SQLite + registro de gastos por voz/texto
  app.post('/api/owner/jarvis', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const prompt = String(req.body?.prompt || '').trim();
    const unit = String(req.body?.unit || 'Consolidado');
    if (!prompt) return res.status(400).json({ ok: false, error: 'Escribe o dicta una consulta.' });

    const low = prompt.toLowerCase();
    const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
    let reply = '';
    let mutated = false;

    const expenseMatch = prompt.match(/(?:gast[eéao]|ech[eé]|pagu[eé]|gasolina|flete|maniobra|emplaye).*?\$?\s*([\d,]+)/i);
    if (expenseMatch) {
      const amt = Number(expenseMatch[1].replace(/,/g, '')) || 0;
      if (amt > 0) {
        const targetUnit = unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
        const txId = `JRV-${Date.now()}`;
        const nowIso = new Date().toISOString();
        runTransaction(() => {
          db.prepare(`
            INSERT INTO transactions (
              id, timestamp, receipt_image_url, location_unit, client, movement_type, payment_method,
              subtotal_muebles, subtotal_artesanias, total_venta, deposit_amount, note_number,
              decoracion_detalle, requires_delivery, origin_location, created_by
            ) VALUES (?, ?, '', ?, 'Registro Voz / Jarvis ADG', 'Gasto', 'Efectivo', 0, 0, ?, 0, ?, ?, 0, ?, ?)
          `).run(
            txId, nowIso, targetUnit, amt, txId, prompt,
            targetUnit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
            req.user.username
          );
          if (low.includes('gasolina') || low.includes('combustible')) {
            db.prepare(`
              INSERT INTO fuel_logs (driver_username, driver_name, vehicle, km_start, km_end, liters, cost, km_per_liter, station_notes, created_at)
              VALUES (?, ?, 'Nissan Pickup Caja Seca', 0, 0, ?, ?, 0, ?, ?)
            `).run(req.user.username, req.user.display_name, Number((amt / 24.5).toFixed(1)), amt, prompt, nowIso);
          }
        });
        recordActivityAndNotify(req.user, {
          unit: targetUnit,
          action: 'jarvis.gasto',
          entityType: 'transaction',
          entityId: txId,
          detail: `Jarvis ADG registró gasto por ${mxn(amt)} (${prompt})`,
          sendEmail: false
        });
        mutated = true;
        reply = `✅ Listo, César. Registré un <strong>Gasto de ${mxn(amt)}</strong> en SQLite (${targetUnit}) y actualicé tu <strong>Dinero Libre Real</strong>.`;
      }
    }

    if (!reply && (low.includes('sucursal') || low.includes('matriz') || low.includes('cerr') || low.includes('sede'))) {
      const s = computeOwnerSummary('Consolidado');
      const rows = s.unitBreakdown.map((u) => `• <strong>${u.unit}:</strong> ${mxn(u.gross)} cobrados · ~${mxn(u.net)} libres`).join('<br>');
      reply = `Comparativa real en SQLite por sede:<br>${rows}<br>Total libre consolidado: <strong>${mxn(s.freeCash)}</strong>.`;
    } else if (!reply && (low.includes('apartado') || low.includes('vencid') || low.includes('debe'))) {
      const s = computeOwnerSummary('Consolidado');
      if (s.expiringLayaways.length) {
        reply = `Apartados por vencer o vencidos (${s.expiringLayaways.length}):<br>` +
          s.expiringLayaways.slice(0, 8).map((e) => `• <strong>${e.layaway_client}</strong> — ${e.title} · Saldo <strong>${mxn(e.balance)}</strong> <a href="${e.waUrl}" target="_blank" rel="noopener" style="color:#34d399;text-decoration:underline;font-weight:700;">[📲 WhatsApp]</a>`).join('<br>');
      } else {
        reply = `Actualmente tienes <strong>${mxn(s.receivables)}</strong> por cobrar entre apartados y saldos contra entrega, sin alertas críticas vencidas.`;
      }
    } else if (!reply && (low.includes('30 d') || low.includes('sin vender') || low.includes('estancad') || low.includes('real_catalog'))) {
      const cat = db.prepare(`SELECT id, sku, title, price, updated_at FROM catalog_items WHERE folder_status = 'Disponible'`).all();
      const soldIds = new Set(db.prepare(`SELECT DISTINCT catalog_item_id FROM transactions WHERE catalog_item_id IS NOT NULL`).all().map((r) => r.catalog_item_id));
      const stale = cat.filter((c) => !soldIds.has(c.id));
      reply = `Productos de <code>real_catalog.json</code> sin movimiento de venta registrado (${stale.length} de ${cat.length}):<br>` +
        stale.slice(0, 7).map((c) => `• <strong>${c.sku || c.id}</strong> · ${c.title} (${Number(c.price) > 0 ? mxn(c.price) : 'Sin precio'})`).join('<br>');
    } else if (!reply && (low.includes('error') || low.includes('anomal'))) {
      const bad = getPriceList().filter((p) => Number(p.precio) > 80000);
      reply = bad.length
        ? `🚨 Anomalías detectadas en <code>price_list_adg.json</code>:<br>` + bad.map((b) => `• <strong>${b.clave}</strong> (${b.nombre}): <strong>${mxn(b.precio)}</strong>`).join('<br>')
        : '✅ Ninguna anomalía de precio en los 651 SKUs de la lista oficial.';
    } else if (!reply && (low.includes('sala') || low.includes('houston') || low.includes('inventario') || low.includes('stock'))) {
      const inv = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal FROM inventory ORDER BY sku ASC').all();
      const kw = low.includes('houston') ? 'houston' : low.includes('tokio') ? 'tokio' : low.includes('milan') ? 'milan' : low.includes('denver') ? 'denver' : '';
      const hits = kw ? inv.filter((i) => i.description.toLowerCase().includes(kw)) : inv.slice(0, 8);
      reply = `Inventario real en SQLite (${hits.length} mostrados de ${inv.length}):<br>` +
        hits.slice(0, 8).map((i) => `• <strong>${i.sku}</strong> ${i.description} — Matriz: <strong>${i.stock_matriz}</strong> · Sucursal: <strong>${i.stock_sucursal}</strong>`).join('<br>');
    } else if (!reply) {
      const stop = new Set(['busca', 'precio', 'precios', 'lista', 'cuanto', 'cuesta', 'vale', 'para', 'con', 'los', 'las', 'del', 'adg', 'skus', 'dime', 'sobre']);
      const tokens = low.replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ').split(/\s+/).filter((w) => w.length >= 3 && !stop.has(w));
      const list = getPriceList();
      const hits = tokens.length
        ? list.filter((p) => tokens.some((tk) => `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''}`.toLowerCase().includes(tk))).slice(0, 7)
        : [];
      if (hits.length) {
        reply = `Resultados en <strong>LISTA DE PRECIOS ADG (${list.length} SKUs)</strong>:<br>` +
          hits.map((p) => `• <strong>${p.clave}</strong> · ${p.nombre} (${p.medidas || '-'} cm · ${p.linea || '-'}) → <strong>${mxn(p.precio)}</strong>`).join('<br>');
      } else {
        const s = computeOwnerSummary(unit);
        reply = `Resumen <strong>${unit}</strong>: <strong>${mxn(s.grossIn)}</strong> cobrados, <strong>${mxn(s.freeCash)}</strong> de Dinero Libre Real (${s.netMarginPct}%) y <strong>${mxn(s.receivables)}</strong> por cobrar.`;
      }
    }

    res.json({
      ok: true,
      reply,
      mutated,
      summary: computeOwnerSummary(unit),
      state: mutated ? buildFrontendState(req.user) : undefined
    });
  });

  // Escáner de Libreta Completa (Batch OCR)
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
        return {
          ...row,
          sku: match.clave,
          status: 'warn',
          msg: `Lista ADG: $${Number(match.precio).toLocaleString('es-MX')} (${diff >= 0 ? '+' : ''}$${diff.toLocaleString('es-MX')})`
        };
      }
      return { ...row, status: 'ok', msg: match ? `Validado ${match.clave}` : 'Listo para SQLite' };
    }

    // Si hay foto real y VISION_API_KEY, usar Gemini Flash Lite verificado
    if (req.file && process.env.VISION_API_KEY) {
      try {
        const base64Data = fs.readFileSync(req.file.path).toString('base64');
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(process.env.VISION_API_KEY)}`;
        const prompt = `Eres el escáner contable de A.D.G. Muebles & Artesanías.
Extrae TODOS los renglones de esta hoja de libreta semanal (${unit}) en un arreglo JSON puro (sin markdown):
[
  { "nota": "Nota 412", "type": "Venta" | "Apartado" | "Gasto", "sku": "CLAVE o vacío", "desc": "descripción", "client": "nombre o Cliente Mostrador", "method": "Efectivo" | "Transferencia" | "Tarjeta", "amount": 7350 }
]
Para gastos usa amount negativo o type="Gasto".`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: req.file.mimetype || 'image/jpeg', data: base64Data } }] }]
          }),
          signal: AbortSignal.timeout(12000)
        });
        if (resp.ok) {
          const json = await resp.json();
          const txt = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const cleaned = txt.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
          const parsed = JSON.parse(cleaned);
          if (Array.isArray(parsed) && parsed.length) {
            return res.json({ ok: true, source: 'gemini_flash_live', unit, rows: parsed.map(validateRow) });
          }
        }
      } catch (err) {
        console.warn('[Batch OCR] Fallback a muestra:', err.message);
      }
    }

    // Muestra realista Semana 49 para pruebas inmediatas
    const sampleRows = [
      { nota: 'Nota 412', type: 'Venta', sku: 'COM-10CAR', desc: 'Buffet Carla Melamina (B69)', client: 'Ana Karen Morales', method: 'Efectivo', amount: 7350 },
      { nota: 'Nota 413', type: 'Apartado', sku: 'BUR-02MAZ', desc: 'Buró Mazatlán x2 CHO (Anticipo)', client: 'Carlos Rivera', method: 'Transferencia', amount: 2000 },
      { nota: 'Nota 414', type: 'Venta', sku: 'VIT-01MIC', desc: 'Vitrina Despencero CHO (B47)', client: 'Familia Ortiz', method: 'Tarjeta', amount: 6200 },
      { nota: 'Nota 415', type: 'Venta', sku: 'MES-04MON-153', desc: 'Mesa Montse c/6 sillas', client: 'Roberto Sánchez', method: 'Efectivo', amount: 15500 },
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
    const today = nowIso.slice(0, 10);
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

    res.json({
      ok: true,
      inserted: rows.length,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user)
    });
  });

  // Resolver decisiones de 1 clic del Modo Dueño
  app.post('/api/owner/decisions/:id/resolve', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const id = req.params.id;
    const dec = db.prepare('SELECT * FROM owner_decisions WHERE id = ?').get(id);
    if (!dec) return res.status(404).json({ ok: false, error: 'Decisión no encontrada.' });

    let payload = {};
    try { payload = JSON.parse(dec.payload_json || '{}'); } catch (_) {}
    let feedback = `Decisión "${dec.title}" aprobada.`;

    if (dec.effect_type === 'fix_price' && payload.clave) {
      const list = getPriceList();
      const idx = list.findIndex((p) => p.clave === payload.clave && Number(p.precio) > 80000);
      if (idx !== -1) {
        list[idx].precio = Number(payload.newPrice) || 4500;
        setPriceList(list);
        try {
          fs.writeFileSync(path.join(__dirname, 'data', 'price_list_adg.json'), JSON.stringify(list, null, 2));
        } catch (_) {}
        feedback = `Precio de ${payload.clave} corregido a $${Number(payload.newPrice).toLocaleString('es-MX')} en price_list_adg.json.`;
      }
    } else if (dec.effect_type === 'create_transfer') {
      const trfId = `TRF-${Date.now()}`;
      const nowIso = new Date().toISOString();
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
      .run(new Date().toISOString(), req.user.username, id);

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

  // Venta rápida / Simulación real en SQLite desde Modo Dueño
  app.post('/api/owner/quick-sale', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const unit = req.body?.unit === 'Matriz' ? 'Matriz' : 'Sucursal';
    const amount = Number(req.body?.amount) || 21380;
    const cost = Number(req.body?.cost) || Math.round(amount * 0.62);
    const title = String(req.body?.title || 'MES-09CAR · Comedor Carla con 6 Sillas');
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
      detail: `Venta rápida registrada: ${title} ($${amount.toLocaleString('es-MX')} · ${method})`,
      sendEmail: false
    });

    res.json({
      ok: true,
      id: txId,
      summary: computeOwnerSummary('Consolidado'),
      state: buildFrontendState(req.user)
    });
  });

  // Cuentas por pagar a talleres / carpinteros (payables)
  app.post('/api/owner/payables', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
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
    res.json({ ok: true, id, summary: computeOwnerSummary('Consolidado') });
  });

  app.put('/api/owner/payables/:id/pay', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    const id = req.params.id;
    const row = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Cuenta por pagar no encontrada.' });
    const nowIso = new Date().toISOString();
    runTransaction(() => {
      db.prepare(`UPDATE payables SET status = 'Pagado', paid_at = ? WHERE id = ?`).run(nowIso, id);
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
      detail: `Pagado a ${row.supplier} (${row.concept}) por $${Number(row.amount).toLocaleString('es-MX')}`,
      sendEmail: false
    });
    res.json({ ok: true, summary: computeOwnerSummary('Consolidado'), state: buildFrontendState(req.user) });
  });
};
