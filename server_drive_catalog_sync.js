/**
 * Live Google Drive <-> A.D.G. ERP Catalog Sync & Image Proxy
 * - Scans SUCURSAL ACCESORIO (all 17 category subfolders) & FOTOS SELECIONADAS
 * - Tracks SUCURSAL ACC.APARTADO, MATRIZ ACC.APARTADO, Ventas Sucursal & Ventas Matriz to auto-hide apartados/vendidos
 * - Proxies live Drive images via /api/public/drive-image/:fileId?v=<modifiedMs>
 *   so editing/replacing a file in Drive updates the live catalog automatically.
 * - Triggers via: (1) 10-min cron + boot sync, (2) POST /api/catalog/drive-sync-webhook,
 *   and (3) Admin 1-click POST /api/catalog/sync-drive.
 */
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const DEFAULT_SYNC_CONFIG = {
  // Active stock folders (ADG Santa Ana is explicitly EXCLUDED)
  sucursalAccesorioRootId: process.env.GOOGLE_DRIVE_SUCURSAL_ACCESORIO_ID || '12IS15hmhU6ZobxElVWdxUFJuG9mgQFqF',
  matrizAccesorioRootId: process.env.GOOGLE_DRIVE_MATRIZ_ACCESORIO_ID || '16xD4JiKdQaeNUZbNKtKVbVlqUYrHq5Gq',
  bodegaAccesorioRootId: process.env.GOOGLE_DRIVE_BODEGA_ACCESORIO_ID || '1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W',
  // Sample / reference gallery (NOT active stock -> shows "Consultar / Preguntar disponibilidad" button)
  fotosSeleccionadasId: process.env.GOOGLE_DRIVE_FOTOS_SELECIONADAS_ID || '1vMxESyXaidGaS2RUB8ajW6A5LkQNBPxA',
  // Auto-hide status folders (watched only to mark moved items as Apartado / Vendido)
  apartadosFolderIds: [
    process.env.GOOGLE_DRIVE_SUCURSAL_APARTADOS_ID || '15DIV4F-iL_5w_4LTsUmdh8u5WxfpHzhV',
    process.env.GOOGLE_DRIVE_MATRIZ_APARTADOS_ID || '1ZxYv1JWPZ9DQrwG_etltw8l7blzU9S70'
  ].filter(Boolean),
  liquidacionesFolderIds: [
    process.env.GOOGLE_DRIVE_LIQUIDACIONES_SUCURSAL_ID || '1zrEOWQlHQU-OagTk1mqVPJHlEAPjd60S',
    process.env.GOOGLE_DRIVE_LIQUIDACIONES_MATRIZ_ID || '18ZUHqQyoKkXczxIOGRJdnnByeP9BCYYD'
  ].filter(Boolean),
  extraFolderIds: String(process.env.GOOGLE_DRIVE_CATALOG_EXTRA_FOLDERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
};

const FOLDER_CATEGORY_MAP = [
  [/AFRICANA/i, 'Africanas'],
  [/ALAJER/i, 'Alhajeros'],
  [/ANIMAL/i, 'Figuras de Animales'],
  [/BOTON/i, 'Botones Decorativos'],
  [/CANDELABR/i, 'Candelabros'],
  [/CARACOL/i, 'Caracoles'],
  [/COJIN|TAPET/i, 'Cojines y Tapetes'],
  [/CUADRO/i, 'Cuadros'],
  [/ELEFANT/i, 'Elefantes'],
  [/ESPEJO/i, 'Espejos'],
  [/FRUTA/i, 'Frutas Decorativas'],
  [/JARRON|FLORER|MACETA/i, 'Jarrones y Floreros'],
  [/LAMPAR/i, 'Lámparas'],
  [/MARIPOS/i, 'Mariposas'],
  [/PORTARETRAT/i, 'Portarretratos'],
  [/VELA/i, 'Velas'],
  [/VARIEDAD/i, 'Accesorios y Variedad'],
  [/SELEC/i, 'Selección Destacada']
];

function mapFolderToCategory(folderName = '') {
  const clean = String(folderName || '').trim();
  for (const [re, cat] of FOLDER_CATEGORY_MAP) {
    if (re.test(clean)) return cat;
  }
  return clean ? clean.replace(/\s+SUCURSAL$/i, '').trim() : 'Accesorios Sucursal';
}

function cleanFileTitle(filename = '') {
  const noExt = String(filename || '')
    .replace(/\.(jpg|jpeg|png|webp|gif|heic)$/i, '')
    .replace(/^\d{2}-\d{2}-\d{4}_(APARTADO|LIQUIDADO)_Nota-\d+_[A-Z0-9-]+_/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return noExt || 'Artículo A.D.G.';
}

function parsePriceFromFilename(filename = '') {
  const base = String(filename || '').replace(/\.(jpg|jpeg|png|webp|gif|heic)$/i, '').trim();
  // Match explicit $ price (e.g. $750, $1,250)
  const dollarM = base.match(/\$\s*([0-9][0-9,]{1,6})/);
  if (dollarM) {
    const n = Number(dollarM[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 50 && n <= 200000) return n;
  }
  // Ignore camera / sequence filenames like "DSC 5042", "IMG_1234", "SIN DECORACION 111"
  if (/^(?:DSC|IMG|PXL|DCIM|FOTO|PHOTO|SIN\s+DECORACI[OÓ]N|WHATSAPP)/i.test(base)) return 0;
  const tailM = base.match(/(?:_|\s)(\d{3,5})$/);
  if (tailM) {
    const n = Number(tailM[1]);
    if (Number.isFinite(n) && n >= 100 && n <= 95000 && n !== 2024 && n !== 2025 && n !== 2026) return n;
  }
  return 0;
}

function makeDriveSku(fileId, folderName) {
  const prefix = mapFolderToCategory(folderName)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 3)
    .toUpperCase() || 'DRV';
  const tail = String(fileId || '').replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
  return `DRV-${prefix}-${tail}`;
}

module.exports = function registerDriveCatalogSync(app, deps) {
  const {
    db,
    requireAuth,
    requireAnyPermission,
    getGoogleAuthClient,
    recordActivityAndNotify,
    matchOfficialPriceItem,
    aiClient
  } = deps;

  // Ensure tracking columns and metadata table exist
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_file_id TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_folder_name TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_modified_time TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_price_scanned INTEGER DEFAULT 0"); } catch (_) {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS drive_catalog_sync_meta (
      id TEXT PRIMARY KEY,
      last_run_at TEXT,
      last_trigger TEXT,
      synced_count INTEGER DEFAULT 0,
      created_count INTEGER DEFAULT 0,
      updated_count INTEGER DEFAULT 0,
      archived_count INTEGER DEFAULT 0,
      apartados_count INTEGER DEFAULT 0,
      vendidos_count INTEGER DEFAULT 0,
      folders_scanned INTEGER DEFAULT 0,
      last_error TEXT DEFAULT '',
      details_json TEXT DEFAULT '{}'
    );
  `);

  const PRICE_CACHE_PATH = path.join(__dirname, 'data', 'catalog_price_cache.json');
  let priceCache = {};

  function priceCacheKey(row) {
    const dfid = String(row?.drive_file_id || '').trim();
    if (dfid) return `drv:${dfid}`;
    const img = String(row?.image_url || '').split('?')[0].trim();
    if (img.startsWith('/catalog-photos/')) return `loc:${img}`;
    return '';
  }

  function loadPriceCache() {
    try {
      if (fs.existsSync(PRICE_CACHE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(PRICE_CACHE_PATH, 'utf8'));
        const entries = (raw && typeof raw.entries === 'object') ? raw.entries : (raw && typeof raw === 'object' ? raw : {});
        priceCache = entries || {};
      }
    } catch (err) {
      console.warn('[PriceCache] Load warning:', err.message);
      priceCache = {};
    }
    return priceCache;
  }

  function savePriceCache() {
    try {
      fs.mkdirSync(path.dirname(PRICE_CACHE_PATH), { recursive: true });
      const tmp = `${PRICE_CACHE_PATH}.tmp`;
      const keys = Object.keys(priceCache).sort();
      const sorted = {};
      let pricedCount = 0;
      for (const k of keys) {
        sorted[k] = priceCache[k];
        if (Number(priceCache[k]?.price || 0) > 0) pricedCount += 1;
      }
      fs.writeFileSync(tmp, JSON.stringify({
        updatedAt: new Date().toISOString(),
        totalCached: keys.length,
        pricedCount,
        entries: sorted
      }, null, 2));
      fs.renameSync(tmp, PRICE_CACHE_PATH);
    } catch (err) {
      console.warn('[PriceCache] Save warning:', err.message);
    }
  }

  function hydrateCatalogPricesFromCache() {
    const keys = Object.keys(priceCache);
    if (!keys.length) return { hydrated: 0, marked: 0 };
    let hydrated = 0;
    let marked = 0;
    try {
      const rows = db.prepare(`
        SELECT id, title, description, price, image_url, drive_file_id, drive_price_scanned
        FROM catalog_items
        WHERE (drive_file_id IS NOT NULL AND drive_file_id != '') OR image_url LIKE '/catalog-photos/%'
      `).all();
      const updFull = db.prepare(`
        UPDATE catalog_items
        SET price = ?, title = ?, description = ?, drive_price_scanned = 1
        WHERE id = ?
      `);
      const updMark = db.prepare('UPDATE catalog_items SET drive_price_scanned = 1 WHERE id = ?');
      for (const row of rows) {
        const k = priceCacheKey(row);
        if (!k || !priceCache[k]) continue;
        const c = priceCache[k];
        const curPrice = Number(row.price || 0);
        const cachedPrice = Number(c.price || 0);
        const nextPrice = curPrice > 0 ? curPrice : (cachedPrice > 0 ? cachedPrice : 0);
        const needsTitle = /^whatsapp\s+image|^img[_-]|^\d+$/i.test(String(row.title || '').trim());
        const nextTitle = (needsTitle && c.title && String(c.title).trim().length >= 3) ? String(c.title).trim() : row.title;
        const dims = String(c.dimensions || '').trim();
        const rawDesc = String(row.description || '');
        const hasDimsMismatch = Boolean(dims) && !rawDesc.includes(`Medidas: ${dims}`);
        if (nextPrice !== curPrice || nextTitle !== row.title || hasDimsMismatch) {
          let baseDesc = rawDesc
            .replace(/\s*·\s*Medidas:\s*[^·]+/gi, '')
            .replace(/\s*·\s*Precio de tienda:\s*\$[0-9,]+(\.\d+)?\s*MXN/gi, '')
            .trim();
          if (dims) baseDesc = `${baseDesc} · Medidas: ${dims}`;
          const nextDesc = nextPrice > 0
            ? `${baseDesc} · Precio de tienda: $${nextPrice.toLocaleString('es-MX')} MXN`
            : baseDesc;
          updFull.run(nextPrice, nextTitle, nextDesc, row.id);
          hydrated += 1;
        } else if (!Number(row.drive_price_scanned || 0)) {
          updMark.run(row.id);
          marked += 1;
        }
      }
    } catch (err) {
      console.warn('[PriceCache] Hydrate warning:', err.message);
    }
    return { hydrated, marked };
  }

  loadPriceCache();
  hydrateCatalogPricesFromCache();
  setTimeout(() => { hydrateCatalogPricesFromCache(); }, 6000);

  let syncInProgress = false;
  // Small in-memory image cache (max 50 entries, 10 min TTL)
  const imageCache = new Map();
  const MAX_CACHE_ITEMS = 50;
  const CACHE_TTL_MS = 10 * 60 * 1000;

  function cacheSet(key, value) {
    if (imageCache.size >= MAX_CACHE_ITEMS) {
      const oldestKey = imageCache.keys().next().value;
      if (oldestKey) imageCache.delete(oldestKey);
    }
    imageCache.set(key, { ...value, cachedAt: Date.now() });
  }

  function cacheGet(key) {
    const hit = imageCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > CACHE_TTL_MS) {
      imageCache.delete(key);
      return null;
    }
    return hit;
  }

  async function listDriveFolderItems(drive, folderId) {
    const out = [];
    let pageToken = undefined;
    let safety = 0;
    do {
      const resp = await drive.files.list({
        q: `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, size, md5Checksum)',
        pageSize: 200,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true
      });
      if (Array.isArray(resp.data?.files)) out.push(...resp.data.files);
      pageToken = resp.data?.nextPageToken;
      safety += 1;
    } while (pageToken && safety < 20);
    return out;
  }

  async function syncCatalogFromGoogleDrive(trigger = 'manual') {
    if (syncInProgress) {
      return { ok: true, skipped: true, reason: 'sync_already_in_progress' };
    }
    const auth = typeof getGoogleAuthClient === 'function' ? getGoogleAuthClient() : null;
    if (!auth) {
      const msg = 'Google Service Account no configurada en el servidor.';
      saveSyncMeta({ trigger, lastError: msg });
      return { ok: false, error: msg };
    }

    syncInProgress = true;
    const startedAt = new Date().toISOString();
    const errors = [];
    let foldersScanned = 0;
    let created = 0;
    let updated = 0;
    let archived = 0;
    let apartadosCount = 0;
    let vendidosCount = 0;

    try {
      const drive = google.drive({ version: 'v3', auth });

      // 1. Collect active & reference files from explicitly allowlisted folders (NEVER ADG Santa Ana)
      const activeFiles = new Map(); // fileId -> { file, folderName, branchUnit, category, consultOnly }

      async function scanFolderRecursive(folderId, fallbackName, branchUnit, depth = 0, consultOnly = false) {
        if (!folderId || depth > 2) return;
        try {
          const children = await listDriveFolderItems(drive, folderId);
          foldersScanned += 1;
          for (const f of children) {
            if (f.mimeType === 'application/vnd.google-apps.folder') {
              // Never scan Apartados, Liquidaciones, or ADG Santa Ana as available stock
              if (
                DEFAULT_SYNC_CONFIG.apartadosFolderIds.includes(f.id) ||
                DEFAULT_SYNC_CONFIG.liquidacionesFolderIds.includes(f.id) ||
                /APARTAD|LIQUIDAC|VENTAS|VENDID|SANTA\s*ANA/i.test(f.name || '')
              ) {
                continue;
              }
              await scanFolderRecursive(f.id, f.name, branchUnit, depth + 1, consultOnly);
            } else if (String(f.mimeType || '').startsWith('image/')) {
              activeFiles.set(f.id, {
                file: f,
                folderName: fallbackName,
                branchUnit,
                category: consultOnly ? 'Selección Destacada' : mapFolderToCategory(fallbackName),
                consultOnly
              });
            }
          }
        } catch (err) {
          errors.push(`${fallbackName} (${folderId}): ${err.message}`);
        }
      }

      // Active stock folders: Sucursal, Matriz, Bodega (ADG Santa Ana excluded)
      await scanFolderRecursive(DEFAULT_SYNC_CONFIG.sucursalAccesorioRootId, 'SUCURSAL ACCESORIO', 'Sucursal', 0, false);
      await scanFolderRecursive(DEFAULT_SYNC_CONFIG.matrizAccesorioRootId, 'ACC.MATRIZ DISPONIBLE', 'Matriz', 0, false);
      await scanFolderRecursive(DEFAULT_SYNC_CONFIG.bodegaAccesorioRootId, 'ACC. DISPONIBLE BODEGA A.D.G', 'Bodega', 0, false);
      // Sample / reference gallery (NOT active stock -> pickup_location = 'Consultar')
      await scanFolderRecursive(DEFAULT_SYNC_CONFIG.fotosSeleccionadasId, 'FOTOS SELECIONADAS', 'Consultar', 0, true);
      for (const extraId of DEFAULT_SYNC_CONFIG.extraFolderIds) {
        await scanFolderRecursive(extraId, 'Catálogo Drive', 'Matriz', 0, false);
      }

      // 2. Scan Apartados & Liquidaciones folders so moved items auto-update status
      const apartadoIds = new Set();
      const vendidoIds = new Set();
      for (const apFid of DEFAULT_SYNC_CONFIG.apartadosFolderIds) {
        try {
          const apFiles = await listDriveFolderItems(drive, apFid);
          for (const f of apFiles) {
            if (String(f.mimeType || '').startsWith('image/')) {
              apartadoIds.add(f.id);
              apartadosCount += 1;
            }
          }
        } catch (err) {
          errors.push(`APARTADOS (${apFid}): ${err.message}`);
        }
      }
      for (const liqFid of DEFAULT_SYNC_CONFIG.liquidacionesFolderIds) {
        try {
          const liqFiles = await listDriveFolderItems(drive, liqFid);
          for (const f of liqFiles) {
            if (String(f.mimeType || '').startsWith('image/')) {
              vendidoIds.add(f.id);
              vendidosCount += 1;
            }
          }
        } catch (err) {
          errors.push(`LIQUIDACIONES (${liqFid}): ${err.message}`);
        }
      }

      // Only mutate DB if we actually reached at least one folder successfully
      if (foldersScanned > 0) {
        const selectExisting = db.prepare('SELECT id, price, folder_status, drive_modified_time FROM catalog_items WHERE drive_file_id = ? OR id = ?');
        const insertItem = db.prepare(`
          INSERT INTO catalog_items (
            id, sku, title, category, description, price,
            stock_matriz, stock_sucursal, stock_bodega, pickup_location,
            image_url, folder_status, created_by, updated_at,
            drive_file_id, drive_folder_name, drive_modified_time
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Disponible', 'drive_sync', ?, ?, ?, ?)
        `);
        const updateItem = db.prepare(`
          UPDATE catalog_items
          SET title = ?, category = ?, description = ?, price = ?,
              stock_matriz = ?, stock_sucursal = ?, stock_bodega = ?, pickup_location = ?,
              image_url = ?, folder_status = 'Disponible', updated_at = ?,
              drive_file_id = ?, drive_folder_name = ?, drive_modified_time = ?
          WHERE id = ?
        `);

        for (const [fileId, entry] of activeFiles.entries()) {
          // If the same file ID is also in Apartados or Liquidaciones, do not mark Disponible
          if (apartadoIds.has(fileId) || vendidoIds.has(fileId)) continue;

          const { file, folderName, branchUnit, category, consultOnly } = entry;
          const itemId = `DRV-${fileId.slice(0, 14)}`;
          const modMs = file.modifiedTime ? Date.parse(file.modifiedTime) || Date.now() : Date.now();
          const imageUrl = `/api/public/drive-image/${encodeURIComponent(fileId)}?v=${modMs}`;
          const title = cleanFileTitle(file.name);
          let parsedPrice = parsePriceFromFilename(file.name);
          if (!parsedPrice && typeof matchOfficialPriceItem === 'function' && !/^whatsapp\s+image/i.test(title)) {
            try {
              const matched = matchOfficialPriceItem(title);
              if (matched && Number(matched.precio || matched.price) > 0) {
                parsedPrice = Number(matched.precio || matched.price);
              }
            } catch (_) {}
          }
          const priceNote = parsedPrice > 0 ? ` · Precio de tienda: $${parsedPrice.toLocaleString('es-MX')} MXN` : '';
          const desc = consultOnly
            ? `Galería de muestra A.D.G. (${folderName})${priceNote} · Pregunta disponibilidad y fabricación en tienda.`
            : `Sincronizado en vivo desde Google Drive (${folderName})${priceNote} · Ubicación: ${branchUnit === 'Sucursal' ? 'Sucursal Centro (Apizaco)' : (branchUnit === 'Bodega' ? 'Bodega San Antonio Atotonilco' : 'Sucursal Matriz (Apizaco)')}`;
          const stockM = !consultOnly && branchUnit === 'Matriz' ? 1 : 0;
          const stockS = !consultOnly && branchUnit === 'Sucursal' ? 1 : 0;
          const stockB = !consultOnly && branchUnit === 'Bodega' ? 1 : 0;
          const pickup = consultOnly ? 'Consultar' : branchUnit;
          const existing = selectExisting.get(fileId, itemId);

          if (!existing) {
            insertItem.run(
              itemId,
              makeDriveSku(fileId, folderName),
              title,
              category,
              desc,
              parsedPrice,
              stockM,
              stockS,
              stockB,
              pickup,
              imageUrl,
              file.modifiedTime || startedAt,
              fileId,
              folderName,
              file.modifiedTime || ''
            );
            created += 1;
          } else if (
            existing.drive_modified_time !== (file.modifiedTime || '') ||
            existing.folder_status !== 'Disponible'
          ) {
            const finalPrice = Number(existing.price || 0) > 0 ? Number(existing.price) : parsedPrice;
            updateItem.run(
              title,
              category,
              desc,
              finalPrice,
              stockM,
              stockS,
              stockB,
              pickup,
              imageUrl,
              file.modifiedTime || startedAt,
              fileId,
              folderName,
              file.modifiedTime || '',
              existing.id
            );
            updated += 1;
          }
        }

        // Archive / mark Apartado or Vendido any previously synced DRV-* item no longer in active folders
        const syncedRows = db.prepare("SELECT id, drive_file_id, folder_status FROM catalog_items WHERE drive_file_id IS NOT NULL AND drive_file_id != ''").all();
        const markStatus = db.prepare("UPDATE catalog_items SET folder_status = ?, stock_matriz = 0, stock_sucursal = 0, updated_at = ? WHERE id = ?");
        for (const r of syncedRows) {
          if (vendidoIds.has(r.drive_file_id)) {
            if (r.folder_status !== 'Vendido') {
              markStatus.run('Vendido', startedAt, r.id);
              archived += 1;
            }
          } else if (apartadoIds.has(r.drive_file_id)) {
            if (r.folder_status !== 'Apartado') {
              markStatus.run('Apartado', startedAt, r.id);
              archived += 1;
            }
          } else if (!activeFiles.has(r.drive_file_id) && r.folder_status === 'Disponible') {
            markStatus.run('Archivado', startedAt, r.id);
            archived += 1;
          }
        }
        hydrateCatalogPricesFromCache();
      }

      const summary = {
        ok: true,
        trigger,
        lastRunAt: startedAt,
        synced: activeFiles.size,
        created,
        updated,
        archived,
        apartados: apartadosCount,
        vendidos: vendidosCount,
        foldersScanned,
        errors
      };
      saveSyncMeta({
        trigger,
        lastRunAt: startedAt,
        syncedCount: activeFiles.size,
        createdCount: created,
        updatedCount: updated,
        archivedCount: archived,
        apartadosCount,
        vendidosCount,
        foldersScanned,
        lastError: errors.join(' | ').slice(0, 500),
        detailsJson: JSON.stringify({ errors: errors.slice(0, 10) })
      });
      return summary;
    } catch (err) {
      saveSyncMeta({ trigger, lastRunAt: startedAt, lastError: err.message });
      return { ok: false, error: err.message };
    } finally {
      syncInProgress = false;
    }
  }

  function saveSyncMeta(m = {}) {
    try {
      db.prepare(`
        INSERT OR REPLACE INTO drive_catalog_sync_meta (
          id, last_run_at, last_trigger, synced_count, created_count, updated_count,
          archived_count, apartados_count, vendidos_count, folders_scanned, last_error, details_json
        ) VALUES ('active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        m.lastRunAt || new Date().toISOString(),
        m.trigger || 'manual',
        Number(m.syncedCount || 0),
        Number(m.createdCount || 0),
        Number(m.updatedCount || 0),
        Number(m.archivedCount || 0),
        Number(m.apartadosCount || 0),
        Number(m.vendidosCount || 0),
        Number(m.foldersScanned || 0),
        String(m.lastError || ''),
        String(m.detailsJson || '{}')
      );
    } catch (_) {}
  }

  // 1. Live Google Drive Image Proxy (Public, cached, cache-busted by ?v=<modifiedMs>)
  app.get('/api/public/drive-image/:fileId', async (req, res) => {
    try {
      const fileId = String(req.params.fileId || '').trim();
      if (!/^[A-Za-z0-9_-]{10,120}$/.test(fileId)) {
        return res.status(400).send('Invalid Drive file ID');
      }
      const ver = String(req.query.v || '').trim();
      const cacheKey = `${fileId}:${ver}`;
      const cached = cacheGet(cacheKey);
      if (cached) {
        res.set('Content-Type', cached.contentType);
        res.set('Cache-Control', 'public, max-age=3600');
        return res.send(cached.buffer);
      }

      const auth = typeof getGoogleAuthClient === 'function' ? getGoogleAuthClient() : null;
      if (!auth) {
        return res.redirect(`https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1000`);
      }

      const drive = google.drive({ version: 'v3', auth });
      const media = await drive.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      const buf = Buffer.from(media.data);
      const contentType = media.headers?.['content-type'] || 'image/jpeg';
      cacheSet(cacheKey, { buffer: buf, contentType });
      res.set('Content-Type', contentType);
      res.set('Cache-Control', 'public, max-age=3600');
      res.send(buf);
    } catch (err) {
      console.warn('[Drive Image Proxy] Fallback:', err.message);
      res.status(404).send('Image unavailable');
    }
  });

  // 2. Public-safe Drive Sync Status Endpoint
  app.get('/api/catalog/drive-sync-status', (_req, res) => {
    const row = db.prepare("SELECT * FROM drive_catalog_sync_meta WHERE id = 'active'").get();
    const driveItemsCount = db.prepare("SELECT COUNT(*) AS cnt FROM catalog_items WHERE drive_file_id IS NOT NULL AND drive_file_id != '' AND folder_status = 'Disponible'").get();
    res.json({
      ok: true,
      serviceAccountReady: !!(typeof getGoogleAuthClient === 'function' && getGoogleAuthClient()),
      syncInProgress,
      liveDriveCatalogItems: driveItemsCount?.cnt || 0,
      folders: {
        sucursalAccesorio: DEFAULT_SYNC_CONFIG.sucursalAccesorioRootId,
        matrizAccesorio: DEFAULT_SYNC_CONFIG.matrizAccesorioRootId,
        bodegaAccesorio: DEFAULT_SYNC_CONFIG.bodegaAccesorioRootId,
        fotosSeleccionadasConsultar: DEFAULT_SYNC_CONFIG.fotosSeleccionadasId,
        apartados: DEFAULT_SYNC_CONFIG.apartadosFolderIds,
        liquidaciones: DEFAULT_SYNC_CONFIG.liquidacionesFolderIds,
        excluded: ['ADG Santa Ana', 'GANANCIAS SUC', 'Contabilidad / Privados']
      },
      webhookEndpoint: '/api/catalog/drive-sync-webhook',
      lastSync: row || null
    });
  });

  // 3. Authenticated 1-Click Manual Sync Endpoint
  app.post('/api/catalog/sync-drive', requireAuth, requireAnyPermission('editarCatalogoFotos', 'panelAdministracion', 'verModoDueno'), async (req, res) => {
    const result = await syncCatalogFromGoogleDrive(`manual:${req.user?.username || 'admin'}`);
    if (result.ok && typeof recordActivityAndNotify === 'function') {
      recordActivityAndNotify(req.user, {
        unit: 'Global',
        action: 'catalogo.drive.sync',
        entityType: 'catalog',
        entityId: 'google-drive',
        detail: `Sincronización Google Drive completada: ${result.synced} activos (${result.created} nuevos, ${result.updated} actualizados, ${result.archived} movidos a apartado/vendido).`,
        sendEmail: false
      });
    }
    res.status(result.ok ? 200 : 500).json(result);
  });

  // 4. Automated Webhook Endpoint (Google Drive Push Notifications OR Apps Script Trigger)
  app.post('/api/catalog/drive-sync-webhook', async (req, res) => {
    const isGooglePush = !!req.headers['x-goog-channel-id'];
    const configuredSecret = String(process.env.ADG_SYNC_SECRET || process.env.WEBHOOK_SECRET || '').trim();
    const providedSecret = String(
      req.headers['x-adg-sync-secret'] ||
      req.headers['x-goog-channel-token'] ||
      req.query?.secret ||
      req.body?.secret ||
      ''
    ).trim();

    if (configuredSecret && providedSecret !== configuredSecret) {
      return res.status(401).json({ ok: false, error: 'Webhook secret inválido.' });
    }
    if (!configuredSecret && !isGooglePush) {
      return res.status(401).json({ ok: false, error: 'Configura ADG_SYNC_SECRET en Render para habilitar webhooks externos.' });
    }

    // Respond quickly for Google push sync verification ping
    if (req.headers['x-goog-resource-state'] === 'sync') {
      return res.status(200).json({ ok: true, state: 'sync_acknowledged' });
    }

    const result = await syncCatalogFromGoogleDrive(isGooglePush ? 'google_drive_push' : 'apps_script_webhook');
    res.json(result);
  });

  // 5. PIN-Protected Quick Store Action from Home-Screen Catalog Lightbox ("Venta en tienda / Apartado")
  app.post('/api/public/catalog/store-action', async (req, res) => {
    try {
      const crypto = require('crypto');
      const b = req.body || {};
      const itemId = String(b.itemId || b.item_id || '').trim();
      const pin = String(b.pin || '').trim();
      const rawAction = String(b.actionType || b.action_type || 'Apartado').trim();
      const isVendido = /venta|vendid|liquid/i.test(rawAction);
      const nextFolderStatus = isVendido ? 'Vendido' : 'Apartado';
      const auditStatus = isVendido ? 'LIQUIDADO' : 'APARTADO';
      const noteNumber = String(b.noteNumber || b.note_number || '').trim();
      const staffName = String(b.staffName || b.staff_name || 'Tienda ADG').trim();
      const clientName = String(b.clientName || b.client_name || '').trim();
      const notes = String(b.notes || '').trim();
      const branch = String(b.branch || '').trim();
      const amountMxn = Number(b.amount) > 0 ? Number(b.amount) : 0;
      const depositMxn = Number(b.depositAmount) > 0 ? Number(b.depositAmount) : 0;
      const alsoSchedule = b.alsoScheduleCalendar === true || b.alsoScheduleCalendar === 'true' || b.alsoScheduleCalendar === '1';
      const scheduleDateRaw = String(b.scheduleDate || '').trim();

      if (!itemId) return res.status(400).json({ ok: false, error: 'Falta el ID del artículo.' });
      if (!pin) return res.status(400).json({ ok: false, error: 'Ingresa el PIN de autorización.' });

      // Validate PIN against Render env var CATALOG_EDIT_PIN (or admin password hash fallback if env var not set yet)
      const envPin = String(process.env.CATALOG_EDIT_PIN || process.env.OWNER_ACTION_PIN || '').trim();
      let authorized = false;
      if (envPin) {
        const a = Buffer.from(pin);
        const c = Buffer.from(envPin);
        authorized = a.length === c.length && crypto.timingSafeEqual(a, c);
      } else {
        const adminRow = db.prepare("SELECT password_hash FROM users WHERE LOWER(username) = 'admin' AND active = 1").get();
        const sha = crypto.createHash('sha256').update(pin).digest('hex');
        if (adminRow && (adminRow.password_hash === sha || adminRow.password_hash === pin)) {
          authorized = true;
        }
      }

      if (!authorized) {
        return res.status(401).json({ ok: false, error: 'PIN incorrecto. Solo personal autorizado puede reportar Venta en tienda / Apartado.' });
      }

      const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(itemId);
      if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado en el catálogo.' });

      const resolvedBranch = branch || item.pickup_location || 'Sucursal';
      const finalPrice = amountMxn || Number(item.price || 0);
      const nowIso = new Date().toISOString();
      db.prepare(`
        UPDATE catalog_items
        SET folder_status = ?,
            stock_matriz = 0,
            stock_sucursal = 0,
            stock_bodega = 0,
            layaway_note_no = COALESCE(NULLIF(?, ''), layaway_note_no),
            layaway_client = COALESCE(NULLIF(?, ''), layaway_client),
            layaway_decoracion = COALESCE(NULLIF(?, ''), layaway_decoracion),
            updated_at = ?
        WHERE id = ?
      `).run(nextFolderStatus, noteNumber, clientName, notes, nowIso, itemId);

      // Log into Audit Movement Log (🔍 Auditoría -> 📦 Registro de Movimientos) with item photo
      let movementId = null;
      const isMatriz = /matriz/i.test(resolvedBranch);
      const toFolder = isVendido
        ? (isMatriz ? 'Ventas Matriz' : 'Ventas Sucursal')
        : (isMatriz ? 'MATRIZ ACC.APARTADO' : 'SUCURSAL ACC.APARTADO');

      try {
        movementId = `MOV-WEB-${Date.now().toString().slice(-6)}`;
        const d = new Date();
        const dd = String(d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit' })).padStart(2, '0');
        const mm = String(d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', month: '2-digit' })).padStart(2, '0');
        const yyyy = d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', year: 'numeric' });
        const hhmm = d.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false });
        const mxStamp = `${dd}-${mm}-${yyyy} ${hhmm} MX`;

        db.prepare(`
          INSERT INTO audit_movement_log (
            id, nota, sku, item_description, price_mxn, status, reason,
            sender_name, sender_email, email_subject, email_received_at,
            from_folder, to_folder, photo_url, note_photo_url, drive_file_id,
            drive_url, ocr_extracted_text, ocr_model, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'catalogo@adg-erp', ?, ?, ?, ?, ?, ?, ?, ?, '', 'store_pin', 'store_pin', ?)
        `).run(
          movementId,
          noteNumber || 'S/N',
          item.sku || item.id,
          item.title || 'Artículo A.D.G.',
          finalPrice,
          auditStatus,
          `${isVendido ? 'Venta en tienda' : 'Apartado de tienda'} (${resolvedBranch})${clientName ? ` · Cliente: ${clientName}` : ''}${depositMxn > 0 ? ` · Anticipo: $${depositMxn}` : ''}${notes ? ` · ${notes}` : ''}`,
          staffName,
          `${isVendido ? 'VENTA EN TIENDA' : 'APARTADO DE TIENDA'}${noteNumber ? ` NOTA ${noteNumber}` : ''}`,
          mxStamp,
          item.drive_folder_name || resolvedBranch,
          toFolder,
          item.image_url || '',
          item.image_url || '',
          item.drive_file_id || '',
          item.drive_file_id ? `https://drive.google.com/file/d/${item.drive_file_id}/view` : '',
          nowIso
        );
      } catch (logErr) {
        console.warn('[Store PIN Action -> audit_movement_log]:', logErr.message);
      }

      // Optionally schedule directly into Agenda Digital + Google Calendar
      let calendarEventId = null;
      let gcalSync = null;
      if (alsoSchedule) {
        try {
          const evUnit = isMatriz ? 'Matriz' : 'Sucursal';
          const evType = isVendido ? 'Entrega' : 'Apartado';
          const evDate = /^\d{4}-\d{2}-\d{2}$/.test(scheduleDateRaw)
            ? scheduleDateRaw
            : (typeof deps.getTlaxcalaDateStr === 'function' ? deps.getTlaxcalaDateStr() : nowIso.slice(0, 10));
          calendarEventId = `CAP-${Date.now().toString().slice(-6)}`;
          const evObj = {
            id: calendarEventId,
            unit: evUnit,
            type: evType,
            date: evDate,
            title: `${evType}${noteNumber ? ` (Nota ${noteNumber})` : ''}: ${item.title || 'Artículo A.D.G.'}`,
            client: clientName || staffName,
            address: typeof deps.resolveOriginAddress === 'function' ? deps.resolveOriginAddress(evUnit) : resolvedBranch,
            amount: finalPrice,
            deposit_amount: depositMxn,
            note_number: noteNumber,
            decoracion_detalle: notes || `Reportado desde catálogo (${resolvedBranch} → ${toFolder})`,
            receipt_image_url: item.drive_file_id ? `https://drive.google.com/file/d/${item.drive_file_id}/view` : (item.image_url || ''),
            dispatch_origin: resolvedBranch
          };
          db.prepare(`
            INSERT INTO calendar_events (
              id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
              decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin, special_dispatch,
              client_phone, checklist_json, balance_to_collect
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, '', '[]', ?)
          `).run(
            evObj.id, evObj.unit, evObj.type, evObj.date, evObj.title, evObj.client, evObj.address,
            evObj.amount, evObj.deposit_amount, evObj.note_number, evObj.decoracion_detalle,
            evObj.receipt_image_url, evObj.dispatch_origin, Math.max(0, finalPrice - depositMxn)
          );
          if (typeof deps.syncEventToGoogleCalendar === 'function') {
            gcalSync = await deps.syncEventToGoogleCalendar(evObj);
          }
        } catch (calErr) {
          console.warn('[Store PIN Action -> Calendar]:', calErr.message);
        }
      }

      if (typeof recordActivityAndNotify === 'function') {
        recordActivityAndNotify(
          { username: staffName, display_name: staffName, unit: resolvedBranch },
          {
            unit: resolvedBranch,
            action: isVendido ? 'catalogo.venta_tienda_pin' : 'catalogo.apartado_tienda_pin',
            entityType: 'catalog_item',
            entityId: itemId,
            detail: `${isVendido ? 'Venta en tienda' : 'Apartado de tienda'} (${item.title} · ${item.sku || itemId}) → ${toFolder}${noteNumber ? ` · Nota ${noteNumber}` : ''}${clientName ? ` · Cliente: ${clientName}` : ''}`,
            sendEmail: false
          }
        );
      }

      res.json({
        ok: true,
        itemId,
        folder_status: nextFolderStatus,
        to_folder: toFolder,
        movement_log_id: movementId,
        calendar_event_id: calendarEventId,
        gcalSync,
        pin_source: envPin ? 'CATALOG_EDIT_PIN' : 'admin_password'
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. Automatic Gemini Vision Price Reader (reads printed "$1,900" tags right off Drive & local catalog photos!)
  let priceScanRunning = false;
  async function extractPricesFromDrivePhotos(limit = 20, concurrency = 3) {
    if (priceScanRunning) return { ok: true, skipped: true, reason: 'already_running' };
    const auth = typeof getGoogleAuthClient === 'function' ? getGoogleAuthClient() : null;
    const apiKey = process.env.VISION_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!aiClient || !apiKey || apiKey.startsWith('TU_API_KEY')) {
      return { ok: false, error: 'Falta VISION_API_KEY para leer precios de fotos.' };
    }

    priceScanRunning = true;
    const startedMs = Date.now();
    const maxBatch = Math.min(60, Math.max(1, Number(limit) || 20));
    const maxWorkers = Math.min(5, Math.max(1, Number(concurrency) || 3));
    let scanned = 0;
    let priced = 0;
    let renamed = 0;
    let failed = 0;
    let lastError = '';
    let cacheDirty = false;
    let rateLimited = false;

    try {
      hydrateCatalogPricesFromCache();
      const drive = auth ? google.drive({ version: 'v3', auth }) : null;
      const rows = db.prepare(`
        SELECT id, title, category, description, price, image_url, drive_file_id, drive_folder_name
        FROM catalog_items
        WHERE folder_status = 'Disponible'
          AND (
            (drive_file_id IS NOT NULL AND drive_file_id != '')
            OR (image_url LIKE '/catalog-photos/%')
          )
          AND (price IS NULL OR price <= 0)
          AND (drive_price_scanned IS NULL OR drive_price_scanned = 0)
        ORDER BY CASE WHEN drive_file_id IS NOT NULL AND drive_file_id != '' THEN 0 ELSE 1 END, updated_at DESC
        LIMIT ?
      `).all(maxBatch);

      const updStmt = db.prepare(`
        UPDATE catalog_items
        SET price = ?, title = ?, description = ?, drive_price_scanned = 1, updated_at = ?
        WHERE id = ?
      `);
      const markScanned = db.prepare('UPDATE catalog_items SET drive_price_scanned = 1 WHERE id = ?');

      async function processRow(row) {
        scanned += 1;
        const cKey = priceCacheKey(row);
        try {
          let buf = null;
          let mime = 'image/jpeg';
          if (row.drive_file_id && drive) {
            const media = await drive.files.get(
              { fileId: row.drive_file_id, alt: 'media', supportsAllDrives: true },
              { responseType: 'arraybuffer' }
            );
            buf = Buffer.from(media.data);
            mime = media.headers?.['content-type'] || 'image/jpeg';
          } else if (String(row.image_url || '').startsWith('/catalog-photos/')) {
            const rel = String(row.image_url).split('?')[0].replace(/^\/+/, '');
            const fullPath = path.join(__dirname, 'public', rel);
            if (!fullPath.startsWith(path.join(__dirname, 'public', 'catalog-photos')) || !fs.existsSync(fullPath)) {
              markScanned.run(row.id);
              if (cKey) { priceCache[cKey] = { price: 0, title: '', updatedAt: new Date().toISOString() }; cacheDirty = true; }
              return;
            }
            buf = fs.readFileSync(fullPath);
            mime = /\.png$/i.test(fullPath) ? 'image/png' : (/\.webp$/i.test(fullPath) ? 'image/webp' : 'image/jpeg');
          } else {
            return;
          }
          const needsTitle = /^whatsapp\s+image|^img[_-]|^\d+$/i.test(String(row.title || '').trim());

          const prompt = `Mira esta foto de catálogo de A.D.G. Muebles & Artesanías.
Extrae EXCLUSIVAMENTE JSON válido:
{
  "price_mxn": 0,
  "short_title": ""
}
Reglas:
- "price_mxn": número entero del precio impreso en la foto (ej. si dice "$750", "$1,900 MXN" o "$2,980" pon 750, 1900 o 2980). Ignora números de código como "#71" o medidas como "150 x 80" o "1.70*1". Si NO hay precio visible en la foto, pon 0.
- "short_title": ${needsTitle ? 'nombre comercial corto en español del artículo (ej. "Cuadro Floral Rosa", "Elefante Dorado Corazón", "Jarrón Blanco con Flores")' : 'dejar vacío ""'}.`;

          const aiRes = await aiClient.callGeminiVisionWithFallback(apiKey, [
            { text: prompt },
            { inline_data: { mime_type: mime, data: buf.toString('base64') } }
          ], {
            modelChain: ['gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-flash-lite'],
            responseMimeType: 'application/json',
            timeoutMs: 14000,
            totalTimeoutMs: 22000
          });

          const parsed = aiRes.ok ? (aiRes.json || aiClient.tryParseJson(aiRes.text || '')) : null;
          if (!aiRes.ok || !parsed || typeof parsed !== 'object') {
            failed += 1;
            lastError = String(aiRes.error || 'Respuesta OCR inválida').slice(0, 200);
            if (/429|quota|rate|resource_exhausted/i.test(lastError)) rateLimited = true;
            return;
          }

          const foundPrice = Number(parsed.price_mxn) >= 50 && Number(parsed.price_mxn) <= 250000
            ? Math.round(Number(parsed.price_mxn))
            : 0;
          const newTitle = needsTitle && parsed?.short_title && String(parsed.short_title).trim().length >= 3
            ? String(parsed.short_title).trim()
            : row.title;
          const nowIso = new Date().toISOString();

          if (cKey) {
            const prev = priceCache[cKey] || {};
            priceCache[cKey] = {
              ...prev,
              price: foundPrice,
              title: newTitle !== row.title ? newTitle : (prev.title || ''),
              updatedAt: nowIso
            };
            cacheDirty = true;
          }

          if (foundPrice > 0 || newTitle !== row.title) {
            const baseDesc = String(row.description || '').replace(/\s*·\s*Precio de tienda:\s*\$[0-9,]+(\.\d+)?\s*MXN/gi, '').trim();
            const nextDesc = foundPrice > 0
              ? `${baseDesc} · Precio de tienda: $${foundPrice.toLocaleString('es-MX')} MXN`
              : baseDesc;
            updStmt.run(foundPrice, newTitle, nextDesc, nowIso, row.id);
            if (foundPrice > 0) priced += 1;
            if (newTitle !== row.title) renamed += 1;
          } else {
            markScanned.run(row.id);
          }
        } catch (err) {
          failed += 1;
          lastError = String(err.message || err).slice(0, 200);
          if (/429|quota|rate|resource_exhausted/i.test(lastError)) rateLimited = true;
          // Leave drive_price_scanned = 0 so next run retries transient network issues
        }
      }

      let cursor = 0;
      const workerCount = Math.min(maxWorkers, rows.length || 1);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < rows.length) {
          const idx = cursor++;
          await processRow(rows[idx]);
          if (rateLimited) await new Promise((r) => setTimeout(r, 1200));
        }
      }));

      if (cacheDirty) savePriceCache();

      const remaining = db.prepare(`
        SELECT COUNT(*) AS cnt FROM catalog_items
        WHERE folder_status = 'Disponible'
          AND ((drive_file_id IS NOT NULL AND drive_file_id != '') OR image_url LIKE '/catalog-photos/%')
          AND (price IS NULL OR price <= 0) AND (drive_price_scanned IS NULL OR drive_price_scanned = 0)
      `).get()?.cnt || 0;

      return {
        ok: true,
        scanned,
        priced,
        renamed,
        failed,
        rateLimited,
        lastError,
        remaining,
        cacheCount: Object.keys(priceCache).length,
        elapsedMs: Date.now() - startedMs
      };
    } finally {
      priceScanRunning = false;
    }
  }

  // Export persistent price cache (merged with SQLite scanned/priced items) so it can be committed to Git
  app.get('/api/catalog/price-cache', requireAuth, requireAnyPermission('editarCatalogoFotos', 'panelAdministracion', 'verModoDueno'), (_req, res) => {
    const merged = { ...priceCache };
    try {
      const rows = db.prepare(`
        SELECT title, price, image_url, drive_file_id, drive_price_scanned, updated_at
        FROM catalog_items
        WHERE ((drive_file_id IS NOT NULL AND drive_file_id != '') OR image_url LIKE '/catalog-photos/%')
          AND (price > 0 OR drive_price_scanned = 1)
      `).all();
      for (const row of rows) {
        const k = priceCacheKey(row);
        if (!k) continue;
        const p = Number(row.price || 0);
        const existing = merged[k];
        if (!existing || (p > 0 && Number(existing.price || 0) <= 0)) {
          merged[k] = {
            price: p,
            title: existing?.title || (/^whatsapp\s+image|^img[_-]|^\d+$/i.test(String(row.title || '').trim()) ? '' : ''),
            updatedAt: row.updated_at || new Date().toISOString()
          };
        }
      }
    } catch (_) {}
    const stats = db.prepare(`
      SELECT
        COUNT(*) AS totalEligible,
        SUM(CASE WHEN price > 0 THEN 1 ELSE 0 END) AS pricedCount,
        SUM(CASE WHEN (price IS NULL OR price <= 0) AND (drive_price_scanned IS NULL OR drive_price_scanned = 0) THEN 1 ELSE 0 END) AS remaining
      FROM catalog_items
      WHERE folder_status = 'Disponible'
        AND ((drive_file_id IS NOT NULL AND drive_file_id != '') OR image_url LIKE '/catalog-photos/%')
    `).get() || {};
    const keys = Object.keys(merged).sort();
    const entries = {};
    for (const k of keys) entries[k] = merged[k];
    res.json({
      ok: true,
      updatedAt: new Date().toISOString(),
      totalEligible: Number(stats.totalEligible || 0),
      totalCached: keys.length,
      pricedCount: Number(stats.pricedCount || 0),
      remaining: Number(stats.remaining || 0),
      entries
    });
  });

  app.post('/api/catalog/extract-drive-prices', requireAuth, requireAnyPermission('editarCatalogoFotos', 'panelAdministracion', 'verModoDueno'), async (req, res) => {
    const limit = Number(req.body?.limit || req.query?.limit || 5);
    const concurrency = Number(req.body?.concurrency || req.query?.concurrency || 1);
    const result = await extractPricesFromDrivePhotos(limit, concurrency);
    res.status(result.ok ? 200 : 500).json(result);
  });

  // Basic-quota mode: only auto-scan newly added Drive photos (max 5, sequential) so routine 10-min syncs never consume daily OCR quota
  const origSync = syncCatalogFromGoogleDrive;
  async function syncAndExtractPrices(trigger = 'manual') {
    const res = await origSync(trigger);
    if (res && res.ok && !res.skipped && Number(res.created || 0) > 0 && !String(trigger).startsWith('boot')) {
      const cap = Math.min(5, Number(res.created));
      setTimeout(() => { extractPricesFromDrivePhotos(cap, 1).catch(() => {}); }, 2000);
    }
    return res;
  }

  return { syncCatalogFromGoogleDrive: syncAndExtractPrices, extractPricesFromDrivePhotos, hydrateCatalogPricesFromCache };
};
