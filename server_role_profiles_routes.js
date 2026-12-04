const fs = require('fs');
const { buildLoadOptimization, NISSAN_SPECS, estimateCargoSpecs } = require('./server_load_optimizer');

module.exports = function registerRoleProfilesRoutes(app, deps) {
  const {
    db,
    requireAuth,
    requireAnyPermission,
    upload,
    recordActivityAndNotify,
    buildFrontendState,
    getPriceList,
    aiClient,
    excelExport,
    getTlaxcalaDateStr,
    sendNotificationEmail,
    REPORT_COPY_EMAIL
  } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
  const MSF_WORKSHOP = 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)';
  const PRIVACY_GUARDRAIL = 'REGLA INVIOLABLE DE PRIVACIDAD: Nunca menciones ni estimes utilidades netas privadas del dueño, dinero libre, costo de taller ni márgenes internos.';

  function loadRoleAgentConfig(agentId, fallbackPrompt) {
    let row = null;
    try {
      row = db.prepare('SELECT * FROM agent_configs WHERE agent_id = ?').get(agentId);
    } catch (_) {}
    let thresholds = {};
    try { thresholds = row && row.thresholds_json ? JSON.parse(row.thresholds_json) : {}; } catch (_) {}
    const customPrompt = row && row.system_prompt && row.system_prompt.trim() ? row.system_prompt.trim() : fallbackPrompt;
    return {
      agent_id: agentId,
      name: row?.name || agentId,
      icon: row?.icon || '🤖',
      enabled: row ? !!row.enabled : true,
      ai_enabled: row ? row.ai_enabled !== 0 : true,
      thresholds,
      systemInstruction: `${customPrompt}\n\n${PRIVACY_GUARDRAIL}`
    };
  }

  function recordRoleAgentRun(agentId, summaryText) {
    try {
      const nowIso = new Date().toISOString();
      db.prepare(`
        UPDATE agent_configs
        SET last_run_at = ?, last_summary = ?, runs_count = runs_count + 1, updated_at = ?
        WHERE agent_id = ?
      `).run(nowIso, String(summaryText || '').slice(0, 480), nowIso, agentId);
    } catch (_) {}
  }

  function formatComedorRule(name) {
    const s = String(name || '').trim();
    if (/comedor/i.test(s) && !/\bcon\b/i.test(s)) {
      return s.replace(/(\d+)\s*sillas/i, 'CON $1 SILLAS');
    }
    return s;
  }

  function matchOfficialPrice(item) {
    const list = getPriceList();
    const rawSku = String(item?.sku || '').trim().toLowerCase();
    const rawDesc = String(item?.description || '').trim().toLowerCase();

    if (rawSku) {
      const bySku = list.find((p) => String(p.clave || '').toLowerCase() === rawSku);
      if (bySku && Number(bySku.precio) > 0) return bySku;
    }

    const codeInDesc = rawDesc.match(/\b([a-z]{2,4}-[a-z0-9-]+)\b/i);
    if (codeInDesc) {
      const byCode = list.find((p) => String(p.clave || '').toLowerCase() === codeInDesc[1].toLowerCase());
      if (byCode && Number(byCode.precio) > 0) return byCode;
    }

    const stop = new Set(['para', 'con', 'del', 'las', 'los', 'una', 'uno', 'mueble', 'color', 'estilo', 'nota']);
    const tokens = rawDesc
      .replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stop.has(w));
    if (!tokens.length) return null;

    let best = null;
    let bestScore = 0;
    for (const p of list) {
      const precio = Number(p.precio) || 0;
      if (precio < 500 || precio > 50000) continue;
      const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''}`.toLowerCase();
      let score = 0;
      for (const tk of tokens) {
        if (hay.includes(tk)) score += 10;
      }
      if (tokens.length >= 2 && score === tokens.length * 10) score += 20;
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    return bestScore >= 10 ? best : null;
  }

  function findApprovedAuthorization(sku, description, targetPrice) {
    const rows = db.prepare("SELECT * FROM discount_authorizations WHERE status = 'Aprobado' ORDER BY resolved_at DESC").all();
    const lowSku = String(sku || '').toLowerCase();
    const lowDesc = String(description || '').toLowerCase();
    return rows.find((a) => {
      const skuMatch = lowSku && a.sku && String(a.sku).toLowerCase() === lowSku;
      const descMatch = lowDesc && a.item_description && lowDesc.includes(String(a.item_description).toLowerCase().slice(0, 10));
      const priceOk = Number(a.authorized_price) > 0 && Math.abs(Number(a.authorized_price) - Number(targetPrice)) <= 50;
      return (skuMatch || descMatch) && priceOk;
    }) || null;
  }

  // =========================================================================
  // 1. PERFIL LIC. ADMINISTRADORA (panelAdministracion || verModoDueno)
  //    STRICTLY ZERO OWNER PRIVATE NET PROFITS / MARGINS / COST_PRICE!
  // =========================================================================
  app.get('/api/admin-exec/overview', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), (req, res) => {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const deliveries = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' ORDER BY date DESC, rowid DESC LIMIT 60").all();
    const pendingDeliveries = deliveries.filter((d) => !d.delivered);
    const confirmedByDriver = pendingDeliveries.filter((d) => d.driver_availability_status === 'Confirmado').length;
    const unconfirmedByDriver = pendingDeliveries.length - confirmedByDriver;

    const replenishments = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC LIMIT 80').all();
    const pendingReplenishments = replenishments.filter((r) => r.status === 'Pendiente');
    const unsentMsfEmails = replenishments.filter((r) => r.status === 'Pendiente' && !r.email_sent);

    const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC").all();
    const payablesPendingTotal = payables.reduce((a, b) => a + Number(b.amount || 0), 0);

    const todayTx = db.prepare("SELECT id, location_unit, movement_type, payment_method, total_venta, deposit_amount, client, timestamp FROM transactions WHERE substr(timestamp, 1, 10) = ? AND movement_type IN ('Venta', 'Apartado')").all(today);
    const todayGross = todayTx.reduce((a, t) => a + (t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : Number(t.total_venta || 0)), 0);

    // Explicitly operational-only payload (ZERO freeCash, netMarginPct, workshopCost, taxReserve, cost_price)
    res.json({
      ok: true,
      today,
      workshopDefault: MSF_WORKSHOP,
      kpis: {
        pendingDeliveriesCount: pendingDeliveries.length,
        confirmedByDriver,
        unconfirmedByDriver,
        pendingReplenishmentsCount: pendingReplenishments.length,
        unsentMsfEmailsCount: unsentMsfEmails.length,
        activeReplenishmentsTotal: replenishments.filter((r) => r.status !== 'Recibido' && r.status !== 'Cancelado').length,
        payablesPendingCount: payables.length,
        payablesPendingTotal,
        todaySalesCount: todayTx.length,
        todayGrossOperational: todayGross
      },
      pendingDeliveries: pendingDeliveries.slice(0, 20),
      pendingReplenishments: pendingReplenishments.slice(0, 20),
      payables: payables.slice(0, 15)
    });
  });

  app.get('/api/admin-exec/deliveries/export', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), (req, res) => {
    const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const unit = String(req.query.unit || '').trim();
    const status = String(req.query.status || '').trim();

    let rows = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' ORDER BY date DESC, rowid DESC").all();
    if (from) rows = rows.filter((r) => String(r.date || '') >= from);
    if (to) rows = rows.filter((r) => String(r.date || '') <= to);
    if (unit && unit !== 'Todas' && unit !== 'Consolidado') rows = rows.filter((r) => r.unit === unit);
    if (status === 'Pendiente') rows = rows.filter((r) => !r.delivered);
    else if (status === 'Entregado') rows = rows.filter((r) => !!r.delivered);

    const headers = [
      'Folio', 'Fecha Entrega', 'Sucursal', 'Cliente', 'Teléfono',
      'Artículo / Nota', 'Dirección de Entrega', 'Origen / Bodega',
      'Chofer Asignado', 'Confirmación Chofer', 'Propuesta Chofer',
      'Estado Entrega', 'Total Venta (MXN)', 'Anticipo (MXN)', 'Saldo por Cobrar (MXN)', 'Saldo Cobrado'
    ];
    const dataRows = rows.map((r) => [
      r.note_number || r.id,
      r.date || '',
      r.unit || '',
      r.client || '',
      r.client_phone || '',
      `${r.title || ''}${r.decoracion_detalle ? ' · ' + r.decoracion_detalle : ''}`,
      r.address || '',
      r.pickup_location || r.dispatch_origin || '',
      r.assigned_driver || 'conductor1',
      r.driver_availability_status || 'Pendiente',
      r.driver_proposed_date ? `${r.driver_proposed_date} ${r.driver_proposed_time || ''}`.trim() : '',
      r.delivered ? 'Entregado' : (r.delivery_status || 'Pendiente'),
      Number(r.amount || 0),
      Number(r.deposit_amount || 0),
      Number(r.balance_to_collect || 0),
      r.balance_collected ? 'Sí' : 'No'
    ]);

    const stamp = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    if (format === 'csv') {
      const csv = excelExport.buildCsvUtf8Bom(headers, dataRows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="Ordenes_Entrega_ADG_${stamp}.csv"`);
      return res.send(csv);
    }

    const xlsxBuf = excelExport.buildXlsxBuffer([
      { name: 'Órdenes de Entrega', headers, rows: dataRows }
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Ordenes_Entrega_ADG_${stamp}.xlsx"`);
    res.send(xlsxBuf);
  });

  app.get('/api/replenishments', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno', 'copilotoMatriz'), (req, res) => {
    const statusFilter = String(req.query.status || '').trim();
    const unitFilter = String(req.query.unit || '').trim();
    let rows = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC').all();
    if (statusFilter && statusFilter !== 'Todos') rows = rows.filter((r) => r.status === statusFilter);
    if (unitFilter && unitFilter !== 'Todas') rows = rows.filter((r) => r.sale_unit === unitFilter);
    res.json({
      ok: true,
      workshopDefault: MSF_WORKSHOP,
      total: rows.length,
      pendingCount: rows.filter((r) => r.status === 'Pendiente').length,
      unsentEmailCount: rows.filter((r) => r.status === 'Pendiente' && !r.email_sent).length,
      items: rows
    });
  });

  app.post('/api/replenishments', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno', 'copilotoMatriz'), (req, res) => {
    const b = req.body || {};
    const itemDesc = String(b.item_description || '').trim();
    if (!itemDesc) return res.status(400).json({ ok: false, error: 'Describe el mueble a reponer en Taller MSF.' });
    const nowIso = new Date().toISOString();
    const id = `MSF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
    const saleUnit = b.sale_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    const qty = Math.max(1, Number(b.quantity) || 1);
    const priority = ['Alta', 'Urgente', 'Normal'].includes(b.priority) ? b.priority : 'Normal';

    db.prepare(`
      INSERT INTO workshop_replenishments (
        id, transaction_id, note_number, sale_unit, sku, item_description, quantity, client,
        workshop_name, source_location, status, priority, needs_replenishment_email, email_sent,
        notes, created_by, created_by_role, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Taller MSF Muebles San Francisco, Tlaloc', 'Pendiente', ?, 1, 0, ?, ?, ?, ?, ?)
    `).run(
      id, String(b.transaction_id || ''), String(b.note_number || ''), saleUnit,
      String(b.sku || '').trim(), itemDesc, qty, String(b.client || '').trim(),
      String(b.workshop_name || MSF_WORKSHOP), priority, String(b.notes || '').trim(),
      req.user.username, req.user.role, nowIso, nowIso
    );

    const row = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    recordActivityAndNotify(req.user, {
      unit: saleUnit,
      action: 'taller.msf_reposicion_creada',
      entityType: 'replenishment',
      entityId: id,
      detail: `Reposición a Taller MSF Tlaloc: ${itemDesc} ×${qty} (${saleUnit})`,
      sendEmail: false
    });
    res.status(201).json({ ok: true, id, item: row });
  });

  app.put('/api/replenishments/:id', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), (req, res) => {
    const id = req.params.id;
    const row = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Reposición no encontrada.' });

    const b = req.body || {};
    const validStatuses = ['Pendiente', 'Pedido a MSF', 'En Producción', 'Recibido', 'Cancelado'];
    const status = validStatuses.includes(b.status) ? b.status : row.status;
    const priority = ['Alta', 'Urgente', 'Normal'].includes(b.priority) ? b.priority : row.priority;
    const quantity = b.quantity !== undefined ? Math.max(1, Number(b.quantity) || 1) : row.quantity;
    const notes = b.notes !== undefined ? String(b.notes) : row.notes;
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE workshop_replenishments
      SET status = ?, priority = ?, quantity = ?, notes = ?, updated_at = ?
      WHERE id = ?
    `).run(status, priority, quantity, notes, nowIso, id);

    const updated = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    recordActivityAndNotify(req.user, {
      unit: updated.sale_unit || 'Global',
      action: 'taller.msf_reposicion_actualizada',
      entityType: 'replenishment',
      entityId: id,
      detail: `Reposición ${id} (${updated.item_description}) cambió a "${status}" en Taller MSF Tlaloc.`,
      sendEmail: false
    });
    res.json({ ok: true, item: updated });
  });

  app.get('/api/replenishments/export', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno', 'copilotoMatriz'), (req, res) => {
    const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';
    const statusFilter = String(req.query.status || '').trim();
    let rows = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC').all();
    if (statusFilter && statusFilter !== 'Todos') rows = rows.filter((r) => r.status === statusFilter);

    const headers = [
      'Folio MSF', 'Fecha', 'Sucursal que Vendió', 'Nota / Venta', 'SKU',
      'Mueble a Reponer', 'Cantidad', 'Taller Destino', 'Estado', 'Prioridad',
      'Correo Enviado', 'Notas / Acabado'
    ];
    const dataRows = rows.map((r) => [
      r.id,
      String(r.created_at || '').slice(0, 10),
      r.sale_unit || 'Matriz',
      r.note_number || r.transaction_id || '',
      r.sku || '',
      r.item_description || '',
      Number(r.quantity || 1),
      r.workshop_name || MSF_WORKSHOP,
      r.status || 'Pendiente',
      r.priority || 'Normal',
      r.email_sent ? 'Sí' : 'Pendiente',
      r.notes || ''
    ]);

    const stamp = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    if (format === 'csv') {
      const csv = excelExport.buildCsvUtf8Bom(headers, dataRows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="Reposiciones_Taller_MSF_Tlaloc_${stamp}.csv"`);
      return res.send(csv);
    }

    const xlsxBuf = excelExport.buildXlsxBuffer([
      { name: 'Reposiciones Taller MSF', headers, rows: dataRows }
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Reposiciones_Taller_MSF_Tlaloc_${stamp}.xlsx"`);
    res.send(xlsxBuf);
  });

  app.post('/api/replenishments/:id/send-order', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno', 'copilotoMatriz'), async (req, res) => {
    const id = req.params.id;
    const row = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Reposición no encontrada.' });

    const recipient = String(req.body?.email || REPORT_COPY_EMAIL || '').trim();
    const extraNote = String(req.body?.note || '').trim();
    const nowIso = new Date().toISOString();
    let emailStatus = 'registrado';

    if (recipient && sendNotificationEmail) {
      try {
        const sent = await sendNotificationEmail({
          to: recipient,
          subject: `[A.D.G. Reposición Taller MSF] ${row.item_description} ×${row.quantity} (${row.sale_unit})`,
          html: `<h3>Orden de Reposición — ${MSF_WORKSHOP}</h3>
            <p><strong>Folio:</strong> ${row.id}</p>
            <p><strong>Mueble:</strong> ${row.item_description} (${row.sku || 'Sin SKU'}) · Cantidad: <strong>${row.quantity}</strong></p>
            <p><strong>Sucursal de reposición:</strong> ${row.sale_unit} (Nota ${row.note_number || '-'})</p>
            ${extraNote ? `<p><strong>Indicaciones:</strong> ${extraNote}</p>` : ''}
            <p>Enviado por: ${req.user.display_name}</p>`
        });
        emailStatus = sent && sent.ok ? 'enviado' : 'registrado_sin_smtp';
      } catch (_) {
        emailStatus = 'registrado_sin_smtp';
      }
    }

    const nextStatus = row.status === 'Pendiente' ? 'Pedido a MSF' : row.status;
    db.prepare(`
      UPDATE workshop_replenishments
      SET email_sent = 1, email_sent_at = ?, email_sent_by = ?, email_recipient = ?, email_status = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(nowIso, req.user.username, recipient, emailStatus, nextStatus, nowIso, id);

    const updated = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    const waText = `Hola Taller MSF (Muebles San Francisco, Tlaloc), solicitamos reposición A.D.G.:\n• Folio: ${updated.id}\n• Mueble: ${updated.item_description}${updated.sku ? ` (${updated.sku})` : ''}\n• Cantidad: ${updated.quantity}\n• Para sucursal: ${updated.sale_unit}${extraNote ? `\n• Nota: ${extraNote}` : ''}\n¡Gracias!`;
    const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(waText)}`;

    recordActivityAndNotify(req.user, {
      unit: updated.sale_unit || 'Global',
      action: 'taller.msf_pedido_enviado',
      entityType: 'replenishment',
      entityId: id,
      detail: `${req.user.display_name} envió pedido de reposición ${id} (${updated.item_description}) a Taller MSF Tlaloc.`,
      sendEmail: false
    });

    res.json({ ok: true, item: updated, emailStatus, whatsappUrl });
  });

  app.post('/api/role-agents/agente_admin/run', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), async (req, res) => {
    const cfg = loadRoleAgentConfig(
      'agente_admin',
      'Eres el Agente Copiloto de la Lic. Administradora de Empresas de A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Ayudas a organizar órdenes de entrega en Excel, lista de reposiciones al Taller MSF (Muebles San Francisco, Tlaloc), seguimiento de cuentas por pagar y checklist administrativo diario. Responde en español profesional, conciso y accionable.'
    );
    if (!cfg.enabled) {
      return res.json({ ok: true, agent: 'agente_admin', agentName: cfg.name, paused: true, summary: '⏸️ Este copiloto fue pausado temporalmente por Dirección en Modo Dueño.', tasks: [], ai_used: false });
    }
    const prompt = String(req.body?.prompt || '').trim();
    const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC").all();
    const unconfirmedDel = pendingDel.filter((d) => !d.driver_availability_status || d.driver_availability_status === 'Pendiente');
    const pendingMsf = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente' ORDER BY created_at DESC").all();
    const unsentMsf = pendingMsf.filter((r) => !r.email_sent);
    const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC").all();
    const payTotal = payables.reduce((a, b) => a + Number(b.amount || 0), 0);

    const tasks = [];
    if (pendingDel.length) {
      tasks.push({
        priority: unconfirmedDel.length ? 'Alta' : 'Normal',
        title: `Exportar órdenes de entrega a Excel (${pendingDel.length} pendientes, ${unconfirmedDel.length} sin confirmar por David)`,
        action: 'export_deliveries'
      });
    }
    if (pendingMsf.length) {
      tasks.push({
        priority: unsentMsf.length ? 'Alta' : 'Normal',
        title: `Enviar lista de ${pendingMsf.length} reposiciones a Taller MSF (Tlaloc, Tlaxcala) — ${unsentMsf.length} correos sin enviar`,
        action: 'export_msf'
      });
    }
    if (payables.length) {
      tasks.push({
        priority: 'Media',
        title: `Programar ${payables.length} pago(s) a talleres por ${mxn(payTotal)}`,
        action: 'view_payables'
      });
    }

    let summary = `Resumen Ejecutivo Administración: ${pendingDel.length} órdenes de entrega pendientes (${unconfirmedDel.length} por confirmar por chofer), ${pendingMsf.length} reposiciones pendientes para Taller MSF Tlaloc (${unsentMsf.length} sin correo) y ${payables.length} cuentas por pagar a talleres (${mxn(payTotal)}).`;
    let aiUsed = false;

    const apiKey = process.env.VISION_API_KEY;
    if (cfg.ai_enabled && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: cfg.systemInstruction,
        prompt: `${prompt ? `Consulta de la Lic. Administradora: ${prompt}\n\n` : ''}Datos operativos actuales:\n- Entregas pendientes: ${pendingDel.length} (${unconfirmedDel.length} sin confirmar por chofer)\n- Reposiciones Taller MSF pendientes: ${pendingMsf.length} (${unsentMsf.length} sin enviar correo): ${pendingMsf.slice(0, 5).map((r) => `${r.item_description} ×${r.quantity} (${r.sale_unit})`).join('; ') || 'Ninguna'}\n- Cuentas por pagar a talleres: ${payables.length} por ${mxn(payTotal)}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 15) {
        summary = aiRes.text.trim().slice(0, 700);
        aiUsed = true;
      }
    }

    recordRoleAgentRun('agente_admin', summary);
    res.json({ ok: true, agent: 'agente_admin', agentName: cfg.name, agentIcon: cfg.icon, summary, tasks, ai_used: aiUsed });
  });

  // =========================================================================
  // 2. PERFIL VENDEDORA MATRIZ (copilotoMatriz || verModoDueno)
  // =========================================================================
  function evaluateDeliveryCapacity(targetDate) {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const date = targetDate || today;
    const list = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 AND date = ? ORDER BY rowid ASC").all(date);
    const usedVolM3 = Number(list.reduce((a, b) => a + (Number(b.cargo_volume_m3) || estimateCargoSpecs(b).volumeM3), 0).toFixed(2));
    const freeVolM3 = Number(Math.max(0, NISSAN_SPECS.capacityM3 - usedVolM3).toFixed(2));
    const confirmedCount = list.filter((e) => e.driver_availability_status === 'Confirmado').length;
    const unavailableCount = list.filter((e) => e.driver_availability_status === 'No_Disponible').length;
    const altCount = list.filter((e) => e.driver_availability_status === 'Propuesta_Alternativa').length;
    const pendingCount = list.filter((e) => !e.driver_availability_status || e.driver_availability_status === 'Pendiente').length;

    let canDeliver = true;
    let badge = 'SÍ DISPONIBLE';
    let reason = `Nissan Pickup con ${freeVolM3} m³ libres de ${NISSAN_SPECS.capacityM3} m³ (${list.length} entrega(s) agendada(s)).`;

    if (unavailableCount > 0) {
      canDeliver = false;
      badge = 'DAVID NO DISPONIBLE';
      const note = list.find((e) => e.driver_availability_status === 'No_Disponible')?.driver_proposed_note || 'Chofer reportó no disponibilidad.';
      reason = `David Altamirano marcó NO disponible para el ${date}: ${note}`;
    } else if (freeVolM3 < 2.0) {
      canDeliver = false;
      badge = 'CAMIONETA LLENA';
      reason = `La Nissan Pickup ya ocupa ${usedVolM3}/${NISSAN_SPECS.capacityM3} m³ el ${date}. Propón el siguiente día o confirmar segundo viaje con David.`;
    } else if (altCount > 0) {
      badge = 'CONFIRMAR HORARIO';
      reason = `Hay ${freeVolM3} m³ libres, pero David propuso ajuste de horario en ${altCount} entrega(s) del ${date}.`;
    } else if (confirmedCount > 0) {
      badge = 'CONFIRMADO CON ESPACIO';
      reason = `David ya confirmó ruta para el ${date} y aún quedan ${freeVolM3} m³ libres en la Nissan Pickup.`;
    }

    return {
      date,
      canDeliver,
      badge,
      reason,
      deliveriesCount: list.length,
      usedVolM3,
      freeVolM3,
      capacityM3: NISSAN_SPECS.capacityM3,
      driverSummary: { confirmedCount, altCount, unavailableCount, pendingCount },
      deliveries: list.map((d) => ({
        id: d.id,
        client: d.client,
        title: d.title,
        address: d.address,
        driver_availability_status: d.driver_availability_status || 'Pendiente',
        driver_proposed_date: d.driver_proposed_date || '',
        driver_proposed_time: d.driver_proposed_time || '',
        driver_proposed_note: d.driver_proposed_note || ''
      }))
    };
  }

  app.get('/api/matriz/copiloto', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), (req, res) => {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const tomorrowDt = new Date(`${today}T12:00:00Z`);
    tomorrowDt.setUTCDate(tomorrowDt.getUTCDate() + 1);
    const tomorrow = tomorrowDt.toISOString().slice(0, 10);

    const unsentReplenishments = db.prepare(`
      SELECT * FROM workshop_replenishments
      WHERE status = 'Pendiente' AND email_sent = 0
      ORDER BY created_at DESC LIMIT 25
    `).all();
    const myDiscountRequests = db.prepare(`
      SELECT * FROM discount_authorizations
      ORDER BY created_at DESC LIMIT 15
    `).all();

    res.json({
      ok: true,
      today,
      tomorrow,
      unsentEmailCount: unsentReplenishments.length,
      pendingEmailReplenishments: unsentReplenishments,
      todayDeliveryCheck: evaluateDeliveryCapacity(today),
      tomorrowDeliveryCheck: evaluateDeliveryCapacity(tomorrow),
      discountRequests: myDiscountRequests
    });
  });

  app.post('/api/matriz/check-price', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ ok: false, error: 'Envía al menos un artículo para verificar precio oficial.' });

    const results = items.map((it) => {
      const entered = Number(it.unit_price) || 0;
      const match = matchOfficialPrice(it);
      if (!match) {
        return {
          description: it.description || '',
          matchedSku: null,
          matchedName: null,
          officialPrice: null,
          enteredPrice: entered,
          diff: 0,
          diffPct: 0,
          direction: 'unmatched',
          status: 'unmatched',
          message: 'No se encontró coincidencia exacta en los 651 SKUs oficiales. Verifica la clave o nombre.'
        };
      }

      const official = Number(match.precio);
      const diff = Number((entered - official).toFixed(2));
      const diffPct = official > 0 ? Number(((diff / official) * 100).toFixed(1)) : 0;
      const absDiff = Math.abs(diff);

      if (absDiff <= 50) {
        return {
          description: it.description || match.nombre,
          matchedSku: match.clave,
          matchedName: formatComedorRule(match.nombre),
          officialPrice: official,
          enteredPrice: entered,
          diff,
          diffPct,
          direction: 'exact',
          status: 'ok',
          message: `✅ Precio oficial exacto (${match.clave}: ${mxn(official)}).`
        };
      }

      const auth = findApprovedAuthorization(match.clave, it.description, entered);
      if (auth) {
        return {
          description: it.description || match.nombre,
          matchedSku: match.clave,
          matchedName: formatComedorRule(match.nombre),
          officialPrice: official,
          enteredPrice: entered,
          diff,
          diffPct,
          direction: diff < 0 ? 'cheaper' : 'expensive',
          status: 'authorized',
          authorizationId: auth.id,
          message: `✅ Precio distinto autorizado por ${auth.approved_by || 'Dueño'} (${mxn(entered)} vs oficial ${mxn(official)}).`
        };
      }

      const direction = diff < 0 ? 'cheaper' : 'expensive';
      return {
        description: it.description || match.nombre,
        matchedSku: match.clave,
        matchedName: formatComedorRule(match.nombre),
        officialPrice: official,
        enteredPrice: entered,
        diff,
        diffPct,
        direction,
        status: 'blocked',
        message: direction === 'cheaper'
          ? `🔒 BLOQUEADO: estás cobrando ${mxn(Math.abs(diff))} MÁS BARATO que el Precio de Tienda oficial (${mxn(official)}). Corrige al precio oficial o solicita autorización al dueño.`
          : `🔒 BLOQUEADO: estás cobrando ${mxn(Math.abs(diff))} MÁS CARO que el Precio de Tienda oficial (${mxn(official)}). Ajusta al precio oficial para no perder al cliente.`
      };
    });

    const blocked = results.some((r) => r.status === 'blocked');
    res.json({
      ok: true,
      allValid: !blocked,
      blocked,
      results
    });
  });

  app.post('/api/matriz/price-override-request', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), (req, res) => {
    const b = req.body || {};
    const itemDesc = String(b.item_description || '').trim();
    const officialPrice = Number(b.official_price) || 0;
    const requestedPrice = Number(b.requested_price) || 0;
    const sku = String(b.sku || '').trim();
    const reason = String(b.reason || 'Solicitud de ajuste de precio desde Sucursal Matriz').trim();

    if (!itemDesc || requestedPrice <= 0) {
      return res.status(400).json({ ok: false, error: 'Artículo y precio solicitado son obligatorios.' });
    }

    const nowIso = new Date().toISOString();
    const authId = `DISC-${Date.now()}`;
    const decId = `DEC-DISC-${Date.now()}`;
    const discountPct = officialPrice > 0 ? Number((((officialPrice - requestedPrice) / officialPrice) * 100).toFixed(1)) : 0;

    db.prepare(`
      INSERT INTO discount_authorizations (
        id, decision_id, sku, item_description, official_price, authorized_price,
        discount_pct, requested_by, approved_by, status, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'Pendiente', ?, ?)
    `).run(authId, decId, sku, itemDesc, officialPrice, requestedPrice, discountPct, req.user.username, reason, nowIso);

    db.prepare(`
      INSERT INTO owner_decisions (
        id, badge, tone, title, detail, action_label, effect_type, payload_json, resolved, created_at
      ) VALUES (?, ?, 'warning', ?, ?, '✅ Autorizar precio', 'approve_discount', ?, 0, ?)
    `).run(
      decId,
      discountPct >= 0 ? `Descuento ${discountPct}%` : `Ajuste +${Math.abs(discountPct)}%`,
      `Autorizar precio ${mxn(requestedPrice)} en ${sku || itemDesc}`,
      `${req.user.display_name} solicita vender "${itemDesc}" en ${mxn(requestedPrice)} (Oficial: ${mxn(officialPrice)}). Motivo: ${reason}`,
      JSON.stringify({
        auth_id: authId,
        sku,
        item_description: itemDesc,
        official_price: officialPrice,
        authorized_price: requestedPrice,
        discount_pct: discountPct,
        requested_by: req.user.username,
        reason
      }),
      nowIso
    );

    recordActivityAndNotify(req.user, {
      unit: 'Matriz',
      action: 'owner.decision_requested',
      entityType: 'decision',
      entityId: decId,
      detail: `${req.user.display_name} solicitó autorización de precio ${mxn(requestedPrice)} para ${sku || itemDesc} (oficial ${mxn(officialPrice)}).`,
      sendEmail: false
    });

    res.status(201).json({
      ok: true,
      authorizationId: authId,
      decisionId: decId,
      message: 'Solicitud enviada al dueño César para autorización en Modo Dueño.'
    });
  });

  app.post('/api/matriz/organize-note', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), upload.single('photo'), async (req, res) => {
    const rawText = String(req.body?.text || '').trim();
    if (!rawText && !req.file) {
      return res.status(400).json({ ok: false, error: 'Pega el texto de tu nota, dicta por voz o sube una foto de la nota.' });
    }

    let parsed = null;
    let aiUsed = false;
    const apiKey = process.env.VISION_API_KEY;

    if (apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient) {
      const sysPrompt = `Eres el organizador de notas de la Vendedora de Sucursal Matriz de A.D.G. Muebles & Artesanías.
Extrae y ordena la nota desordenada en JSON puro (sin markdown):
{
  "client": "Nombre del cliente o vacío",
  "phone": "Teléfono o vacío",
  "movement_type": "Venta" | "Apartado",
  "payment_method": "Efectivo" | "Transferencia" | "Tarjeta",
  "deposit_amount": 0,
  "delivery_date": "YYYY-MM-DD o vacío",
  "delivery_address": "Dirección o vacío",
  "items": [{ "description": "Nombre limpio del mueble", "sku": "SKU si aparece", "quantity": 1, "unit_price": 0 }],
  "notes": "Color, acabado u observaciones"
}`;
      try {
        if (req.file && aiClient.callGeminiVisionWithFallback) {
          const b64 = fs.readFileSync(req.file.path).toString('base64');
          const aiRes = await aiClient.callGeminiVisionWithFallback(apiKey, [
            { text: `${sysPrompt}\n${rawText ? `Texto adicional: ${rawText}` : ''}` },
            { inline_data: { mime_type: req.file.mimetype || 'image/jpeg', data: b64 } }
          ]);
          if (aiRes && aiRes.ok && aiRes.text) {
            const cleaned = aiRes.text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
            parsed = JSON.parse(cleaned);
            aiUsed = true;
          }
        } else if (aiClient.callGeminiText) {
          const aiRes = await aiClient.callGeminiText({
            apiKey,
            systemInstruction: sysPrompt,
            prompt: rawText,
            jsonMode: true,
            timeoutMs: 8000
          });
          if (aiRes && aiRes.ok && aiRes.json) {
            parsed = aiRes.json;
            aiUsed = true;
          }
        }
      } catch (_) {}
    }

    // Deterministic fallback parser for messy Spanish notes
    if (!parsed || typeof parsed !== 'object') {
      const phoneM = rawText.match(/(?:\+?52\s*)?(\d{2,3}[\s-]?\d{3}[\s-]?\d{4}|\d{10})/);
      const priceM = rawText.match(/\$\s*([\d,]{3,7})|(\d{4,6})\s*(?:pesos|mxn)?/i);
      const clientM = rawText.match(/(?:cliente|sr\.?|sra\.?|para|de)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+){0,2})/i);
      const addrM = rawText.match(/(?:direcci[oó]n|entrega en|calle|col\.?|en)\s+([^,\n.;]{6,80})/i);
      const isApt = /apartad|anticipo|abono|deja\s*\$?\d/i.test(rawText);
      const method = /transfer|spei|dep[oó]sito/i.test(rawText) ? 'Transferencia' : /tarjeta|terminal/i.test(rawText) ? 'Tarjeta' : 'Efectivo';
      const enteredPrice = priceM ? Number(String(priceM[1] || priceM[2]).replace(/,/g, '')) : 0;

      const matched = matchOfficialPrice({ description: rawText });
      parsed = {
        client: clientM ? clientM[1].trim() : '',
        phone: phoneM ? phoneM[1].trim() : '',
        movement_type: isApt ? 'Apartado' : 'Venta',
        payment_method: method,
        deposit_amount: isApt && enteredPrice > 0 ? Math.round(enteredPrice * 0.3) : 0,
        delivery_date: '',
        delivery_address: addrM ? addrM[1].trim() : '',
        items: [{
          description: matched ? formatComedorRule(matched.nombre) : rawText.slice(0, 70),
          sku: matched ? matched.clave : '',
          quantity: 1,
          unit_price: enteredPrice || (matched ? Number(matched.precio) : 0)
        }],
        notes: rawText
      };
    }

    // Cross-verify every parsed item against official ADG price list
    const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => {
      const match = matchOfficialPrice(it);
      const officialPrice = match ? Number(match.precio) : null;
      const entered = Number(it.unit_price) || officialPrice || 0;
      const priceAlert = officialPrice && Math.abs(entered - officialPrice) > 50
        ? `⚠️ Precio en nota (${mxn(entered)}) difiere del Precio de Tienda oficial (${mxn(officialPrice)}).`
        : null;
      return {
        description: formatComedorRule(it.description || match?.nombre || 'Mueble A.D.G.'),
        sku: it.sku || match?.clave || '',
        quantity: Math.max(1, Number(it.quantity) || 1),
        unit_price: entered,
        official_price: officialPrice,
        price_alert: priceAlert
      };
    });

    const missingFields = [];
    if (!parsed.client) missingFields.push('Nombre del cliente');
    if (!parsed.phone) missingFields.push('Teléfono / WhatsApp del cliente');
    if (!parsed.delivery_address) missingFields.push('Dirección exacta de entrega (o confirmar recoger en tienda)');
    if (!parsed.delivery_date) missingFields.push('Fecha de entrega deseada');

    const total = items.reduce((a, b) => a + b.quantity * b.unit_price, 0);
    const cleanSummary = [
      `📋 NOTA ORDENADA (${parsed.movement_type || 'Venta'} · ${parsed.payment_method || 'Efectivo'})`,
      `👤 Cliente: ${parsed.client || '[FALTA NOMBRE]'} · Tel: ${parsed.phone || '[FALTA TELÉFONO]'}`,
      `🛋️ Artículos: ${items.map((i) => `${i.quantity}× ${i.description}${i.sku ? ` (${i.sku})` : ''} — ${mxn(i.unit_price)}`).join(' | ')}`,
      `💰 Total: ${mxn(total)} MXN`,
      `📍 Entrega: ${parsed.delivery_address || '[FALTA DIRECCIÓN]'} · Fecha: ${parsed.delivery_date || '[POR DEFINIR]'}`
    ].join('\n');

    res.json({
      ok: true,
      ai_used: aiUsed,
      structured: {
        client: parsed.client || '',
        phone: parsed.phone || '',
        movement_type: parsed.movement_type === 'Apartado' ? 'Apartado' : 'Venta',
        payment_method: ['Efectivo', 'Transferencia', 'Tarjeta'].includes(parsed.payment_method) ? parsed.payment_method : 'Efectivo',
        deposit_amount: Number(parsed.deposit_amount) || 0,
        delivery_date: parsed.delivery_date || '',
        delivery_address: parsed.delivery_address || '',
        notes: parsed.notes || '',
        items,
        total
      },
      missing_fields: missingFields,
      clean_summary: cleanSummary
    });
  });

  app.get('/api/matriz/stock-check', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno', 'panelAdministracion'), (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const inv = db.prepare('SELECT sku, description, category, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, unit_price, location_note FROM inventory').all();
    const cat = db.prepare('SELECT id, sku, title, price, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, folder_status FROM catalog_items').all();
    const vidrios = db.prepare("SELECT id, modelo, para_mesa, medidas, qty_available, location_label, section FROM vidrios_inventory WHERE section = 'existencia' AND qty_available > 0").all();
    const msf = db.prepare("SELECT id, sku, item_description, quantity, status, sale_unit FROM workshop_replenishments WHERE status IN ('Pendiente', 'Pedido a MSF', 'En Producción')").all();
    const prices = getPriceList();

    const tokens = q.replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ').split(/\s+/).filter((w) => w.length >= 2);
    const matchText = (txt) => !tokens.length || tokens.every((t) => txt.toLowerCase().includes(t)) || tokens.some((t) => txt.toLowerCase().includes(t));

    const invHits = inv.filter((i) => matchText(`${i.sku} ${i.description} ${i.location_note}`)).slice(0, 12);
    const catHits = cat.filter((c) => matchText(`${c.id} ${c.sku} ${c.title}`)).slice(0, 10);
    const vidrioHits = vidrios.filter((v) => matchText(`${v.modelo} ${v.para_mesa} ${v.medidas} ${v.location_label}`)).slice(0, 8);
    const msfHits = msf.filter((m) => matchText(`${m.sku} ${m.item_description}`)).slice(0, 8);
    const priceHits = prices
      .filter((p) => Number(p.precio) >= 500 && Number(p.precio) <= 50000 && matchText(`${p.clave} ${p.nombre} ${p.linea} ${p.medidas}`))
      .slice(0, 10)
      .map((p) => ({ clave: p.clave, nombre: formatComedorRule(p.nombre), linea: p.linea, medidas: p.medidas, precio: Number(p.precio) }));

    res.json({
      ok: true,
      query: q,
      inventory: invHits,
      catalog: catHits,
      vidrios: vidrioHits,
      tallerMsf: msfHits,
      officialPrices: priceHits
    });
  });

  app.get('/api/matriz/can-deliver', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno', 'panelAdministracion', 'copilotoChofer'), (req, res) => {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    let targetDate = String(req.query.date || '').trim();
    if (!targetDate || targetDate === 'tomorrow' || targetDate === 'manana') {
      const dt = new Date(`${today}T12:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + 1);
      targetDate = dt.toISOString().slice(0, 10);
    }
    res.json({ ok: true, ...evaluateDeliveryCapacity(targetDate) });
  });

  app.post('/api/matriz/sales-copy', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), async (req, res) => {
    const query = String(req.body?.query || '').trim();
    const clave = String(req.body?.clave || '').trim();
    const channel = ['whatsapp', 'facebook', 'both'].includes(req.body?.channel) ? req.body.channel : 'both';

    const matched = matchOfficialPrice({ sku: clave, description: query });
    if (!matched) {
      return res.status(404).json({ ok: false, error: 'No encontré ese modelo en los 651 precios oficiales ADG. Prueba con la clave o nombre exacto (ej: COM-10CAR, Comedor Carla).' });
    }

    const nombre = formatComedorRule(matched.nombre);
    const precio = Number(matched.precio);
    const layaway30 = Math.round(precio * 0.3);

    let whatsappCopy = `✨ ¡Hola! Te comparto el *${nombre}* (${matched.clave}) de *A.D.G. Muebles & Artesanías*:\n📏 Medidas: ${matched.medidas || 'Estándar de línea'}\n💰 Precio de Tienda oficial: *${mxn(precio)} MXN*\n📌 Apártalo hoy con el 30% (*${mxn(layaway30)} MXN*)\n🚚 Entregas en Apizaco, Atotonilco y todo Tlaxcala.\n¿Te gustaría agendar visita en Sucursal Matriz o apartarlo por WhatsApp?`;
    let facebookCopy = `🔥 ${nombre.toUpperCase()} — ${mxn(precio)} MXN 🔥\n✅ Clave oficial: ${matched.clave} (${matched.linea || 'Línea ADG'})\n📏 Medidas: ${matched.medidas || 'Consulta medidas'}\n💳 Apártalo con solo el 30% (${mxn(layaway30)} MXN)\n📍 Sucursal Matriz: Av. Juárez esq. 2 de Abril, Apizaco, Tlaxcala.\n📩 ¡Mándanos inbox o WhatsApp para confirmar entrega esta semana!`;
    let aiUsed = false;

    const apiKey = process.env.VISION_API_KEY;
    if (apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: 'Eres experto en ventas digitales para A.D.G. Muebles (Apizaco, Tlaxcala). Devuelve JSON puro: { "whatsapp": "...", "facebook": "..." }. Usa EXACTAMENTE el Precio de Tienda y la clave entregados (nunca cambies el precio) y respeta COMEDOR CON N SILLAS.',
        prompt: `Modelo: ${nombre}\nClave: ${matched.clave}\nLínea: ${matched.linea}\nMedidas: ${matched.medidas}\nPrecio de Tienda EXACTO: ${mxn(precio)} MXN\nApartado 30%: ${mxn(layaway30)} MXN\nCanal preferido: ${channel}`,
        jsonMode: true,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.json && aiRes.json.whatsapp) {
        whatsappCopy = String(aiRes.json.whatsapp);
        facebookCopy = String(aiRes.json.facebook || facebookCopy);
        aiUsed = true;
      }
    }

    res.json({
      ok: true,
      ai_used: aiUsed,
      product: { clave: matched.clave, nombre, linea: matched.linea, medidas: matched.medidas || '', precio, layaway30 },
      whatsappCopy,
      facebookCopy
    });
  });

  app.post('/api/role-agents/agente_matriz/run', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno'), async (req, res) => {
    const cfg = loadRoleAgentConfig(
      'agente_matriz',
      'Eres el Copiloto Anti-Olvidos y Ventas Digitales de Sucursal Matriz (A.D.G. Muebles, Apizaco). Respondes dudas rápidas de stock, entrega mañana y precio oficial exacto para que la vendedora no necesite llamar al dueño. Sé amable, directo y en 3 líneas máximo.'
    );
    if (!cfg.enabled) {
      return res.json({ ok: true, agent: 'agente_matriz', agentName: cfg.name, paused: true, reply: '⏸️ Este copiloto fue pausado temporalmente por Dirección en Modo Dueño.', unsentEmailCount: 0, ai_used: false });
    }
    const prompt = String(req.body?.prompt || '').trim();
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const tomDt = new Date(`${today}T12:00:00Z`);
    tomDt.setUTCDate(tomDt.getUTCDate() + 1);
    const tomorrow = tomDt.toISOString().slice(0, 10);

    const tomCap = evaluateDeliveryCapacity(tomorrow);
    const unsent = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente' AND email_sent = 0 ORDER BY created_at DESC LIMIT 10").all();
    const matched = prompt ? matchOfficialPrice({ description: prompt }) : null;

    let reply = [
      `📅 Entrega mañana (${tomorrow}): ${tomCap.badge} — ${tomCap.reason}`,
      unsent.length
        ? `📧 Recordatorio anti-olvidos: tienes ${unsent.length} correo(s) de pedido/reposición SIN enviar (${unsent.slice(0, 3).map((u) => u.item_description).join(', ')}).`
        : '✅ Todos tus correos de pedido de mercancía están al día.',
      matched
        ? `🏷️ Precio de Tienda oficial para ${matched.clave} (${formatComedorRule(matched.nombre)}): ${mxn(matched.precio)} MXN (apartado 30%: ${mxn(Math.round(matched.precio * 0.3))}).`
        : ''
    ].filter(Boolean).join('\n');

    let aiUsed = false;
    const apiKey = process.env.VISION_API_KEY;
    if (cfg.ai_enabled && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: cfg.systemInstruction,
        prompt: `${prompt ? `Pregunta de vendedora Matriz: ${prompt}\n` : ''}Datos reales:\n${reply}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 12) {
        reply = aiRes.text.trim().slice(0, 600);
        aiUsed = true;
      }
    }

    recordRoleAgentRun('agente_matriz', reply);
    res.json({
      ok: true,
      agent: 'agente_matriz',
      agentName: cfg.name,
      agentIcon: cfg.icon,
      reply,
      tomorrowCheck: tomCap,
      unsentEmailCount: unsent.length,
      ai_used: aiUsed
    });
  });

  // =========================================================================
  // 3. PERFIL CONDUCTOR DAVID ALTAMIRANO (copilotoChofer || verModoDueno)
  // =========================================================================
  app.put('/api/entregas/:id/disponibilidad', requireAuth, requireAnyPermission('copilotoChofer', 'verModoDueno'), (req, res) => {
    const id = req.params.id;
    const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
    if (!ev) return res.status(404).json({ ok: false, error: 'Entrega no encontrada.' });

    const valid = ['Confirmado', 'Propuesta_Alternativa', 'No_Disponible', 'Pendiente'];
    const status = valid.includes(req.body?.status) ? req.body.status : null;
    if (!status) {
      return res.status(400).json({ ok: false, error: 'Estado inválido. Usa Confirmado, Propuesta_Alternativa o No_Disponible.' });
    }

    const proposedDate = String(req.body?.proposed_date || '').trim();
    const proposedTime = String(req.body?.proposed_time || '').trim();
    const note = String(req.body?.note || '').trim();
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE calendar_events
      SET driver_availability_status = ?, driver_proposed_date = ?, driver_proposed_time = ?,
          driver_proposed_note = ?, driver_confirmed_at = ?, driver_confirmed_by = ?
      WHERE id = ?
    `).run(status, proposedDate, proposedTime, note, nowIso, req.user.username, id);

    const updated = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
    const detailTxt = status === 'Confirmado'
      ? `✅ ${req.user.display_name} CONFIRMÓ entrega ${ev.note_number || ev.id} (${ev.client}) para el ${ev.date}.`
      : status === 'Propuesta_Alternativa'
      ? `⚠️ ${req.user.display_name} propuso fecha/hora alterna para ${ev.client}: ${proposedDate || ev.date} ${proposedTime} (${note || 'sin nota'}).`
      : `🚫 ${req.user.display_name} indicó NO DISPONIBLE el ${ev.date} para ${ev.client}: ${note || 'requiere reprogramar'}.`;

    recordActivityAndNotify(req.user, {
      unit: ev.unit || 'Matriz',
      action: 'entrega.disponibilidad_chofer',
      entityType: 'delivery',
      entityId: id,
      detail: detailTxt,
      sendEmail: false
    });

    res.json({
      ok: true,
      event: updated,
      state: buildFrontendState(req.user)
    });
  });

  app.get('/api/chofer/copiloto', requireAuth, requireAnyPermission('copilotoChofer', 'verModoDueno', 'panelAdministracion'), (req, res) => {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const dateParam = String(req.query.date || '').trim();
    const driverParam = String(req.query.driver || '').trim();

    let allPending = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC, rowid ASC").all();
    if (driverParam && driverParam !== 'todos') {
      allPending = allPending.filter((d) => !d.assigned_driver || d.assigned_driver === driverParam);
    }

    let selectedDeliveries = dateParam && dateParam !== 'all'
      ? allPending.filter((d) => d.date === dateParam)
      : allPending;
    // If specific date requested has 0 deliveries, still return empty array for that date + upcoming count
    const transfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino') ORDER BY created_at DESC").all();
    const vidrios = db.prepare('SELECT * FROM vidrios_inventory').all();
    const inventory = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc FROM inventory').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 12').all();

    const opt = buildLoadOptimization({
      deliveries: selectedDeliveries,
      transfers,
      vidrios,
      inventory,
      fuelLogs
    });

    res.json({
      ok: true,
      date: dateParam || today,
      upcomingPendingCount: allPending.length,
      availableDates: [...new Set(allPending.map((d) => d.date).filter(Boolean))],
      transfers,
      ...opt
    });
  });

  app.post('/api/role-agents/agente_chofer/run', requireAuth, requireAnyPermission('copilotoChofer', 'verModoDueno'), async (req, res) => {
    const cfg = loadRoleAgentConfig(
      'agente_chofer',
      'Eres el Copiloto Logístico de David Altamirano (conductor Nissan Pickup Caja Seca 14.5 m³, base San Antonio Atotonilco, Tlaxcala). Da instrucciones claras y prácticas en español sobre qué cargar hasta atrás vs hasta enfrente, vidrios disponibles en Atotonilco para no ir de balde a Apizaco, y optimización de ruta/gasolina.'
    );
    if (!cfg.enabled) {
      return res.json({ ok: true, agent: 'agente_chofer', agentName: cfg.name, paused: true, summary: '⏸️ Este copiloto fue pausado temporalmente por Dirección en Modo Dueño.', ai_used: false });
    }
    const dateParam = String(req.body?.date || '').trim();
    const prompt = String(req.body?.prompt || '').trim();

    let allPending = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC, rowid ASC").all();
    const selected = dateParam && dateParam !== 'all' ? allPending.filter((d) => d.date === dateParam) : allPending;
    const transfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino')").all();
    const vidrios = db.prepare('SELECT * FROM vidrios_inventory').all();
    const inventory = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc FROM inventory').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 10').all();

    const opt = buildLoadOptimization({ deliveries: selected, transfers, vidrios, inventory, fuelLogs });

    let summary = [
      `🚚 Plan de Carga Nissan Pickup (${opt.loadPlan.totalVolM3}/${opt.loadPlan.capacityM3} m³ · ${opt.loadPlan.totalWeightKg}/${opt.loadPlan.maxWeightKg} kg):`,
      opt.manifestByLocation.length
        ? `📍 Puntos de carga: ${opt.manifestByLocation.map((m) => `${m.location} (${m.count})`).join(' → ')}.`
        : 'Sin cargas programadas para esta fecha.',
      opt.loadPlan.fondo.length ? `⬇️ Hasta atrás (fondo): ${opt.loadPlan.fondo.map((x) => `${x.title} [${x.weightKg}kg]`).join(', ')}.` : '',
      opt.loadPlan.frentePuerta.length ? `🚪 Hasta enfrente (puerta): ${opt.loadPlan.frentePuerta.map((x) => `${x.title} [Parada #${x.stopOrder}]`).join(', ')}.` : '',
      opt.nearbyStockAlerts.length ? `⚡ Alertas de ahorro: ${opt.nearbyStockAlerts.map((a) => a.message).join(' | ')}` : ''
    ].filter(Boolean).join('\n');

    let aiUsed = false;
    const apiKey = process.env.VISION_API_KEY;
    if (cfg.ai_enabled && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: cfg.systemInstruction,
        prompt: `${prompt ? `Consulta de David: ${prompt}\n\n` : ''}Datos reales de carga:\n${summary}\nAdvertencias: ${opt.loadPlan.warnings.join('; ') || 'Ninguna'}\nCombustible: ${opt.fuelSummary.avgKmPerLiter} km/L`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 15) {
        summary = aiRes.text.trim().slice(0, 700);
        aiUsed = true;
      }
    }

    recordRoleAgentRun('agente_chofer', summary);
    res.json({
      ok: true,
      agent: 'agente_chofer',
      agentName: cfg.name,
      agentIcon: cfg.icon,
      summary,
      ai_used: aiUsed,
      ...opt
    });
  });
};
