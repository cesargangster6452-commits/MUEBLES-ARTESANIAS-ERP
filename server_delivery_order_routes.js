/**
 * A.D.G. Muebles & Artesanías — Pipeline Automático de Orden de Entrega A4
 * 1. Gemini Vision + Structured JSON Output (OCR + Detección MATRIZ/SUCURSAL + Auditoría Matemática)
 * 2. Google Geocoding API (Coordenadas + Google Maps & Apple Maps links)
 * 3. Google Calendar API (Evento Todo el Día en ENTREGAS MATRIZ / ENTREGAS SUCURSAL)
 * 4. Persistencia SQLite (`delivery_orders`) + Firmas táctiles + Adaptador desde `calendar_events`
 */

const express = require('express');
const multer = require('multer');
const { google } = require('googleapis');

const STORES_CONFIG = {
  MATRIZ: {
    id: 'MATRIZ',
    unitName: 'Matriz',
    matchKeys: ['juarez', 'juárez', '302', '241 417 93 50', '2414179350', '241 124 98 36', '2411249836', 'adgmuebles.apizaco'],
    headerTitle: 'ORDEN DE ENTREGA - A.D.G. MUEBLES MATRIZ',
    address: '',
    contact: '',
    getCalendarId: () => process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG || process.env.GOOGLE_CALENDAR_ID_MATRIZ || process.env.GOOGLE_CALENDAR_ID || '9bd488c956952968aa180c1895cb7f52a3eae2d2d1820986df4e5c40e19a123b@group.calendar.google.com'
  },
  SUCURSAL: {
    id: 'SUCURSAL',
    unitName: 'Sucursal',
    matchKeys: ['xicohtencatl', 'xicohténcatl', '710', '701', '241 417 91 75', '2414179175', '241 132 62 13', '2411326213', 'adgsucursal.apizaco'],
    headerTitle: 'ORDEN DE ENTREGA - A.D.G. MUEBLES SUCURSAL',
    address: 'Calle Xicohténcatl No. 701, Col. Centro, Apizaco, Tlaxcala',
    contact: 'Tel. 241 417 91 75 | Cel. 241 132 62 13 | adgsucursal.apizaco@gmail.com',
    getCalendarId: () => process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG || process.env.GOOGLE_CALENDAR_ID_SUCURSAL || process.env.GOOGLE_CALENDAR_ID || '86059b120c4bbee0311d311978d97e1223006752611b4b23d696f09e234c618d@group.calendar.google.com'
  }
};

const ORDER_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    folio: { type: 'STRING', description: 'Número de folio de la nota (ej. 0457)' },
    store_id: { type: 'STRING', enum: ['MATRIZ', 'SUCURSAL'] },
    order_date: { type: 'STRING', description: 'YYYY-MM-DD' },
    delivery_date: { type: 'STRING', description: 'YYYY-MM-DD' },
    seller: { type: 'STRING' },
    customer: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING' },
        phones: { type: 'ARRAY', items: { type: 'STRING' } },
        raw_address: { type: 'STRING' }
      },
      required: ['name', 'phones', 'raw_address']
    },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          qty: { type: 'NUMBER' },
          ubi: { type: 'STRING' },
          name: { type: 'STRING' },
          L: { type: 'STRING' },
          A: { type: 'STRING' },
          F: { type: 'STRING' },
          obs: { type: 'STRING' },
          freight: { type: 'NUMBER' },
          floor: { type: 'STRING' },
          unit_price: { type: 'NUMBER' },
          final_amount: { type: 'NUMBER' }
        },
        required: ['qty', 'name', 'final_amount']
      }
    },
    financials: {
      type: 'OBJECT',
      properties: {
        subtotal_items: { type: 'NUMBER' },
        discount_note: { type: 'STRING' },
        freight_total: { type: 'NUMBER' },
        grand_total: { type: 'NUMBER' },
        deposit_paid: { type: 'NUMBER' },
        balance_due: { type: 'NUMBER' }
      },
      required: ['subtotal_items', 'freight_total', 'grand_total', 'deposit_paid', 'balance_due']
    },
    notes: { type: 'STRING' }
  },
  required: ['folio', 'store_id', 'delivery_date', 'customer', 'items', 'financials']
};

const INTERNAL_SUPPLIER_PATTERNS = [
  /\b(?:taller\s+)?muebles\s+san\s+francisco\b/gi,
  /\btaller\s+msf(?:\s+tlaloc)?\b/gi,
  /\bmsf\s+tlaloc\b/gi,
  /\bnavisa\b/gi,
  /\bproveedor(?:es)?\s*:\s*[^.,;\n]+/gi
];

function sanitizeExternalText(value, fallback = '') {
  let out = String(value == null ? '' : value).trim();
  if (!out) return fallback;
  for (const rx of INTERNAL_SUPPLIER_PATTERNS) {
    out = out.replace(rx, 'Taller ADG');
  }
  return out.replace(/\s{2,}/g, ' ').trim() || fallback;
}

function normalizeIsoDate(raw, fallbackDate) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const mon = dmy[2].padStart(2, '0');
    const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${yr}-${mon}-${day}`;
  }
  return fallbackDate;
}

function detectStoreId(orderData = {}, hintText = '') {
  const explicit = String(orderData.store_id || '').trim().toUpperCase();
  const hay = `${hintText || ''} ${orderData.notes || ''} ${orderData.seller || ''}`.toLowerCase();

  let matrizHits = 0;
  let sucursalHits = 0;
  for (const k of STORES_CONFIG.MATRIZ.matchKeys) {
    if (hay.includes(k.toLowerCase())) matrizHits++;
  }
  for (const k of STORES_CONFIG.SUCURSAL.matchKeys) {
    if (hay.includes(k.toLowerCase())) sucursalHits++;
  }

  if (sucursalHits > matrizHits) return 'SUCURSAL';
  if (matrizHits > sucursalHits) return 'MATRIZ';
  if (explicit === 'SUCURSAL' || explicit === 'SUCURSAL CENTRO') return 'SUCURSAL';
  if (explicit === 'MATRIZ' || explicit === 'SUCURSAL MATRIZ') return 'MATRIZ';
  return 'MATRIZ';
}

function getStorePublicMeta(storeId) {
  const cfg = STORES_CONFIG[storeId === 'SUCURSAL' ? 'SUCURSAL' : 'MATRIZ'];
  return {
    id: cfg.id,
    unitName: cfg.unitName,
    headerTitle: cfg.headerTitle,
    address: cfg.address,
    contact: cfg.contact
  };
}

function auditOrderFinancials(rawOrder = {}, fallbackDate = '') {
  const today = fallbackDate || new Date().toISOString().slice(0, 10);
  const storeId = detectStoreId(rawOrder);
  const customerRaw = rawOrder.customer && typeof rawOrder.customer === 'object' ? rawOrder.customer : {};
  const phones = Array.isArray(customerRaw.phones)
    ? customerRaw.phones.map((p) => String(p || '').trim()).filter(Boolean)
    : (customerRaw.phone ? [String(customerRaw.phone).trim()] : []);

  const rawItems = Array.isArray(rawOrder.items) && rawOrder.items.length
    ? rawOrder.items
    : [{ qty: 1, name: 'Por confirmar', final_amount: 0 }];

  const items = rawItems.map((it) => {
    const qty = Math.max(1, Number(it.qty ?? it.quantity) || 1);
    const unitPrice = Number(it.unit_price) || 0;
    const finalAmt = Number(it.final_amount !== undefined ? it.final_amount : (unitPrice * qty)) || 0;
    return {
      qty,
      ubi: sanitizeExternalText(it.ubi || '', '-'),
      name: sanitizeExternalText(it.name || it.description || 'Por confirmar', 'Por confirmar'),
      L: String(it.L || it.l || '-').trim() || '-',
      A: String(it.A || it.a || '-').trim() || '-',
      F: String(it.F || it.f || '-').trim() || '-',
      obs: sanitizeExternalText(it.obs || '', ''),
      freight: Math.max(0, Number(it.freight) || 0),
      floor: sanitizeExternalText(it.floor || 'Por confirmar', 'Por confirmar'),
      unit_price: Number(unitPrice.toFixed(2)),
      final_amount: Number(finalAmt.toFixed(2))
    };
  });

  const finRaw = rawOrder.financials && typeof rawOrder.financials === 'object' ? rawOrder.financials : {};
  const calculatedItemsSum = Number(items.reduce((acc, item) => acc + (Number(item.final_amount) || 0), 0).toFixed(2));
  const itemFreightSum = Number(items.reduce((acc, item) => acc + (Number(item.freight) || 0), 0).toFixed(2));
  const freightTotal = Number((finRaw.freight_total !== undefined ? Number(finRaw.freight_total) : itemFreightSum) || 0);
  const subtotalItems = Number((finRaw.subtotal_items !== undefined ? Number(finRaw.subtotal_items) : calculatedItemsSum) || 0);
  const grandTotal = Number((finRaw.grand_total !== undefined ? Number(finRaw.grand_total) : (calculatedItemsSum + freightTotal)) || 0);
  const depositPaid = Number(finRaw.deposit_paid || 0);
  const balanceDue = Number((finRaw.balance_due !== undefined ? Number(finRaw.balance_due) : Math.max(0, grandTotal - depositPaid)) || 0);

  const calculatedGrandTotal = Number((calculatedItemsSum + freightTotal).toFixed(2));
  const calculatedBalance = Number((calculatedGrandTotal - depositPaid).toFixed(2));

  const grandDiff = Math.abs(calculatedGrandTotal - grandTotal);
  const balanceDiff = Math.abs(calculatedBalance - balanceDue);
  const isValid = grandDiff < 1 && balanceDiff < 1;

  const alerts = [];
  if (grandDiff >= 1) {
    alerts.push(`Diferencia en Total: Suma auditada $${calculatedGrandTotal.toFixed(2)} vs Nota manuscrita $${grandTotal.toFixed(2)}`);
  }
  if (balanceDiff >= 1) {
    alerts.push(`Diferencia en Saldo: Saldo auditado $${calculatedBalance.toFixed(2)} vs Nota manuscrita $${balanceDue.toFixed(2)}`);
  }

  return {
    folio: String(rawOrder.folio || '').trim() || 'Por confirmar',
    store_id: storeId,
    order_date: normalizeIsoDate(rawOrder.order_date, today),
    delivery_date: normalizeIsoDate(rawOrder.delivery_date, today),
    seller: sanitizeExternalText(rawOrder.seller || '', 'Por confirmar'),
    customer: {
      name: sanitizeExternalText(customerRaw.name || 'Por confirmar', 'Por confirmar'),
      phones: phones.length ? phones : ['Por confirmar'],
      raw_address: sanitizeExternalText(customerRaw.raw_address || customerRaw.address || 'Por confirmar', 'Por confirmar')
    },
    items,
    financials: {
      subtotal_items: Number(subtotalItems.toFixed(2)),
      discount_note: sanitizeExternalText(finRaw.discount_note || '', ''),
      freight_total: Number(freightTotal.toFixed(2)),
      grand_total: Number(grandTotal.toFixed(2)),
      deposit_paid: Number(depositPaid.toFixed(2)),
      balance_due: Number(balanceDue.toFixed(2))
    },
    notes: sanitizeExternalText(rawOrder.notes || '', ''),
    audit: {
      is_valid: isValid,
      audited_subtotal: calculatedItemsSum,
      audited_grand_total: calculatedGrandTotal,
      audited_balance_due: calculatedBalance,
      discrepancy_alert: alerts.length ? alerts.join(' | ') : null
    }
  };
}

async function parseSalesNoteImage(imageBuffer, mimeType, opts = {}) {
  const aiClient = opts.aiClient || require('./server_ai_client');
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY || process.env.VISION_API_KEY;
  const fallbackDate = opts.todayStr || new Date().toISOString().slice(0, 10);

  const prompt = `
Analiza esta nota de venta de A.D.G. Muebles.
1. Identifica si es MATRIZ (Av. Juárez 302 / Tel 241 417 93 50 / Cel 241 124 98 36 / adgmuebles.apizaco) o SUCURSAL (Calle Xicohténcatl 701 / Tel 241 417 91 75 / Cel 241 132 62 13 / adgsucursal.apizaco).
2. Extrae folio, fechas (order_date y delivery_date en formato YYYY-MM-DD), vendedora, cliente, teléfonos, dirección completa, artículos (cantidad, ubicación UBI, nombre/descripción, medidas L/A/F, observaciones, flete, piso de maniobra, precio unitario e importe final) y totales (subtotal_items, discount_note, freight_total, grand_total, deposit_paid, balance_due).
3. NUNCA incluyas nombres de proveedores internos externos a ADG Muebles (jamás menciones Muebles San Francisco, Taller MSF ni Navisa).
4. Si un dato manuscrito no es legible, usa "Por confirmar".
5. Devuelve ÚNICAMENTE un objeto JSON válido siguiendo el esquema solicitado.
`.trim();

  const parts = [
    { text: prompt },
    {
      inline_data: {
        mime_type: mimeType || 'image/jpeg',
        data: Buffer.from(imageBuffer).toString('base64')
      }
    }
  ];

  const modelChain = opts.modelChain || ['gemini-2.5-flash', ...aiClient.TEXT_MODEL_CHAIN];

  // Primary call: Structured JSON Schema
  let result = await aiClient.callGemini({
    apiKey,
    parts,
    modelChain,
    responseMimeType: 'application/json',
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: ORDER_RESPONSE_SCHEMA,
      temperature: 0.1
    },
    timeoutMs: opts.timeoutMs || 18000,
    totalTimeoutMs: opts.totalTimeoutMs || 30000,
    fetchImpl: opts.fetchImpl
  });

  // Fallback without strict responseSchema if a model rejected schema format but API key is present
  if ((!result.ok || !result.json) && apiKey && !/Missing VISION_API_KEY/i.test(result.error || '')) {
    result = await aiClient.callGemini({
      apiKey,
      parts,
      modelChain: aiClient.TEXT_MODEL_CHAIN,
      responseMimeType: 'application/json',
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1
      },
      timeoutMs: opts.timeoutMs || 15000,
      totalTimeoutMs: opts.totalTimeoutMs || 25000,
      fetchImpl: opts.fetchImpl
    });
  }

  if (!result.ok || !result.json) {
    const err = new Error(result.error || 'No se pudo extraer JSON estructurado de la nota de venta con Gemini Vision.');
    err.code = 'OCR_EXTRACTION_FAILED';
    throw err;
  }

  const normalized = auditOrderFinancials(result.json, fallbackDate);
  if (opts.storeOverride && ['MATRIZ', 'SUCURSAL'].includes(String(opts.storeOverride).toUpperCase())) {
    normalized.store_id = String(opts.storeOverride).toUpperCase();
  }
  normalized.ocr_model = result.model || 'gemini-2.5-flash';
  return normalized;
}

async function resolveDeliveryLocation(rawAddress, opts = {}) {
  const cleanRaw = String(rawAddress || '').trim() || 'Apizaco, Tlaxcala';
  const apiKey = String(opts.apiKey !== undefined ? opts.apiKey : (process.env.GOOGLE_MAPS_API_KEY || '')).trim();
  const fetchFn = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;

  let queryAddr = cleanRaw;
  if (!/tlaxcala|puebla|hidalgo|cdmx|ciudad de m[eé]xico|estado de m[eé]xico/i.test(cleanRaw)) {
    queryAddr = `${cleanRaw}, Tlaxcala, Mexico`;
  } else if (!/m[eé]xico|mexico/i.test(cleanRaw)) {
    queryAddr = `${cleanRaw}, Mexico`;
  }

  let formattedAddress = cleanRaw;
  let lat = null;
  let lng = null;
  let geocoded = false;

  if (apiKey && !/^tu_api_key/i.test(apiKey) && typeof fetchFn === 'function' && cleanRaw !== 'Por confirmar') {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(queryAddr)}&region=mx&key=${encodeURIComponent(apiKey)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 6000);
    try {
      const res = await fetchFn(url, { signal: controller.signal });
      if (res && res.ok) {
        const json = await res.json();
        if (json && json.status === 'OK' && Array.isArray(json.results) && json.results.length > 0) {
          formattedAddress = json.results[0].formatted_address || cleanRaw;
          lat = Number(json.results[0].geometry?.location?.lat);
          lng = Number(json.results[0].geometry?.location?.lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            lat = null;
            lng = null;
          } else {
            geocoded = true;
          }
        }
      }
    } catch (err) {
      console.error('[DeliveryOrder Geocoding] Fallback activado:', err.message);
    } finally {
      clearTimeout(timer);
    }
  }

  const encodedForLinks = encodeURIComponent(formattedAddress);
  const googleMapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodedForLinks}`;
  const appleMapsUrl = lat !== null && lng !== null
    ? `https://maps.apple.com/?q=${encodedForLinks}&ll=${lat},${lng}`
    : `https://maps.apple.com/?q=${encodedForLinks}`;

  return {
    formatted_address: formattedAddress,
    coordinates: lat !== null && lng !== null ? { lat, lng } : null,
    geocoded,
    google_maps_url: googleMapsUrl,
    apple_maps_url: appleMapsUrl
  };
}

function buildCalendarAuth(getSharedAuthClient) {
  if (typeof getSharedAuthClient === 'function') {
    const shared = getSharedAuthClient();
    if (shared) return shared;
  }
  const email = String(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const rawKey = String(process.env.GOOGLE_PRIVATE_KEY || '').trim();
  if (email && rawKey && !/^tu-cuenta@/i.test(email) && rawKey.includes('PRIVATE KEY')) {
    return new google.auth.JWT({
      email,
      key: rawKey.replace(/\\n/g, '\n'),
      scopes: ['https://www.googleapis.com/auth/calendar']
    });
  }
  return null;
}

function buildDeliveryCalendarEventBody(orderData, geoData) {
  const store = STORES_CONFIG[orderData.store_id] || STORES_CONFIG.MATRIZ;
  const startDate = orderData.delivery_date;
  const nextDay = new Date(`${startDate}T12:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const endDate = nextDay.toISOString().split('T')[0];

  const shortItems = (orderData.items || []).map((i) => `${i.qty} ${i.name}`).join(', ');
  const bulletedItems = (orderData.items || [])
    .map((i) => `• ${i.qty}x ${i.name} (${i.L || '-'} x ${i.A || '-'} x ${i.F || '-'}) | Piso: ${i.floor || 'Por confirmar'}`)
    .join('\n');

  const phones = Array.isArray(orderData.customer?.phones) ? orderData.customer.phones.join(' / ') : 'Por confirmar';
  const fin = orderData.financials || {};
  const grandTotal = Number(fin.grand_total) || 0;
  const depositPaid = Number(fin.deposit_paid) || 0;
  const balanceDue = Number(fin.balance_due) || 0;

  const description = [
    `Folio: ${orderData.folio} | Tienda: ${store.id}`,
    `Cliente: ${orderData.customer?.name || 'Por confirmar'} | Tel: ${phones}`,
    `Dirección: ${geoData.formatted_address}`,
    `Google Maps: ${geoData.google_maps_url}`,
    `Apple Maps (iPhone): ${geoData.apple_maps_url}`,
    `---`,
    `Artículos:\n${bulletedItems}`,
    `---`,
    `Total: $${grandTotal.toFixed(2)} | A Cuenta: $${depositPaid.toFixed(2)} | SALDO POR COBRAR: $${balanceDue.toFixed(2)}`,
    orderData.audit?.discrepancy_alert ? `⚠️ ALERTA AUDITORÍA: ${orderData.audit.discrepancy_alert}` : ''
  ].filter(Boolean).join('\n');

  return {
    calendarId: store.getCalendarId(),
    calendarName: `ENTREGAS ${store.id}`,
    requestBody: {
      summary: `Entrega Nota ${orderData.folio} - ${orderData.customer?.name || 'Cliente'} (${shortItems})`,
      location: geoData.formatted_address,
      description,
      start: { date: startDate },
      end: { date: endDate }
    }
  };
}

async function scheduleDeliveryEvent(orderData, geoData, opts = {}) {
  const payload = buildDeliveryCalendarEventBody(orderData, geoData);
  const calendarId = opts.calendarId || payload.calendarId;
  const calendarClient = opts.calendarClient || (() => {
    const auth = opts.authClient || buildCalendarAuth(opts.getGoogleAuthClient);
    if (!auth) return null;
    return google.calendar({ version: 'v3', auth });
  })();

  if (!calendarClient || !calendarId || /^(ID_CALENDARIO|id_calendario)/i.test(calendarId)) {
    return {
      synced: false,
      skipped: true,
      event_id: null,
      html_link: null,
      calendar_name: payload.calendarName,
      reason: 'Google Calendar no configurado para esta tienda',
      preview_event: payload.requestBody
    };
  }

  try {
    const event = await calendarClient.events.insert(
      { calendarId, requestBody: payload.requestBody },
      { timeout: opts.timeoutMs || 8000 }
    );
    return {
      synced: true,
      skipped: false,
      event_id: event.data.id,
      html_link: event.data.htmlLink,
      calendar_name: payload.calendarName
    };
  } catch (err) {
    console.error('[DeliveryOrder Calendar] Error al agendar evento:', err.message);
    return {
      synced: false,
      skipped: false,
      event_id: null,
      html_link: null,
      calendar_name: payload.calendarName,
      error: err.message
    };
  }
}

function registerDeliveryOrderRoutes(app, deps) {
  const {
    db,
    requireAuth,
    requirePermission,
    requireAnyPermission,
    aiClient,
    getTlaxcalaDateStr,
    getTlaxcalaTimestampStr,
    getGoogleAuthClient,
    recordActivityAndNotify,
    buildFrontendState
  } = deps;

  // Ensure delivery_orders table exists even on already-initialized live SQLite databases
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_orders (
      id TEXT PRIMARY KEY,
      folio TEXT NOT NULL,
      store_id TEXT NOT NULL DEFAULT 'MATRIZ',
      order_date TEXT DEFAULT '',
      delivery_date TEXT DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT 'Por confirmar',
      order_json TEXT NOT NULL,
      location_json TEXT NOT NULL,
      calendar_json TEXT NOT NULL,
      audit_valid INTEGER NOT NULL DEFAULT 1,
      discrepancy_alert TEXT DEFAULT '',
      erp_event_id TEXT DEFAULT '',
      client_signature TEXT DEFAULT '',
      driver_signature TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const memoryUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (!/^image\/(jpeg|jpg|png|webp|gif|heic|heif)$/i.test(file.mimetype || '')) {
        const err = new Error('Solo se permiten imágenes válidas (JPG, PNG, WebP) de la nota de venta.');
        err.code = 'INVALID_FILE_TYPE';
        err.status = 400;
        return cb(err);
      }
      return cb(null, true);
    }
  });

  const acceptNoteFile = memoryUpload.fields([
    { name: 'noteImage', maxCount: 1 },
    { name: 'nota', maxCount: 1 }
  ]);

  function hydrateOrderRow(row) {
    if (!row) return null;
    let order = {};
    let location = {};
    let calendar = {};
    try { order = JSON.parse(row.order_json || '{}'); } catch (_) {}
    try { location = JSON.parse(row.location_json || '{}'); } catch (_) {}
    try { calendar = JSON.parse(row.calendar_json || '{}'); } catch (_) {}
    return {
      id: row.id,
      folio: row.folio,
      store_id: row.store_id,
      store: getStorePublicMeta(row.store_id),
      order_date: row.order_date,
      delivery_date: row.delivery_date,
      customer_name: row.customer_name,
      order,
      location,
      calendar,
      audit_valid: Boolean(row.audit_valid),
      discrepancy_alert: row.discrepancy_alert || null,
      erp_event_id: row.erp_event_id || '',
      client_signature: row.client_signature || '',
      driver_signature: row.driver_signature || '',
      created_by: row.created_by || '',
      created_at: row.created_at,
      updated_at: row.updated_at,
      a4_url: `/delivery_order_a4.html?orderId=${encodeURIComponent(row.id)}`
    };
  }

  // POST /api/orders/process-note — Full 4-stage pipeline
  app.post(
    '/api/orders/process-note',
    requireAuth,
    requirePermission('subirNotas'),
    acceptNoteFile,
    async (req, res) => {
      try {
        const uploadedFile = req.files?.noteImage?.[0] || req.files?.nota?.[0] || null;
        const rawManualOrder = req.body?.order
          ? (typeof req.body.order === 'string' ? JSON.parse(req.body.order) : req.body.order)
          : null;

        if (!uploadedFile && !rawManualOrder) {
          return res.status(400).json({ ok: false, success: false, error: 'Falta imagen de la nota (campo noteImage).' });
        }

        const today = typeof getTlaxcalaDateStr === 'function' ? getTlaxcalaDateStr() : new Date().toISOString().slice(0, 10);
        const nowTs = typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString();
        const storeOverride = String(req.body?.store_id || '').trim().toUpperCase();

        // Paso 1: OCR + Detección Matriz/Sucursal + Auditoría Matemática
        let orderData;
        if (uploadedFile) {
          orderData = await parseSalesNoteImage(uploadedFile.buffer, uploadedFile.mimetype, {
            aiClient,
            todayStr: today,
            storeOverride: ['MATRIZ', 'SUCURSAL'].includes(storeOverride) ? storeOverride : ''
          });
        } else {
          orderData = auditOrderFinancials(rawManualOrder, today);
          if (['MATRIZ', 'SUCURSAL'].includes(storeOverride)) orderData.store_id = storeOverride;
          orderData.ocr_model = 'manual_structured';
        }

        // Paso 2: Geolocalización + Google Maps & Apple Maps links
        const geoData = await resolveDeliveryLocation(orderData.customer.raw_address);

        // Paso 3: Agendamiento automático en Google Calendar (All-day ENTREGAS MATRIZ/SUCURSAL)
        const shouldScheduleCalendar = String(req.body?.schedule_calendar ?? 'true').toLowerCase() !== 'false';
        const calendarEvent = shouldScheduleCalendar
          ? await scheduleDeliveryEvent(orderData, geoData, { getGoogleAuthClient })
          : {
              synced: false,
              skipped: true,
              event_id: null,
              html_link: null,
              calendar_name: `ENTREGAS ${orderData.store_id}`,
              reason: 'Desactivado por usuario'
            };

        // Paso 4: Guardar en SQLite `delivery_orders` + opcionalmente crear evento en `calendar_events` del ERP
        const orderId = `ORD-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        let erpEventId = '';
        const shouldSyncErp = String(req.body?.sync_erp_calendar ?? 'true').toLowerCase() !== 'false';
        if (shouldSyncErp) {
          const storeMeta = getStorePublicMeta(orderData.store_id);
          erpEventId = `EV-ORD-${Date.now().toString().slice(-6)}`;
          const shortTitle = `Nota ${orderData.folio} · ${orderData.items.map((i) => `${i.qty}x ${i.name}`).join(', ')}`.slice(0, 160);
          try {
            db.prepare(`
              INSERT INTO calendar_events (
                id, unit, type, date, title, client, address, amount, receipt_image_url,
                transaction_id, dispatch_origin, note_number, client_phone, deposit_amount,
                balance_to_collect, decoracion_detalle, assigned_driver, delivery_status,
                delivered, driver_availability_status
              ) VALUES (?, ?, 'Entrega', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'conductor1', 'Pendiente', 0, 'Pendiente')
            `).run(
              erpEventId,
              storeMeta.unitName,
              orderData.delivery_date || today,
              shortTitle,
              orderData.customer.name,
              geoData.formatted_address,
              Number(orderData.financials.grand_total) || 0,
              orderId,
              storeMeta.unitName === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz',
              orderData.folio,
              (orderData.customer.phones || [])[0] || '',
              Number(orderData.financials.deposit_paid) || 0,
              Math.max(0, Number(orderData.financials.balance_due) || 0),
              orderData.notes || ''
            );
          } catch (calErr) {
            console.error('[DeliveryOrder ERP Calendar] Warning:', calErr.message);
            erpEventId = '';
          }
        }

        db.prepare(`
          INSERT INTO delivery_orders (
            id, folio, store_id, order_date, delivery_date, customer_name,
            order_json, location_json, calendar_json, audit_valid, discrepancy_alert,
            erp_event_id, client_signature, driver_signature, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
        `).run(
          orderId,
          orderData.folio,
          orderData.store_id,
          orderData.order_date,
          orderData.delivery_date,
          orderData.customer.name,
          JSON.stringify(orderData),
          JSON.stringify(geoData),
          JSON.stringify(calendarEvent),
          orderData.audit.is_valid ? 1 : 0,
          orderData.audit.discrepancy_alert || '',
          erpEventId,
          req.user.username,
          nowTs,
          nowTs
        );

        if (typeof recordActivityAndNotify === 'function') {
          try {
            const actorUser = {
              username: req.user.username || 'sistema',
              display_name: req.user.display_name || req.user.nombre || req.user.username || 'Usuario',
              role: req.user.role || req.user.rol || 'USER',
              unit: req.user.unit || 'Matriz'
            };
            recordActivityAndNotify(actorUser, {
              unit: orderData.store_id === 'SUCURSAL' ? 'Sucursal' : 'Matriz',
              action: 'orden_entrega.creada',
              entityType: 'delivery_order',
              entityId: orderId,
              detail: `Orden A4 Nota ${orderData.folio} (${orderData.store_id}) · Cliente: ${orderData.customer.name} · Entrega: ${orderData.delivery_date} · Saldo: $${orderData.financials.balance_due.toFixed(2)}${orderData.audit.discrepancy_alert ? ' ⚠️ Discrepancia detectada' : ''}`,
              sendEmail: false
            });
          } catch (_) {}
        }

        const saved = hydrateOrderRow(db.prepare('SELECT * FROM delivery_orders WHERE id = ?').get(orderId));
        return res.json({
          ok: true,
          success: true,
          id: orderId,
          store: saved.store,
          order: orderData,
          location: geoData,
          calendar: calendarEvent,
          erp_event_id: erpEventId,
          a4_url: saved.a4_url,
          state: typeof buildFrontendState === 'function' ? buildFrontendState(req.user) : undefined
        });
      } catch (error) {
        console.error('[DeliveryOrder] Error procesando nota:', error);
        const status = error.code === 'OCR_EXTRACTION_FAILED' ? 422 : 500;
        return res.status(status).json({ ok: false, success: false, error: error.message });
      }
    }
  );

  // GET /api/orders — List recent A4 delivery orders
  app.get(
    '/api/orders',
    requireAuth,
    requireAnyPermission('subirNotas', 'verCalendarioOperativo', 'copilotoChofer', 'panelAdministracion', 'verModoDueno'),
    (req, res) => {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const rows = db.prepare('SELECT * FROM delivery_orders ORDER BY created_at DESC LIMIT ?').all(limit);
      return res.json({
        ok: true,
        orders: rows.map(hydrateOrderRow)
      });
    }
  );

  // GET /api/orders/from-event/:eventId — Build A4 Delivery Order from any existing ERP delivery event
  app.get(
    '/api/orders/from-event/:eventId',
    requireAuth,
    requireAnyPermission('subirNotas', 'verCalendarioOperativo', 'copilotoChofer', 'panelAdministracion', 'verModoDueno'),
    async (req, res) => {
      const eventId = String(req.params.eventId || '').trim();
      // First check if a delivery_order already exists linked to this ERP event
      const existing = db.prepare('SELECT * FROM delivery_orders WHERE erp_event_id = ? ORDER BY created_at DESC LIMIT 1').get(eventId);
      if (existing) {
        return res.json({ ok: true, ...hydrateOrderRow(existing) });
      }

      const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(eventId);
      if (!ev) return res.status(404).json({ ok: false, error: 'Evento de entrega no encontrado.' });

      if (req.user.rol === 'CHOFER_LOGISTICA' && ev.assigned_driver && ev.assigned_driver !== req.user.username) {
        return res.status(403).json({ ok: false, error: 'No tienes permiso para abrir una orden asignada a otro chofer.' });
      }

      const tx = ev.transaction_id ? db.prepare('SELECT * FROM transactions WHERE id = ?').get(ev.transaction_id) : null;
      const txItems = tx ? db.prepare('SELECT * FROM transaction_items WHERE transaction_id = ?').all(tx.id) : [];

      const storeId = String(ev.unit || '').toLowerCase() === 'sucursal' ? 'SUCURSAL' : 'MATRIZ';
      const totalAmt = Number(ev.amount) || Number(tx?.total_venta) || 0;
      const depositAmt = Number(ev.deposit_amount) || Number(tx?.deposit_amount) || 0;
      const balanceAmt = ev.balance_collected ? 0 : Math.max(0, Number(ev.balance_to_collect || (totalAmt - depositAmt)) || 0);

      const mappedItems = txItems.length
        ? txItems.map((it) => ({
            qty: Number(it.quantity) || 1,
            ubi: ev.dispatch_origin || storeId,
            name: sanitizeExternalText(it.description || 'Mueble ADG'),
            L: '-',
            A: '-',
            F: '-',
            obs: sanitizeExternalText(ev.decoracion_detalle || ''),
            freight: 0,
            floor: 'Por confirmar',
            unit_price: Number(it.unit_price) || 0,
            final_amount: Number(((Number(it.quantity) || 1) * (Number(it.unit_price) || 0)).toFixed(2))
          }))
        : [{
            qty: 1,
            ubi: ev.dispatch_origin || storeId,
            name: sanitizeExternalText(ev.title || 'Pedido A.D.G. Muebles'),
            L: '-',
            A: '-',
            F: '-',
            obs: sanitizeExternalText(ev.decoracion_detalle || ''),
            freight: 0,
            floor: 'Por confirmar',
            unit_price: totalAmt,
            final_amount: totalAmt
          }];

      const orderData = auditOrderFinancials({
        folio: ev.note_number || ev.id,
        store_id: storeId,
        order_date: tx?.timestamp ? String(tx.timestamp).slice(0, 10) : ev.date,
        delivery_date: ev.date,
        seller: tx?.created_by || 'Tienda ADG',
        customer: {
          name: ev.client || 'Cliente ADG',
          phones: ev.client_phone ? [ev.client_phone] : ['Por confirmar'],
          raw_address: ev.address || 'Por confirmar'
        },
        items: mappedItems,
        financials: {
          subtotal_items: totalAmt,
          discount_note: '',
          freight_total: 0,
          grand_total: totalAmt,
          deposit_paid: depositAmt,
          balance_due: balanceAmt
        },
        notes: sanitizeExternalText(ev.decoracion_detalle || ev.driver_proposed_note || '')
      }, ev.date);

      const geoData = await resolveDeliveryLocation(orderData.customer.raw_address, { apiKey: '' });

      return res.json({
        ok: true,
        id: null,
        erp_event_id: ev.id,
        store: getStorePublicMeta(storeId),
        order: orderData,
        location: geoData,
        calendar: { synced: false, calendar_name: `ENTREGAS ${storeId}` },
        client_signature: ev.signature_data || '',
        driver_signature: ''
      });
    }
  );

  // GET /api/orders/:id — Fetch a single persisted A4 delivery order
  app.get(
    '/api/orders/:id',
    requireAuth,
    requireAnyPermission('subirNotas', 'verCalendarioOperativo', 'copilotoChofer', 'panelAdministracion', 'verModoDueno'),
    (req, res) => {
      const id = String(req.params.id || '').trim();
      const row = db.prepare('SELECT * FROM delivery_orders WHERE id = ? OR folio = ? ORDER BY created_at DESC LIMIT 1').get(id, id);
      if (!row) return res.status(404).json({ ok: false, error: 'Orden de entrega no encontrada.' });
      return res.json({ ok: true, ...hydrateOrderRow(row) });
    }
  );

  // PUT /api/orders/:id/signatures — Persist tactile signatures from A4 canvas
  app.put(
    '/api/orders/:id/signatures',
    requireAuth,
    requireAnyPermission('subirNotas', 'verCalendarioOperativo', 'copilotoChofer', 'panelAdministracion', 'verModoDueno'),
    (req, res) => {
      const id = String(req.params.id || '').trim();
      const row = db.prepare('SELECT * FROM delivery_orders WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ ok: false, error: 'Orden de entrega no encontrada.' });

      const clientSig = String(req.body?.client_signature || '');
      const driverSig = String(req.body?.driver_signature || '');
      if (clientSig && !clientSig.startsWith('data:image/')) {
        return res.status(400).json({ ok: false, error: 'Firma de cliente inválida.' });
      }
      if (driverSig && !driverSig.startsWith('data:image/')) {
        return res.status(400).json({ ok: false, error: 'Firma de chofer inválida.' });
      }
      if (clientSig.length > 600000 || driverSig.length > 600000) {
        return res.status(400).json({ ok: false, error: 'La imagen de firma excede el tamaño máximo permitido.' });
      }

      const nowTs = typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString();
      db.prepare(`
        UPDATE delivery_orders
        SET client_signature = ?, driver_signature = ?, updated_at = ?
        WHERE id = ?
      `).run(clientSig || row.client_signature, driverSig || row.driver_signature, nowTs, id);

      if (row.erp_event_id && clientSig) {
        try {
          db.prepare('UPDATE calendar_events SET signature_data = ? WHERE id = ?').run(clientSig, row.erp_event_id);
        } catch (_) {}
      }

      const updated = hydrateOrderRow(db.prepare('SELECT * FROM delivery_orders WHERE id = ?').get(id));
      return res.json({ ok: true, ...updated });
    }
  );
}

registerDeliveryOrderRoutes.STORES_CONFIG = STORES_CONFIG;
registerDeliveryOrderRoutes.ORDER_RESPONSE_SCHEMA = ORDER_RESPONSE_SCHEMA;
registerDeliveryOrderRoutes.sanitizeExternalText = sanitizeExternalText;
registerDeliveryOrderRoutes.detectStoreId = detectStoreId;
registerDeliveryOrderRoutes.auditOrderFinancials = auditOrderFinancials;
registerDeliveryOrderRoutes.parseSalesNoteImage = parseSalesNoteImage;
registerDeliveryOrderRoutes.resolveDeliveryLocation = resolveDeliveryLocation;
registerDeliveryOrderRoutes.buildDeliveryCalendarEventBody = buildDeliveryCalendarEventBody;
registerDeliveryOrderRoutes.scheduleDeliveryEvent = scheduleDeliveryEvent;

module.exports = registerDeliveryOrderRoutes;
