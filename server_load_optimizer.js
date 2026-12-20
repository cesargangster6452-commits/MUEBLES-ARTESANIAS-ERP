/**
 * Load, Route & Nearby-Stock Optimizer for Nissan Pickup Caja Seca
 * A.D.G. Muebles & Artesanías (Base: San Antonio Atotonilco / Tlaloc / Apizaco, Tlaxcala)
 */

const NISSAN_SPECS = {
  vehicle: 'Nissan Pickup Caja Seca',
  capacityM3: 14.5,
  maxWeightKg: 1250,
  maxHeightM: 2.1,
  maxLengthM: 3.2,
  copeteM3: 0.45
};

const PICKUP_SEQUENCE = [
  { key: 'Bodega San Antonio Atotonilco', icon: '🏠', order: 1 },
  { key: 'Bodega Tlaloc', icon: '📦', order: 2 },
  { key: 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)', icon: '🏭', order: 3 },
  { key: 'Sucursal Matriz', icon: '🏢', order: 4 },
  { key: 'Sucursal Centro', icon: '🏬', order: 5 }
];

// Checked in specificity order (specific municipalities BEFORE generic 'tlaxcala' or 'apizaco'; NO generic street names like 'juarez' or 'san francisco')
const ZONE_MATCH_ORDER = [
  { zone: 'Puebla / Regional', rank: 8, patterns: ['puebla', 'cholula', 'texmelucan', 'san martin', 'amozoc', 'apizaco-puebla', 'atlixco'] },
  { zone: 'Calpulalpan / Poniente', rank: 7, patterns: ['calpulalpan', 'nanacamilpa', 'hueyotlipan'] },
  { zone: 'Zacatelco / Sur', rank: 6, patterns: ['zacatelco', 'papalotla', 'xochitecatitla', 'nativitas', 'teolocholco', 'acoman'] },
  { zone: 'Huamantla', rank: 5, patterns: ['huamantla', 'tzompantepec', 'xaloztoc', 'terrenate'] },
  { zone: 'Chiautempan / Santa Ana', rank: 3, patterns: ['chiautempan', 'santa ana', 'tlaltelulco', 'contla', 'texcacoac'] },
  { zone: 'San Antonio Atotonilco / Tlaloc', rank: 1, patterns: ['atotonilco', 'tlaloc', 'ixtacuixtla', 'tepetitla', 'san antonio atotonilco'] },
  { zone: 'Apizaco', rank: 2, patterns: ['apizaco', '2 de abril', 'fatima', 'covadonga', 'yauhquemehcan', 'tetla'] },
  { zone: 'Tlaxcala Capital', rank: 4, patterns: ['tlaxcala centro', 'ocotlan', 'tizatlan', 'loma bonita', 'totolac', 'panotla', 'tlaxcala'] }
];

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferRouteZone(address) {
  const low = norm(address);
  for (const z of ZONE_MATCH_ORDER) {
    if (z.patterns.some((p) => low.includes(p))) {
      return { zone: z.zone, distanceRank: z.rank };
    }
  }
  return { zone: 'Apizaco / Local', distanceRank: 2 };
}

function normalizePickupLocation(rawText, unitFallback) {
  const txt = norm(rawText);
  if (txt.includes('msf') || txt.includes('san francisco') || txt.includes('taller')) {
    return 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)';
  }
  if (txt.includes('tlaloc')) {
    return 'Bodega Tlaloc';
  }
  if (txt.includes('atotonilco') || txt.includes('bodega') || txt.includes('domingo arenas') || txt.includes('oficina')) {
    return 'Bodega San Antonio Atotonilco';
  }
  if (txt.includes('matriz') || txt.includes('2 de abril')) {
    return 'Sucursal Matriz';
  }
  if (txt.includes('centro') || txt.includes('xicoht') || txt.includes('sucursal')) {
    return 'Sucursal Centro';
  }
  return unitFallback === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz';
}

function estimateCargoSpecs(ev) {
  const text = norm(`${ev.title || ''} ${ev.decoracion_detalle || ''} ${ev.item_description || ''}`);
  let weightKg = Number(ev.cargo_weight_kg) || 0;
  let volumeM3 = Number(ev.cargo_volume_m3) || 0;
  let lengthM = Number(ev.cargo_length_m) || 0;
  let heightM = Number(ev.cargo_height_m) || 0;

  // Ignore legacy untouched DB defaults (3.5, 1.9, 1.0) or legacy OCR defaults (length 2.4, height 1.15 with 0 weight)
  const isLegacyDbDefault = Math.abs(volumeM3 - 3.5) < 0.01 && Math.abs(lengthM - 1.9) < 0.01 && Math.abs(heightM - 1.0) < 0.01 && weightKg === 0;
  const isLegacyOcrDefault = Math.abs(lengthM - 2.4) < 0.01 && Math.abs(heightM - 1.15) < 0.01 && weightKg === 0;
  if (isLegacyDbDefault || isLegacyOcrDefault) {
    volumeM3 = 0;
    lengthM = 0;
    heightM = 0;
  }

  let fragile = false;
  let hasGlass = false;

  if (/vidrio|cristal|espejo|luna|vitrina|mesa\s*montse|comedor\s*cesar|onix|marmol|cubierta/.test(text)) {
    fragile = true;
    hasGlass = /vidrio|cristal|espejo|luna|vitrina|montse|cesar|cubierta/.test(text);
  }

  if (weightKg <= 0) {
    if (/comedor.*(8|10)\s*sillas|mesa.*(8|10)/.test(text)) weightKg = 145;
    else if (/comedor|mesa/.test(text)) weightKg = 105;
    else if (/sala|seccional|esquinera|3-2-1|3\s*pzas/.test(text)) weightKg = 120;
    else if (/ropero|closet|guardarropa/.test(text)) weightKg = 95;
    else if (/vitrina|trinchador|buffet|credenza|cantina/.test(text)) weightKg = 78;
    else if (/recamara|base|cama|colchon/.test(text)) weightKg = 80;
    else if (/cabecera/.test(text)) weightKg = 35;
    else if (/buro|zapatera|mesa de centro|taburete|silla\b/.test(text)) weightKg = 22;
    else if (/vidrio|cristal|espejo/.test(text)) weightKg = 18;
    else weightKg = 55;
  }

  if (volumeM3 <= 0) {
    if (/sala|seccional|esquinera/.test(text)) volumeM3 = 4.8;
    else if (/comedor.*(8|10)/.test(text)) volumeM3 = 4.4;
    else if (/comedor/.test(text)) volumeM3 = 3.5;
    else if (/ropero|closet/.test(text)) volumeM3 = 3.2;
    else if (/vitrina|buffet|credenza/.test(text)) volumeM3 = 2.4;
    else if (/recamara|base|cama/.test(text)) volumeM3 = 2.8;
    else if (/buro|zapatera|espejo|vidrio/.test(text)) volumeM3 = 0.4;
    else volumeM3 = 2.5;
  }

  if (lengthM <= 0) {
    if (/comedor.*(8|10)/.test(text)) lengthM = 2.4;
    else if (/sala|seccional/.test(text)) lengthM = 2.2;
    else if (/comedor|mesa|ropero|closet|cama|base/.test(text)) lengthM = 2.0;
    else lengthM = 1.4;
  }

  if (heightM <= 0) {
    if (/ropero|closet/.test(text)) heightM = 2.15;
    else if (/vitrina|librero/.test(text)) heightM = 1.95;
    else if (/cabecera/.test(text)) heightM = 1.45;
    else heightM = 1.05;
  }

  const layFlatRequired = heightM > NISSAN_SPECS.maxHeightM;
  return {
    weightKg: Math.round(weightKg),
    volumeM3: Number(volumeM3.toFixed(2)),
    lengthM: Number(lengthM.toFixed(2)),
    heightM: Number(heightM.toFixed(2)),
    fragile,
    hasGlass,
    layFlatRequired
  };
}

const KNOWN_GLASS_MODELS = ['montse', 'carla', 'onix', 'tepeaca', 'rivera', 'zaragoza', 'mazatlan', 'holanda', 'celis', 'cesar', 'arenero'];

function matchLocalGlassRow(stopTextNorm, localVidrios) {
  // Require an explicit glass model keyword present in BOTH the stop text and the local glass row!
  const matchedModels = KNOWN_GLASS_MODELS.filter((m) => stopTextNorm.includes(m));
  if (!matchedModels.length) return null;

  // Optional dimension hints in stop text (e.g., 160x100, 100x100, 230, 190, 153, 200)
  const dimNums = [...stopTextNorm.matchAll(/\b(100|110|153|160|170|190|197|198|199|200|228|229|230)\b/g)].map((m) => m[1]);

  let best = null;
  let bestScore = 0;
  for (const v of localVidrios) {
    const vHay = norm(`${v.modelo || ''} ${v.para_mesa || ''} ${v.medidas || ''} ${Array.isArray(v.model_keywords) ? v.model_keywords.join(' ') : (v.model_keywords || '')}`);
    const modelHits = matchedModels.filter((m) => vHay.includes(m));
    if (!modelHits.length) continue;

    let score = modelHits.length * 20;
    for (const d of dimNums) {
      if (vHay.includes(d)) score += 15;
    }
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

function buildLoadOptimization({ deliveries = [], transfers = [], vidrios = [], inventory = [], fuelLogs = [], thresholds = {} }) {
  const capacityM3 = Number(thresholds.maxVolM3) > 0 ? Number(thresholds.maxVolM3) : NISSAN_SPECS.capacityM3;
  const maxWeightKg = Number(thresholds.maxWeightKg) > 0 ? Number(thresholds.maxWeightKg) : NISSAN_SPECS.maxWeightKg;
  const minKmPerLiter = Number(thresholds.minKmPerLiter) > 0 ? Number(thresholds.minKmPerLiter) : 7.5;

  const enriched = deliveries.map((ev) => {
    const specs = estimateCargoSpecs(ev);
    const zoneInfo = inferRouteZone(ev.route_zone || ev.address);
    const pickupLocation = normalizePickupLocation(ev.pickup_location || ev.dispatch_origin, ev.unit);
    return {
      ...ev,
      ...specs,
      zone: zoneInfo.zone,
      distanceRank: zoneInfo.distanceRank,
      pickupLocation,
      kind: 'Entrega'
    };
  });

  // Sort stops: nearest from San Antonio Atotonilco first (Stop #1) -> farthest last (Stop #N)
  const routeOrdered = [...enriched].sort((a, b) => a.distanceRank - b.distanceRank || (a.id > b.id ? 1 : -1));
  routeOrdered.forEach((item, idx) => {
    item.stopOrder = idx + 1;
  });

  // 1. Manifest grouped by exact pickup location (ordered from Atotonilco -> Tlaloc -> MSF -> Matriz -> Sucursal)
  const locBuckets = new Map();
  for (const loc of PICKUP_SEQUENCE) {
    locBuckets.set(loc.key, { location: loc.key, icon: loc.icon, order: loc.order, count: 0, totalWeightKg: 0, totalVolM3: 0, items: [] });
  }

  for (const item of routeOrdered) {
    const bucket = locBuckets.get(item.pickupLocation) || locBuckets.get('Sucursal Matriz');
    bucket.items.push({
      id: item.id,
      kind: 'Entrega',
      stopOrder: item.stopOrder,
      title: item.title,
      client: item.client,
      address: item.address,
      zone: item.zone,
      weightKg: item.weightKg,
      volumeM3: item.volumeM3,
      hasGlass: item.hasGlass,
      fragile: item.fragile,
      balanceToCollect: Number(item.balance_to_collect || 0),
      balanceCollected: !!item.balance_collected,
      availabilityStatus: item.driver_availability_status || 'Pendiente'
    });
    bucket.count += 1;
    bucket.totalWeightKg += item.weightKg;
    bucket.totalVolM3 = Number((bucket.totalVolM3 + item.volumeM3).toFixed(2));
  }

  const enrichedTransfers = [];
  for (const trf of transfers) {
    const qty = Math.max(1, Number(trf.quantity) || 1);
    const pickupLocation = normalizePickupLocation(trf.from_location, 'Sucursal');
    const baseSpecs = estimateCargoSpecs({ title: trf.item_description });
    const trfWeight = Math.round(baseSpecs.weightKg * qty);
    const trfVol = Number((baseSpecs.volumeM3 * qty).toFixed(2));
    const zoneInfo = inferRouteZone(trf.to_location);
    const bucket = locBuckets.get(pickupLocation) || locBuckets.get('Sucursal Centro');
    const trfItem = {
      id: trf.id,
      kind: 'Traspaso',
      stopOrder: null,
      title: `${trf.sku ? trf.sku + ' · ' : ''}${trf.item_description} (×${qty})`,
      client: `Destino: ${trf.to_location}`,
      address: trf.to_location,
      zone: zoneInfo.zone,
      weightKg: trfWeight,
      volumeM3: trfVol,
      lengthM: baseSpecs.lengthM,
      heightM: baseSpecs.heightM,
      hasGlass: baseSpecs.hasGlass,
      fragile: baseSpecs.fragile,
      layFlatRequired: baseSpecs.layFlatRequired,
      balanceToCollect: 0,
      balanceCollected: true,
      availabilityStatus: trf.status
    };
    enrichedTransfers.push(trfItem);
    bucket.items.push(trfItem);
    bucket.count += 1;
    bucket.totalWeightKg += trfWeight;
    bucket.totalVolM3 = Number((bucket.totalVolM3 + trfVol).toFixed(2));
  }

  const manifestByLocation = [...locBuckets.values()].filter((b) => b.count > 0);

  // 2. Nissan Pickup LIFO + Weight + Dimensions + Fragility Load Plan
  const fondo = [];
  const centro = [];
  const frentePuerta = [];
  const copete = [];
  const warnings = [];
  const glassRackNotes = [];

  const totalStops = routeOrdered.length;
  for (const item of routeOrdered) {
    const isFirstStop = item.stopOrder === 1 && totalStops > 1;
    const isLastStop = item.stopOrder === totalStops && totalStops > 1;
    let position = 'Centro de caja';
    let rationale = '';

    // NEVER place glass, fragile, or oversized items in Copete!
    if (
      !item.hasGlass &&
      !item.fragile &&
      !item.layFlatRequired &&
      item.weightKg <= 25 &&
      item.volumeM3 <= NISSAN_SPECS.copeteM3 &&
      item.lengthM <= 1.5
    ) {
      position = 'Copete';
      rationale = `Pieza ligera no frágil (${item.weightKg} kg, ${item.volumeM3} m³): proteger con cobija en copete superior.`;
      copete.push({ ...item, position, rationale });
    } else if (isLastStop || (item.weightKg >= 85 && !isFirstStop)) {
      position = 'Hasta atrás (Fondo / Cabina)';
      rationale = isLastStop
        ? `Parada #${item.stopOrder} (última entrega) + ${item.weightKg} kg: cargar primero al fondo contra cabina para mejor balance y LIFO.`
        : `Mueble pesado (${item.weightKg} kg): apoyar contra el fondo para estabilizar la suspensión de la Nissan.`;
      fondo.push({ ...item, position, rationale });
    } else if (isFirstStop || item.weightKg < 50) {
      position = 'Hasta enfrente (Puerta trasera)';
      rationale = isFirstStop
        ? `Parada #1 (${item.zone}): dejar hasta enfrente junto a puerta para descargar primero sin mover el resto.`
        : `Pieza más ligera (${item.weightKg} kg): fácil acceso cerca de la puerta trasera${item.hasGlass ? ' (sujeta en vertical al costado)' : ''}.`;
      frentePuerta.push({ ...item, position, rationale });
    } else {
      position = 'Centro de caja';
      rationale = `Parada #${item.stopOrder} (${item.zone}) · ${item.weightKg} kg · ${item.volumeM3} m³: asegurar con eslingas al centro.`;
      centro.push({ ...item, position, rationale });
    }

    if (item.hasGlass) {
      glassRackNotes.push(`🪞 ${item.title} (${item.client}): transportar vidrio/cristal en vertical sujeto al costado acojinado con cincho (NUNCA en copete ni acostado debajo de muebles).`);
    }
    if (item.layFlatRequired) {
      warnings.push(`📏 Altura > 2.10 m en "${item.title}" (${item.heightM} m): acostar horizontalmente con cobijas y proteger esquinas.`);
    }
    if (item.lengthM > NISSAN_SPECS.maxLengthM) {
      warnings.push(`📐 Largo > 3.20 m en "${item.title}" (${item.lengthM} m): verificar amarre seguro y señalización en compuerta.`);
    }
  }

  // Include active transfers inside loadPlan (centro) and enforce strict LIFO ordering (higher stopOrder loaded deeper)
  for (const trfItem of enrichedTransfers) {
    centro.push({
      ...trfItem,
      position: 'Centro de caja (Traspaso)',
      rationale: `Traspaso interno (${trfItem.weightKg} kg · ${trfItem.volumeM3} m³): asegurar con cinchos para descarga en ${trfItem.address}.`
    });
    if (trfItem.hasGlass) {
      glassRackNotes.push(`🪞 Traspaso ${trfItem.title}: asegurar vidrio en vertical al costado acojinado.`);
    }
  }

  const byLifoDesc = (a, b) => (Number(b.stopOrder) || 0) - (Number(a.stopOrder) || 0);
  fondo.sort(byLifoDesc);
  centro.sort(byLifoDesc);
  frentePuerta.sort(byLifoDesc);

  const transferVol = enrichedTransfers.reduce((a, t) => a + t.volumeM3, 0);
  const transferKg = enrichedTransfers.reduce((a, t) => a + t.weightKg, 0);

  const totalVolM3 = Number((routeOrdered.reduce((a, b) => a + b.volumeM3, 0) + transferVol).toFixed(2));
  const totalWeightKg = Math.round(routeOrdered.reduce((a, b) => a + b.weightKg, 0) + transferKg);
  const pctVolume = Math.round((totalVolM3 / capacityM3) * 100);
  const pctWeight = Math.round((totalWeightKg / maxWeightKg) * 100);

  if (totalVolM3 > capacityM3) {
    warnings.push(`⚠️ Sobrecarga de volumen: ${totalVolM3} m³ supera los ${capacityM3} m³ de la Nissan (${pctVolume}%). Divide en 2 vueltas o coordina apoyo.`);
  }
  if (totalWeightKg > maxWeightKg) {
    warnings.push(`⚠️ Sobrecarga de peso estimado: ${totalWeightKg} kg supera los ${maxWeightKg} kg recomendados (${pctWeight}%).`);
  }

  // 3. Smart Nearby Stock Alerts — STRICTLY Atotonilco / Tlaloc stock ONLY (NEVER Apizaco-only stock, NEVER blind fallback!)
  const nearbyStockAlerts = [];
  const localVidrios = vidrios.filter(
    (v) => v.section === 'existencia' &&
      Number(v.qty_available) > 0 &&
      (Number(v.stock_atotonilco || 0) > 0 || Number(v.stock_tlaloc || 0) > 0)
  );
  const seenAlertKeys = new Set();

  const allStopsToScan = [
    ...routeOrdered.map((d) => ({
      id: d.id,
      title: `${d.title || ''} ${d.decoracion_detalle || ''}`,
      pickup: d.pickupLocation,
      client: d.client
    })),
    ...transfers.map((t) => ({
      id: t.id,
      title: `${t.sku || ''} ${t.item_description || ''}`,
      pickup: normalizePickupLocation(t.from_location, 'Sucursal'),
      client: `Traspaso a ${t.to_location}`
    }))
  ];

  for (const st of allStopsToScan) {
    const low = norm(st.title);
    const mentionsGlassOrTable = /vidrio|cristal|cubierta|montse|cesar|carla|mesa|comedor|onix|tepeaca|rivera|zaragoza|mazatlan|holanda|celis/.test(low);
    const goingToApizaco = st.pickup === 'Sucursal Matriz' || st.pickup === 'Sucursal Centro';

    if (mentionsGlassOrTable && localVidrios.length) {
      const matchedVidrio = matchLocalGlassRow(low, localVidrios);
      if (matchedVidrio) {
        const key = `vid-${st.id}-${matchedVidrio.id}`;
        if (!seenAlertKeys.has(key)) {
          seenAlertKeys.add(key);
          const localQty = Number(matchedVidrio.stock_atotonilco || 0) + Number(matchedVidrio.stock_tlaloc || 0);
          nearbyStockAlerts.push({
            id: key,
            severity: goingToApizaco ? 'high' : 'info',
            type: 'vidrio_local',
            title: `⚡ Vidrio disponible aquí en Atotonilco (${matchedVidrio.modelo} ${matchedVidrio.medidas || ''})`.trim(),
            message: goingToApizaco
              ? `NO vayas hasta Apizaco por este vidrio para "${st.client}": hay ${localQty} pza(s) de "${matchedVidrio.modelo}" (${matchedVidrio.medidas}) aquí en ${matchedVidrio.location_label}.`
              : `Recuerda tomar aquí en ${matchedVidrio.location_label} el vidrio "${matchedVidrio.modelo}" (${matchedVidrio.medidas}, ${localQty} disponibles) antes de salir.`,
            relatedId: st.id,
            localLocation: matchedVidrio.location_label,
            qtyAvailable: localQty
          });
        }
      }
    }

    // Check if furniture planned for pickup in Apizaco is actually in stock in Bodega Atotonilco or Tlaloc
    if (goingToApizaco && inventory.length) {
      const localMatch = inventory.find((inv) => {
        if (/^VID-/i.test(String(inv.sku || ''))) return false;
        const localQty = Number(inv.stock_bodega || 0) + Number(inv.stock_tlaloc || 0);
        if (localQty <= 0) return false;
        const skuOk = inv.sku && low.includes(norm(inv.sku));
        const descWords = norm(inv.description || '').split(/\s+/).filter((w) => w.length >= 4 && !/^(para|color|madera|mueble|comedor)$/.test(w));
        const nameOk = descWords.length >= 2 && descWords.slice(0, 2).every((w) => low.includes(w));
        return skuOk || nameOk;
      });
      if (localMatch) {
        const key = `inv-${st.id}-${localMatch.sku}`;
        if (!seenAlertKeys.has(key)) {
          seenAlertKeys.add(key);
          const locName = Number(localMatch.stock_bodega || 0) > 0 ? 'Bodega San Antonio Atotonilco' : 'Bodega Tlaloc';
          const qty = Number(localMatch.stock_bodega || 0) + Number(localMatch.stock_tlaloc || 0);
          nearbyStockAlerts.push({
            id: key,
            severity: 'high',
            type: 'bodega_local',
            title: `⚡ Ahorro de viaje: ${localMatch.sku} disponible en ${locName}`,
            message: `En lugar de ir hasta ${st.pickup} (Apizaco) por "${localMatch.description}", tienes ${qty} pza(s) disponibles aquí mismo en ${locName}.`,
            relatedId: st.id,
            localLocation: locName,
            qtyAvailable: qty
          });
        }
      }
    }
  }

  // 4. Route Zone Batching Alerts
  const routeBatchAlerts = [];
  const byZone = new Map();
  for (const item of routeOrdered) {
    if (!byZone.has(item.zone)) byZone.set(item.zone, []);
    byZone.get(item.zone).push(item);
  }
  for (const [zone, list] of byZone.entries()) {
    if (list.length >= 2) {
      routeBatchAlerts.push({
        zone,
        count: list.length,
        clients: list.map((x) => x.client),
        message: `🗺️ Agrupa ${list.length} entregas en zona "${zone}" en una sola vuelta (${list.map((x) => x.client).join(', ')}) para ahorrar gasolina y tiempo.`
      });
    }
  }
  if (routeOrdered.length >= 2 && routeBatchAlerts.length === 0) {
    routeBatchAlerts.push({
      zone: 'Secuencia óptima',
      count: routeOrdered.length,
      clients: routeOrdered.map((x) => x.client),
      message: `🧭 Ruta sugerida saliendo de San Antonio Atotonilco: ${routeOrdered.map((x) => `#${x.stopOrder} ${x.zone} (${x.client})`).join(' → ')}.`
    });
  }

  // 5. Weighted Fuel Efficiency Summary (totalKm / totalLiters)
  let totalKm = 0;
  let kmLiters = 0;
  for (const f of fuelLogs) {
    const start = Number(f.km_start) || 0;
    const end = Number(f.km_end) || 0;
    const liters = Number(f.liters) || 0;
    if (end > start && liters > 0) {
      totalKm += (end - start);
      kmLiters += liters;
    }
  }
  let avgKmPerLiter = 0;
  if (kmLiters > 0 && totalKm > 0) {
    avgKmPerLiter = Number((totalKm / kmLiters).toFixed(2));
  } else {
    const validKml = fuelLogs.filter((f) => Number(f.km_per_liter) > 0);
    if (validKml.length) {
      avgKmPerLiter = Number((validKml.reduce((a, b) => a + Number(b.km_per_liter), 0) / validKml.length).toFixed(2));
    }
  }
  const totalCost = fuelLogs.reduce((a, b) => a + Number(b.cost || 0), 0);
  const totalLiters = Number(fuelLogs.reduce((a, b) => a + Number(b.liters || 0), 0).toFixed(1));
  const fuelSummary = {
    logsCount: fuelLogs.length,
    totalCost,
    totalLiters,
    avgKmPerLiter,
    efficiencyStatus: avgKmPerLiter === 0 ? 'Sin odómetro' : avgKmPerLiter >= 8 ? 'Óptimo' : avgKmPerLiter >= minKmPerLiter ? 'Normal' : 'Revisar consumo',
    tip: avgKmPerLiter > 0 && avgKmPerLiter < minKmPerLiter
      ? `Rendimiento debajo de ${minKmPerLiter} km/L: agrupa recolecciones en Atotonilco/Tlaloc antes de bajar a Apizaco y revisa presión de llantas.`
      : 'Mantén recolecciones de Atotonilco y Taller MSF Tlaloc juntas al inicio del viaje para maximizar km/L.'
  };

  return {
    deliveries: routeOrdered,
    manifestByLocation,
    loadPlan: {
      vehicle: NISSAN_SPECS.vehicle,
      fondo,
      centro,
      frentePuerta,
      copete,
      totalVolM3,
      capacityM3,
      pctVolume,
      totalWeightKg,
      maxWeightKg,
      pctWeight,
      warnings,
      glassRackNotes
    },
    nearbyStockAlerts,
    routeBatchAlerts,
    fuelSummary
  };
}

module.exports = {
  NISSAN_SPECS,
  inferRouteZone,
  normalizePickupLocation,
  estimateCargoSpecs,
  buildLoadOptimization
};
