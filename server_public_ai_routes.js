const fs = require('fs');
const path = require('path');

module.exports = function registerPublicAiRoutes(app, deps) {
  const { db, upload, getPriceList, detectPriceAnomalies, aiClient, getTlaxcalaTimestampStr } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');
  const nowTs = () => (typeof getTlaxcalaTimestampStr === 'function' ? getTlaxcalaTimestampStr() : new Date().toISOString());

  const DEFAULT_PUBLIC_CONFIG = {
    name: 'Vendedor Público IA (Catálogo Digital)',
    icon: '🛍️',
    enabled: true,
    ai_enabled: true,
    welcomeMessage: 'Consulta nuestros 651 Precios de Tienda oficiales, aparta con 30% o visualiza un mueble en tu habitación.',
    layawayPct: 30,
    whatsappPhone: '',
    maxRecommendations: 6,
    enableTryInRoom: true,
    system_prompt: 'Eres el asesor virtual de ventas de A.D.G. Muebles & Artesanías (Apizaco y San Antonio Atotonilco, Tlaxcala). Responde en 2-3 frases cálidas y claras en español de México. Reglas estrictas: usa ÚNICAMENTE los modelos, claves y Precios de Tienda listados abajo (nunca inventes precios ni existencias), usa siempre "COMEDOR CON N SILLAS" y menciona el porcentaje de apartado configurado.'
  };

  function norm(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function loadPublicAdvisorConfig() {
    let row = null;
    try {
      row = db.prepare("SELECT * FROM agent_configs WHERE agent_id = 'public_advisor'").get();
    } catch (_) {}
    let t = {};
    try { t = row && row.thresholds_json ? JSON.parse(row.thresholds_json) : {}; } catch (_) {}

    const layawayPct = Number(t.layawayPct) >= 5 && Number(t.layawayPct) <= 90 ? Number(t.layawayPct) : DEFAULT_PUBLIC_CONFIG.layawayPct;
    const maxRecommendations = Number(t.maxRecommendations) >= 1 && Number(t.maxRecommendations) <= 12 ? Number(t.maxRecommendations) : DEFAULT_PUBLIC_CONFIG.maxRecommendations;
    const whatsappPhone = String(t.whatsappPhone || '').replace(/\D/g, '');

    return {
      name: (row && row.name) || DEFAULT_PUBLIC_CONFIG.name,
      icon: (row && row.icon) || DEFAULT_PUBLIC_CONFIG.icon,
      enabled: row ? !!row.enabled : true,
      ai_enabled: row ? row.ai_enabled !== 0 : true,
      welcomeMessage: (t.welcomeMessage && String(t.welcomeMessage).trim()) || DEFAULT_PUBLIC_CONFIG.welcomeMessage,
      layawayPct,
      whatsappPhone,
      maxRecommendations,
      enableTryInRoom: t.enableTryInRoom !== false,
      system_prompt: (row && row.system_prompt && row.system_prompt.trim()) || DEFAULT_PUBLIC_CONFIG.system_prompt
    };
  }

  function formatAdgTitle(nombre) {
    const clean = String(nombre || '').trim();
    if (/comedor/i.test(clean) && !/\bcon\b/i.test(clean)) {
      return clean.replace(/(\d+)\s*sillas/i, 'CON $1 SILLAS');
    }
    return clean;
  }

  function getAnomalousSkus(priceList) {
    if (!detectPriceAnomalies) return new Set();
    const res = detectPriceAnomalies(priceList);
    const list = Array.isArray(res) ? res : (Array.isArray(res?.anomalies) ? res.anomalies : []);
    return new Set(list.map((a) => String(a.clave || '').toUpperCase()));
  }

  function resolveSafePublicImagePath(imageUrl) {
    const rel = String(imageUrl || '').trim();
    if (!rel || !rel.startsWith('/')) return null;

    if (rel.startsWith('/uploads/')) {
      const uploadsRoot = path.resolve(__dirname, 'uploads');
      const subRel = rel.replace(/^\/uploads\/+/, '');
      const resolved = path.resolve(uploadsRoot, subRel);
      if (!resolved.startsWith(uploadsRoot + path.sep)) return null;
      return fs.existsSync(resolved) ? resolved : null;
    }

    const publicRoot = path.resolve(__dirname, 'public');
    const resolved = path.resolve(publicRoot, rel.replace(/^\/+/, ''));
    if (!resolved.startsWith(publicRoot + path.sep)) return null;
    return fs.existsSync(resolved) ? resolved : null;
  }

  function buildStockInfo(stockM, stockS, stockB) {
    const total = Number(stockM || 0) + Number(stockS || 0) + Number(stockB || 0);
    if (stockM > 0 && stockS > 0) {
      return { availableStock: total, stockStatus: `Disponible en Matriz (${stockM}) y Sucursal (${stockS})`, branch: 'Sucursal Matriz / Sucursal Centro' };
    }
    if (stockM > 0) {
      return { availableStock: total, stockStatus: `Disponible en Sucursal Matriz (${stockM})`, branch: 'Sucursal Matriz' };
    }
    if (stockS > 0) {
      return { availableStock: total, stockStatus: `Disponible en Sucursal Centro (${stockS})`, branch: 'Sucursal Centro' };
    }
    if (stockB > 0) {
      return { availableStock: total, stockStatus: `Disponible en Bodega Atotonilco / Tlaloc (${stockB})`, branch: 'Bodega San Antonio Atotonilco' };
    }
    return { availableStock: 0, stockStatus: 'Bajo pedido (Taller MSF Tlaloc)', branch: 'Taller MSF (Tlaloc, Tlaxcala)' };
  }

  // =========================================================
  // 0. PUBLIC SAFE CONFIG (Gap #2 — ZERO system_prompt!)
  // =========================================================
  app.get('/api/public/ai-config', (_req, res) => {
    const cfg = loadPublicAdvisorConfig();
    res.json({
      ok: true,
      enabled: cfg.enabled,
      name: cfg.name,
      icon: cfg.icon,
      welcomeMessage: cfg.welcomeMessage,
      layawayPct: cfg.layawayPct,
      whatsappPhone: cfg.whatsappPhone,
      enableTryInRoom: cfg.enableTryInRoom,
      totalOfficialPrices: getPriceList().length
    });
  });

  // =========================================================
  // 1. VENDEDOR PÚBLICO IA 24/7 (LIVE CONFIG + CATALOG + SAL-* + 651 SKUs)
  // =========================================================
  app.post('/api/public/ai-advisor', async (req, res) => {
    const query = String(req.body?.query || '').trim();
    if (!query) {
      return res.status(400).json({ ok: false, error: 'Escribe qué mueble estás buscando.' });
    }

    const cfg = loadPublicAdvisorConfig();
    if (!cfg.enabled) {
      return res.json({
        ok: true,
        paused: true,
        reply: 'El Vendedor Público IA está pausado temporalmente. Contáctanos directo por WhatsApp para cotizar cualquier modelo.',
        recommendations: [],
        ai_used: false
      });
    }

    try {
      db.prepare("UPDATE agent_configs SET runs_count = runs_count + 1, last_run_at = ? WHERE agent_id = 'public_advisor'").run(nowTs());
    } catch (_) {}

    const low = norm(query);
    // Currency-cued budget extraction (so dimensions like "1600 mm" or "160x100" are NOT treated as budget!)
    const budgetMatch =
      query.match(/\$\s*([\d,]{3,7})/) ||
      query.match(/(?:presupuesto|menos\s+de|menor\s+a|hasta|m[aá]ximo|debajo\s+de|tope\s+de)\s*\$?\s*([\d,]{3,7})/i) ||
      query.match(/\b([\d,]{4,7})\s*(?:pesos|mxn)\b/i);
    const maxBudget = budgetMatch ? Number(budgetMatch[1].replace(/,/g, '')) : null;

    const wantCho = low.includes('chocolate') || /\bcho\b/.test(low);
    const wantMel = low.includes('melamina') || /\bmel\b/.test(low);
    const chairsMatch = low.match(/\b(4|6|8|10)\s*sillas?\b/);
    const chairsWanted = chairsMatch ? chairsMatch[1] : null;

    const categoryTerms = [];
    if (low.includes('comedor') || low.includes('mesa')) categoryTerms.push('comedor', 'mesa', 'mes-', 'com-');
    if (low.includes('buffet') || low.includes('credenza') || low.includes('trinchador')) categoryTerms.push('buffet', 'credenza', 'trinchador', 'com-10', 'carla');
    if (low.includes('cabecera')) categoryTerms.push('cabecera', 'cab-');
    if (low.includes('buro')) categoryTerms.push('buro', 'bur-');
    if (low.includes('zapatera')) categoryTerms.push('zapatera', 'zap');
    if (low.includes('librero')) categoryTerms.push('librero', 'lib-');
    if (low.includes('sala') || low.includes('sillon') || low.includes('seccional')) categoryTerms.push('sala', 'sal-', 'seccional', 'houston', 'milan', 'tokio', 'denver');
    if (low.includes('ropero') || low.includes('closet')) categoryTerms.push('ropero', 'closet', 'clo-');
    if (low.includes('vitrina') || low.includes('alacena') || low.includes('despencero')) categoryTerms.push('vitrina', 'alacena', 'despencero', 'vit-');
    if (low.includes('cantina') || low.includes('bar')) categoryTerms.push('cantina', 'bar');
    if (low.includes('tv') || low.includes('entretenimiento')) categoryTerms.push('tv', 'entretenimiento', 'mueble tv');
    if (low.includes('recamara') || low.includes('base') || low.includes('cama')) categoryTerms.push('recamara', 'base', 'bas-', 'cab-');

    const priceList = getPriceList();
    const anomSet = getAnomalousSkus(priceList);
    const liveCatalog = db.prepare("SELECT * FROM catalog_items WHERE folder_status = 'Disponible'").all();
    // Exclude glass rows (VID-*) and apartadas/vendidas from furniture inventory!
    const furnitureInv = db.prepare("SELECT * FROM inventory WHERE UPPER(sku) NOT LIKE 'VID-%'").all()
      .filter((i) => !/\[APARTAD|APARTADA|VENDID/i.test(i.description || ''));

    const stopWords = new Set([
      'busco', 'quiero', 'necesito', 'tienen', 'precio', 'precios', 'para', 'unos', 'unas', 'menos',
      'menor', 'hasta', 'debajo', 'pase', 'como', 'algo', 'mueble', 'muebles', 'porfa', 'favor',
      'con', 'sin', 'que', 'cual', 'cuales', 'cotizar', 'cotizame', 'disponible', 'disponibles',
      'hola', 'buenas', 'tardes', 'dias', 'pesos', 'mxn', 'del', 'las', 'los', 'una', 'uno', 'por'
    ]);
    const tokens = low
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !stopWords.has(w) && !/^\d{4,}$/.test(w));

    const scoredCandidates = [];
    const seenSkus = new Set();

    // 1) Live Disponible catalog_items (price > 0) take precedence!
    for (const c of liveCatalog) {
      const precio = Number(c.price) || 0;
      if (precio <= 0) continue;
      if (maxBudget && precio > maxBudget) continue;
      const hay = norm(`${c.sku || ''} ${c.title || ''} ${c.category || ''} ${c.description || ''}`);
      if (wantCho && !hay.includes('cho') && !hay.includes('chocolate')) continue;
      if (wantMel && !hay.includes('mel') && !hay.includes('melamina')) continue;

      let score = 0;
      let matchedTok = 0;
      if (categoryTerms.length && categoryTerms.some((k) => hay.includes(k))) score += 20;
      for (const tk of tokens) {
        if (hay.includes(tk)) {
          score += 14;
          matchedTok++;
        }
      }
      if (matchedTok === tokens.length && tokens.length >= 2) score += 30;
      if (score > 0 || (categoryTerms.length === 0 && tokens.length === 0 && maxBudget)) {
        const stockM = Number(c.stock_matriz || 0);
        const stockS = Number(c.stock_sucursal || 0);
        const stockB = Number(c.stock_bodega || 0) + Number(c.stock_tlaloc || 0);
        if (stockM + stockS + stockB > 0) score += 10;
        scoredCandidates.push({
          source: 'catalog',
          score: score + 12, // precedence boost for live catalog items
          catalog_id: c.id,
          clave: c.sku || c.id,
          nombre: formatAdgTitle(c.title || c.sku || c.id),
          linea: c.category || 'Catálogo Digital',
          medidas: '',
          precio,
          stockM,
          stockS,
          stockB,
          image_url: c.image_url || ''
        });
        if (c.sku) seenSkus.add(String(c.sku).toUpperCase());
      }
    }

    // 2) Live furniture inventory (especially SAL-* sofas in stock)
    for (const inv of furnitureInv) {
      const skuUp = String(inv.sku || '').toUpperCase();
      if (seenSkus.has(skuUp)) continue;
      const stockM = Number(inv.stock_matriz || 0);
      const stockS = Number(inv.stock_sucursal || 0);
      const stockB = Number(inv.stock_bodega || 0) + Number(inv.stock_tlaloc || 0);
      if (stockM + stockS + stockB <= 0) continue;

      const precio = Number(inv.unit_price || 0);
      if (precio <= 0) continue;
      if (maxBudget && precio > maxBudget) continue;

      const hay = norm(`${inv.sku || ''} ${inv.description || ''} ${inv.category || ''}`);
      let score = 0;
      let matchedTok = 0;
      if (categoryTerms.length) {
        if (categoryTerms.some((k) => hay.includes(k))) score += 20;
        else continue;
      }
      for (const tk of tokens) {
        if (hay.includes(tk)) {
          score += 12;
          matchedTok++;
        }
      }
      if (matchedTok === 0 && !/^SAL-/i.test(skuUp)) continue;
      if (score > 0) {
        const catImg = liveCatalog.find((c) => c.sku && String(c.sku).toUpperCase() === skuUp);
        scoredCandidates.push({
          source: 'inventory',
          score: score + 8,
          catalog_id: catImg ? catImg.id : `INV-${skuUp}`,
          clave: inv.sku,
          nombre: formatAdgTitle(inv.description),
          linea: inv.category || 'Muebles',
          medidas: '',
          precio,
          stockM,
          stockS,
          stockB,
          image_url: catImg ? (catImg.image_url || '') : ''
        });
        seenSkus.add(skuUp);
      }
    }

    // 3) Official 651-SKU Price List (price_list_adg.json)
    const validPrices = priceList.filter((p) => {
      const precio = Number(p.precio) || 0;
      if (precio < 500 || precio > 50000) return false;
      if (anomSet.has(String(p.clave || '').toUpperCase())) return false;
      if (maxBudget && precio > maxBudget) return false;
      return true;
    });

    for (const p of validPrices) {
      const claveUp = String(p.clave || '').toUpperCase();
      if (seenSkus.has(claveUp)) continue;
      const hay = norm(`${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.tipo || ''} ${p.medidas || ''} ${p.observaciones || ''}`);
      if (wantCho && !hay.includes('cho') && !hay.includes('chocolate')) continue;
      if (wantMel && !hay.includes('mel') && !hay.includes('melamina')) continue;

      let score = 0;
      if (categoryTerms.length) {
        if (categoryTerms.some((k) => hay.includes(k))) score += 20;
        else continue;
      }
      if (chairsWanted && (hay.includes(`${chairsWanted} sillas`) || hay.includes(`con ${chairsWanted}`))) {
        score += 18;
      }
      for (const tk of tokens) {
        if (hay.includes(tk)) score += 10;
      }
      if (score > 0 || (categoryTerms.length === 0 && tokens.length === 0 && maxBudget)) {
        const catMatch = liveCatalog.find((c) => c.sku && String(c.sku).toUpperCase() === claveUp);
        const normName = norm(p.nombre || '').slice(0, 14);
        const invMatch = furnitureInv.find((i) =>
          (i.sku && String(i.sku).toUpperCase() === claveUp) ||
          (normName.length >= 6 && norm(i.description || '').includes(normName))
        );
        const stockM = catMatch ? Number(catMatch.stock_matriz || 0) : (invMatch ? Number(invMatch.stock_matriz || 0) : 0);
        const stockS = catMatch ? Number(catMatch.stock_sucursal || 0) : (invMatch ? Number(invMatch.stock_sucursal || 0) : 0);
        const stockB = (catMatch ? (Number(catMatch.stock_bodega || 0) + Number(catMatch.stock_tlaloc || 0)) : 0) ||
          (invMatch ? (Number(invMatch.stock_bodega || 0) + Number(invMatch.stock_tlaloc || 0)) : 0);
        if (stockM + stockS > 0) score += 5;

        scoredCandidates.push({
          source: 'price_list',
          score,
          catalog_id: catMatch ? catMatch.id : `SKU-${p.clave}`,
          clave: String(p.clave || '').trim(),
          nombre: formatAdgTitle(p.nombre || p.clave),
          linea: p.linea || '',
          medidas: p.medidas || '',
          precio: Number(p.precio),
          stockM,
          stockS,
          stockB,
          image_url: catMatch && catMatch.image_url ? String(catMatch.image_url) : ''
        });
      }
    }

    scoredCandidates.sort((a, b) => b.score - a.score || a.precio - b.precio);
    let picked = scoredCandidates.slice(0, cfg.maxRecommendations);

    // Relax finish filter if nothing matched strictly
    if (!picked.length && (wantCho || wantMel)) {
      const relaxed = validPrices.filter((p) => {
        const hay = norm(`${p.clave || ''} ${p.nombre || ''} ${p.linea || ''}`);
        return categoryTerms.length
          ? categoryTerms.some((k) => hay.includes(k))
          : tokens.some((t) => hay.includes(t));
      }).slice(0, cfg.maxRecommendations);
      picked = relaxed.map((p) => ({
        source: 'price_list',
        catalog_id: `SKU-${p.clave}`,
        clave: String(p.clave || '').trim(),
        nombre: formatAdgTitle(p.nombre || p.clave),
        linea: p.linea || '',
        medidas: p.medidas || '',
        precio: Number(p.precio),
        stockM: 0,
        stockS: 0,
        stockB: 0,
        image_url: ''
      }));
    }

    const layPct = cfg.layawayPct;
    const waDigits = cfg.whatsappPhone;

    const recommendations = picked.map((item) => {
      const precio = Number(item.precio);
      const layawayDeposit = Math.round(precio * (layPct / 100));
      const { availableStock, stockStatus, branch } = buildStockInfo(item.stockM, item.stockS, item.stockB);
      const waText = `Hola A.D.G. Muebles, me interesa cotizar/apartar ${item.nombre} (${item.clave}) — Precio de Tienda ${mxn(precio)} MXN (apartado ${layPct}%: ${mxn(layawayDeposit)} MXN). ¿Me confirman disponibilidad y envío?`;
      const whatsappUrl = `https://wa.me/${waDigits}?text=${encodeURIComponent(waText)}`;

      return {
        catalog_id: item.catalog_id,
        clave: item.clave,
        sku: item.clave,
        nombre: item.nombre,
        title: `${item.nombre}${item.linea ? ` (${item.linea})` : ''}`,
        medidas: item.medidas || '',
        precio,
        price: precio,
        layawayPct: layPct,
        layawayDeposit,
        layaway30: layawayDeposit,
        deposit30: layawayDeposit,
        availableStock,
        stock_status: stockStatus,
        stockLabel: stockStatus,
        branch,
        source: item.source,
        image_url: item.image_url || '',
        whatsappUrl,
        whatsapp_url: whatsappUrl
      };
    });

    let reply = recommendations.length
      ? `¡Encontré ${recommendations.length} opción(es) con Precio de Tienda oficial en A.D.G. Muebles${maxBudget ? ` dentro de tu presupuesto de ${mxn(maxBudget)}` : ''}! Puedes apartar cualquiera con el ${layPct}% y coordinar entrega en Apizaco y Tlaxcala.`
      : `No encontré una coincidencia exacta para "${query}", pero contamos con ${validPrices.length} modelos con Precio de Tienda oficial y apartado del ${layPct}%. Prueba buscando por ejemplo "comedor con 6 sillas", "buffet carla", "sala houston" o "cabecera".`;

    let aiUsed = false;
    let model = 'deterministic-catalog';
    const apiKey = process.env.VISION_API_KEY;
    if (cfg.ai_enabled && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const groundedList = recommendations.length
        ? recommendations.map((r) => `- ${r.clave}: ${r.nombre} (${r.medidas || 'medida estándar'}) | Precio de Tienda: ${mxn(r.precio)} MXN | Apartado ${layPct}%: ${mxn(r.layawayDeposit)} MXN | Estado: ${r.stock_status}`).join('\n')
        : 'Sin coincidencias directas de producto; responde como vendedor amable sobre horarios, sucursales (Apizaco y Atotonilco, Tlaxcala), entregas y apartado del ' + layPct + '%.';
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: `${cfg.system_prompt}\nReglas estrictas: usa ÚNICAMENTE los modelos, claves y Precios de Tienda listados abajo (nunca inventes precios ni existencias), usa siempre "COMEDOR CON N SILLAS" y menciona apartado del ${layPct}%.`,
        prompt: `Consulta del cliente: "${query}"\n\nOpciones verificadas:\n${groundedList}`,
        timeoutMs: 8000
      });
      if (aiRes && aiRes.ok && aiRes.text && aiRes.text.trim().length > 15) {
        reply = aiRes.text.trim().slice(0, 600);
        aiUsed = true;
        model = aiRes.model || 'gemini';
      }
    }

    res.json({
      ok: true,
      reply,
      recommendations,
      layawayPct: layPct,
      ai_used: aiUsed,
      model
    });
  });

  // =========================================================
  // 2. "PRUÉBALO EN TU SALA" (GEMINI IMAGE CHAIN + /uploads/ SUPPORT + CLEANUP)
  // =========================================================
  app.post('/api/public/try-in-room', upload.single('room_photo'), async (req, res) => {
    const sku = String(req.body?.sku || '').trim();
    const title = formatAdgTitle(String(req.body?.title || 'Mueble A.D.G.').trim());
    const catalogImageUrl = String(req.body?.image_url || '').trim();

    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Sube una foto de tu sala o comedor para generar la vista previa.' });
    }

    const roomUrl = `/uploads/${path.basename(req.file.path)}`;
    const apiKey = process.env.VISION_API_KEY;

    if (apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiImageEdit) {
      try {
        const roomB64 = fs.readFileSync(req.file.path).toString('base64');
        const parts = [
          {
            text: `Coloca de forma fotorrealista el mueble "${title}"${sku ? ` (${sku})` : ''} de A.D.G. Muebles dentro de esta habitación. Respeta la perspectiva, escala realista, sombras naturales y luz del cuarto. Conserva fielmente el color y acabado original del mueble (si es chocolate CHO, mantenlo café chocolate oscuro liso sin vetas artificiales).`
          },
          { inline_data: { mime_type: req.file.mimetype || 'image/jpeg', data: roomB64 } }
        ];
        const localFurnPath = resolveSafePublicImagePath(catalogImageUrl);
        if (localFurnPath) {
          const ext = path.extname(localFurnPath).toLowerCase();
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          parts.push({ inline_data: { mime_type: mime, data: fs.readFileSync(localFurnPath).toString('base64') } });
        }

        const aiImg = await aiClient.callGeminiImageEdit({
          apiKey,
          parts,
          modelChain: aiClient.IMAGE_MODEL_CHAIN,
          timeoutMs: 18000
        });

        if (aiImg && aiImg.ok && aiImg.imageBase64) {
          // Clean up temporary uploaded room_photo now that inline image is rendered
          try { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch (_) {}
          const dataUrl = `data:${aiImg.imageMimeType || 'image/png'};base64,${aiImg.imageBase64}`;
          return res.json({
            ok: true,
            mode: 'gemini_image',
            image_data_url: dataUrl,
            preview_url: dataUrl,
            room_url: '',
            furniture_url: catalogImageUrl,
            model: aiImg.model || 'gemini-nano-banana-2.1',
            message: `✨ Vista fotorrealista generada con IA para ${title}.`
          });
        }
      } catch (err) {
        console.warn('[Try-In-Room IA] Fallback a composición interactiva:', err.message);
      }
    }

    res.json({
      ok: true,
      mode: 'interactive_composite',
      room_url: roomUrl,
      furniture_url: catalogImageUrl,
      model: null,
      message: `Vista previa interactiva lista para ${title} en tu espacio.`
    });
  });
};
