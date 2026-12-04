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

const ZONE_CATALOG = [
  { zone: 'San Antonio Atotonilco / Tlaloc', rank: 1, patterns: ['atotonilco', 'tlaloc', 'tláloc', 'san francisco', 'ixtacuixtla', 'tepetitla'] },
  { zone: 'Apizaco', rank: 2, patterns: ['apizaco', 'juarez', 'juárez', 'xicohtencatl', 'xicohténcatl', '2 de abril', 'fátima', 'fatima', 'covadonga', 'yauhquemehcan', 'tetla'] },
  { zone: 'Chiautempan / Santa Ana', rank: 3, patterns: ['chiautempan', 'santa ana', 'tlaltelulco', 'contla', 'texcacoac'] },
  { zone: 'Tlaxcala Capital', rank: 4, patterns: ['tlaxcala centro', 'ocotlán', 'ocotlan', 'tizatlan', 'tizatlán', 'loma bonita', 'totolac', 'panotla', 'tlaxcala'] },
  { zone: 'Huamantla', rank: 5, patterns: ['huamantla', 'tzompantepec', 'xaloztoc', 'terrenate'] },
  { zone: 'Zacatelco / Sur', rank: 6, patterns: ['zacatelco', 'papalotla', 'xochitecatitla', 'nativitas', 'teolocholco', 'acoman'] },
  { zone: 'Calpulalpan / Poniente', rank: 7, patterns: ['calpulalpan', 'nanacamilpa', 'hueyotlipan'] },
  { zone: 'Puebla / Regional', rank: 8, patterns: ['puebla', 'cholula', 'texmelucan', 'san martin', 'san martín', 'amozoc', 'apizaco-puebla'] }
];

function inferRouteZone(address) {
  const low = String(address || '').toLowerCase();
  for (const z of ZONE_CATALOG) {
    if (z.patterns.some((p) => low.includes(p))) {
      return { zone: z.zone, distanceRank: z.rank };
    }
  }
  return { zone: 'Apizaco / Local', distanceRank: 2 };
}

function normalizePickupLocation(rawText, unitFallback) {
  const txt = String(rawText || '').toLowerCase();
  if (txt.includes('msf') || txt.includes('san francisco') || txt.includes('taller')) {
    return 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)';
  }
  if (txt.includes('tlaloc') || txt.includes('tláloc')) {
    return 'Bodega Tlaloc';
  }
  if (txt.includes('atotonilco') || txt.includes('bodega') || txt.includes('domingo arenas') || txt.includes('oficina')) {
    return 'Bodega San Antonio Atotonilco';
  }
  if (txt.includes('matriz') || txt.includes('juarez') || txt.includes('juárez')) {
    return 'Sucursal Matriz';
  }
  if (txt.includes('centro') || txt.includes('xicoht') || txt.includes('sucursal')) {
    return 'Sucursal Centro';
  }
  return unitFallback === 'Sucursal' ? 'Sucursal Centro' : 'Sucursal Matriz';
}

function estimateCargoSpecs(ev) {
  const text = `${ev.title || ''} ${ev.decoracion_detalle || ''} ${ev.item_description || ''}`.toLowerCase();
  let weightKg = Number(ev.cargo_weight_kg) || 0;
  let volumeM3 = Number(ev.cargo_volume_m3) || 0;
  let lengthM = Number(ev.cargo_length_m) || 0;
  let heightM = Number(ev.cargo_height_m) || 0;
  let fragile = false;
  let hasGlass = false;

  if (/vidrio|cristal|espejo|luna|vitrina|mesa\s*montse|comedor\s*c[eé]sar|onix|ónix|m[aá]rmol|cubierta/.test(text)) {
    fragile = true;
    hasGlass = /vidrio|cristal|espejo|luna|vitrina|montse|c[eé]sar|cubierta/.test(text);
  }

  if (weightKg <= 0) {
    if (/comedor.*(8|10)\s*sillas|mesa.*(8|10)/.test(text)) weightKg = 145;
    else if (/comedor|mesa/.test(text)) weightKg = 105;
    else if (/sala|seccional|esquinera|3-2-1|3\s*pzas/.test(text)) weightKg = 120;
    else if (/ropero|cl[oó]set|guardarropa/.test(text)) weightKg = 95;
    else if (/vitrina|trinchador|buffet|credenza|cantina/.test(text)) weightKg = 78;
    else if (/rec[aá]mara|base|cama|colch[oó]n/.test(text)) weightKg = 80;
    else if (/cabecera/.test(text)) weightKg = 35;
    else if (/bur[oó]|zapatera|mesa de centro|taburete|silla\b/.test(text)) weightKg = 22;
    else if (/vidrio|cristal|espejo/.test(text)) weightKg = 18;
    else weightKg = 55;
  }

  if (volumeM3 <= 0) {
    if (/sala|seccional|esquinera/.test(text)) volumeM3 = 4.8;
    else if (/comedor.*(8|10)/.test(text)) volumeM3 = 4.4;
    else if (/comedor/.test(text)) volumeM3 = 3.5;
    else if (/ropero|cl[oó]set/.test(text)) volumeM3 = 3.2;
    else if (/vitrina|buffet|credenza/.test(text)) volumeM3 = 2.4;
    else if (/rec[aá]mara|base|cama/.test(text)) volumeM3 = 2.8;
    else if (/bur[oó]|zapatera|espejo|vidrio/.test(text)) volumeM3 = 0.4;
    else volumeM3 = 2.5;
  }

  if (lengthM <= 0) {
    if (/comedor.*(8|10)/.test(text)) lengthM = 2.4;
    else if (/sala|seccional/.test(text)) lengthM = 2.2;
    else if (/comedor|mesa|ropero|cl[oó]set|cama|base/.test(text)) lengthM = 2.0;
    else lengthM = 1.4;
  }

  if (heightM <= 0) {
    if (/ropero|cl[oó]set/.test(text)) heightM = 2.15;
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

function buildLoadOptimization({ deliveries = [], transfers = [], vidrios = [], inventory = [], fuelLogs = [] }) {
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

  for (const trf of transfers) {
    const pickupLocation = normalizePickupLocation(trf.from_location, 'Sucursal');
    const specs = estimateCargoSpecs({ title: trf.item_description });
    const bucket = locBuckets.get(pickupLocation) || locBuckets.get('Sucursal Centro');
    bucket.items.push({
      id: trf.id,
      kind: 'Traspaso',
      stopOrder: null,
      title: `${trf.sku ? trf.sku + ' · ' : ''}${trf.item_description} (×${trf.quantity || 1})`,
      client: `Destino: ${trf.to_location}`,
      address: trf.to_location,
      zone: inferRouteZone(trf.to_location).zone,
      weightKg: specs.weightKg,
      volumeM3: specs.volumeM3,
      hasGlass: specs.hasGlass,
      fragile: specs.fragile,
      balanceToCollect: 0,
      balanceCollected: true,
      availabilityStatus: trf.status
    });
    bucket.count += 1;
    bucket.totalWeightKg += specs.weightKg;
    bucket.totalVolM3 = Number((bucket.totalVolM3 + specs.volumeM3).toFixed(2));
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
    let position = 'Centro';
    let rationale = '';

    if (item.weightKg <= 25 && item.volumeM3 <= NISSAN_SPECS.copeteM3 && !item.layFlatRequired) {
      position = 'Copete';
      rationale = `Pieza ligera (${item.weightKg} kg, ${item.volumeM3} m³): proteger con cobija en copete superior.`;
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
        : `Pieza más ligera (${item.weightKg} kg): fácil acceso cerca de la puerta trasera.`;
      frentePuerta.push({ ...item, position, rationale });
    } else {
      position = 'Centro de caja';
      rationale = `Parada #${item.stopOrder} (${item.zone}) · ${item.weightKg} kg · ${item.volumeM3} m³: asegurar con eslingas al centro.`;
      centro.push({ ...item, position, rationale });
    }

    if (item.hasGlass) {
      glassRackNotes.push(`🪞 ${item.title} (${item.client}): transportar vidrio/cristal en vertical sujeto al costado acojinado con cincho (NUNCA acostado debajo de muebles).`);
    }
    if (item.layFlatRequired) {
      warnings.push(`📏 Altura > 2.10 m en "${item.title}" (${item.heightM} m): acostar horizontalmente con cobijas y proteger esquinas.`);
    }
    if (item.lengthM > NISSAN_SPECS.maxLengthM) {
      warnings.push(`📐 Largo > 3.20 m en "${item.title}" (${item.lengthM} m): verificar amarre seguro y señalización en compuerta.`);
    }
  }

  // Add transfers weight/volume into load totals too
  const transferVol = transfers.reduce((a, t) => a + estimateCargoSpecs({ title: t.item_description }).volumeM3, 0);
  const transferKg = transfers.reduce((a, t) => a + estimateCargoSpecs({ title: t.item_description }).weightKg, 0);

  const totalVolM3 = Number((routeOrdered.reduce((a, b) => a + b.volumeM3, 0) + transferVol).toFixed(2));
  const totalWeightKg = Math.round(routeOrdered.reduce((a, b) => a + b.weightKg, 0) + transferKg);
  const pctVolume = Math.round((totalVolM3 / NISSAN_SPECS.capacityM3) * 100);
  const pctWeight = Math.round((totalWeightKg / NISSAN_SPECS.maxWeightKg) * 100);

  if (totalVolM3 > NISSAN_SPECS.capacityM3) {
    warnings.push(`⚠️ Sobrecarga de volumen: ${totalVolM3} m³ supera los ${NISSAN_SPECS.capacityM3} m³ de la Nissan (${pctVolume}%). Divide en 2 vueltas o coordina apoyo.`);
  }
  if (totalWeightKg > NISSAN_SPECS.maxWeightKg) {
    warnings.push(`⚠️ Sobrecarga de peso estimado: ${totalWeightKg} kg supera los ${NISSAN_SPECS.maxWeightKg} kg recomendados (${pctWeight}%).`);
  }

  // 3. Smart Nearby Stock Alerts (Atotonilco / Tlaloc / VIDRIOS EN EXISTENCIA vs Apizaco)
  const nearbyStockAlerts = [];
  const availVidrios = vidrios.filter((v) => v.section === 'existencia' && Number(v.qty_available) > 0);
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
    const low = st.title.toLowerCase();
    const mentionsGlassOrTable = /vidrio|cristal|cubierta|montse|c[eé]sar|carla|mesa|comedor|onix|ónix/.test(low);
    const goingToApizaco = st.pickup === 'Sucursal Matriz' || st.pickup === 'Sucursal Centro';

    if (mentionsGlassOrTable && availVidrios.length) {
      const matchedVidrio = availVidrios.find((v) => {
        const modelTokens = `${v.modelo || ''} ${v.para_mesa || ''} ${v.model_keywords || ''}`.toLowerCase();
        return ['montse', 'cesar', 'césar', 'carla', 'redonda', 'ovalada', 'centro', '6 sillas', '8 sillas', '4 sillas']
          .some((kw) => low.includes(kw) && modelTokens.includes(kw.replace('é', 'e')));
      }) || (low.includes('vidrio') || low.includes('cristal') ? availVidrios[0] : null);

      if (matchedVidrio) {
        const key = `vid-${st.id}-${matchedVidrio.id}`;
        if (!seenAlertKeys.has(key)) {
          seenAlertKeys.add(key);
          nearbyStockAlerts.push({
            id: key,
            severity: goingToApizaco ? 'high' : 'info',
            type: 'vidrio_local',
            title: `⚡ Vidrio disponible aquí en Atotonilco (${matchedVidrio.modelo})`,
            message: goingToApizaco
              ? `NO vayas hasta Apizaco por este vidrio para "${st.client}": hay ${matchedVidrio.qty_available} pza(s) de "${matchedVidrio.modelo}" (${matchedVidrio.medidas}) aquí en ${matchedVidrio.location_label}.`
              : `Recuerda tomar aquí en ${matchedVidrio.location_label} el vidrio "${matchedVidrio.modelo}" (${matchedVidrio.medidas}, ${matchedVidrio.qty_available} disponibles) antes de salir.`,
            relatedId: st.id,
            localLocation: matchedVidrio.location_label,
            qtyAvailable: matchedVidrio.qty_available
          });
        }
      }
    }

    // Check if an item planned to be picked up in Apizaco (Matriz/Sucursal) is actually in stock in Bodega Atotonilco or Tlaloc
    if (goingToApizaco && inventory.length) {
      const localMatch = inventory.find((inv) => {
        const localQty = Number(inv.stock_bodega || 0) + Number(inv.stock_tlaloc || 0);
        if (localQty <= 0) return false;
        const skuOk = inv.sku && low.includes(String(inv.sku).toLowerCase());
        const descWords = String(inv.description || '').toLowerCase().split(/\s+/).filter((w) => w.length >= 4);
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

  // 5. Fuel efficiency summary
  const validKml = fuelLogs.filter((f) => Number(f.km_per_liter) > 0);
  const avgKmPerLiter = validKml.length
    ? Number((validKml.reduce((a, b) => a + Number(b.km_per_liter), 0) / validKml.length).toFixed(1))
    : 0;
  const totalCost = fuelLogs.reduce((a, b) => a + Number(b.cost || 0), 0);
  const totalLiters = Number(fuelLogs.reduce((a, b) => a + Number(b.liters || 0), 0).toFixed(1));
  const fuelSummary = {
    logsCount: fuelLogs.length,
    totalCost,
    totalLiters,
    avgKmPerLiter,
    efficiencyStatus: avgKmPerLiter === 0 ? 'Sin odómetro' : avgKmPerLiter >= 8 ? 'Óptimo' : avgKmPerLiter >= 7 ? 'Normal' : 'Revisar consumo',
    tip: avgKmPerLiter > 0 && avgKmPerLiter < 7.5
      ? 'Rendimiento debajo de 7.5 km/L: agrupa recolecciones en Atotonilco/Tlaloc antes de bajar a Apizaco y revisa presión de llantas.'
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
      capacityM3: NISSAN_SPECS.capacityM3,
      pctVolume,
      totalWeightKg,
      maxWeightKg: NISSAN_SPECS.maxWeightKg,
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
