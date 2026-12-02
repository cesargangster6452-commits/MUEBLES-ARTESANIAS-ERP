const fs = require('fs');
const path = require('path');

module.exports = function registerPublicAiRoutes(app, deps) {
  const { db, upload, getPriceList } = deps;

  // Vendedor IA 24/7 del Catálogo Público (busca en 651 precios + 67 catálogo + stock real)
  app.post('/api/public/ai-advisor', (req, res) => {
    const query = String(req.body?.query || '').trim();
    if (!query) return res.status(400).json({ ok: false, error: 'Escribe qué mueble estás buscando.' });

    const low = query.toLowerCase();
    const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

    const budgetMatch = query.match(/\$?\s*([\d,]{4,7})/);
    const maxBudget = budgetMatch ? Number(budgetMatch[1].replace(/,/g, '')) : null;

    const wantCho = low.includes('chocolate') || low.includes('cho');
    const wantMel = low.includes('melamina') || low.includes('mel');

    const keywords = [];
    if (low.includes('comedor') || low.includes('mesa')) keywords.push('mesa', 'comedor', 'mes-', 'ped-');
    if (low.includes('buffet') || low.includes('credenza')) keywords.push('buffet', 'credenza', 'carla');
    if (low.includes('cabecera')) keywords.push('cabecera', 'cab-');
    if (low.includes('buro') || low.includes('buró')) keywords.push('buro', 'bur-');
    if (low.includes('zapatera')) keywords.push('zapatera', 'zap');
    if (low.includes('librero')) keywords.push('librero', 'lib-');
    if (low.includes('sala')) keywords.push('sala', 'sal-');

    const priceList = getPriceList();
    const catalog = db.prepare('SELECT * FROM catalog_items').all();
    const inv = db.prepare('SELECT * FROM inventory').all();

    let matches = priceList.filter((p) => {
      const precio = Number(p.precio) || 0;
      if (precio <= 0 || precio > 80000) return false;
      if (maxBudget && precio > maxBudget) return false;
      const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''} ${p.observaciones || ''}`.toLowerCase();
      if (wantCho && !hay.includes('cho')) return false;
      if (wantMel && !hay.includes('mel')) return false;
      if (keywords.length && !keywords.some((k) => hay.includes(k))) return false;
      return true;
    });

    if (!matches.length) {
      const tokens = low.replace(/[^a-z0-9áéíóúñ\s]/gi, ' ').split(/\s+/).filter((w) => w.length >= 3);
      matches = priceList.filter((p) => {
        const precio = Number(p.precio) || 0;
        if (precio <= 0 || precio > 80000) return false;
        if (maxBudget && precio > maxBudget) return false;
        const hay = `${p.clave || ''} ${p.nombre || ''} ${p.linea || ''}`.toLowerCase();
        return tokens.some((t) => hay.includes(t));
      });
    }

    const recommendations = matches.slice(0, 6).map((p) => {
      const catMatch = catalog.find((c) => c.sku && String(c.sku).toLowerCase() === String(p.clave || '').toLowerCase());
      const invMatch = inv.find((i) => i.description.toLowerCase().includes(String(p.nombre || '').toLowerCase().slice(0, 10)));
      const stockM = catMatch ? Number(catMatch.stock_matriz || 0) : (invMatch ? Number(invMatch.stock_matriz || 0) : 1);
      const stockS = catMatch ? Number(catMatch.stock_sucursal || 0) : (invMatch ? Number(invMatch.stock_sucursal || 0) : 0);
      return {
        catalog_id: catMatch ? catMatch.id : `SKU-${p.clave}`,
        sku: p.clave,
        title: `${p.nombre} (${p.linea || 'ADG'})`,
        medidas: p.medidas || '',
        price: Number(p.precio),
        deposit30: Math.round(Number(p.precio) * 0.3),
        image_url: catMatch ? catMatch.image_url : '/catalog-photos/B69.jpg',
        stockLabel: stockM > 0 ? 'Disponible en Matriz' : stockS > 0 ? 'Disponible en Sucursal Centro' : 'Bajo pedido / Bodega Atotonilco'
      };
    });

    const reply = recommendations.length
      ? `¡Encontré ${recommendations.length} opciones reales en A.D.G. Muebles${maxBudget ? ` por debajo de ${mxn(maxBudget)}` : ''}! Puedes apartar cualquiera con el 30% y programar entrega en Apizaco/Tlaxcala.`
      : `No encontré coincidencia exacta con ese filtro, pero tenemos 651 modelos disponibles. Prueba con "comedor 6 sillas", "buffet carla" o "cabecera".`;

    res.json({ ok: true, reply, recommendations });
  });

  // "Ver en mi espacio" con IA dentro del Lightbox
  app.post('/api/public/try-in-room', upload.single('room_photo'), async (req, res) => {
    const sku = String(req.body?.sku || '').trim();
    const title = String(req.body?.title || 'Mueble A.D.G.').trim();
    const catalogImageUrl = String(req.body?.image_url || '/catalog-photos/B69.jpg').trim();

    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Sube una foto de tu sala o comedor para generar la vista previa.' });
    }

    const roomUrl = `/uploads/${path.basename(req.file.path)}`;

    if (process.env.VISION_API_KEY && !process.env.VISION_API_KEY.startsWith('TU_API_KEY')) {
      try {
        const roomB64 = fs.readFileSync(req.file.path).toString('base64');
        const parts = [
          {
            text: `Coloca de forma fotorrealista el mueble "${title}" (${sku}) de A.D.G. Muebles dentro de esta habitación respetando perspectiva, sombras, luz natural y conservando el color y acabado original del mueble.`
          },
          { inline_data: { mime_type: req.file.mimetype || 'image/jpeg', data: roomB64 } }
        ];
        const localFurnPath = path.join(__dirname, 'public', catalogImageUrl.replace(/^\/+/, ''));
        if (fs.existsSync(localFurnPath)) {
          parts.push({ inline_data: { mime_type: 'image/jpeg', data: fs.readFileSync(localFurnPath).toString('base64') } });
        }
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=${encodeURIComponent(process.env.VISION_API_KEY)}`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
          }),
          signal: AbortSignal.timeout(12000)
        });
        if (resp.ok) {
          const json = await resp.json();
          const imgPart = (json?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData || p.inline_data);
          const inline = imgPart?.inlineData || imgPart?.inline_data;
          if (inline && inline.data) {
            return res.json({
              ok: true,
              mode: 'gemini_ai_render',
              preview_url: `data:${inline.mimeType || inline.mime_type || 'image/png'};base64,${inline.data}`,
              room_url: roomUrl,
              furniture_url: catalogImageUrl
            });
          }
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
      note: 'Vista previa lista en tu espacio.'
    });
  });
};
