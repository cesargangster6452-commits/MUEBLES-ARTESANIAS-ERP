const fs = require('fs');
const path = require('path');

module.exports = function registerCheckoutRoutes(app, deps) {
  const {
    db,
    runTransaction,
    BRANCH_LOCATIONS,
    resolvePickupLocation,
    defaultChecklistForTitle,
    syncEventToGoogleCalendar,
    sendNotificationEmail,
    dispatchWebPushForEvent,
    recordActivityAndNotify,
    REPORT_COPY_EMAIL,
    autoQueueWorkshopReplenishments,
    getTlaxcalaDateStr,
    getTlaxcalaTimestampStr,
    escapeHtml
  } = deps;

  const esc = typeof escapeHtml === 'function'
    ? escapeHtml
    : (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const nowTs = () => (typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString().slice(0, 19));

  function getPublicAdvisorSettings() {
    let layawayPct = 30;
    let whatsappPhone = '';
    try {
      const row = db.prepare("SELECT thresholds_json FROM agent_configs WHERE agent_id = 'public_advisor'").get();
      if (row && row.thresholds_json) {
        const t = JSON.parse(row.thresholds_json);
        if (Number(t.layawayPct) >= 5 && Number(t.layawayPct) <= 90) layawayPct = Number(t.layawayPct);
        if (t.whatsappPhone) whatsappPhone = String(t.whatsappPhone).replace(/\D/g, '');
      }
    } catch (_) {}
    return { layawayPct, whatsappPhone };
  }

  function inferStoreUnit(item, requestedUnit) {
    if (requestedUnit === 'Matriz' || requestedUnit === 'Sucursal') return requestedUnit;
    const stockM = Number(item?.stock_matriz || 0);
    const stockS = Number(item?.stock_sucursal || 0);
    if (stockS > 0 && stockM <= 0) return 'Sucursal';
    if (stockM > 0 && stockS <= 0) return 'Matriz';
    const text = `${item?.title || ''} ${item?.description || ''} ${item?.category || ''}`.toLowerCase();
    if (text.includes('sucursal') && !text.includes('matriz')) return 'Sucursal';
    return 'Matriz';
  }

  function resolveOptionalUser(req) {
    try {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) return null;
      const row = db.prepare(`
        SELECT u.username, u.display_name, u.role, u.unit
        FROM sessions s
        JOIN users u ON u.username = s.username
        WHERE s.token = ? AND u.active = 1
      `).get(token);
      return row || null;
    } catch (_) {
      return null;
    }
  }

  // 1. Catálogo Público (STRICTLY Disponible + ZERO layaway_* / created_by PII!)
  app.get('/api/public/catalog', (req, res) => {
    try {
      let items = db.prepare(`
        SELECT
          id, sku, title, category, description, price,
          stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc,
          pickup_location, image_url, folder_status, updated_at
        FROM catalog_items
        WHERE folder_status = 'Disponible'
        ORDER BY updated_at DESC, id ASC
      `).all();

      if (!items.length) {
        const fallbackPath = path.join(__dirname, 'data', 'real_catalog.json');
        if (fs.existsSync(fallbackPath)) {
          const raw = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
          items = raw
            .filter((c) => !c.folder_status || c.folder_status === 'Disponible')
            .map((c) => ({
              id: c.id,
              sku: c.sku || '',
              title: c.title || '',
              category: c.category || 'Muebles',
              description: c.description || '',
              price: Number(c.price || 0),
              stock_matriz: Number(c.stock_matriz || 0),
              stock_sucursal: Number(c.stock_sucursal || 0),
              stock_bodega: Number(c.stock_bodega || 0),
              stock_tlaloc: Number(c.stock_tlaloc || 0),
              pickup_location: c.pickup_location || '',
              image_url: c.image_url || '',
              folder_status: 'Disponible',
              updated_at: c.updated_at || ''
            }));
        }
      }

      const { layawayPct, whatsappPhone } = getPublicAdvisorSettings();
      const waMatriz = (process.env.STORE_WHATSAPP_MATRIZ || '').replace(/\D/g, '') || whatsappPhone;
      const waSucursal = (process.env.STORE_WHATSAPP_SUCURSAL || '').replace(/\D/g, '') || whatsappPhone;

      res.json({
        ok: true,
        items,
        layawayPct,
        branches: BRANCH_LOCATIONS,
        whatsapp: {
          Matriz: waMatriz,
          Sucursal: waSucursal,
          oficial: whatsappPhone || waMatriz || waSucursal
        }
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 2. Compra / Apartado Directo desde Catálogo (con candados $0, Disponible, stock y anticipo mínimo)
  app.post('/api/catalog/checkout', async (req, res) => {
    try {
      const body = req.body || {};
      const itemId = String(body.itemId || body.item_id || '').trim();
      if (!itemId) return res.status(400).json({ ok: false, error: 'Falta el identificador del artículo.' });

      const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(itemId);
      if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado en el catálogo.' });

      // Guard 1: Only Disponible items can be checked out (409 on Apartado/Vendido)
      if (item.folder_status !== 'Disponible') {
        return res.status(409).json({
          ok: false,
          error: `Este artículo ya se encuentra en estado "${item.folder_status}" y no está disponible para compra o apartado directo.`
        });
      }

      // Guard 2: Reject $0 / unpriced items (400)
      const unitPrice = Number(item.price || 0);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return res.status(400).json({
          ok: false,
          error: 'Este artículo aún requiere cotización de Precio de Tienda por WhatsApp antes de completar compra o apartado.'
        });
      }

      const rawType = body.order_type || body.movement_type;
      const orderType = rawType === 'Apartado' ? 'Apartado' : 'Venta';
      const isApartado = orderType === 'Apartado';
      const deliveryMode = body.delivery_mode === 'Recoger en tienda' ? 'Recoger en tienda' : 'Entrega a domicilio';
      const isDelivery = deliveryMode === 'Entrega a domicilio';

      const clientName = String(body.client_name || '').trim();
      const clientPhone = String(body.client_phone || '').trim();
      const deliveryAddress = String(body.delivery_address || '').trim();
      const paymentMethod = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(body.payment_method)
        ? body.payment_method
        : 'Transferencia';
      const rawQty = Number(body.quantity ?? 1);
      if (!Number.isFinite(rawQty) || rawQty < 1 || !Number.isInteger(rawQty)) {
        return res.status(400).json({ ok: false, error: 'La cantidad debe ser un número entero mayor o igual a 1.' });
      }
      const quantity = rawQty;
      const notes = String(body.notes || '').trim();

      if (!clientName) {
        return res.status(400).json({ ok: false, error: 'Por favor ingresa tu nombre completo.' });
      }
      if (!clientPhone) {
        return res.status(400).json({ ok: false, error: 'Por favor ingresa tu número de teléfono.' });
      }
      if (isDelivery && !deliveryAddress) {
        return res.status(400).json({ ok: false, error: 'Por favor ingresa la dirección completa de entrega.' });
      }

      // Guard 3: Stock availability check across all 4 locations
      const totalStock =
        Math.max(0, Number(item.stock_matriz || 0)) +
        Math.max(0, Number(item.stock_sucursal || 0)) +
        Math.max(0, Number(item.stock_bodega || 0)) +
        Math.max(0, Number(item.stock_tlaloc || 0));
      if (quantity > Math.max(1, totalStock)) {
        return res.status(400).json({
          ok: false,
          error: `Stock insuficiente: solicitaste ${quantity} pieza(s) y actualmente hay ${totalStock} disponible(s).`
        });
      }

      const { layawayPct, whatsappPhone } = getPublicAdvisorSettings();
      const totalAmount = unitPrice * quantity;
      const minDeposit = Math.round(totalAmount * (layawayPct / 100));

      let depositAmount = totalAmount;
      if (isApartado) {
        if (body.deposit_amount !== undefined && body.deposit_amount !== null && body.deposit_amount !== '') {
          const parsedDep = Number(body.deposit_amount);
          if (!Number.isFinite(parsedDep) || parsedDep <= 0) {
            return res.status(400).json({ ok: false, error: 'El anticipo de apartado debe ser un monto positivo.' });
          }
          if (parsedDep < minDeposit) {
            return res.status(400).json({
              ok: false,
              error: `El anticipo mínimo de apartado es ${layawayPct}% ($${minDeposit.toLocaleString('es-MX')} MXN).`
            });
          }
          depositAmount = Math.min(totalAmount, parsedDep);
        } else {
          depositAmount = minDeposit;
        }
      }
      const balanceDue = Math.max(0, totalAmount - depositAmount);

      const storeUnit = inferStoreUnit(item, body.store_unit);
      const storeInfo = BRANCH_LOCATIONS[storeUnit] || BRANCH_LOCATIONS.Matriz;
      const dispatchOrigin = storeInfo.name;
      const pickupLocation = item.pickup_location ||
        (typeof resolvePickupLocation === 'function' ? resolvePickupLocation(item.sku || item.title, storeUnit) : (storeUnit === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz'));
      const finalAddress = isDelivery ? deliveryAddress : storeInfo.address;

      const fmtDate = typeof getTlaxcalaDateStr === 'function' ? getTlaxcalaDateStr : (d) => d.toISOString().slice(0, 10);
      const todayIso = fmtDate(new Date());
      const tomorrowIso = fmtDate(new Date(Date.now() + 86400000));
      const dueDateIso = fmtDate(new Date(Date.now() + 30 * 86400000));
      const scheduledDate = String(body.delivery_date || (isDelivery ? tomorrowIso : todayIso)).slice(0, 10);
      const txTimestamp = nowTs();

      const seq = String((registerCheckoutRoutes._seq = ((registerCheckoutRoutes._seq || 0) + 1) % 100)).padStart(2, '0');
      const suffix = `${Date.now().toString().slice(-6)}${seq}`;
      const orderId = `${isApartado ? 'APT' : 'ORD'}-${suffix}`;
      const noteNumber = `APP-${suffix.slice(-4)}`;
      const actor = resolveOptionalUser(req);
      const createdBy = actor ? actor.username : 'cliente_app';

      const isMueble = !/artesan|jarr|vel|maripos|elefant|cuadro|accesor|decor/i.test(item.category || '');
      const subM = isMueble ? totalAmount : 0;
      const subA = isMueble ? 0 : totalAmount;
      const stockCol = storeUnit === 'Matriz' ? 'stock_matriz' : 'stock_sucursal';
      const eventsToSync = [];

      runTransaction(() => {
        db.prepare(`
          INSERT INTO transactions (
            id, timestamp, receipt_image_url, location_unit, client, movement_type,
            payment_method, subtotal_muebles, subtotal_artesanias, total_venta,
            deposit_amount, note_number, layaway_date, layaway_due_date, decoracion_detalle,
            catalog_item_id, catalog_image_url, requires_delivery, delivery_date, delivery_address,
            origin_location, special_dispatch, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          orderId,
          txTimestamp,
          item.image_url || '',
          storeUnit,
          clientName,
          orderType,
          paymentMethod,
          subM,
          subA,
          totalAmount,
          depositAmount,
          noteNumber,
          isApartado ? todayIso : null,
          isApartado ? dueDateIso : null,
          notes || item.description || '',
          item.id,
          item.image_url || '',
          isDelivery ? 1 : 0,
          scheduledDate,
          finalAddress,
          dispatchOrigin,
          0,
          createdBy
        );

        db.prepare(`
          INSERT INTO transaction_items (transaction_id, category, description, quantity, unit_price)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          orderId,
          isMueble ? 'Muebles' : 'Artesanías',
          `${item.title} (${deliveryMode})${notes ? ' · ' + notes : ''}`,
          quantity,
          unitPrice
        );

        if (isApartado) {
          db.prepare(`
            UPDATE catalog_items SET
              folder_status = 'Apartado',
              layaway_note_no = ?, layaway_client = ?, layaway_phone = ?, layaway_deposit = ?,
              layaway_date = ?, layaway_due_date = ?, layaway_decoracion = ?, updated_at = ?
            WHERE id = ?
          `).run(
            noteNumber, clientName, clientPhone, depositAmount,
            todayIso, dueDateIso, notes || item.description || '',
            txTimestamp, item.id
          );
          if (depositAmount > 0) {
            db.prepare(`
              INSERT INTO layaway_payments (catalog_item_id, amount, payment_method, receipt_url, note, created_by, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
              item.id,
              depositAmount,
              paymentMethod,
              item.image_url || '',
              `Anticipo inicial checkout (${noteNumber})`,
              actor ? actor.display_name : clientName,
              txTimestamp
            );
          }
        } else {
          let rem = quantity;
          let newStockM = Number(item.stock_matriz || 0);
          let newStockS = Number(item.stock_sucursal || 0);
          let newStockB = Number(item.stock_bodega || 0);
          let newStockT = Number(item.stock_tlaloc || 0);

          const orderCols = storeUnit === 'Sucursal'
            ? ['S', 'M', 'B', 'T']
            : ['M', 'S', 'B', 'T'];
          for (const col of orderCols) {
            if (rem <= 0) break;
            if (col === 'M' && newStockM > 0) { const take = Math.min(rem, newStockM); newStockM -= take; rem -= take; }
            if (col === 'S' && newStockS > 0) { const take = Math.min(rem, newStockS); newStockS -= take; rem -= take; }
            if (col === 'B' && newStockB > 0) { const take = Math.min(rem, newStockB); newStockB -= take; rem -= take; }
            if (col === 'T' && newStockT > 0) { const take = Math.min(rem, newStockT); newStockT -= take; rem -= take; }
          }
          const newStatus = (newStockM + newStockS + newStockB + newStockT) <= 0 ? 'Vendido' : 'Disponible';
          db.prepare(`
            UPDATE catalog_items
            SET stock_matriz = ?, stock_sucursal = ?, stock_bodega = ?, stock_tlaloc = ?, folder_status = ?, updated_at = ?
            WHERE id = ?
          `).run(newStockM, newStockS, newStockB, newStockT, newStatus, txTimestamp, item.id);
          if (item.sku) {
            db.prepare(`UPDATE inventory SET ${stockCol} = MAX(0, ${stockCol} - ?) WHERE sku = ?`).run(quantity, item.sku);
          }
        }

        const evId = `EV-${suffix}`;
        const evType = isDelivery ? 'Entrega' : 'Salida';
        const evTitle = `${isApartado ? '📌 APARTADO' : '🛒 VENDIDO'} (${noteNumber} · ${deliveryMode}): ${item.title} ×${quantity}`;
        const mainEv = {
          id: evId,
          unit: storeUnit,
          type: evType,
          date: scheduledDate,
          title: evTitle,
          client: clientName,
          address: finalAddress,
          amount: totalAmount,
          deposit_amount: depositAmount,
          note_number: noteNumber,
          decoracion_detalle: `${deliveryMode} · Tel: ${clientPhone}${notes ? ' · ' + notes : ''}`,
          receipt_image_url: item.image_url || '',
          catalog_image_url: item.image_url || '',
          transaction_id: orderId,
          dispatch_origin: dispatchOrigin,
          pickup_location: pickupLocation
        };

        db.prepare(`
          INSERT INTO calendar_events (
            id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
            decoracion_detalle, receipt_image_url, catalog_image_url, transaction_id, dispatch_origin,
            pickup_location, client_phone, checklist_json, balance_to_collect
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          mainEv.id, mainEv.unit, mainEv.type, mainEv.date, mainEv.title, mainEv.client, mainEv.address,
          mainEv.amount, mainEv.deposit_amount, mainEv.note_number, mainEv.decoracion_detalle,
          mainEv.receipt_image_url, mainEv.catalog_image_url, mainEv.transaction_id, mainEv.dispatch_origin,
          mainEv.pickup_location, clientPhone, defaultChecklistForTitle(item.title, notes), balanceDue
        );
        eventsToSync.push(mainEv);

        if (isApartado) {
          const expEv = {
            id: `EV-APT-${suffix}`,
            unit: storeUnit,
            type: 'Apartado',
            date: dueDateIso,
            title: `⏰ Vencimiento Apartado ${noteNumber} · ${item.title}`,
            client: clientName,
            address: finalAddress,
            amount: totalAmount,
            deposit_amount: depositAmount,
            note_number: noteNumber,
            decoracion_detalle: `Tel: ${clientPhone}${notes ? ' · ' + notes : ''}`,
            receipt_image_url: item.image_url || '',
            catalog_image_url: item.image_url || '',
            transaction_id: orderId,
            dispatch_origin: dispatchOrigin
          };
          db.prepare(`
            INSERT INTO calendar_events (
              id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
              decoracion_detalle, receipt_image_url, catalog_image_url, transaction_id, dispatch_origin,
              pickup_location, client_phone, balance_to_collect
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            expEv.id, expEv.unit, expEv.type, expEv.date, expEv.title, expEv.client, expEv.address,
            expEv.amount, expEv.deposit_amount, expEv.note_number, expEv.decoracion_detalle,
            expEv.receipt_image_url, expEv.catalog_image_url, expEv.transaction_id, expEv.dispatch_origin,
            pickupLocation, clientPhone, 0
          );
          eventsToSync.push(expEv);
        }

        if (typeof autoQueueWorkshopReplenishments === 'function') {
          autoQueueWorkshopReplenishments({
            transactionId: orderId,
            noteNumber,
            saleUnit: storeUnit,
            items: [{
              sku: item.sku || '',
              category: isMueble ? 'Muebles' : 'Artesanías',
              description: item.title,
              quantity
            }],
            client: clientName,
            createdBy,
            createdByRole: actor ? actor.role : 'CLIENTE'
          });
        }

        db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
          txTimestamp,
          storeUnit,
          isApartado ? 'catalogo.app.apartado' : 'catalogo.app.vendido',
          `${orderId} | ${item.title} ×${quantity} | ${deliveryMode} | Cliente: ${clientName} (${clientPhone}) | ${finalAddress}`
        );
      });

      const statusTag = isApartado ? 'APARTADO' : 'VENDIDO';
      const detailSummary = [
        `🚨 ${statusTag} DESDE CATÁLOGO APP (${orderId} / ${noteNumber})`,
        `Artículo: ${item.title} (×${quantity})`,
        `Tienda Origen: ${dispatchOrigin} (${storeUnit})`,
        `Modalidad: ${deliveryMode}`,
        `Cliente: ${clientName}`,
        `Teléfono: ${clientPhone}`,
        isDelivery ? `Dirección de entrega: ${finalAddress}` : `Recoge en: ${storeInfo.address}`,
        `Fecha agendada: ${scheduledDate}`,
        `Total: $${totalAmount.toLocaleString('es-MX')} · Pago: ${paymentMethod}${isApartado ? ` · Anticipo: $${depositAmount.toLocaleString('es-MX')} · Saldo: $${balanceDue.toLocaleString('es-MX')}` : ''}`,
        notes ? `Notas: ${notes}` : ''
      ].filter(Boolean).join(' | ');

      const emailHtml = `
        <div style="font-family:Inter,Arial,sans-serif;max-width:640px;margin:0 auto;border:1px solid #cbd5e1;border-radius:14px;overflow:hidden;">
          <div style="background:linear-gradient(135deg,#0f172a,#1e1b4b);color:#fff;padding:20px 24px;">
            <p style="margin:0;font-size:12px;letter-spacing:1.5px;color:#38bdf8;text-transform:uppercase;">A.D.G. Muebles &amp; Artesanías · Alerta de Tienda</p>
            <h2 style="margin:6px 0 0;font-size:20px;">🚨 ${esc(statusTag)} — ${esc(item.title)}</h2>
          </div>
          <div style="padding:20px 24px;color:#0f172a;font-size:14px;line-height:1.6;">
            <p><strong>Folio:</strong> ${esc(orderId)} (${esc(noteNumber)})</p>
            <p><strong>Tienda de Origen:</strong> ${esc(dispatchOrigin)} (${esc(storeUnit)})</p>
            <p><strong>Modalidad:</strong> ${esc(deliveryMode)}</p>
            <p><strong>Fecha Agendada en Google Calendar:</strong> ${esc(scheduledDate)}</p>
            <hr style="border:none;border-top:1px solid #e2e8f0;margin:14px 0;" />
            <p><strong>Cliente:</strong> ${esc(clientName)}</p>
            <p><strong>Teléfono:</strong> ${esc(clientPhone)}</p>
            <p><strong>${isDelivery ? 'Dirección de Entrega' : 'Dirección de Tienda para Recoger'}:</strong> ${esc(finalAddress)}</p>
            <p><strong>Total:</strong> $${totalAmount.toLocaleString('es-MX')} MXN (${esc(paymentMethod)})</p>
            ${isApartado ? `<p><strong>Anticipo:</strong> $${depositAmount.toLocaleString('es-MX')} MXN · <strong>Saldo:</strong> $${balanceDue.toLocaleString('es-MX')} MXN (Vence: ${esc(dueDateIso)})</p>` : ''}
            ${notes ? `<p><strong>Notas del Cliente:</strong> ${esc(notes)}</p>` : ''}
          </div>
        </div>
      `;

      const actorObj = actor || { username: 'cliente_app', display_name: `Cliente: ${clientName}`, role: 'CLIENTE', unit: storeUnit };
      recordActivityAndNotify(actorObj, {
        unit: storeUnit,
        action: isDelivery ? 'entrega.catalogo_vendido' : 'catalogo.venta.app',
        entityType: 'catalog_item',
        entityId: item.id,
        detail: detailSummary,
        emailSubject: `[A.D.G. ${storeUnit}] 🚨 ${statusTag} — ${item.title} (${clientName})`,
        emailHtml,
        sendEmail: false
      });

      const storeEmailMap = {
        Matriz: process.env.STORE_EMAIL_MATRIZ || REPORT_COPY_EMAIL,
        Sucursal: process.env.STORE_EMAIL_SUCURSAL || REPORT_COPY_EMAIL
      };
      const recipients = [...new Set([storeEmailMap[storeUnit], REPORT_COPY_EMAIL].filter(Boolean))];

      const [gcalSettled, pushSettled, emailSettled] = await Promise.allSettled([
        Promise.all(eventsToSync.map(async (ev) => ({ id: ev.id, ...(await syncEventToGoogleCalendar(ev)) }))),
        dispatchWebPushForEvent({
          unit: storeUnit,
          action: isDelivery ? 'entrega.catalogo_vendido' : 'catalogo.venta.app',
          title: `🚨 ${statusTag} · ${dispatchOrigin}`,
          body: `${item.title} (${deliveryMode}) — Cliente: ${clientName} · Tel: ${clientPhone} · $${totalAmount.toLocaleString('es-MX')}`,
          actorUsername: null
        }),
        sendNotificationEmail({
          to: recipients,
          subject: `[A.D.G. ${storeUnit}] 🚨 ${statusTag} — ${item.title} (${clientName})`,
          text: detailSummary,
          html: emailHtml
        })
      ]);

      const gcalResults = gcalSettled.status === 'fulfilled' ? gcalSettled.value : [];
      const pushSent = pushSettled.status === 'fulfilled' ? pushSettled.value : 0;
      const emailStatus = emailSettled.status === 'fulfilled' ? emailSettled.value : 'timeout_o_error';

      const originUrl = `${req.protocol}://${req.get('host')}`;
      const imageFullUrl = item.image_url && item.image_url.startsWith('http')
        ? item.image_url
        : `${originUrl}${item.image_url || ''}`;
      const whatsappLines = [
        `🛋️ *Nuevo Pedido (${statusTag}) — A.D.G. Muebles & Artesanías*`,
        `📋 *Folio:* ${orderId} (${noteNumber})`,
        `🪑 *Artículo:* ${item.title} (×${quantity})`,
        `💰 *Total:* $${totalAmount.toLocaleString('es-MX')} MXN (${paymentMethod})`,
        `🏬 *Tienda:* ${dispatchOrigin}`,
        `🚚 *Modalidad:* ${deliveryMode}`,
        `📅 *Fecha:* ${scheduledDate}`,
        `👤 *Cliente:* ${clientName}`,
        `📞 *Teléfono:* ${clientPhone}`,
        isDelivery ? `📍 *Dirección de entrega:* ${finalAddress}` : `📍 *Recoger en:* ${storeInfo.address}`,
        notes ? `📝 *Notas:* ${notes}` : '',
        imageFullUrl ? `🖼️ *Foto:* ${imageFullUrl}` : ''
      ].filter(Boolean).join('\n');

      const storeWaPhone = (storeUnit === 'Sucursal'
        ? process.env.STORE_WHATSAPP_SUCURSAL
        : process.env.STORE_WHATSAPP_MATRIZ) || whatsappPhone || '';
      const cleanWaPhone = storeWaPhone.replace(/\D/g, '');
      const whatsappUrl = `https://wa.me/${cleanWaPhone}?text=${encodeURIComponent(whatsappLines)}`;

      res.json({
        ok: true,
        orderId,
        noteNumber,
        orderType,
        storeUnit,
        storeName: dispatchOrigin,
        storeAddress: storeInfo.address,
        deliveryMode,
        scheduledDate,
        totalAmount,
        depositAmount,
        balanceDue,
        layawayPct,
        pushSent,
        emailStatus,
        gcalResults,
        whatsappText: whatsappLines,
        whatsappUrl
      });
    } catch (err) {
      console.error('[Checkout API] Error:', err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });
};
