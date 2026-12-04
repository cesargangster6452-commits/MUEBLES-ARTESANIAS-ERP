const fs = require('fs');
const path = require('path');

module.exports = function registerPublicAiRoutes(app, deps) {
  const { db, upload, getPriceList, detectPriceAnomalies, aiClient } = deps;

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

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
    const publicRoot = path.resolve(__dirname, 'public');
    const resolved = path.resolve(publicRoot, rel.replace(/^\/+/, ''));
    if (!resolved.startsWith(publicRoot + path.sep)) return null;
    return fs.existsSync(resolved) ? resolved : null;
  }

  // =========================================================
  // 1. VENDEDOR IA 24/7 DEL CATÁLOGO PÚBLICO (GEMINI + STOCK REAL)
  // =========================================================
  app.post('/api/public/ai-advisor', async (req, res) => {
    const query = String(req.body?.query || '').trim();
    if (!query) {
      return res.status(400).json({ ok: false, error: 'Escribe qué mueble estás buscando.' });
    }

    const low = query.toLowerCase();
    const budgetMatch = query.match(/\$?\s*([\d,]{4,7})/);
    const maxBudget = budgetMatch ? Number(budgetMatch[1].replace(/,/g, '')) : null;

    const wantCho = low.includes('chocolate') || /\bcho\b/.test(low);
    const wantMel = low.includes('melamina') || /\bmel\b/.test(low);
    const chairsMatch = low.match(/\b(4|6|8|10)\s*sillas?\b/);
    const chairsWanted = chairsMatch ? chairsMatch[1] : null;

    const categoryTerms = [];
    if (low.includes('comedor') || low.includes('mesa')) categoryTerms.push('comedor', 'mesa', 'mes-', 'com-');
    if (low.includes('buffet') || low.includes('credenza') || low.includes('trinchador')) categoryTerms.push('buffet', 'credenza', 'trinchador', 'carla');
    if (low.includes('cabecera')) categoryTerms.push('cabecera', 'cab-');
    if (low.includes('buro') || low.includes('buró')) categoryTerms.push('buro', 'bur-');
    if (low.includes('zapatera')) categoryTerms.push('zapatera', 'zap');
    if (low.includes('librero')) categoryTerms.push('librero', 'lib-');
    if (low.includes('sala') || low.includes('sillon') || low.includes('sillón')) categoryTerms.push('sala', 'sal-');
    if (low.includes('ropero') || low.includes('closet') || low.includes('clóset')) categoryTerms.push('ropero', 'closet', 'clo-');
    if (low.includes('vitrina') || low.includes('alacena') || low.includes('despencero')) categoryTerms.push('vitrina', 'alacena', 'despencero', 'vit-');
    if (low.includes('cantina') || low.includes('bar')) categoryTerms.push('cantina', 'bar');
    if (low.includes('tv') || low.includes('centro de entretenimiento')) categoryTerms.push('tv', 'entretenimiento', 'mueble tv');
    if (low.includes('recamara') || low.includes('recámara') || low.includes('base') || low.includes('cama')) categoryTerms.push('recamara', 'base', 'bas-', 'cab-');

    const priceList = getPriceList();
    const anomSet = getAnomalousSkus(priceList);
    const catalog = db.prepare('SELECT * FROM catalog_items').all();
    const inv = db.prepare('SELECT * FROM inventory').all();

    const stopWords = new Set(['busco', 'quiero', 'necesito', 'tienen', 'precio', 'precios', 'para', 'unos', 'unas', 'menos', 'hasta', 'debajo', 'pase', 'como', 'algo', 'mueble', 'muebles', 'porfa', 'favor']);
    const tokens = low
      .replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stopWords.has(w) && !/^\d{4,}$/.test(w));

    const validPrices = priceList.filter((p) => {
      const precio = Number(p.precio) || 0;
      if (precio < 500 || precio > 50000) return false;
      if (anomSet.has(String(p.clave || '').toUpperCase())) return false;
      if (maxBudget && precio > maxBudget) return false;
      return true;
    });

    const scored = [];
    for (const p of validPrices) {
      const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.medidas || ''} ${p.observaciones || ''}`.toLowerCase();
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
        // Slight boost if physically in stock in Matriz or Sucursal
        const catMatch = catalog.find((c) => c.sku && String(c.sku).toLowerCase() === String(p.clave || '').toLowerCase());
        if (catMatch && (Number(catMatch.stock_matriz) > 0 || Number(catMatch.stock_sucursal) > 0)) {
          score += 5;
        }
        scored.push({ p, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || Number(a.p.precio) - Number(b.p.precio));
    let picked = scored.slice(0, 6).map((s) => s.p);

    // Relax finish filter if nothing matched strictly
    if (!picked.length && (wantCho || wantMel)) {
      const relaxed = validPrices.filter((p) => {
        const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''}`.toLowerCase();
        return categoryTerms.length
          ? categoryTerms.some((k) => hay.includes(k))
          : tokens.some((t) => hay.includes(t));
      });
      picked = relaxed.slice(0, 6);
    }

    const recommendations = picked.map((p) => {
      const clave = String(p.clave || '').trim();
      const nombreFmt = formatAdgTitle(p.nombre || clave);
      const precio = Number(p.precio);
      const layaway30 = Math.round(precio * 0.3);

      const catMatch = catalog.find((c) => c.sku && String(c.sku).toLowerCase() === clave.toLowerCase());
      const normName = String(p.nombre || '').toLowerCase().slice(0, 12);
      const invMatch = inv.find((i) =>
        (i.sku && String(i.sku).toLowerCase() === clave.toLowerCase()) ||
        (normName.length >= 5 && String(i.description || '').toLowerCase().includes(normName) && !/\[APARTAD|VENDID/i.test(i.description || ''))
      );

      // Strictly real stock — NEVER fake stockM = 1 or fake B69.jpg
      const stockM = catMatch ? Number(catMatch.stock_matriz || 0) : (invMatch ? Number(invMatch.stock_matriz || 0) : 0);
      const stockS = catMatch ? Number(catMatch.stock_sucursal || 0) : (invMatch ? Number(invMatch.stock_sucursal || 0) : 0);
      const stockB = invMatch ? (Number(invMatch.stock_bodega || 0) + Number(invMatch.stock_tlaloc || 0)) : 0;

      let stockStatus = 'Bajo pedido (Taller MSF Tlaloc)';
      let branch = 'Taller MSF (Tlaloc, Tlaxcala)';
      if (stockM > 0 && stockS > 0) {
        stockStatus = `Disponible en Matriz (${stockM}) y Sucursal (${stockS})`;
        branch = 'Sucursal Matriz / Sucursal Centro';
      } else if (stockM > 0) {
        stockStatus = `Disponible en Sucursal Matriz (${stockM})`;
        branch = 'Sucursal Matriz';
      } else if (stockS > 0) {
        stockStatus = `Disponible en Sucursal Centro (${stockS})`;
        branch = 'Sucursal Centro';
      } else if (stockB > 0) {
        stockStatus = `Disponible en Bodega Atotonilco / Tlaloc (${stockB})`;
        branch = 'Bodega San Antonio Atotonilco';
      }

      const imageUrl = catMatch && catMatch.image_url ? String(catMatch.image_url) : '';
      const waText = `Hola A.D.G. Muebles, me interesa cotizar/apartar ${nombreFmt} (${clave}) — Precio de Tienda ${mxn(precio)} MXN (apartado 30%: ${mxn(layaway30)} MXN). ¿Me confirman disponibilidad y envío?`;
      const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(waText)}`;

      return {
        catalog_id: catMatch ? catMatch.id : `SKU-${clave}`,
        clave,
        sku: clave,
        nombre: nombreFmt,
        title: `${nombreFmt}${p.linea ? ` (${p.linea})` : ''}`,
        medidas: p.medidas || '',
        precio,
        price: precio,
        layaway30,
        deposit30: layaway30,
        stock_status: stockStatus,
        stockLabel: stockStatus,
        branch,
        image_url: imageUrl,
        whatsapp_url: whatsappUrl
      };
    });

    let reply = recommendations.length
      ? `¡Encontré ${recommendations.length} opción(es) con Precio de Tienda oficial en A.D.G. Muebles${maxBudget ? ` dentro de tu presupuesto de ${mxn(maxBudget)}` : ''}! Puedes apartar cualquiera con el 30% y coordinar entrega en Apizaco y Tlaxcala.`
      : `No encontré una coincidencia exacta para "${query}", pero contamos con ${validPrices.length} modelos con Precio de Tienda oficial. Prueba buscando por ejemplo "comedor con 6 sillas", "buffet carla", "sala" o "cabecera".`;

    let aiUsed = false;
    let model = 'deterministic-catalog';
    const apiKey = process.env.VISION_API_KEY;
    if (recommendations.length && apiKey && !apiKey.startsWith('TU_API_KEY') && aiClient && aiClient.callGeminiText) {
      const groundedList = recommendations
        .map((r) => `- ${r.clave}: ${r.nombre} (${r.medidas || 'medida estándar'}) | Precio de Tienda: ${mxn(r.precio)} MXN | Apartado 30%: ${mxn(r.layaway30)} MXN | Estado: ${r.stock_status}`)
        .join('\n');
      const aiRes = await aiClient.callGeminiText({
        apiKey,
        systemInstruction: 'Eres el asesor virtual de ventas de A.D.G. Muebles & Artesanías (Apizaco y San Antonio Atotonilco, Tlaxcala). Responde en 2-3 frases cálidas y claras en español de México. Reglas estrictas: usa ÚNICAMENTE los modelos, claves y Precios de Tienda listados abajo (nunca inventes precios ni existencias), usa siempre "COMEDOR CON N SILLAS" y menciona que se puede apartar con el 30%.',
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
      ai_used: aiUsed,
      model
    });
  });

  // =========================================================
  // 2. "PRUÉBALO EN TU SALA" (GEMINI NANO-BANANA 2.1 -> FLASH-LITE-IMAGE)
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
          const dataUrl = `data:${aiImg.imageMimeType || 'image/png'};base64,${aiImg.imageBase64}`;
          return res.json({
            ok: true,
            mode: 'gemini_image',
            image_data_url: dataUrl,
            preview_url: dataUrl,
            room_url: roomUrl,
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
