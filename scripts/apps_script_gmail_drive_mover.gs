/**
 * A.D.G. Muebles & Artesanías — Gmail → Drive Photo Matcher (v2.6: 2 Senders + Apartado/Desapartado/Vendido)
 * Runs 100% inside Google Apps Script under: mueblesadgoficial@gmail.com (NO spreadsheets required!)
 *
 * AUTHORIZED SENDERS (every other sender is COMPLETELY IGNORED):
 *   - adgmuebles.apizaco@gmail.com  → MATRIZ
 *   - adgsucursal.apizaco@gmail.com → SUCURSAL
 *
 * EXACT 6 ROUTING RULES:
 *   - MATRIZ   + APARTADO              → MATRIZ ACC.APARTADO
 *   - MATRIZ   + DESAPARTADO           → ACC.MATRIZ DISPONIBLE (back to stock!)
 *   - MATRIZ   + VENTA/VENDIDO/LIQ.    → Ventas Matriz
 *   - SUCURSAL + APARTADO              → SUCURSAL ACC.APARTADO
 *   - SUCURSAL + DESAPARTADO           → SUCURSAL ACCESORIO (back to stock!)
 *   - SUCURSAL + VENTA/VENDIDO/LIQ.    → Ventas Sucursal
 *
 * HOW IT STAMPS & MOVES:
 *   - For APARTADO / VENTA / VENDIDO: searches 8 live accessory folders (Santa Ana & backups excluded).
 *   - For DESAPARTADO: searches inside that branch's APARTADO folder and moves it back to stock.
 *   - Draws Espresso/Gold top banner via Google Slides API (Gold=APARTADO, Green=DESAPARTADO, Burgundy=VENTA/VENDIDO/LIQUIDADO).
 *   - Replaces photo pixels, renames, and moves the file IN PLACE via Drive REST API v3 (same ID, ZERO Trash!).
 *   - Missing note numbers stamp cleanly as NOTA S/N and still move normally.
 *
 * ONE-TIME SETUP (https://script.google.com signed in as mueblesadgoficial@gmail.com):
 *  1. Replace ALL of Code.gs with this file and click Save (Ctrl+S).
 *  2. Left sidebar → Services (+) → Add "Google Slides API" (identifier: Slides).
 *  3. Left sidebar → Project Settings (gear) → Script Properties → Add:
 *       - GEMINI_API_KEY   = your Gemini API key from https://aistudio.google.com/apikey
 *       - ADG_SYNC_SECRET  = (optional) your Render ADG_SYNC_SECRET for ERP logs
 *  4. Confirm Editor access on "Ventas Sucursal" (1zrEOWQlHQU-OagTk1mqVPJHlEAPjd60S)
 *     and "Ventas Matriz" (18ZUHqQyoKkXczxIOGRJdnnByeP9BCYYD).
 *  5. Keep DRY_RUN: true first → Run `retryAdgRevisar()` and `stampExistingApartadosLast30Days()`.
 *  6. Inspect Execution Log → flip DRY_RUN: false, Save, re-run both once, and keep your 5-min `syncGmailToDrive` trigger.
 */

const CONFIG = {
  DRY_RUN: true, // Flip to false after reviewing dry-run matches in Execution Log!
  ACCOUNT_EMAIL: 'mueblesadgoficial@gmail.com',
  // STRICT 2-sender allow-list: maps exact lowercase email → branch (all other senders ignored!)
  ALLOWED_SENDER_BRANCH: {
    'adgmuebles.apizaco@gmail.com': 'MATRIZ',
    'adgsucursal.apizaco@gmail.com': 'SUCURSAL'
  },
  SEARCH_QUERY: '(from:adgmuebles.apizaco@gmail.com OR from:adgsucursal.apizaco@gmail.com) newer_than:30d has:attachment -in:spam -in:trash -in:drafts -label:ADG_MOVED -label:ADG_REVISAR -label:ADG_OMITIDO',
  MAX_THREADS_PER_RUN: 5,       // Safe batch size per iteration
  BACKFILL_MAX_RUNTIME_MS: 270000, // 4.5 min safe ceiling inside backfillLast30Days()
  MIN_MATCH_CONFIDENCE: 0.78,
  MIN_INLINE_IMAGE_BYTES: 15 * 1024, // Ignore tiny signature icons while catching pasted photos
  THUMB_BATCH_SIZE: 12,         // Lightweight thumbnails per Gemini call
  MAX_BATCHES_PER_ATT: 6,       // Phase 1: up to 72 category-matched candidates
  MAX_FALLBACK_BATCHES: 8,      // Phase 2: up to 96 flat/VARIEDAD/pendiente candidates
  MAX_RAW_FALLBACK_BYTES: 900 * 1024, // Only used if getThumbnail() returns null
  TIMEZONE: 'America/Mexico_City',
  LABELS: {
    MOVED: 'ADG_MOVED',
    REVIEW: 'ADG_REVISAR',
    IGNORED: 'ADG_OMITIDO'
  },
  // Secondary branch signatures (kept for helper unit tests; ALLOWED_SENDER_BRANCH always wins!)
  BRANCH_SIGNATURES: {
    MATRIZ: ['matriz', 'adgmuebles.apizaco', 'juarez', '2414179350', '2411249836', 'atotonilco', 'tlaloc'],
    SUCURSAL: ['sucursal', 'adgsucursal.apizaco', 'araceli', 'xicohtencatl', '2414179175', '2411326213']
  },
  // Existing LIVE active stock root folders (Santa Ana & frozen Dec-02 backup copies EXCLUDED!)
  ACTIVE_STOCK_FOLDERS: [
    { id: '12IS15hmhU6ZobxElVWdxUFJuG9mgQFqF', name: 'SUCURSAL ACCESORIO', branch: 'SUCURSAL', allowRootImages: true },
    { id: '16xD4JiKdQaeNUZbNKtKVbVlqUYrHq5Gq', name: 'ACC.MATRIZ DISPONIBLE', branch: 'MATRIZ', allowRootImages: true },
    { id: '1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W', name: 'ACC. DISPONIBLE BODEGA A.D.G', branch: 'BODEGA' },
    { id: '1sKf-Oq6TsTrnR0Jf4WlR5u0GdZtQynsS', name: 'ACC.2026BODEGA OCTUBRE', branch: 'BODEGA' },
    { id: '1R2iDFfqMsO8PUz9XiyROiiia3b1W7_T1', name: 'ACC.2026 OFICINA OCTUBRE', branch: 'BODEGA' },
    { id: '13-UGsGHme7n4wFQVyYQSQjN79tC427LV', name: 'ACC DE TIENDA DE MAT', branch: 'MATRIZ', allowRootImages: true },
    { id: '1bAUzMXtcwBIqTBApB6i0bUjkZajWvDev', name: 'ACC.QUE SE LLEVO DE SUC. REJAS', branch: 'SUCURSAL', allowRootImages: true },
    { id: '1v3MdPfar7mqdeRUXd1rsAk3LxYRo5NxF', name: 'ACC. PENDIENTE X REVISAR', branch: 'BODEGA', includeAllSubfolders: true }
  ],
  // Existing LIVE destination folders (NEVER creates duplicates; NEVER mixes Matriz into Sucursal!)
  DEST_FOLDERS: {
    SUCURSAL_APARTADO: '15DIV4F-iL_5w_4LTsUmdh8u5WxfpHzhV',  // SUCURSAL ACC.APARTADO (live)
    MATRIZ_APARTADO: '1ZxYv1JWPZ9DQrwG_etltw8l7blzU9S70',    // MATRIZ ACC.APARTADO (live)
    VENTAS_SUCURSAL: '1zrEOWQlHQU-OagTk1mqVPJHlEAPjd60S',    // Ventas Sucursal (live)
    VENTAS_MATRIZ: '18ZUHqQyoKkXczxIOGRJdnnByeP9BCYYD',      // Ventas Matriz (live)
    SUCURSAL_DISPONIBLE: '12IS15hmhU6ZobxElVWdxUFJuG9mgQFqF', // SUCURSAL ACCESORIO (DESAPARTADO return)
    MATRIZ_DISPONIBLE: '16xD4JiKdQaeNUZbNKtKVbVlqUYrHq5Gq'    // ACC.MATRIZ DISPONIBLE (DESAPARTADO return)
  },
  CATEGORY_HINT_LIST: [
    'AFRICANAS', 'ALAJEROS', 'ANIMALES', 'BOTONES', 'CANDELABROS', 'CARACOLES',
    'COJIN', 'TAPETES', 'CUADROS', 'ELEFANTES', 'ESPEJOS', 'FRUTAS',
    'JARRONES', 'FLOREROS', 'MACETAS', 'LAMPARAS', 'PANTALLAS', 'MARIPOSAS',
    'PORTARETRATO', 'ONIX', 'COLGAR', 'VARIEDAD', 'VELAS',
    'CONEJOS', 'GATOS', 'JIRAFAS', 'OSOS', 'PERROS', 'CEREZAS', 'MANZANAS', 'PINAS'
  ],
  CATEGORY_ALIASES: {
    animales: ['animales', 'conejos', 'gatos', 'jirafas', 'osos', 'perros', 'buhos', 'venados', 'aves'],
    frutas: ['frutas', 'cerezas', 'manzanas', 'pinas', 'peras', 'sandias'],
    jarrones: ['jarrones', 'floreros', 'macetas'],
    floreros: ['floreros', 'jarrones', 'macetas'],
    lamparas: ['lamparas', 'pantallas'],
    pantallas: ['pantallas', 'lamparas']
  },
  SKIP_FOLDER_REGEX: /(apartad|liquidac|ventas|vendid|editadas|respaldo|backup|ganancias|santa\s*ana)/i,
  GEMINI_MODELS: ['gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-flash-latest'],
  ERP_WEBHOOK_URL: 'https://muebles-artesanias-erp.onrender.com/api/audit/ingest-webhook'
};

function norm_(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectBranchFromEmail_(senderEmail, subject, body) {
  const hay = norm_(senderEmail + ' ' + subject + ' ' + body);
  const compactDigits = hay.replace(/\D+/g, '');
  const matchAny = function (keys) {
    return keys.some(function (k) {
      const nk = norm_(k);
      if (/^\d+$/.test(nk)) return compactDigits.indexOf(nk) !== -1;
      return hay.indexOf(nk) !== -1;
    });
  };
  const isM = matchAny(CONFIG.BRANCH_SIGNATURES.MATRIZ);
  const isS = matchAny(CONFIG.BRANCH_SIGNATURES.SUCURSAL);
  if (isM && !isS) return 'MATRIZ';
  if (isS && !isM) return 'SUCURSAL';
  return ''; // Ambiguous or neither → defer to Gemini / matched Drive folder origin
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function formatReceiptMx_(dateObj) {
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

function shrinkAttachmentBlob_(blob) {
  // Always keep prompt image under ~2.5 MB; if huge raw JPEG/PNG, rely on as-is only if safe
  const bytes = blob.getBytes();
  if (bytes.length > 4 * 1024 * 1024) {
    throw new Error('Adjunto demasiado grande (' + Math.round(bytes.length / 1024) + ' KB > 4 MB).');
  }
  return {
    mime_type: blob.getContentType() || 'image/jpeg',
    data: Utilities.base64Encode(bytes)
  };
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
      lastErr = model + ' HTTP ' + code + ': ' + raw.slice(0, 200);
      if (code === 401 || code === 403) break; // bad API key, no point retrying other models
    }
  }
  throw new Error('Gemini Vision falló: ' + lastErr);
}

function classifyAttachmentWithGemini_(imageBlob, subject, body, senderEmail) {
  const prompt = [
    'Eres el clasificador de inventario de A.D.G. Muebles & Artesanías.',
    'Analiza el asunto, cuerpo del correo y la foto adjunta (muchos archivos se llaman WhatsApp Image, así que clasifica por lo que VES en la foto).',
    'Responde EXCLUSIVAMENTE JSON válido con esta forma:',
    '{',
    '  "is_inventory_movement": true,',
    '  "status": "APARTADO",',
    '  "branch": "SUCURSAL",',
    '  "nota": "",',
    '  "sku": "",',
    '  "item_code_digits": "",',
    '  "categories": ["JARRONES"],',
    '  "short_description": "",',
    '  "keywords": []',
    '}',
    'Reglas:',
    '- "is_inventory_movement": true SOLO si el correo reporta un apartado, desapartado, venta, liquidación o producto vendido.',
    '- "status": "DESAPARTADO" si dice desapartado / cancela apartado / libera apartado / regresa a stock; "APARTADO" si dice apartado / A/c / separa / reserva; "LIQUIDADO" si dice venta / vendido / liquidado / liquidación / pagado.',
    '- "branch": "MATRIZ" si el remitente o texto indica Matriz/Av. Juárez/Atotonilco; "SUCURSAL" si indica Sucursal/Xicohténcatl/Apizaco/Araceli; vacío "" si NO está claro.',
    '- "nota": solo dígitos/código de la nota (ej. "0510"), vacío si no aparece.',
    '- "sku": clave/SKU si aparece (ej. "COM-01TUL" o "#163").',
    '- "item_code_digits": dígitos del código de artículo si se ve en la foto (ej. "163" si dice "#163"), NO confundir con precio "$590".',
    '- "categories": 1 a 3 categorías MÁS probables elegidas EXACTAMENTE de esta lista: ' + CONFIG.CATEGORY_HINT_LIST.join(', ') + '.',
    '- "keywords": 2 a 5 palabras en español para describir lo visible (ej. ["elefante", "dorado", "trio"]).',
    'Remitente: ' + senderEmail,
    'Asunto: ' + subject,
    'Texto: ' + String(body || '').slice(0, 500)
  ].join('\n');

  return callGeminiJson_([
    { text: prompt },
    { inline_data: shrinkAttachmentBlob_(imageBlob) }
  ]);
}

function expandCategoryTokens_(categories) {
  const out = [];
  const add = function (t) {
    const n = norm_(t).replace(/\s+/g, '');
    if (n && out.indexOf(n) === -1) out.push(n);
  };
  (categories || []).forEach(function (c) {
    const k = norm_(c).replace(/\s+/g, '');
    add(k);
    if (CONFIG.CATEGORY_ALIASES[k]) {
      CONFIG.CATEGORY_ALIASES[k].forEach(add);
    }
  });
  if (!out.length) add('variedad');
  return out;
}

/**
 * Collects live stock candidates across ALL 8 configured active roots (Santa Ana excluded!).
 * Returns { matched: [...], fallback: [...] } so Phase 1 checks exact/aliased category folders
 * first, and Phase 2 checks flat uncategorized pools (ACC DE TIENDA DE MAT, SUC. REJAS, VARIEDAD,
 * and ACC. PENDIENTE X REVISAR) only if Phase 1 finds no visual match.
 */
function collectCategoryCandidates_(branchHint, categories) {
  const catTokens = expandCategoryTokens_(categories);

  const orderedRoots = CONFIG.ACTIVE_STOCK_FOLDERS.slice().sort(function (a, b) {
    if (a.branch === branchHint && b.branch !== branchHint) return -1;
    if (b.branch === branchHint && a.branch !== branchHint) return 1;
    return 0;
  });

  const matched = [];
  const fallback = [];
  const seenIds = {};

  function pushFile_(f, rootMeta, labelPath, outArr) {
    const fid = f.getId();
    if (seenIds[fid]) return;
    const mime = f.getMimeType() || '';
    if (!/^image\//i.test(mime)) return;
    seenIds[fid] = true;
    outArr.push({
      fileObj: f,
      id: fid,
      name: f.getName(),
      folderPath: labelPath,
      rootBranch: rootMeta.branch,
      size: f.getSize()
    });
  }

  function walkFiles_(folder, rootMeta, catName, outArr, depth, maxCount) {
    if (depth > 3 || outArr.length >= maxCount) return;
    const files = folder.getFiles();
    while (files.hasNext() && outArr.length < maxCount) {
      pushFile_(files.next(), rootMeta, rootMeta.name + ' / ' + catName + (depth > 0 ? ' / ' + folder.getName() : ''), outArr);
    }
    const subs = folder.getFolders();
    while (subs.hasNext() && outArr.length < maxCount) {
      const sub = subs.next();
      if (CONFIG.SKIP_FOLDER_REGEX.test(sub.getName())) continue;
      walkFiles_(sub, rootMeta, catName, outArr, depth + 1, maxCount);
    }
  }

  orderedRoots.forEach(function (rootMeta) {
    try {
      const rootFolder = DriveApp.getFolderById(rootMeta.id);

      // Flat-image roots (e.g. ACC DE TIENDA DE MAT, ACC.QUE SE LLEVO DE SUC. REJAS)
      if (rootMeta.allowRootImages) {
        const rootFiles = rootFolder.getFiles();
        while (rootFiles.hasNext() && fallback.length < 180) {
          pushFile_(rootFiles.next(), rootMeta, rootMeta.name, fallback);
        }
      }

      const subFolders = rootFolder.getFolders();
      while (subFolders.hasNext()) {
        const sf = subFolders.next();
        const sName = sf.getName();
        if (CONFIG.SKIP_FOLDER_REGEX.test(sName)) continue;
        const nCompact = norm_(sName).replace(/\s+/g, '');
        const hit = catTokens.some(function (tok) {
          const stem = tok.slice(0, Math.min(tok.length, 6));
          return stem.length >= 3 && nCompact.indexOf(stem) !== -1;
        });
        if (hit) {
          walkFiles_(sf, rootMeta, sName.trim(), matched, 0, 240);
        } else if (rootMeta.includeAllSubfolders || nCompact.indexOf('variedad') !== -1) {
          walkFiles_(sf, rootMeta, sName.trim(), fallback, 0, 180);
        }
      }
    } catch (e) {
      Logger.log('No se pudo leer raíz ' + rootMeta.name + ': ' + e.message);
    }
  });

  return { matched: matched, fallback: fallback };
}

function scoreCandidate_(fileMeta, info) {
  const hay = norm_(fileMeta.name + ' ' + fileMeta.folderPath);
  let score = 0;
  if (info.branch && fileMeta.rootBranch === info.branch) score += 2;
  const sku = norm_(info.sku).replace(/^#/, '');
  if (sku && sku.length >= 2 && hay.indexOf(sku) !== -1) score += 10;
  const code = String(info.item_code_digits || '').trim();
  if (code && new RegExp('(^|[^0-9])' + code + '([^0-9]|$)').test(hay)) score += 7;
  (info.keywords || []).forEach(function (kw) {
    const k = norm_(kw);
    if (k.length >= 3 && hay.indexOf(k) !== -1) score += 3;
  });
  return score;
}

function getLightBlobPart_(fileMeta) {
  // Prefer lightweight Drive thumbnail (~15-30 KB PNG) so Gemini never hits payload limits!
  try {
    const thumb = fileMeta.fileObj.getThumbnail();
    if (thumb && thumb.getBytes().length > 500) {
      return {
        mime_type: thumb.getContentType() || 'image/png',
        data: Utilities.base64Encode(thumb.getBytes())
      };
    }
  } catch (e) {}
  // Safe raw fallback only for small files
  if (fileMeta.size > 0 && fileMeta.size <= CONFIG.MAX_RAW_FALLBACK_BYTES) {
    try {
      const b = fileMeta.fileObj.getBlob();
      return {
        mime_type: b.getContentType() || 'image/jpeg',
        data: Utilities.base64Encode(b.getBytes())
      };
    } catch (e) {}
  }
  return null;
}

function matchPoolWithGemini_(pool, attachPart, info, maxBatches, phaseLabel) {
  if (!pool.length) return { file: null, confidence: 0, reason: phaseLabel + ': pool vacío' };
  const scored = pool.map(function (item) {
    return { item: item, score: scoreCandidate_(item, info) };
  }).sort(function (a, b) { return b.score - a.score; });

  // Exact unique SKU/filename shortcut (if ever named properly)
  if (scored[0].score >= 10 && (scored.length === 1 || scored[0].score - scored[1].score >= 4)) {
    return { file: scored[0].item.fileObj, meta: scored[0].item, confidence: 0.96, reason: phaseLabel + ': coincidencia exacta por SKU/nombre' };
  }

  const maxCheck = Math.min(scored.length, CONFIG.THUMB_BATCH_SIZE * maxBatches);
  let bestMiss = { conf: 0, reason: phaseLabel + ': ninguna candidata superó el umbral.' };

  for (let start = 0; start < maxCheck; start += CONFIG.THUMB_BATCH_SIZE) {
    const slice = scored.slice(start, start + CONFIG.THUMB_BATCH_SIZE);
    const parts = [
      {
        text: [
          'Compara la PRIMERA imagen (adjunto del correo) contra las miniaturas numeradas.',
          'Muchos archivos se llaman WhatsApp Image, así que compara EXCLUSIVAMENTE el producto físico (forma, color, base, cantidad de piezas, textura).',
          'Responde EXCLUSIVAMENTE JSON válido: { "match_index": -1, "confidence": 0.0, "reason": "" }',
          'Usa match_index = -1 si ninguna muestra exactamente el mismo producto.'
        ].join('\n')
      },
      { inline_data: attachPart }
    ];

    const valid = [];
    slice.forEach(function (c) {
      const part = getLightBlobPart_(c.item);
      if (!part) return;
      const idx = valid.length;
      valid.push(c.item);
      parts.push({ text: 'Candidata ' + idx + ' [' + c.item.folderPath + ' / ' + c.item.name + ']' });
      parts.push({ inline_data: part });
    });

    if (!valid.length) continue;

    const res = callGeminiJson_(parts);
    const idx = Number(res.match_index);
    const conf = Number(res.confidence || 0);
    if (idx >= 0 && idx < valid.length && conf >= CONFIG.MIN_MATCH_CONFIDENCE) {
      const winner = valid[idx];
      return { file: winner.fileObj, meta: winner, confidence: conf, reason: phaseLabel + ': ' + (res.reason || 'coincidencia visual por miniatura') };
    }
    if (conf > bestMiss.conf) {
      bestMiss = { conf: conf, reason: phaseLabel + ': ' + (res.reason || ('mejor descarte ' + conf.toFixed(2))) };
    }
  }

  return { file: null, confidence: bestMiss.conf, reason: bestMiss.reason };
}

/**
 * Phase 3 (REPORT-ONLY, zero deletes/moves): metadata search across the rest of Drive
 * if neither Phase 1 nor Phase 2 matched in active stock. Skips Santa Ana/backups/sold folders.
 */
function reportDriveWideHint_(info) {
  const token = String(info.sku || info.item_code_digits || '').replace(/^#/, '').replace(/['"\\]/g, '').trim();
  if (token.length < 3) return;
  try {
    const q = "trashed = false and mimeType contains 'image/' and name contains '" + token + "'";
    const files = DriveApp.searchFiles(q);
    let shown = 0;
    while (files.hasNext() && shown < 3) {
      const f = files.next();
      const parents = f.getParents();
      const pName = parents.hasNext() ? parents.next().getName() : '(raíz)';
      if (CONFIG.SKIP_FOLDER_REGEX.test(pName)) continue;
      Logger.log('  🔎 Pista en Drive (SOLO AVISO, NO movido): "' + f.getName() + '" | carpeta="' + pName + '" | id=' + f.getId());
      shown++;
    }
  } catch (e) {
    Logger.log('  (Aviso Phase 3 omitido: ' + e.message + ')');
  }
}

function findMatchingStockFile_(attachmentBlob, info) {
  const pools = collectCategoryCandidates_(info.branch || 'SUCURSAL', info.categories || []);
  Logger.log('  → Categorías buscadas: ' + JSON.stringify(info.categories || []) + ' | Fase 1 (categorías): ' + pools.matched.length + ' | Fase 2 (planas/VARIEDAD/pendiente): ' + pools.fallback.length);
  if (!pools.matched.length && !pools.fallback.length) {
    reportDriveWideHint_(info);
    return { file: null, confidence: 0, reason: 'Sin fotos en las 8 carpetas activas para ' + JSON.stringify(info.categories || []) };
  }

  const attachPart = shrinkAttachmentBlob_(attachmentBlob);

  // Phase 1: Matched category subfolders across all live stock roots
  const r1 = matchPoolWithGemini_(pools.matched, attachPart, info, CONFIG.MAX_BATCHES_PER_ATT, 'Fase1');
  if (r1.file) return r1;

  // Phase 2: Flat pools (ACC DE TIENDA DE MAT, SUC. REJAS), VARIEDAD & ACC. PENDIENTE X REVISAR
  if (pools.fallback.length) {
    const r2 = matchPoolWithGemini_(pools.fallback, attachPart, info, CONFIG.MAX_FALLBACK_BATCHES, 'Fase2');
    if (r2.file) return r2;
    reportDriveWideHint_(info);
    return r2.confidence >= r1.confidence ? r2 : r1;
  }

  // Phase 3: Report-only hint across the rest of Drive (NEVER trashes or moves!)
  reportDriveWideHint_(info);
  return r1;
}

/**
 * Searches inside the branch's APARTADO folder to locate an item being released (DESAPARTADO).
 * Uses exact NOTA number shortcut first (instant, 0 extra Gemini calls) before visual thumbnail matching.
 */
function findMatchingApartadoFile_(attachmentBlob, branch, info, notaClean) {
  const srcId = branch === 'MATRIZ' ? CONFIG.DEST_FOLDERS.MATRIZ_APARTADO : CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO;
  const folder = DriveApp.getFolderById(srcId);
  const fName = folder.getName();
  const pool = [];
  const files = folder.getFiles();
  while (files.hasNext() && pool.length < 200) {
    const f = files.next();
    if (!/^image\//i.test(f.getMimeType() || '')) continue;
    pool.push({
      fileObj: f,
      id: f.getId(),
      name: f.getName(),
      folderPath: fName,
      rootBranch: branch,
      size: f.getSize()
    });
  }
  Logger.log('  → [DESAPARTADO] Buscando en ' + fName + ' | candidatos=' + pool.length + ' | nota=' + (notaClean || 'S/N'));
  if (!pool.length) {
    return { file: null, confidence: 0, reason: 'Sin fotos en ' + fName };
  }
  if (notaClean) {
    const notaDigits = notaClean.replace(/^0+/, '').replace(/[^0-9A-Za-z]/g, '');
    if (notaDigits) {
      const notaRe = new RegExp('(?:nota[\\s_\\-]*)?0*' + notaDigits + '(?:[^0-9]|$)', 'i');
      const notaHits = pool.filter(function (item) { return notaRe.test(item.name); });
      if (notaHits.length === 1) {
        return { file: notaHits[0].fileObj, meta: notaHits[0], confidence: 0.97, reason: 'Coincidencia única por NOTA ' + notaClean + ' en ' + fName };
      }
    }
  }
  const attachPart = shrinkAttachmentBlob_(attachmentBlob);
  return matchPoolWithGemini_(pool, attachPart, info, CONFIG.MAX_FALLBACK_BATCHES, 'ApartadoPool');
}

function resolveDestFolderId_(status, branch) {
  if (status === 'DESAPARTADO') {
    return branch === 'MATRIZ' ? CONFIG.DEST_FOLDERS.MATRIZ_DISPONIBLE : CONFIG.DEST_FOLDERS.SUCURSAL_DISPONIBLE;
  }
  if (status === 'LIQUIDADO') {
    if (branch === 'MATRIZ') {
      return CONFIG.DEST_FOLDERS.VENTAS_MATRIZ || ''; // NEVER route Matriz sales into Sucursal!
    }
    return CONFIG.DEST_FOLDERS.VENTAS_SUCURSAL;
  }
  return branch === 'MATRIZ' ? CONFIG.DEST_FOLDERS.MATRIZ_APARTADO : CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO;
}

/**
 * Stamps a crisp Editorial Luxury top banner directly onto the image pixels via Google Slides API.
 */
function stampTopBannerViaSlides_(imageBlob, meta) {
  const pres = SlidesApp.create('TMP_ADG_STAMP_' + Date.now());
  const presId = pres.getId();
  try {
    const pageW = pres.getPageWidth();
    const pageH = pres.getPageHeight();
    const slide = pres.getSlides()[0];
    slide.getPageElements().forEach(function (el) { el.remove(); });
    slide.getBackground().setSolidFill('#1B1714');

    const bannerH = 62;
    const bar = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, 0, 0, pageW, bannerH);
    bar.getFill().setSolidFill('#1B1714');
    bar.getBorder().setTransparent();

    const line = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, 0, bannerH - 2, pageW, 2);
    line.getFill().setSolidFill('#C9A66B');
    line.getBorder().setTransparent();

    const isApartado = meta.status === 'APARTADO';
    const isDesapartado = meta.status === 'DESAPARTADO';
    const pillText = isDesapartado ? 'DESAPARTADO' : (isApartado ? 'APARTADO' : (meta.status === 'VENDIDO' ? 'VENDIDO' : (meta.status === 'VENTA' ? 'VENTA' : 'LIQUIDADO')));
    const pillW = isDesapartado ? 156 : 136;
    const textX = 16 + pillW + 12;
    const pill = slide.insertShape(SlidesApp.ShapeType.ROUND_RECTANGLE, 16, 13, pillW, 36);
    pill.getFill().setSolidFill(isDesapartado ? '#1F5B2E' : (isApartado ? '#C9A66B' : '#7B1E24'));
    pill.getBorder().setTransparent();
    const pTxt = pill.getText();
    pTxt.setText(pillText);
    pTxt.getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(isDesapartado ? 13 : 14)
      .setBold(true)
      .setForegroundColor(isApartado ? '#1B1714' : '#F8F5F0');
    pill.getText().getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.CENTER);
    pill.setContentAlignment(SlidesApp.ContentAlignment.MIDDLE);

    const notaTxt = meta.nota ? ('NOTA ' + meta.nota) : 'NOTA S/N';
    const skuTxt = meta.sku ? ('SKU: ' + meta.sku) : (meta.short_description ? meta.short_description.slice(0, 28) : 'SIN SKU');
    const titleBox = slide.insertTextBox(notaTxt + '  |  ' + skuTxt, textX, 7, 410, 24);
    titleBox.getText().getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(14)
      .setBold(true)
      .setForegroundColor('#F8F5F0');

    const subBox = slide.insertTextBox((meta.stampPrefix || 'Recibido por correo: ') + meta.receivedAtMx, textX, 30, 430, 22);
    subBox.getText().getTextStyle()
      .setFontFamily('Arial')
      .setFontSize(11)
      .setBold(false)
      .setForegroundColor('#E0C286');

    const brandBox = slide.insertTextBox('A.D.G.\nMUEBLES', pageW - 116, 11, 100, 38);
    brandBox.getText().getTextStyle()
      .setFontFamily('Georgia')
      .setFontSize(11)
      .setBold(true)
      .setForegroundColor('#C9A66B');
    brandBox.getText().getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.END);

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

/**
 * Overwrites an existing Drive file's pixels with the stamped PNG, renames it,
 * and moves it to destFolderId (if provided) IN PLACE via Drive REST API v3.
 * Preserves the original Drive file ID & link — ZERO product photos are trashed!
 */
function replaceImageAndMoveInPlace_(fileObj, stampedBlob, newName, destFolderId) {
  const fileId = fileObj.getId();
  const stampedBytes = stampedBlob.getBytes();
  if (!stampedBytes || stampedBytes.length < 1000) {
    throw new Error('Imagen estampada inválida o vacía (' + (stampedBytes ? stampedBytes.length : 0) + ' bytes).');
  }
  const authHeader = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };

  // Step 1: Replace binary image pixels in-place (preserves file ID & permissions)
  const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId) +
    '?uploadType=media&supportsAllDrives=true&fields=id,size';
  const mediaResp = UrlFetchApp.fetch(uploadUrl, {
    method: 'patch',
    headers: authHeader,
    contentType: 'image/png',
    payload: stampedBytes,
    muteHttpExceptions: true
  });
  const mediaCode = mediaResp.getResponseCode();
  const mediaTxt = mediaResp.getContentText() || '';
  if (mediaCode < 200 || mediaCode >= 300) {
    throw new Error('Drive API media PATCH falló HTTP ' + mediaCode + ': ' + mediaTxt.slice(0, 200));
  }
  const mediaJson = JSON.parse(mediaTxt || '{}');
  if (!mediaJson.id || Number(mediaJson.size || 0) < 1000) {
    throw new Error('Falló la verificación de tamaño tras estampar in-place: ' + mediaTxt.slice(0, 200));
  }

  // Step 2: Rename, set mimeType to image/png, and move folder parents (no Trash!)
  const qs = ['supportsAllDrives=true', 'fields=id,name,webViewLink,parents'];
  if (destFolderId) {
    const oldParents = [];
    let alreadyInDest = false;
    const pIter = fileObj.getParents();
    while (pIter.hasNext()) {
      const pid = pIter.next().getId();
      if (pid === destFolderId) alreadyInDest = true;
      else oldParents.push(pid);
    }
    if (!alreadyInDest) qs.push('addParents=' + encodeURIComponent(destFolderId));
    if (oldParents.length) qs.push('removeParents=' + encodeURIComponent(oldParents.join(',')));
  }

  const metaUrl = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?' + qs.join('&');
  const metaResp = UrlFetchApp.fetch(metaUrl, {
    method: 'patch',
    headers: authHeader,
    contentType: 'application/json',
    payload: JSON.stringify({ name: newName, mimeType: 'image/png' }),
    muteHttpExceptions: true
  });
  const metaCode = metaResp.getResponseCode();
  const metaTxt = metaResp.getContentText() || '';
  if (metaCode < 200 || metaCode >= 300) {
    throw new Error('Drive API metadata/move PATCH falló HTTP ' + metaCode + ': ' + metaTxt.slice(0, 200));
  }
  const metaJson = JSON.parse(metaTxt || '{}');
  return {
    id: metaJson.id || fileId,
    name: metaJson.name || newName,
    url: metaJson.webViewLink || fileObj.getUrl(),
    size: Number(mediaJson.size || stampedBytes.length)
  };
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
  const ignoredLabel = getOrCreateLabel_(CONFIG.LABELS.IGNORED);
  const threads = GmailApp.search(CONFIG.SEARCH_QUERY, 0, CONFIG.MAX_THREADS_PER_RUN);
  Logger.log('[ADG Mover v2.6] DRY_RUN=' + CONFIG.DRY_RUN + ' | Hilos encontrados (solo 2 remitentes): ' + threads.length);

  threads.forEach(function (thread) {
    const msgs = thread.getMessages();
    let threadMoved = false;
    let threadNeedsReview = false;

    msgs.forEach(function (msg) {
      const subject = msg.getSubject() || '';
      const body = msg.getPlainBody() || '';
      const fromRaw = msg.getFrom() || '';
      const m = fromRaw.match(/<([^>]+)>/);
      const senderEmail = (m ? m[1] : fromRaw).trim().toLowerCase();
      const senderName = fromRaw.replace(/<[^>]+>/, '').replace(/"/g, '').trim() || senderEmail;

      // HARD GATE: strictly accept ONLY the 2 authorized store emails
      const senderBranch = CONFIG.ALLOWED_SENDER_BRANCH[senderEmail] || '';
      if (!senderBranch) {
        Logger.log('  ⊘ Omitido (remitente no autorizado): ' + senderEmail + ' | ' + subject);
        return;
      }

      const msgDate = msg.getDate();
      const receivedAtMx = formatReceiptMx_(msgDate);
      const fileStamp = formatReceiptFileStamp_(msgDate);

      const atts = (msg.getAttachments({ includeInlineImages: true }) || []).filter(function (a) {
        if (!/^image\//i.test(a.getContentType() || '')) return false;
        try {
          const sz = (typeof a.getSize === 'function') ? a.getSize() : a.getBytes().length;
          return sz >= CONFIG.MIN_INLINE_IMAGE_BYTES;
        } catch (e) {
          return true;
        }
      });
      if (!atts.length) return;

      atts.forEach(function (att) {
        try {
          const info = classifyAttachmentWithGemini_(att, subject, body, senderEmail);
          Logger.log('[' + senderBranch + ' | ' + subject + '] Clasificación: ' + JSON.stringify(info));
          if (!info || !info.is_inventory_movement) return;

          let notaClean = String(info.nota || '').trim();
          if (!notaClean) {
            const nm = (subject + ' ' + body).match(/(?:nota|folio|n[oº.]?\s*)\s*[:#\-]?\s*([0-9]{2,6})/i);
            if (nm) notaClean = nm[1];
          }
          const combinedTxt = (subject + ' ' + body).toLowerCase();
          const aiStatus = String(info.status || '').toUpperCase();
          const isDesapartado = aiStatus === 'DESAPARTADO' || /\b(desapartad\w*|cancel\w*\s+apartad\w*|liber\w*\s+apartad\w*|regresa\w*\s+a\s+stock)\b/i.test(combinedTxt);
          const isApartado = !isDesapartado && (aiStatus === 'APARTADO' || /\b(apartad|a\/c|separa|reserva)\b/i.test(combinedTxt));
          const routeStatus = isDesapartado ? 'DESAPARTADO' : (isApartado ? 'APARTADO' : 'LIQUIDADO');
          const pillLabel = isDesapartado
            ? 'DESAPARTADO'
            : (isApartado ? 'APARTADO' : (/\bvendid/i.test(combinedTxt) ? 'VENDIDO' : (/\bliquid/i.test(combinedTxt) ? 'LIQUIDADO' : 'VENTA')));

          // Branch is strictly locked to the authorized sender email (zero guessing!)
          const finalBranch = senderBranch;
          const branchSource = 'remitente-autorizado (' + senderEmail + ')';
          info.branch = finalBranch;

          // DESAPARTADO searches inside that branch's APARTADO folder; APARTADO/VENTA/VENDIDO searches active stock!
          const match = isDesapartado
            ? findMatchingApartadoFile_(att, finalBranch, info, notaClean)
            : findMatchingStockFile_(att, info);
          Logger.log('  → Match: ' + (match.file ? match.meta.name + ' (' + match.meta.folderPath + ')' : 'NINGUNO') + ' | conf=' + match.confidence.toFixed(2) + ' | ' + match.reason);

          if (!match.file) {
            threadNeedsReview = true;
            return;
          }

          const notaPart = notaClean ? ('NOTA' + sanitizeFilePart_(notaClean, '')) : 'NOTA_SN';
          const catPart = sanitizeFilePart_((info.categories || [])[0] || '', 'ACC');
          const skuPart = sanitizeFilePart_(info.sku || info.short_description || catPart, 'ITEM');
          const newName = pillLabel + '_' + notaPart + '_' + fileStamp + '_' + finalBranch + '_' + catPart + '_' + skuPart + '.png';

          const destId = resolveDestFolderId_(routeStatus, finalBranch);
          if (!destId) {
            Logger.log('  ⏸ OMITIDO (NO movido): ' + routeStatus + ' de ' + finalBranch + ' sin carpeta destino configurada. Original intacto: "' + match.meta.folderPath + '/' + match.meta.name + '"');
            threadNeedsReview = true;
            return;
          }
          const destFolder = DriveApp.getFolderById(destId);

          if (CONFIG.DRY_RUN) {
            Logger.log('  [DRY_RUN] Rama=' + finalBranch + ' (' + branchSource + ') | Se estamparía "' + pillLabel + ' | NOTA ' + (notaClean || 'S/N') + ' | Recibido por correo: ' + receivedAtMx + '" y movería "' + match.meta.folderPath + '/' + match.meta.name + '" → "' + destFolder.getName() + '/' + newName + '"');
            return;
          }

          const srcBlob = match.file.getBlob();
          const stampedBlob = stampTopBannerViaSlides_(srcBlob, {
            status: pillLabel,
            nota: notaClean,
            sku: info.sku || '',
            short_description: info.short_description || '',
            receivedAtMx: receivedAtMx
          }).setName(newName);

          const moved = replaceImageAndMoveInPlace_(match.file, stampedBlob, newName, destId);
          Logger.log('  ✅ ESTAMPADO Y MOVIDO SIN PAPELERA [' + finalBranch + ' vía ' + branchSource + '] → ' + destFolder.getName() + '/' + moved.name + ' (mismo ID: ' + moved.id + ')');
          threadMoved = true;

          notifyErpOptional_({
            account_email: CONFIG.ACCOUNT_EMAIL,
            account_label: 'Oficial ADG',
            sender_name: senderName,
            sender_email: senderEmail,
            email_subject: subject,
            email_received_at: receivedAtMx,
            status: routeStatus,
            branch: finalBranch,
            nota: notaClean,
            sku: info.sku || '',
            reason: (body || subject).slice(0, 400),
            from_folder: match.meta.folderPath,
            to_folder: destFolder.getName(),
            drive_file_id: moved.id,
            drive_url: moved.url,
            attachment_names: [moved.name],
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
      else thread.addLabel(ignoredLabel);
    }
  });
  return threads.length;
}

function backfillLast30Days() {
  const t0 = Date.now();
  const initial = GmailApp.search(CONFIG.SEARCH_QUERY, 0, 100).length;
  Logger.log('[ADG Backfill 30d] Hilos pendientes (2 remitentes autorizados, últimos 30d): ' + initial);
  if (CONFIG.DRY_RUN) {
    syncGmailToDrive();
    Logger.log('[ADG Backfill 30d] DRY_RUN=true: solo se previsualizó 1 lote (máx ' + CONFIG.MAX_THREADS_PER_RUN + ' hilos).');
    return;
  }
  let runs = 0;
  while (Date.now() - t0 < CONFIG.BACKFILL_MAX_RUNTIME_MS) {
    const processed = syncGmailToDrive();
    runs++;
    if (!processed) break;
  }
  const after = GmailApp.search(CONFIG.SEARCH_QUERY, 0, 100).length;
  Logger.log('[ADG Backfill 30d] Lotes corridos: ' + runs + ' | Hilos pendientes restantes: ' + after);
}

function retryAdgRevisar() {
  const reviewLabel = getOrCreateLabel_(CONFIG.LABELS.REVIEW);
  const query = '(from:adgmuebles.apizaco@gmail.com OR from:adgsucursal.apizaco@gmail.com) newer_than:30d has:attachment -in:spam -in:trash label:' + CONFIG.LABELS.REVIEW + ' -label:' + CONFIG.LABELS.MOVED;
  const threads = GmailApp.search(query, 0, 100);
  Logger.log('[ADG Retry] Quitando ' + CONFIG.LABELS.REVIEW + ' de ' + threads.length + ' hilo(s) de los 2 remitentes (últimos 30 días)...');
  threads.forEach(function (t) { t.removeLabel(reviewLabel); });
  backfillLast30Days();
}

/**
 * Retroactively stamps ALL unstamped photos modified within the last 30 days
 * already sitting inside MATRIZ ACC.APARTADO and SUCURSAL ACC.APARTADO.
 * Skips anything already prefixed with APARTADO_, VENTA_, LIQUIDADO_, or TEST_STAMP_.
 */
function stampExistingApartadosLast30Days() {
  const cutoffMs = Date.now() - (30 * 24 * 60 * 60 * 1000);
  const targets = [
    { branch: 'MATRIZ', id: CONFIG.DEST_FOLDERS.MATRIZ_APARTADO },
    { branch: 'SUCURSAL', id: CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO }
  ];
  const alreadyStampedRe = /^(APARTADO|DESAPARTADO|VENTA|VENDIDO|LIQUIDADO|TEST_STAMP)_/i;
  let found = 0;
  let stamped = 0;

  targets.forEach(function (t) {
    const folder = DriveApp.getFolderById(t.id);
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      const mime = f.getMimeType() || '';
      if (!/^image\//i.test(mime)) continue;
      const name = f.getName() || '';
      if (alreadyStampedRe.test(name)) continue;
      const updated = f.getLastUpdated();
      if (!updated || updated.getTime() < cutoffMs) continue;

      found++;
      const stampMx = formatReceiptMx_(updated);
      const fileStamp = formatReceiptFileStamp_(updated);
      const notaMatch = name.match(/(?:nota[\s\-_]*)([0-9]{2,6})/i);
      const notaClean = notaMatch ? notaMatch[1] : '';
      const notaPart = notaClean ? ('NOTA' + notaClean) : 'NOTA_SN';
      const baseSlug = sanitizeFilePart_(name.replace(/\.[^.]+$/, ''), 'APARTADO');
      const newName = 'APARTADO_' + notaPart + '_' + fileStamp + '_' + t.branch + '_' + baseSlug + '.png';

      if (CONFIG.DRY_RUN) {
        Logger.log('  [DRY_RUN 30d Apartado] ' + folder.getName() + '/' + name + ' → se estamparía "' + stampMx + '" como ' + newName);
        continue;
      }

      const stampedBlob = stampTopBannerViaSlides_(f.getBlob(), {
        status: 'APARTADO',
        nota: notaClean,
        sku: '',
        short_description: name.replace(/\.[^.]+$/, '').slice(0, 28),
        receivedAtMx: stampMx,
        stampPrefix: 'En carpeta APARTADO: '
      }).setName(newName);

      const updatedFile = replaceImageAndMoveInPlace_(f, stampedBlob, newName, '');
      stamped++;
      Logger.log('  ✅ APARTADO 30d ESTAMPADO SIN PAPELERA [' + t.branch + '] → ' + folder.getName() + '/' + updatedFile.name + ' (mismo ID: ' + updatedFile.id + ')');
    }
  });
  Logger.log('[ADG Apartados 30d] Encontrados sin sello (últimos 30d): ' + found + ' | Estampados: ' + stamped + ' (DRY_RUN=' + CONFIG.DRY_RUN + ')');
}

function testBannerStamp() {
  const pools = collectCategoryCandidates_('SUCURSAL', ['AFRICANAS', 'ELEFANTES', 'JARRONES']);
  const list = pools.matched.concat(pools.fallback);
  if (!list.length) throw new Error('No se encontró ninguna imagen en las carpetas activas para probar.');
  const sample = list[0].fileObj;
  const stamped = stampTopBannerViaSlides_(sample.getBlob(), {
    status: 'APARTADO',
    nota: '0510',
    sku: 'PRUEBA-01',
    short_description: list[0].name,
    receivedAtMx: formatReceiptMx_(new Date())
  }).setName('TEST_STAMP_' + formatReceiptFileStamp_(new Date()) + '.png');
  const saved = DriveApp.getFolderById(CONFIG.DEST_FOLDERS.SUCURSAL_APARTADO).createFile(stamped);
  Logger.log('✅ Prueba creada en SUCURSAL ACC.APARTADO: ' + saved.getName() + ' | Origen: ' + list[0].folderPath + '/' + list[0].name + ' | URL: ' + saved.getUrl());
}
