/**
 * Live Google Drive <-> A.D.G. ERP Catalog Sync & Image Proxy
 * - Scans SUCURSAL ACCESORIO (all 17 category subfolders) & FOTOS SELECIONADAS
 * - Tracks SUCURSAL ACC.APARTADO & Liquidaciones Sucursal to auto-hide apartados/vendidos
 * - Proxies live Drive images via /api/public/drive-image/:fileId?v=<modifiedMs>
 *   so editing/replacing a file in Drive updates the live catalog automatically.
 * - Triggers via: (1) 10-min cron + boot sync, (2) POST /api/catalog/drive-sync-webhook,
 *   and (3) Admin 1-click POST /api/catalog/sync-drive.
 */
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
    process.env.GOOGLE_DRIVE_LIQUIDACIONES_MATRIZ_ID || ''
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
  const base = String(filename || '').replace(/\.(jpg|jpeg|png|webp|gif|heic)$/i, '');
  // Match explicit $ price (e.g. $750, $1,250) or trailing _640 / _1250
  const dollarM = base.match(/\$\s*([0-9][0-9,]{1,6})/);
  if (dollarM) {
    const n = Number(dollarM[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 50 && n <= 200000) return n;
  }
  const tailM = base.match(/(?:_|\s)(\d{3,5})$/);
  if (tailM) {
    const n = Number(tailM[1]);
    // Avoid matching years like 2025/2026 or pixel widths if clearly not a price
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
    recordActivityAndNotify
  } = deps;

  // Ensure tracking columns and metadata table exist
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_file_id TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_folder_name TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE catalog_items ADD COLUMN drive_modified_time TEXT DEFAULT ''"); } catch (_) {}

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
                /APARTAD|LIQUIDAC|VENDID|SANTA\s*ANA/i.test(f.name || '')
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
          const parsedPrice = parsePriceFromFilename(file.name);
          const desc = consultOnly
            ? `Galería de muestra A.D.G. (${folderName}) · Pregunta disponibilidad y fabricación en tienda.`
            : `Sincronizado en vivo desde Google Drive (${folderName}) · Ubicación: ${branchUnit === 'Sucursal' ? 'Sucursal Centro (Apizaco)' : (branchUnit === 'Bodega' ? 'Bodega San Antonio Atotonilco' : 'Sucursal Matriz (Apizaco)')}`;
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

  return { syncCatalogFromGoogleDrive };
};
