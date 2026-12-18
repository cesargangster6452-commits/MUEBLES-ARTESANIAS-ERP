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
    matchOfficialPriceItem,
    getMatrizPriceTolerance,
    getExpiringLayaways,
    resolvePickupLocation,
    escapeHtml,
    aiClient,
    excelExport,
    getTlaxcalaDateStr,
    getTlaxcalaTimestampStr,
    sendNotificationEmail,
    REPORT_COPY_EMAIL
  } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
  const esc = typeof escapeHtml === 'function'
    ? escapeHtml
    : (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const nowTs = () => (typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString());
  const MSF_WORKSHOP = 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)';
  const PRIVACY_GUARDRAIL = 'REGLA INVIOLABLE DE PRIVACIDAD: Nunca menciones ni estimes utilidades netas privadas del dueño, dinero libre, costo de taller ni márgenes internos.';

  function norm(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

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

  function recordRoleAgentRun(agentId, agentName, summaryText, actorUser, findingsCount = 0, aiUsed = false, details = []) {
    const ts = nowTs();
    try {
      db.prepare(`
        UPDATE agent_configs
        SET last_run_at = ?, last_summary = ?, last_findings_count = ?, runs_count = runs_count + 1, updated_at = ?
        WHERE agent_id = ?
      `).run(ts, String(summaryText || '').slice(0, 480), Number(findingsCount) || 0, ts, agentId);
    } catch (_) {}
    try {
      db.prepare(`
        INSERT INTO agent_runs (
          agent_id, agent_name, trigger_type, status, findings_count, summary,
          details_json, findings_json, ai_used, model, autonomy_mode, actions_taken_json, error_message, created_at
        ) VALUES (?, ?, 'role_copilot', 'ok', ?, ?, ?, '[]', ?, '', 'Supervisado', '[]', '', ?)
      `).run(agentId, agentName || agentId, Number(findingsCount) || 0, String(summaryText || '').slice(0, 480), JSON.stringify(details || []), aiUsed ? 1 : 0, ts);
    } catch (_) {}
    if (actorUser && recordActivityAndNotify) {
      try {
        recordActivityAndNotify(actorUser, {
          unit: actorUser.unit || 'Global',
          action: `agente.${agentId}.run`,
          entityType: 'agent',
          entityId: agentId,
          detail: `${agentName || agentId}: ${String(summaryText || '').slice(0, 220)}`,
          sendEmail: false,
          sendPush: false
        });
      } catch (_) {}
    }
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
    if (typeof matchOfficialPriceItem === 'function') {
      const m = matchOfficialPriceItem(item, list);
      return m && m.matched && m.item ? m.item : null;
    }
    const rawSku = String(item?.sku || '').trim().toLowerCase();
    if (rawSku) {
      const bySku = list.find((p) => String(p.clave || '').toLowerCase() === rawSku);
      if (bySku && Number(bySku.precio) > 0) return bySku;
    }
    return null;
  }

  function getActivePriceTolerance() {
    if (typeof getMatrizPriceTolerance === 'function') return getMatrizPriceTolerance();
    const cfg = loadRoleAgentConfig('agente_matriz', '');
    const v = Number(cfg.thresholds?.priceToleranceMxn);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }

  function findApprovedAuthorization(sku, description, targetPrice, tolerance = 0) {
    const rows = db.prepare("SELECT * FROM discount_authorizations WHERE status = 'Aprobado' ORDER BY resolved_at DESC").all();
    const lowSku = norm(sku);
    const lowDesc = norm(description);
    return rows.find((a) => {
      const aSku = norm(a.sku);
      const aDesc = norm(a.item_description);
      const skuMatch = lowSku && aSku && aSku === lowSku;
      const descMatch = !lowSku && lowDesc && aDesc && (lowDesc.includes(aDesc.slice(0, 12)) || aDesc.includes(lowDesc.slice(0, 12)));
      const priceOk = Number(a.authorized_price) > 0 && Math.abs(Number(a.authorized_price) - Number(targetPrice)) <= Math.max(0, tolerance);
      return (skuMatch || descMatch) && priceOk;
    }) || null;
  }

  function getCashRegisterStatus(today) {
    const units = {};
    for (const u of ['Matriz', 'Sucursal']) {
      const dayRow = db.prepare('SELECT * FROM cash_register_days WHERE unit = ? AND date = ?').get(u, today);
      const cashTx = db.prepare(`
        SELECT movement_type, total_venta, deposit_amount
        FROM transactions
        WHERE location_unit = ? AND substr(timestamp, 1, 10) = ? AND payment_method = 'Efectivo'
      `).all(u, today);
      let cashIn = 0;
      let cashOut = 0;
      for (const t of cashTx) {
        if (t.movement_type === 'Gasto') cashOut += Math.abs(Number(t.total_venta) || 0);
        else if (t.movement_type === 'Venta' || t.movement_type === 'Apartado') {
          cashIn += t.movement_type === 'Apartado'
            ? (Number(t.deposit_amount) || Number(t.total_venta) || 0)
            : (Number(t.total_venta) || 0);
        }
      }
      const fondoInicial = dayRow ? Number(dayRow.fondo_inicial || 0) : (u === 'Sucursal' ? 3000 : 5000);
      const expectedCash = fondoInicial + cashIn - cashOut;
      const countedCash = dayRow && dayRow.efectivo_contado !== null && dayRow.efectivo_contado !== undefined
        ? Number(dayRow.efectivo_contado)
        : null;
      units[u] = {
        fondoInicial,
        cashIn,
        cashOut,
        expectedCash,
        countedCash,
        arqueoRegistrado: countedCash !== null,
        diff: countedCash !== null ? Number((countedCash - expectedCash).toFixed(2)) : 0
      };
    }
    return { date: today, units };
  }

  // =========================================================================
  // 1. PERFIL LIC. ADMINISTRADORA (panelAdministracion || verModoDueno)
  //    STRICTLY ZERO OWNER PRIVATE NET PROFITS / MARGINS / COST_PRICE!
  // =========================================================================
  app.get('/api/admin-exec/overview', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), (req, res) => {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    // Full queries without LIMIT before KPI counts
    const deliveries = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' ORDER BY date DESC, rowid DESC").all();
    const pendingDeliveries = deliveries.filter((d) => !d.delivered);
    const confirmedByDriver = pendingDeliveries.filter((d) => d.driver_availability_status === 'Confirmado').length;
    const unconfirmedByDriver = pendingDeliveries.length - confirmedByDriver;

    const replenishments = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC').all();
    const pendingReplenishments = replenishments.filter((r) => r.status === 'Pendiente');
    const unsentMsfEmails = replenishments.filter((r) => r.status === 'Pendiente' && !r.email_sent && !r.whatsapp_sent);

    const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC").all();
    const payablesPendingTotal = payables.reduce((a, b) => a + Number(b.amount || 0), 0);

    const todayTx = db.prepare(`
      SELECT id, location_unit, movement_type, payment_method, total_venta, deposit_amount, client, timestamp
      FROM transactions
      WHERE substr(timestamp, 1, 10) = ? AND movement_type IN ('Venta', 'Apartado')
    `).all(today);
    const todayGross = todayTx.reduce((a, t) => a + (t.movement_type === 'Apartado' ? (Number(t.deposit_amount) || Number(t.total_venta) || 0) : Number(t.total_venta || 0)), 0);

    const expiringLayaways = typeof getExpiringLayaways === 'function' ? getExpiringLayaways(5) : [];
    const cashRegisterStatus = getCashRegisterStatus(today);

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
        expiringLayawaysCount: expiringLayaways.length,
        todaySalesCount: todayTx.length,
        todayGrossOperational: todayGross
      },
      expiringLayaways,
      cashRegisterStatus,
      pendingDeliveries: pendingDeliveries.slice(0, 30),
      pendingReplenishments: pendingReplenishments.slice(0, 30),
      payables: payables.slice(0, 20)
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
    if (status && status !== 'Todos') {
      if (status === 'Pendiente') rows = rows.filter((r) => !r.delivered && r.delivery_status !== 'Cancelado');
      else if (status === 'Entregado') rows = rows.filter((r) => !!r.delivered || r.delivery_status === 'Entregado');
      else rows = rows.filter((r) => String(r.delivery_status || '').toLowerCase() === status.toLowerCase());
    }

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
      unsentEmailCount: rows.filter((r) => r.status === 'Pendiente' && !r.email_sent && !r.whatsapp_sent).length,
      items: rows
    });
  });

  app.post('/api/replenishments', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno', 'copilotoMatriz'), (req, res) => {
    const b = req.body || {};
    const itemDesc = String(b.item_description || '').trim();
    if (!itemDesc) return res.status(400).json({ ok: false, error: 'Describe el mueble a reponer en Taller MSF.' });
    const nowIso = nowTs();
    const id = `MSF-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
    const saleUnit = b.sale_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    const qty = Math.max(1, Number(b.quantity) || 1);
    const priority = ['Alta', 'Urgente', 'Normal'].includes(b.priority) ? b.priority : 'Normal';

    db.prepare(`
      INSERT INTO workshop_replenishments (
        id, transaction_id, note_number, sale_unit, sku, item_description, quantity, client,
        workshop_name, source_location, status, priority, needs_replenishment_email, email_sent,
        whatsapp_sent, notes, created_by, created_by_role, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Taller MSF Muebles San Francisco, Tlaloc', 'Pendiente', ?, 1, 0, 0, ?, ?, ?, ?, ?)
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
    const nowIso = nowTs();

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
    const unitFilter = String(req.query.unit || '').trim();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    let rows = db.prepare('SELECT * FROM workshop_replenishments ORDER BY created_at DESC').all();
    if (statusFilter && statusFilter !== 'Todos') rows = rows.filter((r) => r.status === statusFilter);
    if (unitFilter && unitFilter !== 'Todas' && unitFilter !== 'Consolidado') rows = rows.filter((r) => r.sale_unit === unitFilter);
    if (from) rows = rows.filter((r) => String(r.created_at || '').slice(0, 10) >= from);
    if (to) rows = rows.filter((r) => String(r.created_at || '').slice(0, 10) <= to);

    const headers = [
      'Folio MSF', 'Fecha', 'Sucursal que Vendió', 'Nota / Venta', 'Cliente', 'SKU',
      'Mueble a Reponer', 'Cantidad', 'Taller Destino', 'Estado', 'Prioridad',
      'Correo Enviado', 'WhatsApp Enviado', 'Fecha Envío', 'Notas / Acabado'
    ];
    const dataRows = rows.map((r) => [
      r.id,
      String(r.created_at || '').slice(0, 10),
      r.sale_unit || 'Matriz',
      r.note_number || r.transaction_id || '',
      r.client || '',
      r.sku || '',
      r.item_description || '',
      Number(r.quantity || 1),
      r.workshop_name || MSF_WORKSHOP,
      r.status || 'Pendiente',
      r.priority || 'Normal',
      r.email_sent ? 'Sí' : 'Pendiente',
      r.whatsapp_sent ? 'Sí' : 'No',
      r.email_sent_at ? String(r.email_sent_at).slice(0, 16).replace('T', ' ') : '',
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

    const channel = String(req.body?.channel || 'email').toLowerCase() === 'whatsapp' ? 'whatsapp' : 'email';
    const recipient = String(req.body?.email || REPORT_COPY_EMAIL || '').trim();
    const extraNote = String(req.body?.note || '').trim();
    const nowIso = nowTs();
    let emailStatus = 'sin_smtp';
    let emailSent = false;

    if (channel === 'whatsapp') {
      emailStatus = 'whatsapp_enviado';
      const nextStatus = row.status === 'Pendiente' ? 'Pedido a MSF' : row.status;
      db.prepare(`
        UPDATE workshop_replenishments
        SET whatsapp_sent = 1, email_sent_at = ?, email_sent_by = ?, email_status = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(nowIso, req.user.username, emailStatus, nextStatus, nowIso, id);
    } else {
      if (recipient && sendNotificationEmail) {
        try {
          const sent = await sendNotificationEmail({
            to: recipient,
            subject: `[A.D.G. Reposición Taller MSF] ${row.item_description} ×${row.quantity} (${row.sale_unit})`,
            html: `<h3>Orden de Reposición — ${esc(MSF_WORKSHOP)}</h3>
              <p><strong>Folio:</strong> ${esc(row.id)}</p>
              <p><strong>Mueble:</strong> ${esc(row.item_description)} (${esc(row.sku || 'Sin SKU')}) · Cantidad: <strong>${Number(row.quantity || 1)}</strong></p>
              <p><strong>Sucursal de reposición:</strong> ${esc(row.sale_unit)} (Nota ${esc(row.note_number || '-')})</p>
              ${extraNote ? `<p><strong>Indicaciones:</strong> ${esc(extraNote)}</p>` : ''}
              <p>Enviado por: ${esc(req.user.display_name)}</p>`
          });
          if (typeof sent === 'string') {
            emailStatus = sent;
            emailSent = /^enviado/i.test(sent);
          } else if (sent && sent.ok) {
            emailStatus = 'enviado';
            emailSent = true;
          } else {
            emailStatus = 'sin_smtp';
            emailSent = false;
          }
        } catch (err) {
          emailStatus = `error_smtp: ${err.message}`;
          emailSent = false;
        }
      }

      if (emailSent) {
        const nextStatus = row.status === 'Pendiente' ? 'Pedido a MSF' : row.status;
        db.prepare(`
          UPDATE workshop_replenishments
          SET email_sent = 1, email_sent_at = ?, email_sent_by = ?, email_recipient = ?, email_status = ?, status = ?, updated_at = ?
          WHERE id = ?
        `).run(nowIso, req.user.username, recipient, emailStatus, nextStatus, nowIso, id);
      } else {
        // Honest: do NOT fake email_sent = 1 or 'Pedido a MSF' if SMTP failed or is unconfigured
        db.prepare(`
          UPDATE workshop_replenishments
          SET email_recipient = ?, email_status = ?, updated_at = ?
          WHERE id = ?
        `).run(recipient, emailStatus, nowIso, id);
      }
    }

    const updated = db.prepare('SELECT * FROM workshop_replenishments WHERE id = ?').get(id);
    const msfPhone = String(process.env.MSF_WHATSAPP_PHONE || process.env.STORE_WHATSAPP_MATRIZ || '').replace(/\D/g, '');
    const waText = `Hola Taller MSF (Muebles San Francisco, Tlaloc), solicitamos reposición A.D.G.:\n• Folio: ${updated.id}\n• Mueble: ${updated.item_description}${updated.sku ? ` (${updated.sku})` : ''}\n• Cantidad: ${updated.quantity}\n• Para sucursal: ${updated.sale_unit}${extraNote ? `\n• Nota: ${extraNote}` : ''}\n¡Gracias!`;
    const whatsappUrl = `https://wa.me/${msfPhone}?text=${encodeURIComponent(waText)}`;

    recordActivityAndNotify(req.user, {
      unit: updated.sale_unit || 'Global',
      action: 'taller.msf_pedido_enviado',
      entityType: 'replenishment',
      entityId: id,
      detail: `${req.user.display_name} gestionó pedido de reposición ${id} (${updated.item_description}) vía ${channel} [${emailStatus}].`,
      sendEmail: false
    });

    res.json({ ok: true, emailSent, emailStatus, whatsappUrl, item: updated });
  });

  app.post('/api/role-agents/agente_admin/run', requireAuth, requireAnyPermission('panelAdministracion', 'verModoDueno'), async (req, res) => {
    const cfg = loadRoleAgentConfig(
      'agente_admin',
      'Eres el Agente Copiloto de la Lic. Administradora de Empresas de A.D.G. Muebles & Artesanías (Apizaco y Atotonilco, Tlaxcala). Ayudas a organizar órdenes de entrega en Excel, lista de reposiciones al Taller MSF (Muebles San Francisco, Tlaloc), seguimiento de cuentas por pagar y checklist administrativo diario. Responde en español profesional, conciso y accionable.'
    );
    if (!cfg.enabled) {
      return res.json({ ok: true, agent: 'agente_admin', agentName: cfg.name, paused: true, summary: '⏸️ Este copiloto fue pausado temporalmente por Dirección en Modo Dueño.', tasks: [], counts: {}, ai_used: false });
    }
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const prompt = String(req.body?.prompt || '').trim();
    const pendingDel = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC").all();
    const unconfirmedDel = pendingDel.filter((d) => !d.driver_availability_status || d.driver_availability_status === 'Pendiente');
    const pendingMsf = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente' ORDER BY created_at DESC").all();
    const unsentMsf = pendingMsf.filter((r) => !r.email_sent && !r.whatsapp_sent);
    const payables = db.prepare("SELECT * FROM payables WHERE status = 'Pendiente' ORDER BY due_date ASC").all();
    const payTotal = payables.reduce((a, b) => a + Number(b.amount || 0), 0);
    const expiringLayaways = typeof getExpiringLayaways === 'function' ? getExpiringLayaways(5) : [];
    const cashRegisterStatus = getCashRegisterStatus(today);
    const warnMsf = Number(cfg.thresholds?.pendingReplenishWarn) || 2;

    const tasks = [];
    if (pendingDel.length) {
      tasks.push({
        priority: unconfirmedDel.length ? 'Alta' : 'Normal',
        title: `Exportar órdenes de entrega a Excel (${pendingDel.length} pendientes, ${unconfirmedDel.length} sin confirmar por David)`,
        detail: `${pendingDel.length} entrega(s) activas en agenda logística.`,
        action: 'export_deliveries',
        target: 'deliveries'
      });
    }
    if (pendingMsf.length) {
      tasks.push({
        priority: pendingMsf.length >= warnMsf || unsentMsf.length ? 'Alta' : 'Normal',
        title: `Enviar lista de ${pendingMsf.length} reposiciones a Taller MSF (Tlaloc, Tlaxcala) — ${unsentMsf.length} sin enviar`,
        detail: pendingMsf.slice(0, 3).map((r) => `${r.item_description} ×${r.quantity}`).join(' | '),
        action: 'export_msf',
        target: 'replenishments'
      });
    }
    if (payables.length) {
      tasks.push({
        priority: 'Media',
        title: `Programar ${payables.length} pago(s) a talleres por ${mxn(payTotal)}`,
        detail: payables.slice(0, 3).map((p) => `${p.supplier}: ${mxn(p.amount)}`).join(' | '),
        action: 'view_payables',
        target: 'payables'
      });
    }
    if (expiringLayaways.length) {
      tasks.push({
        priority: 'Alta',
        title: `Dar seguimiento a ${expiringLayaways.length} apartado(s) vencidos o próximos a vencer`,
        detail: expiringLayaways.slice(0, 3).map((e) => `${e.layaway_client}: ${mxn(e.balance)}`).join(' | '),
        action: 'view_layaways',
        target: 'layaways'
      });
    }
    if (!tasks.length) {
      tasks.push({
        priority: 'Normal',
        title: 'Checklist administrativo al día — verificar arqueo de caja de Matriz y Sucursal',
        detail: `Fecha Tlaxcala: ${today}`,
        action: 'verify_cash',
        target: 'cash'
      });
    }

    const counts = {
      pendingDeliveries: pendingDel.length,
      unconfirmedDeliveries: unconfirmedDel.length,
      pendingReplenishments: pendingMsf.length,
      unsentReplenishments: unsentMsf.length,
      payablesPending: payables.length,
      payablesPendingTotal: payTotal,
      expiringLayaways: expiringLayaways.length
    };

    let summary = `Resumen Ejecutivo Administración (${today}): ${pendingDel.length} órdenes de entrega pendientes (${unconfirmedDel.length} por confirmar por chofer), ${pendingMsf.length} reposiciones pendientes para Taller MSF Tlaloc (${unsentMsf.length} sin enviar), ${expiringLayaways.length} apartados por vencer y ${payables.length} cuentas por pagar a talleres (${mxn(payTotal)}).`;
    let aiUsed = false;

    const apiKey = process.env.VISION_API_KEY;
    if (cfg.ai_enabled && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: cfg.systemInstruction,
        prompt: `${prompt ? `Consulta de la Lic. Administradora: ${prompt}\n\n` : ''}Datos operativos actuales (${today}):\n- Entregas pendientes: ${pendingDel.length} (${unconfirmedDel.length} sin confirmar por chofer)\n- Reposiciones Taller MSF pendientes: ${pendingMsf.length} (${unsentMsf.length} sin enviar): ${pendingMsf.slice(0, 5).map((r) => `${r.item_description} ×${r.quantity} (${r.sale_unit})`).join('; ') || 'Ninguna'}\n- Apartados por vencer: ${expiringLayaways.length}\n- Cuentas por pagar a talleres: ${payables.length} por ${mxn(payTotal)}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 15) {
        summary = aiRes.text.trim().slice(0, 700);
        aiUsed = true;
      }
    }

    recordRoleAgentRun('agente_admin', cfg.name, summary, req.user, tasks.length, aiUsed, tasks.map((t) => t.title));
    res.json({ ok: true, agent: 'agente_admin', agentName: cfg.name, agentIcon: cfg.icon, summary, tasks, counts, cashRegisterStatus, ai_used: aiUsed });
  });

  // =========================================================================
  // 2. PERFIL VENDEDORA MATRIZ (copilotoMatriz || verModoDueno)
  // =========================================================================
  function evaluateDeliveryCapacity(targetDate) {
    const today = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
    const date = targetDate || today;
    const matCfg = loadRoleAgentConfig('agente_matriz', '');
    const minFreeVolM3 = Number(matCfg.thresholds?.minFreeVolM3) > 0 ? Number(matCfg.thresholds.minFreeVolM3) : 2.0;

    const list = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 AND date = ? ORDER BY rowid ASC").all(date);
    const openTransfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino')").all();

    let usedVolM3 = 0;
    let usedWeightKg = 0;
    for (const ev of list) {
      const sp = estimateCargoSpecs(ev);
      usedVolM3 += sp.volumeM3;
      usedWeightKg += sp.weightKg;
    }
    for (const trf of openTransfers) {
      const qty = Math.max(1, Number(trf.quantity) || 1);
      const sp = estimateCargoSpecs({ title: trf.item_description });
      usedVolM3 += sp.volumeM3 * qty;
      usedWeightKg += sp.weightKg * qty;
    }
    usedVolM3 = Number(usedVolM3.toFixed(2));
    usedWeightKg = Math.round(usedWeightKg);

    const freeVolM3 = Number(Math.max(0, NISSAN_SPECS.capacityM3 - usedVolM3).toFixed(2));
    const freeWeightKg = Math.max(0, NISSAN_SPECS.maxWeightKg - usedWeightKg);
    const confirmedCount = list.filter((e) => e.driver_availability_status === 'Confirmado').length;
    const unavailableCount = list.filter((e) => e.driver_availability_status === 'No_Disponible').length;
    const altCount = list.filter((e) => e.driver_availability_status === 'Propuesta_Alternativa').length;
    const pendingCount = list.filter((e) => !e.driver_availability_status || e.driver_availability_status === 'Pendiente').length;

    let canDeliver = true;
    let badge = 'SÍ DISPONIBLE';
    let reason = `Nissan Pickup con ${freeVolM3} m³ y ${freeWeightKg} kg libres de ${NISSAN_SPECS.capacityM3} m³ / ${NISSAN_SPECS.maxWeightKg} kg (${list.length} entrega(s) agendada(s)).`;

    if (unavailableCount > 0) {
      canDeliver = false;
      badge = 'DAVID NO DISPONIBLE';
      const note = list.find((e) => e.driver_availability_status === 'No_Disponible')?.driver_proposed_note || 'Chofer reportó no disponibilidad.';
      reason = `David Altamirano marcó NO disponible para el ${date}: ${note}`;
    } else if (freeVolM3 < minFreeVolM3 || usedWeightKg > NISSAN_SPECS.maxWeightKg) {
      canDeliver = false;
      badge = 'CAMIONETA LLENA';
      reason = `La Nissan Pickup ocupa ${usedVolM3}/${NISSAN_SPECS.capacityM3} m³ (${usedWeightKg}/${NISSAN_SPECS.maxWeightKg} kg) el ${date}. Propón el siguiente día o confirmar segundo viaje con David.`;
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
      openTransfersCount: openTransfers.length,
      usedVolM3,
      freeVolM3,
      usedWeightKg,
      freeWeightKg,
      capacityM3: NISSAN_SPECS.capacityM3,
      maxWeightKg: NISSAN_SPECS.maxWeightKg,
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
      WHERE status = 'Pendiente' AND email_sent = 0 AND whatsapp_sent = 0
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
      priceToleranceMxn: getActivePriceTolerance(),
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

    const tolerance = getActivePriceTolerance();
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

      if (absDiff <= tolerance) {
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
          message: `✅ Precio oficial verificado (${match.clave}: ${mxn(official)}).`
        };
      }

      const auth = findApprovedAuthorization(match.clave, it.description, entered, tolerance);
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
      toleranceMxn: tolerance,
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

    const nowIso = nowTs();
    const authId = `DISC-${Date.now()}-${Math.floor(Math.random() * 90 + 10)}`;
    const decId = `DEC-DISC-${Date.now()}-${Math.floor(Math.random() * 90 + 10)}`;
    const discountPct = officialPrice > 0 ? Number((((officialPrice - requestedPrice) / officialPrice) * 100).toFixed(1)) : 0;

    db.prepare(`
      INSERT INTO discount_authorizations (
        id, decision_id, sku, item_description, official_price, authorized_price,
        discount_pct, requested_by, approved_by, status, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'Pendiente', ?, ?)
    `).run(authId, decId, sku, itemDesc, officialPrice, requestedPrice, discountPct, req.user.username, reason, nowIso);

    db.prepare(`
      INSERT INTO owner_decisions (
        id, badge, tone, title, detail, action_label, effect_type, payload_json, resolved, status, created_at
      ) VALUES (?, ?, 'warning', ?, ?, '✅ Autorizar precio', 'approve_discount', ?, 0, 'pending', ?)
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
    const tolerance = getActivePriceTolerance();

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
            const pJson = typeof aiClient.tryParseJson === 'function' ? aiClient.tryParseJson(aiRes.text) : JSON.parse(aiRes.text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
            if (pJson && typeof pJson === 'object') {
              parsed = pJson;
              aiUsed = true;
            }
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

    // Deterministic fallback parser for messy Spanish notes (strips phone & date BEFORE extracting price!)
    if (!parsed || typeof parsed !== 'object') {
      const todayStr = getTlaxcalaDateStr ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);

      // 1. Phone extraction & removal
      const phoneM = rawText.match(/(?:tel[eé]fono|tel\.?|cel\.?|whatsapp|wa)?\s*(?:\+?52[\s-]?)?(\d{2,3}[\s-]?\d{3}[\s-]?\d{4}|\d{10})/i);
      const phoneClean = phoneM ? phoneM[1].replace(/\D/g, '') : '';
      let workText = phoneM ? rawText.replace(phoneM[0], ' ') : rawText;

      // 2. Date extraction & removal
      let deliveryDate = '';
      const isoDateM = workText.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      if (isoDateM) {
        deliveryDate = isoDateM[1];
        workText = workText.replace(isoDateM[0], ' ');
      } else if (/\bma[nñ]ana\b/i.test(workText)) {
        const dt = new Date(`${todayStr}T12:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + 1);
        deliveryDate = dt.toISOString().slice(0, 10);
      } else if (/\bhoy\b/i.test(workText)) {
        deliveryDate = todayStr;
      }

      // 3. Explicit deposit/anticipo extraction
      let depositAmt = 0;
      const depM =
        workText.match(/(?:deja|anticipo|abono|enganche|aparta(?:do)?\s+con)\s*\$?\s*([\d,]{3,7})/i) ||
        workText.match(/\$\s*([\d,]{3,7})\s*(?:de\s+)?(?:anticipo|abono|enganche)/i);
      if (depM) {
        depositAmt = Number(String(depM[1]).replace(/,/g, '')) || 0;
        workText = workText.replace(depM[0], ' ');
      }

      // 4. Client extraction (stop before tel/quiere/pide/deja/en/calle)
      const clientM = rawText.match(/(?:^|\b)(?:cliente|sr\.?|sra\.?|srta\.?)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ]+(?:\s+[A-Za-zÁÉÍÓÚÑáéíóúñ]+){0,2})/i);
      let clientName = '';
      if (clientM) {
        const prefix = /^(sr\.?|sra\.?|srta\.?)/i.test(clientM[0].trim()) ? clientM[0].trim().split(/\s+/)[0] + ' ' : '';
        const words = clientM[1].trim().split(/\s+/).filter((w) => !/^(tel|telefono|cel|quiere|pide|busca|deja|para|en|calle|apartado|transferencia|efectivo)$/i.test(norm(w)));
        clientName = (prefix + words.slice(0, 2).join(' ')).trim();
      }

      // 5. Address extraction (preserve "calle ..." / "av ...")
      const addrM =
        rawText.match(/(?:direcci[oó]n|entregar?\s+en)\s*:?\s*([^,\n;]{5,90})/i) ||
        rawText.match(/\b((?:calle|av\.?|avenida|blvd\.?|privada|col\.?|fracc\.?)\s+[^,\n;]{4,85})/i);
      const deliveryAddress = addrM ? addrM[1].trim() : '';

      // 6. Currency-cued total price extraction (only from remaining text without phone/date/deposit)
      const priceM = workText.match(/\$\s*([\d,]{3,7})/) || workText.match(/(?:total|precio|en)\s*\$?\s*([\d,]{4,7})\b/i);
      const explicitPrice = priceM ? Number(String(priceM[1]).replace(/,/g, '')) : 0;

      const isApt = depositAmt > 0 || /apartad|anticipo|abono|deja\s*\$?\d/i.test(rawText);
      const method = /transfer|spei|dep[oó]sito/i.test(rawText) ? 'Transferencia' : /tarjeta|terminal/i.test(rawText) ? 'Tarjeta' : 'Efectivo';

      // 7. Match official item on cleaned text
      const matched = matchOfficialPrice({ description: workText });
      const officialPrice = matched ? Number(matched.precio) : 0;
      const unitPrice = explicitPrice || officialPrice || 0;
      if (isApt && depositAmt <= 0 && unitPrice > 0) {
        depositAmt = Math.round(unitPrice * 0.3);
      }

      parsed = {
        client: clientName,
        phone: phoneClean,
        movement_type: isApt ? 'Apartado' : 'Venta',
        payment_method: method,
        deposit_amount: depositAmt,
        delivery_date: deliveryDate,
        delivery_address: deliveryAddress,
        items: [{
          description: matched ? formatComedorRule(matched.nombre) : rawText.slice(0, 70),
          sku: matched ? matched.clave : '',
          quantity: 1,
          unit_price: unitPrice
        }],
        notes: rawText
      };
    }

    // Cross-verify every parsed item against official ADG price list using unified matcher + tolerance
    const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => {
      const match = matchOfficialPrice(it);
      const officialPrice = match ? Number(match.precio) : null;
      const entered = Number(it.unit_price) || officialPrice || 0;
      const priceAlert = officialPrice && Math.abs(entered - officialPrice) > tolerance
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

    const firstItem = items[0] || {};
    const total = items.reduce((a, b) => a + b.quantity * b.unit_price, 0);
    const depositAmount = Number(parsed.deposit_amount) || 0;
    const balanceDue = Math.max(0, total - depositAmount);
    const deliveryAddr = String(parsed.delivery_address || parsed.address || '').trim();
    const deliveryDate = String(parsed.delivery_date || '').trim();
    const pickupOrigin = typeof resolvePickupLocation === 'function'
      ? resolvePickupLocation(firstItem.sku || firstItem.description || '', 'Matriz')
      : 'Sucursal Matriz';

    const missingFields = [];
    if (!parsed.client) missingFields.push('Nombre del cliente');
    if (!parsed.phone) missingFields.push('Teléfono / WhatsApp del cliente');
    if (!deliveryAddr) missingFields.push('Dirección exacta de entrega (o confirmar recoger en tienda)');
    if (!deliveryDate) missingFields.push('Fecha de entrega deseada');

    const cleanSummary = [
      `📋 NOTA ORDENADA (${parsed.movement_type || 'Venta'} · ${parsed.payment_method || 'Efectivo'})`,
      `👤 Cliente: ${parsed.client || '[FALTA NOMBRE]'} · Tel: ${parsed.phone || '[FALTA TELÉFONO]'}`,
      `🛋️ Artículos: ${items.map((i) => `${i.quantity}× ${i.description}${i.sku ? ` (${i.sku})` : ''} — ${mxn(i.unit_price)}`).join(' | ')}`,
      `💰 Total: ${mxn(total)} MXN${depositAmount > 0 ? ` · Anticipo: ${mxn(depositAmount)} · Saldo: ${mxn(balanceDue)}` : ''}`,
      `📍 Entrega: ${deliveryAddr || '[FALTA DIRECCIÓN]'} · Fecha: ${deliveryDate || '[POR DEFINIR]'} · Origen: ${pickupOrigin}`
    ].join('\n');

    res.json({
      ok: true,
      ai_used: aiUsed,
      structured: {
        client: parsed.client || '',
        phone: parsed.phone || '',
        address: deliveryAddr,
        delivery_address: deliveryAddr,
        item_description: firstItem.description || '',
        matched_sku: firstItem.sku || '',
        official_price: firstItem.official_price || firstItem.unit_price || 0,
        movement_type: parsed.movement_type === 'Apartado' ? 'Apartado' : 'Venta',
        payment_method: ['Efectivo', 'Transferencia', 'Tarjeta'].includes(parsed.payment_method) ? parsed.payment_method : 'Efectivo',
        deposit_amount: depositAmount,
        balance_due: balanceDue,
        delivery_date: deliveryDate,
        pickup_origin: pickupOrigin,
        requires_delivery: !!(deliveryAddr || deliveryDate),
        notes: parsed.notes || '',
        items,
        total
      },
      missing_fields: missingFields,
      clean_summary: cleanSummary
    });
  });

  app.get('/api/matriz/stock-check', requireAuth, requireAnyPermission('copilotoMatriz', 'verModoDueno', 'panelAdministracion'), (req, res) => {
    const q = String(req.query.q || '').trim();
    const inv = db.prepare('SELECT sku, description, category, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, unit_price, location_note FROM inventory').all();
    const cat = db.prepare('SELECT id, sku, title, price, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, pickup_location, folder_status FROM catalog_items').all();
    const vidrios = db.prepare("SELECT id, modelo, para_mesa, medidas, qty_available, stock_atotonilco, stock_sucursal, location_label, section FROM vidrios_inventory WHERE section = 'existencia' AND qty_available > 0").all();
    const msf = db.prepare("SELECT id, sku, item_description, quantity, status, sale_unit FROM workshop_replenishments WHERE status IN ('Pendiente', 'Pedido a MSF', 'En Producción')").all();
    const prices = getPriceList();

    const tokens = norm(q).split(/\s+/).filter((w) => w.length >= 2);
    function rankedFilter(list, getText, limit) {
      if (!tokens.length) return list.slice(0, limit);
      const andHits = [];
      const orHits = [];
      for (const item of list) {
        const hay = norm(getText(item));
        const matched = tokens.filter((t) => hay.includes(t)).length;
        if (matched === tokens.length) andHits.push({ item, score: matched * 10 });
        else if (matched > 0) orHits.push({ item, score: matched * 5 });
      }
      if (andHits.length) return andHits.slice(0, limit).map((x) => x.item);
      orHits.sort((a, b) => b.score - a.score);
      return orHits.slice(0, limit).map((x) => x.item);
    }

    const invHits = rankedFilter(inv, (i) => `${i.sku} ${i.description} ${i.location_note}`, 12);
    const catHits = rankedFilter(cat, (c) => `${c.id} ${c.sku} ${c.title} ${c.pickup_location}`, 10);
    const vidrioHits = rankedFilter(vidrios, (v) => `${v.modelo} ${v.para_mesa} ${v.medidas} ${v.location_label}`, 8);
    const msfHits = rankedFilter(msf, (m) => `${m.sku} ${m.item_description}`, 8);
    const priceHits = rankedFilter(
      prices.filter((p) => Number(p.precio) >= 500 && Number(p.precio) <= 50000),
      (p) => `${p.clave} ${p.nombre} ${p.linea} ${p.tipo || ''} ${p.medidas}`,
      10
    ).map((p) => ({ clave: p.clave, nombre: formatComedorRule(p.nombre), linea: p.linea, medidas: p.medidas, precio: Number(p.precio) }));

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
    const priceNumPattern = new RegExp(String(precio).replace(/(\d)(?=(\d{3})+$)/g, '$1[,.]?'));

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
        const candWa = String(aiRes.json.whatsapp);
        const candFb = String(aiRes.json.facebook || facebookCopy);
        // Verify Gemini preserved the exact official price before adopting!
        if (priceNumPattern.test(candWa)) {
          whatsappCopy = candWa;
          facebookCopy = priceNumPattern.test(candFb) ? candFb : facebookCopy;
          aiUsed = true;
        }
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
    const unsent = db.prepare("SELECT * FROM workshop_replenishments WHERE status = 'Pendiente' AND email_sent = 0 AND whatsapp_sent = 0 ORDER BY created_at DESC LIMIT 10").all();
    const matched = prompt ? matchOfficialPrice({ description: prompt }) : null;

    let reply = [
      `📅 Entrega mañana (${tomorrow}): ${tomCap.badge} — ${tomCap.reason}`,
      unsent.length
        ? `📧 Recordatorio anti-olvidos: tienes ${unsent.length} pedido(s) de reposición SIN enviar (${unsent.slice(0, 3).map((u) => u.item_description).join(', ')}).`
        : '✅ Todos tus pedidos de reposición de mercancía están al día.',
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

    recordRoleAgentRun('agente_matriz', cfg.name, reply, req.user, unsent.length, aiUsed, [reply]);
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

    // Strict driver ownership check (unless owner/administradora)
    const canOverrideAny = !!(req.user?.permisos?.verModoDueno || req.user?.permisos?.panelAdministracion);
    if (!canOverrideAny && ev.assigned_driver && ev.assigned_driver !== req.user.username) {
      return res.status(403).json({
        ok: false,
        error: `Solo puedes actualizar disponibilidad de tus entregas asignadas (esta entrega pertenece a ${ev.assigned_driver}).`
      });
    }

    const valid = ['Confirmado', 'Propuesta_Alternativa', 'No_Disponible', 'Pendiente'];
    const status = valid.includes(req.body?.status) ? req.body.status : null;
    if (!status) {
      return res.status(400).json({ ok: false, error: 'Estado inválido. Usa Confirmado, Propuesta_Alternativa o No_Disponible.' });
    }

    const proposedDate = String(req.body?.proposed_date || '').trim();
    const proposedTime = String(req.body?.proposed_time || '').trim();
    const note = String(req.body?.note || '').trim();
    const nowIso = nowTs();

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
    const cfg = loadRoleAgentConfig('agente_chofer', '');

    let allPending = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC, rowid ASC").all();
    const effectiveDriver = driverParam || (req.user.role === 'CONDUCTOR' ? req.user.username : '');
    if (effectiveDriver && effectiveDriver !== 'todos') {
      allPending = allPending.filter((d) => !d.assigned_driver || d.assigned_driver === effectiveDriver);
    }

    const selectedDeliveries = dateParam && dateParam !== 'all'
      ? allPending.filter((d) => d.date === dateParam)
      : allPending;
    const transfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino') ORDER BY created_at DESC").all();
    const vidrios = db.prepare('SELECT * FROM vidrios_inventory').all();
    const inventory = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc FROM inventory').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 20').all();

    const opt = buildLoadOptimization({
      deliveries: selectedDeliveries,
      transfers,
      vidrios,
      inventory,
      fuelLogs,
      thresholds: cfg.thresholds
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
      'Eres el Copiloto Logístico de David Altamirano (conductor Nissan Pickup Caja Seca 14.5 m³, 1250 kg, base San Antonio Atotonilco, Tlaxcala). Da instrucciones claras y prácticas en español sobre qué cargar hasta atrás vs hasta enfrente, vidrios disponibles en Atotonilco para no ir de balde a Apizaco, y optimización de ruta/gasolina.'
    );
    if (!cfg.enabled) {
      return res.json({ ok: true, agent: 'agente_chofer', agentName: cfg.name, paused: true, summary: '⏸️ Este copiloto fue pausado temporalmente por Dirección en Modo Dueño.', ai_used: false });
    }
    const dateParam = String(req.body?.date || '').trim();
    const driverParam = String(req.body?.driver || '').trim();
    const prompt = String(req.body?.prompt || '').trim();

    let allPending = db.prepare("SELECT * FROM calendar_events WHERE type = 'Entrega' AND delivered = 0 ORDER BY date ASC, rowid ASC").all();
    const effectiveDriver = driverParam || (req.user.role === 'CONDUCTOR' ? req.user.username : '');
    if (effectiveDriver && effectiveDriver !== 'todos') {
      allPending = allPending.filter((d) => !d.assigned_driver || d.assigned_driver === effectiveDriver);
    }
    const selected = dateParam && dateParam !== 'all' ? allPending.filter((d) => d.date === dateParam) : allPending;
    const transfers = db.prepare("SELECT * FROM transfers WHERE status IN ('Solicitado', 'En Camino')").all();
    const vidrios = db.prepare('SELECT * FROM vidrios_inventory').all();
    const inventory = db.prepare('SELECT sku, description, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc FROM inventory').all();
    const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 20').all();

    const opt = buildLoadOptimization({ deliveries: selected, transfers, vidrios, inventory, fuelLogs, thresholds: cfg.thresholds });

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

    recordRoleAgentRun('agente_chofer', cfg.name, summary, req.user, opt.loadPlan.warnings.length + opt.nearbyStockAlerts.length, aiUsed, [summary]);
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
