/**
 * A.D.G. Muebles & Artesanías — Gmail → Drive Photo Matcher, Visual Banner Stamper & Stock Mover
 * Runs 100% inside Google Apps Script under: mueblesadgoficial@gmail.com (NO spreadsheets required!)
 *
 * ONE-TIME SETUP (in https://script.google.com signed in as mueblesadgoficial@gmail.com):
 * 1. Create a New Project and paste this entire file into Code.gs.
 * 2. Left sidebar → Services (+) → Add "Google Slides API" (identifier: Slides).
 * 3. Left sidebar → Project Settings (gear) → Script Properties → Add:
 *      - GEMINI_API_KEY   = your Gemini API key (free tier from Google AI Studio)
 *      - ADG_SYNC_SECRET  = (optional) your Render ADG_SYNC_SECRET to also log into ERP Auditoría
 * 4. Verify Editor access on "Liquidaciones Sucursal" (1zrEOWQlHQU-OagTk1mqVPJHlEAPjd60S).
 * 5. Keep DRY_RUN = true first! Select `syncGmailToDrive` → Run (approve permissions once)
 *    and inspect Execution Log. When matches look right, flip DRY_RUN = false.
 * 6. Optional visual check: run `testBannerStamp()` on a sample photo to preview the stamped PNG
 *    saved inside SUCURSAL ACC.APARTADO (delete test file after checking).
 * 7. Left sidebar → Triggers (clock) → Add Trigger → `syncGmailToDrive`
 *    → Time-driven → Minutes timer → Every 5 minutes → Save.
 */

const CONFIG = {
  DRY_RUN: true, // Flip to false after reviewing your first test run in Execution Log!
  ACCOUNT_EMAIL: 'mueblesadgoficial@gmail.com',
  SEARCH_QUERY: 'in:inbox newer_than:30d has:attachment -label:ADG_MOVED -label:ADG_REVISAR',
  MAX_THREADS_PER_RUN: 8,
  MIN_MATCH_CONFIDENCE: 0.78,
  MAX_VISUAL_CANDIDATES: 8,
  TIMEZONE: 'America/Mexico_City',
  LABELS: {
    MOVED: 'ADG_MOVED',
    REVIEW: 'ADG_REVISAR'
  },
  // Existing active stock folders searched recursively (skipping apartados/liquidaciones/editadas)
  ACTIVE_STOCK_FOLDERS: [
    { id: '12IS15hmhU6ZobxElVWdxUFJuG9mgQFqF', name: 'SUCURSAL ACCESORIO', branch: 'SUCURSAL' },
    { id: '16xD4JiKdQaeNUZbNKtKVbVlqUYrHq5Gq', name: 'ACC.MATRIZ DISPONIBLE', branch: 'MATRIZ' },
    { id: '1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W', name: 'ACC. DISPONIBLE BODEGA A.D.G', branch: 'BODEGA' }
  ],
  // Existing destination folders (NEVER creates duplicates)
  DEST_FOLDERS: {
    SUCURSAL_APARTADO: '15DIV4F-iL_5w_4LTsUmdh8u5WxfpHzhV',    // SUCURSAL ACC.APARTADO
    MATRIZ_APARTADO: '1ZxYv1JWPZ9DQrwG_etltw8l7blzU9S70',      // MATRIZ ACC.APARTADO
    LIQUIDACIONES_SUCURSAL: '1zrEOWQlHQU-OagTk1mqVPJHlEAPjd60S' // Liquidaciones Sucursal
  },
  SKIP_FOLDER_REGEX: /(apartad|liquidac|vendid|editadas|respaldo|backup|ganancias|santa\s*ana)/i,
  GEMINI_MODELS: ['gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-flash-latest'],
  ERP_WEBHOOK_URL: 'https://muebles-artesanias-erp.onrender.com/api/audit/ingest-webhook'
};

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function formatReceiptMx_(dateObj) {
  // Strictly DD-MM-YYYY HH:MM MX (email receipt timestamp ONLY)
  return Utilities.formatDate(dateObj, CONFIG.TIMEZONE, 'dd-MM-yyyy HH:mm') + ' MX';
}

function formatReceiptFileStamp_(dateObj) {
  return Utilities.formatDate(dateObj, CONFIG.TIMEZONE, 'dd-MM-yyyy_HH-mm');
}

function sanitizeFilePart_(str, fallback) {
  const clean = String(str || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return clean || fallback;
}

function getScriptSecret_(key) {
  return String(PropertiesService.getScriptProperties().getProperty(key) || '').trim();
}

function callGeminiJson_(parts) {
  const apiKey = getScriptSecret_('GEMINI_API_KEY');
  if (!apiKey) throw new Error('Falta GEMINI_API_KEY en Project Settings → Script Properties.');

  let lastErr = '';
  for (let i = 0; i < CONFIG.GEMINI_MODELS.length; i++) {
    const model = CONFIG.GEMINI_MODELS[i];
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(apiKey);
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        contents: [{ parts: parts }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
      }),
      muteHttpExceptions: true
    });
    const code = resp.getResponseCode();
    const raw = resp.getContentText() || '';
    if (code >= 200 && code < 300) {
      const json = JSON.parse(raw);
      const txt = (((json.candidates || [])[0] || {}).content || {}).parts;
      const outText = (txt || []).map(function (p) { return p.text || ''; }).join('').trim();
      if (outText) {
        try {
          return JSON.parse(outText);
        } catch (e) {
          const m = outText.match(/\{[\s\S]*\}/);
          if (m) return JSON.parse(m[0]);
        }
      }
      lastErr = model + ': JSON inválido';
    } else {
      lastErr = model + ' HTTP ' + code + ': ' + raw.slice(0, 180);
    }
  }
  throw new Error('Gemini Vision falló: ' + lastErr);
}

function classifyAttachmentWithGemini_(imageBlob, subject, body, senderEmail) {
  const prompt = [
    'Eres el clasificador de inventario de A.D.G. Muebles & Artesanías.',
    'Analiza el asunto, cuerpo del correo y la foto adjunta.',
    'Responde EXCLUSIVAMENTE JSON válido con esta forma:',
    '{',
    '  "is_inventory_movement": true,',
    '  "status": "APARTADO",',
    '  "branch": "SUCURSAL",',
    '  "nota": "",',
    '  "sku": "",',
    '  "item_code_digits": "",',
    '  "short_description": "",',
    '  "keywords": []',
    '}',
    'Reglas:',
    '- "is_inventory_movement": true SOLO si el correo reporta un apartado, venta, liquidación o producto vendido.',
    '- "status": "APARTADO" si dice apartado / A/c / separa / reserva; "LIQUIDADO" si dice venta / vendido / liquidado / liquidación / pagado.',
    '- "branch": "MATRIZ" si el remitente o texto indica Matriz; de lo contrario "SUCURSAL".',
    '- "nota": solo dígitos/código de la nota (ej. "0510"), vacío si no aparece.',
    '- "sku": clave/SKU si aparece (ej. "COM-01TUL" o "#163").',
    '- "item_code_digits": dígitos del código de artículo si se ve en la foto (ej. "163" si dice "#163"), NO confundir con precio "$590".',
    '- "keywords": 2 a 5 palabras en español para buscar el archivo (ej. ["jarron", "negro", "cilindrico"]).',
    'Remitente: ' + senderEmail,
    'Asunto: ' + subject,
    'Texto: ' + String(body || '').slice(0, 500)
  ].join('\n');

  return callGeminiJson_([
    { text: prompt },
    {
      inline_data: {
        mime_type: imageBlob.getContentType() || 'image/jpeg',
        data: Utilities.base64Encode(imageBlob.getBytes())
      }
    }
  ]);
}

function collectActiveStockFiles_(branchHint) {
  const results = [];
  // Prioritize the branch folder first
  const ordered = CONFIG.ACTIVE_STOCK_FOLDERS.slice().sort(function (a, b) {
    if (a.branch === branchHint && b.branch !== branchHint) return -1;
    if (b.branch === branchHint && a.branch !== branchHint) return 1;
    return 0;
  });

  function walk_(folder, rootMeta, depth) {
    if (depth > 4 || results.length > 600) return;
    const files = folder.getFiles();
    while (files.hasNext() && results.length <= 600) {
      const f = files.next();
      const mime = f.getMimeType() || '';
      if (!/^image\//i.test(mime)) continue;
      results.push({
        id: f.getId(),
        name: f.getName(),
        folderPath: rootMeta.name + ' / ' + folder.getName(),
        rootBranch: rootMeta.branch,
        size: f.getSize()
      });
    }
    const subs = folder.getFolders();
    while (subs.hasNext()) {
      const sub = subs.next();
      if (CONFIG.SKIP_FOLDER_REGEX.test(sub.getName())) continue;
      walk_(sub, rootMeta, depth + 1);
    }
  }

  ordered.forEach(function (meta) {
    try {
      walk_(DriveApp.getFolderById(meta.id), meta, 0);
    } catch (e) {
      Logger.log('No se pudo leer carpeta ' + meta.name + ': ' + e.message);
    }
  });
  return results;
}

function scoreCandidate_(fileMeta, info) {
  const hay = (fileMeta.name + ' ' + fileMeta.folderPath).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  let score = 0;
  if (info.branch && fileMeta.rootBranch === info.branch) score += 2;
  const sku = String(info.sku || '').toLowerCase().replace(/^#/, '').trim();
  if (sku && sku.length >= 2 && hay.indexOf(sku) !== -1) score += 10;
  const code = String(info.item_code_digits || '').trim();
  if (code && new RegExp('(^|[^0-9])' + code + '([^0-9]|$)').test(hay)) score += 7;
  (info.keywords || []).forEach(function (kw) {
    const k = String(kw || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    if (k.length >= 3 && hay.indexOf(k) !== -1) score += 3;
  });
  return score;
}

function findMatchingStockFile_(attachmentBlob, info) {
  const all = collectActiveStockFiles_(info.branch || 'SUCURSAL');
  if (!all.length) return { file: null, confidence: 0, reason: 'Sin fotos en carpetas activas.' };

  const scored = all.map(function (item) {
    return { item: item, score: scoreCandidate_(item, info) };
  }).sort(function (a, b) { return b.score - a.score; });

  // Strong unique filename/SKU hit
  if (scored[0].score >= 10 && (scored.length === 1 || scored[0].score - scored[1].score >= 4)) {
    return { file: DriveApp.getFileById(scored[0].item.id), meta: scored[0].item, confidence: 0.96, reason: 'Coincidencia exacta por SKU/nombre' };
  }

  // Visual match among top candidates in a SINGLE Gemini Vision call
  const candidates = scored.slice(0, CONFIG.MAX_VISUAL_CANDIDATES);
  const parts = [
    {
      text: [
        'Compara la PRIMERA imagen (adjunto del correo) contra las imágenes candidatas numeradas 0 a ' + (candidates.length - 1) + '.',
        'Identifica cuál candidata muestra el MISMO producto físico exacto (mismo modelo, color, forma y piezas).',
        'Responde EXCLUSIVAMENTE JSON válido: { "match_index": -1, "confidence": 0.0, "reason": "" }',
        'Usa match_index = -1 si ninguna coincide claramente o si tienes duda.'
      ].join('\n')
    },
    {
      inline_data: {
        mime_type: attachmentBlob.getContentType() || 'image/jpeg',
        data: Utilities.base64Encode(attachmentBlob.getBytes())
      }
    }
  ];

  const validCandidates = [];
  candidates.forEach(function (c) {
    try {
      const f = DriveApp.getFileById(c.item.id);
      const b = f.getBlob();
      if (b.getBytes().length > 4 * 1024 * 1024) return; // skip huge raw files >4MB
      const idx = validCandidates.length;
      validCandidates.push(c.item);
      parts.push({ text: 'Candidata ' + idx + ': ' + c.item.name + ' (' + c.item.folderPath + ')' });
      parts.push({
        inline_data: {
          mime_type: b.getContentType() || 'image/jpeg',
          data: Utilities.base64Encode(b.getBytes())
        }
      });
    } catch (e) {
      Logger.log('Skip candidata ' + c.item.id + ': ' + e.message);
    }
  });

  if (!validCandidates.length) return { file: null, confidence: 0, reason: 'Candidatas demasiado grandes o inaccesibles.' };

  const res = callGeminiJson_(parts);
  const idx = Number(res.match_index);
  const conf = Number(res.confidence || 0);
  if (idx >= 0 && idx < validCandidates.length && conf >= CONFIG.MIN_MATCH_CONFIDENCE) {
    const winner = validCandidates[idx];
    return { file: DriveApp.getFileById(winner.id), meta: winner, confidence: conf, reason: res.reason || 'Coincidencia visual Gemini' };
  }
  return { file: null, confidence: conf, reason: res.reason || 'Sin coincidencia confiable (' + conf.toFixed(2) + ')' };
}

function resolveDestFolderId_(status, branch) {
  if (status === 'LIQUIDADO') return CONFIG.DEST_FOLDERS.LIQUIDACIONES_SUCURSAL;
  return branch === 'MATRIZ' ? CONFIG.DEST_FOLDERS.MATRIZ_APARTADO : CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO;
}

/**
 * Stamps a crisp high-contrast Editorial Luxury top banner directly onto the image pixels
 * using Google Slides API (NO spreadsheets, NO Render server, NO clock icon!).
 */
function stampTopBannerViaSlides_(imageBlob, meta) {
  const pres = SlidesApp.create('TMP_ADG_STAMP_' + Date.now());
  const presId = pres.getId();
  try {
    const pageW = pres.getPageWidth();   // 720 PT
    const pageH = pres.getPageHeight();  // 405 PT
    const slide = pres.getSlides()[0];
    // Clean default placeholders
    slide.getPageElements().forEach(function (el) { el.remove(); });
    // Deep espresso background
    slide.getBackground().setSolidFill('#1B1714');

    // Top banner bar (full width, 62 PT height)
    const bannerH = 62;
    const bar = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, 0, 0, pageW, bannerH);
    bar.getFill().setSolidFill('#1B1714');
    bar.getBorder().setTransparent();

    // Brushed-gold bottom hairline on banner
    const line = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, 0, bannerH - 2, pageW, 2);
    line.getFill().setSolidFill('#C9A66B');
    line.getBorder().setTransparent();

    // Status pill (left)
    const isApartado = meta.status === 'APARTADO';
    const pillText = isApartado ? 'APARTADO' : (meta.status === 'VENTA' ? 'VENTA' : 'LIQUIDADO');
    const pill = slide.insertShape(SlidesApp.ShapeType.ROUND_RECTANGLE, 16, 13, 136, 36);
    pill.getFill().setSolidFill(isApartado ? '#C9A66B' : '#7B1E24');
    pill.getBorder().setTransparent();
    const pTxt = pill.getText();
    pTxt.setText(pillText);
    pTxt.getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(14)
      .setBold(true)
      .setForegroundColor(isApartado ? '#1B1714' : '#F8F5F0');
    pill.getText().getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.CENTER);
    pill.setContentAlignment(SlidesApp.ContentAlignment.MIDDLE);

    // Line 1: NOTA #### | SKU: ...
    const notaTxt = meta.nota ? ('NOTA ' + meta.nota) : 'NOTA S/N';
    const skuTxt = meta.sku ? ('SKU: ' + meta.sku) : (meta.short_description ? meta.short_description.slice(0, 28) : 'SIN SKU');
    const titleBox = slide.insertTextBox(notaTxt + '  |  ' + skuTxt, 164, 7, 420, 24);
    titleBox.getText().getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(14)
      .setBold(true)
      .setForegroundColor('#F8F5F0');

    // Line 2: Strictly email receipt timestamp (NO clock icon, NO moved timestamp)
    const subBox = slide.insertTextBox('Recibido por correo: ' + meta.receivedAtMx, 164, 30, 440, 22);
    subBox.getText().getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(11)
      .setBold(false)
      .setForegroundColor('#E0C286');

    // Right brand label
    const brandBox = slide.insertTextBox('A.D.G.\nMUEBLES', pageW - 116, 11, 100, 38);
    brandBox.getText().getTextStyle()
      .setFontFamily('Georgia')
      .setFontSize(11)
      .setBold(true)
      .setForegroundColor('#C9A66B');
    brandBox.getText().getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.END);

    // Centered aspect-locked product image below banner
    const img = slide.insertImage(imageBlob);
    const natW = img.getWidth();
    const natH = img.getHeight();
    const maxW = pageW - 24;
    const maxH = pageH - bannerH - 18;
    const scale = Math.min(maxW / natW, maxH / natH);
    const drawW = natW * scale;
    const drawH = natH * scale;
    img.setWidth(drawW);
    img.setHeight(drawH);
    img.setLeft((pageW - drawW) / 2);
    img.setTop(bannerH + 9 + (maxH - drawH) / 2);

    const slideId = slide.getObjectId();
    pres.saveAndClose();

    // Requires "Google Slides API" enabled under Services (+)
    const thumb = Slides.Presentations.Pages.getThumbnail(presId, slideId, {
      'thumbnailProperties.thumbnailSize': 'LARGE',
      'thumbnailProperties.mimeType': 'PNG'
    });
    if (!thumb || !thumb.contentUrl) throw new Error('No se recibió thumbnail PNG de Google Slides API.');
    return UrlFetchApp.fetch(thumb.contentUrl).getBlob();
  } finally {
    try { DriveApp.getFileById(presId).setTrashed(true); } catch (e) {}
  }
}

function notifyErpOptional_(payload) {
  const secret = getScriptSecret_('ADG_SYNC_SECRET');
  if (!secret) return;
  try {
    UrlFetchApp.fetch(CONFIG.ERP_WEBHOOK_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-adg-sync-secret': secret },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (e) {
    Logger.log('Aviso ERP opcional omitido: ' + e.message);
  }
}

function syncGmailToDrive() {
  const movedLabel = getOrCreateLabel_(CONFIG.LABELS.MOVED);
  const reviewLabel = getOrCreateLabel_(CONFIG.LABELS.REVIEW);
  const threads = GmailApp.search(CONFIG.SEARCH_QUERY, 0, CONFIG.MAX_THREADS_PER_RUN);
  Logger.log('[ADG Mover] DRY_RUN=' + CONFIG.DRY_RUN + ' | Hilos encontrados: ' + threads.length);

  threads.forEach(function (thread) {
    const msgs = thread.getMessages();
    let threadMoved = false;
    let threadNeedsReview = false;

    msgs.forEach(function (msg) {
      const subject = msg.getSubject() || '';
      const body = msg.getPlainBody() || '';
      const fromRaw = msg.getFrom() || '';
      const m = fromRaw.match(/<([^>]+)>/);
      const senderEmail = m ? m[1].trim() : fromRaw.trim();
      const senderName = fromRaw.replace(/<[^>]+>/, '').replace(/"/g, '').trim() || senderEmail;
      const msgDate = msg.getDate();
      const receivedAtMx = formatReceiptMx_(msgDate);
      const fileStamp = formatReceiptFileStamp_(msgDate);

      const atts = (msg.getAttachments({ includeInlineImages: false }) || []).filter(function (a) {
        return /^image\//i.test(a.getContentType() || '');
      });
      if (!atts.length) return;

      atts.forEach(function (att) {
        try {
          const info = classifyAttachmentWithGemini_(att, subject, body, senderEmail);
          Logger.log('[' + subject + '] Clasificación: ' + JSON.stringify(info));
          if (!info || !info.is_inventory_movement) return;

          // Deterministic regex fallback for note number (e.g. "NOTA 0510", "Nota #509", "Folio 504")
          let notaClean = String(info.nota || '').trim();
          if (!notaClean) {
            const nm = (subject + ' ' + body).match(/(?:nota|folio|n[oº.]?\s*)\s*[:#\-]?\s*([0-9]{2,6})/i);
            if (nm) notaClean = nm[1];
          }
          const combinedTxt = (subject + ' ' + body).toLowerCase();
          const isApartado = String(info.status || '').toUpperCase() === 'APARTADO' || /\b(apartad|a\/c|separa|reserva)\b/i.test(combinedTxt);
          const status = isApartado ? 'APARTADO' : 'VENTA';
          const pillLabel = isApartado ? 'APARTADO' : (/\bliquid/i.test(combinedTxt) ? 'LIQUIDADO' : 'VENTA');
          const branch = String(info.branch || 'SUCURSAL').toUpperCase() === 'MATRIZ' ? 'MATRIZ' : 'SUCURSAL';
          const notaPart = notaClean ? ('NOTA' + sanitizeFilePart_(notaClean, '')) : 'NOTA_SN';
          const skuPart = sanitizeFilePart_(info.sku || info.short_description || att.getName().replace(/\.[^.]+$/, ''), 'ITEM');
          const newName = pillLabel + '_' + notaPart + '_' + fileStamp + '_' + skuPart + '.png';

          const match = findMatchingStockFile_(att, info);
          Logger.log('  → Match: ' + (match.file ? match.meta.name + ' (' + match.meta.folderPath + ')' : 'NINGUNO') + ' | conf=' + match.confidence.toFixed(2) + ' | ' + match.reason);

          if (!match.file) {
            threadNeedsReview = true;
            return;
          }

          const destId = resolveDestFolderId_(status === 'APARTADO' ? 'APARTADO' : 'LIQUIDADO', branch);
          const destFolder = DriveApp.getFolderById(destId);

          if (CONFIG.DRY_RUN) {
            Logger.log('  [DRY_RUN] Se estamparía "' + pillLabel + ' | NOTA ' + (notaClean || 'S/N') + ' | Recibido por correo: ' + receivedAtMx + '" y movería "' + match.meta.name + '" → "' + destFolder.getName() + '/' + newName + '"');
            return;
          }

          // 1. Stamp banner onto the MATCHED stock image
          const srcBlob = match.file.getBlob();
          const stampedBlob = stampTopBannerViaSlides_(srcBlob, {
            status: pillLabel,
            nota: notaClean,
            sku: info.sku || '',
            short_description: info.short_description || '',
            receivedAtMx: receivedAtMx
          }).setName(newName);

          // 2. Save stamped copy into existing destination folder & verify
          const created = destFolder.createFile(stampedBlob);
          if (!created || !created.getId() || created.getSize() < 1000) {
            throw new Error('Falló la verificación del archivo estampado en ' + destFolder.getName());
          }

          // 3. Remove unstamped original from active stock (trashed = 0 active copies left; recoverable 30 days)
          match.file.setTrashed(true);
          Logger.log('  ✅ MOVIDO Y ESTAMPADO → ' + destFolder.getName() + '/' + newName + ' (original enviado a papelera: ' + match.meta.id + ')');
          threadMoved = true;

          // 4. Optional ERP Registro de Movimientos webhook log
          notifyErpOptional_({
            account_email: CONFIG.ACCOUNT_EMAIL,
            account_label: 'Oficial ADG',
            sender_name: senderName,
            sender_email: senderEmail,
            email_subject: subject,
            email_received_at: receivedAtMx,
            status: status === 'APARTADO' ? 'APARTADO' : 'LIQUIDADO',
            nota: notaClean,
            sku: info.sku || '',
            reason: (body || subject).slice(0, 400),
            from_folder: match.meta.folderPath,
            to_folder: destFolder.getName(),
            attachment_names: [newName],
            image_base64: Utilities.base64Encode(stampedBlob.getBytes()),
            mime_type: 'image/png'
          });
        } catch (err) {
          Logger.log('  ❌ Error procesando adjunto "' + att.getName() + '": ' + err.message);
          threadNeedsReview = true;
        }
      });
    });

    if (!CONFIG.DRY_RUN) {
      if (threadMoved && !threadNeedsReview) thread.addLabel(movedLabel);
      else if (threadNeedsReview) thread.addLabel(reviewLabel);
    }
  });
}

/**
 * Manual backlog helper: checks how many threads from the last 30 days remain unprocessed
 * and processes one safe batch (respects DRY_RUN). Re-run or let the 5-min trigger finish them all.
 */
function backfillLast30Days() {
  const remaining = GmailApp.search(CONFIG.SEARCH_QUERY, 0, 100).length;
  Logger.log('[ADG Backfill 30d] Hilos pendientes encontrados (últimos 30 días): ' + remaining);
  syncGmailToDrive();
  const after = GmailApp.search(CONFIG.SEARCH_QUERY, 0, 100).length;
  Logger.log('[ADG Backfill 30d] Hilos pendientes restantes: ' + after);
}

/**
 * Quick test: recursively grabs the first image found in SUCURSAL ACCESORIO and saves a preview
 * inside SUCURSAL ACC.APARTADO without moving or deleting the original. Delete TEST_STAMP_* after checking!
 */
function testBannerStamp() {
  const list = collectActiveStockFiles_('SUCURSAL');
  if (!list.length) throw new Error('No se encontró ninguna imagen en las carpetas activas para probar.');
  const sample = DriveApp.getFileById(list[0].id);
  const stamped = stampTopBannerViaSlides_(sample.getBlob(), {
    status: 'APARTADO',
    nota: '0510',
    sku: 'PRUEBA-01',
    short_description: sample.getName(),
    receivedAtMx: formatReceiptMx_(new Date())
  }).setName('TEST_STAMP_' + formatReceiptFileStamp_(new Date()) + '.png');
  const saved = DriveApp.getFolderById(CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO).createFile(stamped);
  Logger.log('✅ Prueba creada en SUCURSAL ACC.APARTADO: ' + saved.getName() + ' | Origen: ' + list[0].name + ' | URL: ' + saved.getUrl());
}
