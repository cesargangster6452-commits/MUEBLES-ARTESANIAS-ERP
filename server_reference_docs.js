/**
 * Daily-synced Google Drive reference docs for A.D.G. Muebles & Artesanías ERP
 * - Store-facing (Staff + Admin): Precios de Tienda, Precios de Comedores, Catálogo de Salas (PDF), Precios de Salas (PDF)
 * - Admin-only: Inventario de Salas en Bodega ADG, Inventario MSF
 * Uses a zero-dependency pure-Node .xlsx reader (zlib) + daily cron (06:00 America/Mexico_City).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const cron = require('node-cron');
const { google } = require('googleapis');

const DOCS_CACHE_PATH = path.join(__dirname, 'data', 'adg_reference_docs.json');

const DRIVE_SOURCES = {
  // Ordered newest first; falls back to SA-shared copy inside folders 02 / 03
  storePrices: [
    process.env.DRIVE_ID_LISTA_PRECIOS || '1rq2FfDiMaWNr4eh2uX4qUAjvj8-qv9JT',
    '1mNTpaapZQj00bOLu80akog234jI2sCY9'
  ],
  invBodega: [
    process.env.DRIVE_ID_INV_BODEGA || '1lFcc3EFuiW0tYQ_wSi_wOwnX7ZdJLEh_',
    '1Oy9Gg7D4QB_DRjU2EhnlC6-wgy9PK-ja'
  ],
  invMsf: [
    process.env.DRIVE_ID_INV_MSF || '14kxqOD31xLR1F_ZUYCpzJXAMt4gUWJFH'
  ],
  pdfSalasCatalogo: process.env.DRIVE_ID_CAT_SALAS_ADG || '1Eng_Fe4aQzE17srC84G5lx42lu5SwOSm',
  pdfSalasPrecios: process.env.DRIVE_ID_CAT_SALAS_PRECIOS || '1Vzw1SE4oAJjw5Wh2xOXO44Bff-ygSo_C'
};

// Minimal zero-dependency ZIP reader for .xlsx files
function unzipEntries(buf) {
  const entries = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const cdCount = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < cdCount; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commLen;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries[name] = raw;
      else if (method === 8) entries[name] = zlib.inflateRawSync(raw);
    } catch (_) {}
  }
  return entries;
}

function decodeXml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function colLettersToIdx(ref) {
  const m = String(ref || '').match(/^([A-Z]+)/);
  if (!m) return 0;
  let idx = 0;
  for (let i = 0; i < m[1].length; i++) idx = idx * 26 + (m[1].charCodeAt(i) - 64);
  return idx - 1;
}

function parseFirstSheetRows(xlsxBuffer) {
  const entries = unzipEntries(xlsxBuffer);
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const sxml = entries['xl/sharedStrings.xml'].toString('utf8');
    const siMatches = sxml.match(/<si\b[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = [...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)];
      shared.push(decodeXml(tMatches.map((m) => m[1]).join('')));
    }
  }
  const sheetXml = (entries['xl/worksheets/sheet1.xml'] || Buffer.alloc(0)).toString('utf8');
  if (!sheetXml) return [];
  const rows = [];
  const rowMatches = sheetXml.match(/<row\b[\s\S]*?<\/row>/g) || [];
  for (const rXml of rowMatches) {
    const cells = {};
    let maxI = -1;
    const cellMatches = [...rXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)];
    for (const cm of cellMatches) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const refM = attrs.match(/\br="([^"]+)"/);
      const typeM = attrs.match(/\bt="([^"]+)"/);
      const idx = refM ? colLettersToIdx(refM[1]) : maxI + 1;
      const t = typeM ? typeM[1] : '';
      let val = '';
      if (t === 's') {
        const vm = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vm) val = shared[Number(vm[1])] ?? vm[1];
      } else if (t === 'inlineStr') {
        const tm = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)];
        val = decodeXml(tm.map((x) => x[1]).join(''));
      } else {
        const vm = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vm) val = decodeXml(vm[1]);
      }
      cells[idx] = String(val).trim();
      if (idx > maxI) maxI = idx;
    }
    if (maxI >= 0) {
      const arr = [];
      for (let i = 0; i <= maxI; i++) arr.push(cells[i] || '');
      if (arr.some(Boolean)) rows.push(arr);
    }
  }
  return rows;
}

function loadCacheFromDisk() {
  try {
    if (fs.existsSync(DOCS_CACHE_PATH)) {
      return JSON.parse(fs.readFileSync(DOCS_CACHE_PATH, 'utf8'));
    }
  } catch (_) {}
  return {
    updatedAt: new Date().toISOString(),
    sources: {},
    storePrices: [],
    comedoresPrices: [],
    invBodega: [],
    invMsf: []
  };
}

function saveCacheToDisk(data) {
  try {
    fs.writeFileSync(DOCS_CACHE_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

module.exports = function registerReferenceDocsRoutes(app, deps) {
  const { db, requireAuth, getGoogleAuthClient } = deps;
  let cache = loadCacheFromDisk();
  let lastSyncMeta = {
    lastRunAt: cache.updatedAt || null,
    status: 'loaded_snapshot',
    details: {}
  };

  function resolveAuthUserFromHeaderOrQuery(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const qTok = String(req.query.token || '').trim();
    const token = bearer || qTok;
    if (!token) return res.status(401).json({ ok: false, error: 'Sesión requerida.' });
    try {
      const row = db.prepare(`
        SELECT u.username, u.display_name, u.role, u.unit, u.permissions_json
        FROM sessions s
        JOIN users u ON u.username = s.username
        WHERE s.token = ? AND u.active = 1
      `).get(token);
      if (!row) return res.status(401).json({ ok: false, error: 'Sesión inválida o expirada.' });
      req.user = row;
      return next();
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  async function tryDownloadFirstAccessible(drive, ids) {
    let lastErr = '';
    for (const id of ids) {
      if (!id) continue;
      try {
        const meta = await drive.files.get({ fileId: id, fields: 'id,name,modifiedTime', supportsAllDrives: true });
        const dl = await drive.files.get({ fileId: id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
        return { ok: true, id, name: meta.data.name, modifiedTime: meta.data.modifiedTime, buffer: Buffer.from(dl.data) };
      } catch (e) {
        lastErr = e.message;
      }
    }
    return { ok: false, error: lastErr || 'Sin acceso Drive' };
  }

  async function syncReferenceDocsFromDrive(trigger = 'manual') {
    const auth = typeof getGoogleAuthClient === 'function' ? await getGoogleAuthClient() : null;
    if (!auth) {
      lastSyncMeta = { lastRunAt: new Date().toISOString(), status: 'no_service_account', trigger, details: {} };
      return { ok: false, error: 'Google Service Account no configurada.' };
    }
    const drive = google.drive({ version: 'v3', auth });
    const details = {};
    let updatedCount = 0;

    // 1. LISTA DE PRECIOS ADG 2026
    const lpRes = await tryDownloadFirstAccessible(drive, DRIVE_SOURCES.storePrices);
    if (lpRes.ok) {
      const rows = parseFirstSheetRows(lpRes.buffer);
      const parsed = [];
      for (const r of rows.slice(1)) {
        const padded = r.concat(['', '', '', '', '', '', '']).slice(0, 7);
        if ((!padded[2] && !padded[3]) || padded[2].toUpperCase() === 'CLAVE') continue;
        parsed.push({
          linea: padded[0], tipo: padded[1], clave: padded[2], nombre: padded[3],
          medidas: padded[4], precio: padded[5], observaciones: padded[6]
        });
      }
      if (parsed.length > 0) {
        cache.storePrices = parsed;
        cache.sources = cache.sources || {};
        cache.sources.storePrices = `${lpRes.name} (Drive ${String(lpRes.modifiedTime || '').slice(0, 10)})`;
        updatedCount++;
      }
      details.storePrices = { ok: true, rows: parsed.length, fileId: lpRes.id, modifiedTime: lpRes.modifiedTime };
    } else {
      details.storePrices = { ok: false, error: lpRes.error, keptSnapshotRows: (cache.storePrices || []).length };
    }

    // 2. INVENTARIO DE SALAS EN BODEGA ADG
    const bodRes = await tryDownloadFirstAccessible(drive, DRIVE_SOURCES.invBodega);
    if (bodRes.ok) {
      const rows = parseFirstSheetRows(bodRes.buffer);
      const parsed = [];
      for (const r of rows.slice(2)) {
        const padded = r.concat(['', '', '', '', '', '', '']).slice(0, 7);
        if (!padded[0] && !padded[1]) continue;
        let ubic = padded[5] || padded[4] || '';
        if (padded[4] && padded[5]) ubic = `${padded[4]} · ${padded[5]}`;
        parsed.push({
          cantidad: padded[0], nombre: padded[1], tapiz: padded[2], color: padded[3], ubicacion: ubic
        });
      }
      if (parsed.length > 0) {
        cache.invBodega = parsed;
        cache.sources = cache.sources || {};
        cache.sources.invBodega = `${bodRes.name} (Drive ${String(bodRes.modifiedTime || '').slice(0, 10)})`;
        updatedCount++;
      }
      details.invBodega = { ok: true, rows: parsed.length, fileId: bodRes.id, modifiedTime: bodRes.modifiedTime };
    } else {
      details.invBodega = { ok: false, error: bodRes.error, keptSnapshotRows: (cache.invBodega || []).length };
    }

    // 3. INVENTARIO MSF
    const msfRes = await tryDownloadFirstAccessible(drive, DRIVE_SOURCES.invMsf);
    if (msfRes.ok) {
      const rows = parseFirstSheetRows(msfRes.buffer);
      const parsed = [];
      for (const r of rows.slice(1)) {
        const padded = r.concat(['', '', '', '', '', '', '', '', '']).slice(0, 9);
        if (!padded[0] && !padded[1]) continue;
        const stockNum = padded[8] !== '' && !Number.isNaN(Number(padded[8])) ? Math.round(Number(padded[8])) : 0;
        parsed.push({
          clave: padded[0], nombre: padded[1], tipo: padded[2], color: padded[3],
          medidas: padded[4], linea: padded[5], acabado: padded[6], comentario: padded[7], stock: stockNum
        });
      }
      if (parsed.length > 0) {
        cache.invMsf = parsed;
        cache.sources = cache.sources || {};
        cache.sources.invMsf = `${msfRes.name} (Drive ${String(msfRes.modifiedTime || '').slice(0, 10)})`;
        updatedCount++;
      }
      details.invMsf = { ok: true, rows: parsed.length, fileId: msfRes.id, modifiedTime: msfRes.modifiedTime };
    } else {
      details.invMsf = { ok: false, error: msfRes.error, keptSnapshotRows: (cache.invMsf || []).length };
    }

    if (updatedCount > 0) {
      cache.updatedAt = new Date().toISOString();
      saveCacheToDisk(cache);
    }
    lastSyncMeta = {
      lastRunAt: new Date().toISOString(),
      status: updatedCount > 0 ? 'synced' : 'snapshot_kept',
      trigger,
      updatedCount,
      details
    };
    return { ok: true, ...lastSyncMeta };
  }

  // GET /api/docs/reference — role-scoped response (staff NEVER receives internal MSF/bodega data)
  app.get('/api/docs/reference', requireAuth, (req, res) => {
    const isAdmin = String(req.user?.role || '').toUpperCase() === 'ADMIN';
    const payload = {
      ok: true,
      isAdmin,
      updatedAt: cache.updatedAt,
      sources: {
        storePrices: cache.sources?.storePrices || 'LISTA DE PRECIOS ADG 2026',
        comedoresPrices: cache.sources?.comedoresPrices || 'PRECIOS DE COMEDORES 2026',
        pdfSalasCatalogo: 'CATALOGO DE SALAS A.D.G 2026.pdf',
        pdfSalasPrecios: isAdmin ? 'CATALOGO SALAS MSF 2026 ADG PRECIOS.pdf' : 'Precios de Salas A.D.G. 2026 (PDF)'
      },
      lastSync: lastSyncMeta,
      storePrices: cache.storePrices || [],
      comedoresPrices: cache.comedoresPrices || [],
      pdfs: [
        {
          slug: 'salas_catalogo',
          title: 'Catálogo de Salas A.D.G. 2026',
          subtitle: 'Modelos y acabados vigentes',
          url: '/api/docs/pdf/salas_catalogo'
        },
        {
          slug: 'salas_precios',
          title: isAdmin ? 'Precios de Salas MSF 2026 (ADG Precios)' : 'Precios de Salas A.D.G. 2026',
          subtitle: 'Lista de precios al público en PDF',
          url: '/api/docs/pdf/salas_precios'
        }
      ]
    };
    if (isAdmin) {
      payload.sources.invBodega = cache.sources?.invBodega || 'INVENTARIO DE SALAS EN BODEGA ADG';
      payload.sources.invMsf = cache.sources?.invMsf || 'INVENTARIO MSF 2025.xlsx';
      payload.invBodega = cache.invBodega || [];
      payload.invMsf = cache.invMsf || [];
    }
    res.json(payload);
  });

  // POST /api/docs/sync — Admin manual sync from Drive
  app.post('/api/docs/sync', requireAuth, async (req, res) => {
    if (String(req.user?.role || '').toUpperCase() !== 'ADMIN') {
      return res.status(403).json({ ok: false, error: 'Solo el Administrador puede forzar sincronización de documentos.' });
    }
    const result = await syncReferenceDocsFromDrive('manual');
    res.status(result.ok ? 200 : 500).json(result);
  });

  // GET /api/docs/pdf/:slug — stream Salas PDFs straight from Google Drive (no repo bloat)
  app.get('/api/docs/pdf/:slug', resolveAuthUserFromHeaderOrQuery, async (req, res) => {
    const slug = String(req.params.slug || '').trim();
    const map = {
      salas_catalogo: { id: DRIVE_SOURCES.pdfSalasCatalogo, filename: 'CATALOGO_SALAS_ADG_2026.pdf' },
      salas_precios: { id: DRIVE_SOURCES.pdfSalasPrecios, filename: 'PRECIOS_SALAS_ADG_2026.pdf' }
    };
    const target = map[slug];
    if (!target) return res.status(404).json({ ok: false, error: 'PDF no encontrado.' });
    try {
      const auth = typeof getGoogleAuthClient === 'function' ? await getGoogleAuthClient() : null;
      if (!auth) return res.status(500).json({ ok: false, error: 'Google Service Account no configurada.' });
      const drive = google.drive({ version: 'v3', auth });
      const streamRes = await drive.files.get(
        { fileId: target.id, alt: 'media', supportsAllDrives: true },
        { responseType: 'stream' }
      );
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${target.filename}"`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      streamRes.data.on('error', (err) => {
        if (!res.headersSent) res.status(502).json({ ok: false, error: err.message });
      });
      streamRes.data.pipe(res);
    } catch (err) {
      res.status(502).json({ ok: false, error: `No se pudo abrir el PDF de Drive: ${err.message}` });
    }
  });

  // Daily auto-sync every day at 06:00 AM America/Mexico_City
  cron.schedule('0 6 * * *', () => {
    syncReferenceDocsFromDrive('daily_cron').catch(() => {});
  }, { timezone: 'America/Mexico_City' });

  return { syncReferenceDocsFromDrive };
};
