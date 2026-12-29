const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const multer = require('multer');

// Minimal pure-Node ZIP + XLSX reader (zero external dependencies)
function readZipEntries(buf) {
  const entries = {};
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Archivo ZIP/XLSX inválido (sin directorio central).');
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  while (pos < end && pos + 46 <= buf.length) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localOffset + 26);
      const lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const slice = buf.subarray(dataStart, dataStart + compSize);
      try {
        if (method === 0) entries[name] = slice;
        else if (method === 8) entries[name] = zlib.inflateRawSync(slice);
      } catch (_) {}
    }
  }
  return entries;
}

function xmlDecode(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

function colRefToIdx(ref = '') {
  const letters = String(ref).replace(/[^A-Za-z]/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseNum(v) {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function parseXlsxSheetRows(xmlText, sharedStrings) {
  const rows = [];
  const rowRegex = /<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRegex.exec(xmlText)) !== null) {
    const rowNum = Number(rm[1]);
    const rowBody = rm[2];
    const rdict = {};
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm;
    while ((cm = cellRegex.exec(rowBody)) !== null) {
      const attrs = cm[1];
      const inner = cm[2];
      const refM = attrs.match(/\br="([A-Z]+\d+)"/i);
      if (!refM) continue;
      const ci = colRefToIdx(refM[1]);
      const typeM = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeM ? typeM[1] : '';
      let val = '';
      if (cellType === 'inlineStr' || inner.includes('<is>')) {
        const tMatches = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)];
        val = tMatches.map((m) => xmlDecode(m[1])).join('');
      } else {
        const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) {
          val = cellType === 's' ? (sharedStrings[Number(vM[1])] || '') : xmlDecode(vM[1]);
        }
      }
      rdict[ci] = val;
    }
    if (Object.keys(rdict).length > 0) rows.push({ rowNum, rdict });
  }
  return rows;
}

function parseAuditWorkbookBuffer(buf, originalFilename = 'Auditoria.xlsx') {
  const entries = readZipEntries(buf);
  const sharedStrings = [];
  if (entries['xl/sharedStrings.xml']) {
    const ssXml = entries['xl/sharedStrings.xml'].toString('utf8');
    const siRegex = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRegex.exec(ssXml)) !== null) {
      const parts = [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => xmlDecode(x[1]));
      sharedStrings.push(parts.join(''));
    }
  }

  const wbXml = (entries['xl/workbook.xml'] || Buffer.alloc(0)).toString('utf8');
  const relsXml = (entries['xl/_rels/workbook.xml.rels'] || Buffer.alloc(0)).toString('utf8');
  const relMap = {};
  for (const m of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/g)) {
    const attrs = m[1];
    const idM = attrs.match(/\bId="([^"]+)"/);
    const tgtM = attrs.match(/\bTarget="([^"]+)"/);
    if (!idM || !tgtM) continue;
    let target = tgtM[1].replace(/^\/+/, '');
    if (!target.startsWith('xl/')) target = 'xl/' + target;
    relMap[idM[1]] = target;
  }

  const sheetFiles = {};
  for (const m of wbXml.matchAll(/<sheet\b([^>]+)\/?>/g)) {
    const attrs = m[1];
    const nameM = attrs.match(/\bname="([^"]+)"/);
    const ridM = attrs.match(/\br:id="([^"]+)"/);
    if (!nameM || !ridM) continue;
    sheetFiles[xmlDecode(nameM[1])] = relMap[ridM[1]];
  }

  const notasSheetKey = Object.keys(sheetFiles).find((k) => /nota/i.test(k)) || Object.keys(sheetFiles)[0];
  const retirosSheetKey = Object.keys(sheetFiles).find((k) => /retiro|gasto/i.test(k));

  const notas = [];
  if (notasSheetKey && entries[sheetFiles[notasSheetKey]]) {
    const parsed = parseXlsxSheetRows(entries[sheetFiles[notasSheetKey]].toString('utf8'), sharedStrings);
    for (const { rowNum, rdict } of parsed.slice(1)) {
      const semStr = String(rdict[1] || '').trim();
      if (!/^\d+$/.test(semStr)) continue;
      const total = parseNum(rdict[8]);
      const abono = parseNum(rdict[10]);
      notas.push({
        row: rowNum,
        imagen: String(rdict[0] || '').trim(),
        semana: Number(semStr),
        fecha: String(rdict[2] || '').trim(),
        nota: String(rdict[3] || '').trim(),
        descripcion: String(rdict[4] || '').trim(),
        precio_normal: parseNum(rdict[5]),
        flete: parseNum(rdict[6]),
        man_piso: parseNum(rdict[7]),
        total_nota: total,
        estatus: String(rdict[9] || '').trim(),
        abono_liq: abono,
        saldo_pendiente: Math.max(0, Math.round((total - abono) * 100) / 100),
        observaciones: String(rdict[12] || '').trim(),
        entregada: String(rdict[13] || '').trim()
      });
    }
  }

  const retiros_y_gastos = [];
  if (retirosSheetKey && entries[sheetFiles[retirosSheetKey]]) {
    const parsed = parseXlsxSheetRows(entries[sheetFiles[retirosSheetKey]].toString('utf8'), sharedStrings);
    for (const { rowNum, rdict } of parsed.slice(2)) {
      const semStr = String(rdict[1] || '').trim();
      if (!/^\d+$/.test(semStr)) continue;
      retiros_y_gastos.push({
        row: rowNum,
        imagen: String(rdict[0] || '').trim(),
        semana: Number(semStr),
        fecha: String(rdict[2] || '').trim(),
        tipo: String(rdict[3] || '').trim(),
        concepto: String(rdict[4] || '').trim(),
        monto: parseNum(rdict[5]),
        observacion: String(rdict[6] || '').trim()
      });
    }
  }

  const weeks = [...new Set(notas.map((n) => n.semana))].sort((a, b) => a - b);
  const period = weeks.length
    ? `Semanas ${weeks[0]} a ${weeks[weeks.length - 1]} (${notas[0]?.fecha || ''} – ${notas[notas.length - 1]?.fecha || ''})`
    : 'Auditoría cargada';

  return {
    source_file: originalFilename,
    branch: 'Sucursal Apizaco',
    period,
    updated_at: new Date().toISOString().slice(0, 10),
    notas,
    retiros_y_gastos
  };
}

function detectAutoAnomalies(notas = []) {
  const alerts = [];
  const byNota = new Map();
  for (const n of notas) {
    const key = String(n.nota || '').trim().toUpperCase();
    if (key && key !== 'S/N') {
      if (!byNota.has(key)) byNota.set(key, []);
      byNota.get(key).push(n);
    }
    const st = String(n.estatus || '').toUpperCase();
    if (n.abono_liq > n.total_nota && n.total_nota > 0) {
      alerts.push({
        row: n.row,
        semana: n.semana,
        nota: n.nota,
        type: 'ABONO_MAYOR_TOTAL',
        severity: 'high',
        detail: `Abono ($${n.abono_liq.toLocaleString('es-MX')}) supera el Total Nota ($${n.total_nota.toLocaleString('es-MX')}) en Fila ${n.row}.`
      });
    } else if (st === 'LIQ' && n.total_nota >= 1000 && n.abono_liq > 0 && n.abono_liq < n.total_nota * 0.4) {
      // Only flag if sum of all payments for this note still falls short
      alerts.push({
        row: n.row,
        semana: n.semana,
        nota: n.nota,
        type: 'LIQ_PAGO_BAJO',
        severity: 'medium',
        detail: `Marcada LIQ en Fila ${n.row} con abono de $${n.abono_liq.toLocaleString('es-MX')} sobre Total $${n.total_nota.toLocaleString('es-MX')} (revisar abonos previos).`
      });
    }
  }

  // Filter out LIQ_PAGO_BAJO when prior rows for the same note cover the total
  return alerts.filter((a) => {
    if (a.type !== 'LIQ_PAGO_BAJO') return true;
    const key = String(a.nota || '').trim().toUpperCase();
    const group = byNota.get(key) || [];
    const totalPaid = group.reduce((s, r) => s + Number(r.abono_liq || 0), 0);
    const maxTotal = Math.max(...group.map((r) => Number(r.total_nota || 0)), 0);
    return totalPaid < maxTotal - 5;
  });
}

module.exports = function registerAuditRoutes(app, deps) {
  const {
    db,
    requireAuth,
    requirePermission,
    aiClient,
    syncEventToGoogleCalendar,
    getTlaxcalaDateStr,
    resolveOriginAddress,
    defaultChecklistForTitle,
    UNIFIED_GOOGLE_CALENDAR_EMBED_URL
  } = deps;

  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_datasets (
      id TEXT PRIMARY KEY,
      source_file TEXT,
      branch TEXT,
      period TEXT,
      payload_json TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_crossref_items (
      id TEXT PRIMARY KEY,
      nota TEXT NOT NULL,
      severity TEXT DEFAULT 'medium',
      category TEXT DEFAULT 'discrepancy',
      email_date TEXT DEFAULT '',
      email_subject TEXT DEFAULT '',
      photo_verified TEXT DEFAULT '',
      excel_ref TEXT DEFAULT '',
      difference_mxn REAL DEFAULT 0,
      summary TEXT DEFAULT '',
      status TEXT DEFAULT 'pendiente',
      resolution_note TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS audit_movement_log (
      id TEXT PRIMARY KEY,
      nota TEXT NOT NULL,
      sku TEXT DEFAULT '',
      item_description TEXT NOT NULL,
      price_mxn REAL DEFAULT 0,
      status TEXT DEFAULT 'LIQUIDADO',
      reason TEXT DEFAULT '',
      sender_name TEXT DEFAULT '',
      sender_email TEXT DEFAULT '',
      email_subject TEXT DEFAULT '',
      email_received_at TEXT DEFAULT '',
      from_folder TEXT DEFAULT '',
      to_folder TEXT DEFAULT '',
      photo_url TEXT DEFAULT '',
      note_photo_url TEXT DEFAULT '',
      drive_file_id TEXT DEFAULT '',
      drive_url TEXT DEFAULT '',
      ocr_extracted_text TEXT DEFAULT '',
      ocr_model TEXT DEFAULT '',
      source TEXT DEFAULT 'gmail_sync',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_email_inbox (
      id TEXT PRIMARY KEY,
      account_email TEXT DEFAULT 'mueblesadgoficial@gmail.com',
      account_label TEXT DEFAULT 'Oficial ADG',
      sender_name TEXT DEFAULT '',
      sender_email TEXT DEFAULT '',
      subject TEXT NOT NULL,
      body_preview TEXT DEFAULT '',
      received_at TEXT DEFAULT '',
      status_tag TEXT DEFAULT 'GENERAL',
      nota TEXT DEFAULT '',
      photo_url TEXT DEFAULT '',
      drive_url TEXT DEFAULT '',
      attachments_json TEXT DEFAULT '[]',
      is_read INTEGER DEFAULT 0,
      source TEXT DEFAULT 'gmail_webhook',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_gmail_accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      allowed_senders TEXT DEFAULT '',
      subject_keywords TEXT DEFAULT 'APARTADO, VENTA, LIQUIDADO, NOTA, PEDIDO',
      allowed_extensions TEXT DEFAULT 'jpg, jpeg, png, xlsx, pdf',
      only_with_attachments INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  try { db.exec("ALTER TABLE admin_email_inbox ADD COLUMN account_email TEXT DEFAULT 'mueblesadgoficial@gmail.com'"); } catch (_) {}
  try { db.exec("ALTER TABLE admin_email_inbox ADD COLUMN account_label TEXT DEFAULT 'Oficial ADG'"); } catch (_) {}
  try { db.exec("ALTER TABLE admin_email_inbox ADD COLUMN attachments_json TEXT DEFAULT '[]'"); } catch (_) {}

  const SEED_MOVEMENTS = [
    {
      id: 'MOV-0510-VEL',
      nota: '0510',
      sku: 'ACC-VEL-0510',
      item_description: 'Juego de 3 jarrones cilíndricos negros (velas / decoración)',
      price_mxn: 640,
      status: 'APARTADO',
      reason: 'Correo recibido como APARTADO DE LA NOTA 0510 — movido a carpeta existente de apartados sin duplicar en existencia.',
      sender_name: 'Araceli Altamirano',
      sender_email: 'adgsucursal.apizaco@gmail.com',
      email_subject: 'APARTADO DE LA NOTA 0510',
      email_received_at: '20-12-2026 16:20 MX',
      from_folder: 'SUCURSAL ACCESORIO / VELAS SUCURSAL',
      to_folder: 'SUCURSAL ACC.APARTADO',
      photo_url: '/audit_photos/20-12-2026_APARTADO_Nota-0510_ACC-VEL-0510_Jarrones-Cilindricos-Negros_640.jpg',
      note_photo_url: '/audit_photos/20-12-2026_APARTADO_Nota-0510_ACC-VEL-0510_Jarrones-Cilindricos-Negros_640.jpg',
      drive_file_id: '1mPTpulSJnc8LQNCeMfQumZZwNL97yyUd',
      drive_url: 'https://drive.google.com/file/d/1mPTpulSJnc8LQNCeMfQumZZwNL97yyUd/view',
      ocr_extracted_text: 'APARTADO DE LA NOTA 0510 · Juego de 3 jarrones cilíndricos negros · $640 MXN · Enviado por Araceli Altamirano (adgsucursal.apizaco@gmail.com)',
      ocr_model: 'gmail_verified',
      source: 'gmail_sync',
      created_at: '2026-12-20T22:20:14.000Z'
    },
    {
      id: 'MOV-0509-JAR',
      nota: '0509',
      sku: 'ACC-JAR-0509A',
      item_description: 'Juego de 3 jarrones blancos con tulipanes amarillos',
      price_mxn: 640,
      status: 'LIQUIDADO',
      reason: 'Correo recibido como VENTA DE LA NOTA 0509 — retirado de existencia y movido a Liquidaciones Sucursal sin duplicar.',
      sender_name: 'Araceli Altamirano',
      sender_email: 'adgsucursal.apizaco@gmail.com',
      email_subject: 'VENTA DE LA NOTA 0509',
      email_received_at: '20-12-2026 16:19 MX',
      from_folder: 'SUCURSAL ACCESORIO / JARRONES FLOREROS Y MACETAS SUCURSAL',
      to_folder: 'Liquidaciones Sucursal',
      photo_url: '/audit_photos/20-12-2026_LIQUIDADO_Nota-0509_ACC-JAR-0509A_Jarrones-Blancos-Tulipanes_640.jpg',
      note_photo_url: '/audit_photos/20-12-2026_LIQUIDADO_Nota-0509_ACC-JAR-0509A_Jarrones-Blancos-Tulipanes_640.jpg',
      drive_file_id: '1Vk9Dvb20S0SmoqAlIkVdXeY56rnosugt',
      drive_url: 'https://drive.google.com/file/d/1Vk9Dvb20S0SmoqAlIkVdXeY56rnosugt/view',
      ocr_extracted_text: 'VENTA DE LA NOTA 0509 · Juego de 3 jarrones blancos con tulipanes amarillos · $640 MXN · Enviado por Araceli Altamirano (adgsucursal.apizaco@gmail.com)',
      ocr_model: 'gmail_verified',
      source: 'gmail_sync',
      created_at: '2026-12-20T22:19:32.000Z'
    },
    {
      id: 'MOV-0509-FRU',
      nota: '0509',
      sku: 'ACC-FRU-0509B',
      item_description: 'Par de manzanas de ónix verde claro',
      price_mxn: 750,
      status: 'LIQUIDADO',
      reason: 'Correo recibido como VENTA DE LA NOTA 0509 — retirado de FRUTAS SUCURSAL y movido a Liquidaciones Sucursal sin duplicar.',
      sender_name: 'Araceli Altamirano',
      sender_email: 'adgsucursal.apizaco@gmail.com',
      email_subject: 'VENTA DE LA NOTA 0509',
      email_received_at: '20-12-2026 16:19 MX',
      from_folder: 'SUCURSAL ACCESORIO / FRUTAS SUCURSAL',
      to_folder: 'Liquidaciones Sucursal',
      photo_url: '/audit_photos/20-12-2026_LIQUIDADO_Nota-0509_ACC-FRU-0509B_Manzanas-Onix-Verde_750.jpg',
      note_photo_url: '/audit_photos/20-12-2026_LIQUIDADO_Nota-0509_ACC-FRU-0509B_Manzanas-Onix-Verde_750.jpg',
      drive_file_id: '1PtkZUmsDllj6Q6SFUsMmN4V-4Fkw4-jN',
      drive_url: 'https://drive.google.com/file/d/1PtkZUmsDllj6Q6SFUsMmN4V-4Fkw4-jN/view',
      ocr_extracted_text: 'VENTA DE LA NOTA 0509 · Par de manzanas de ónix verde claro · $750 MXN · Enviado por Araceli Altamirano (adgsucursal.apizaco@gmail.com)',
      ocr_model: 'gmail_verified',
      source: 'gmail_sync',
      created_at: '2026-12-20T22:19:31.000Z'
    },
    {
      id: 'MOV-0504-FLO',
      nota: '0504',
      sku: 'ACC-FLO-0504',
      item_description: 'Florero dorado con textura rayada',
      price_mxn: 340,
      status: 'LIQUIDADO',
      reason: 'Correo recibido como FLORERO VENDIDO DE LA NOTA 0504 — retirado de existencia y movido a Liquidaciones Sucursal sin duplicar.',
      sender_name: 'Araceli Altamirano',
      sender_email: 'adgsucursal.apizaco@gmail.com',
      email_subject: 'FLORERO VENDIDO DE LA NOTA 0504',
      email_received_at: '19-12-2026 12:55 MX',
      from_folder: 'SUCURSAL ACCESORIO / JARRONES FLOREROS Y MACETAS SUCURSAL',
      to_folder: 'Liquidaciones Sucursal',
      photo_url: '/audit_photos/19-12-2026_LIQUIDADO_Nota-0504_ACC-FLO-0504_Florero-Dorado_340.jpg',
      note_photo_url: '/audit_photos/19-12-2026_LIQUIDADO_Nota-0504_ACC-FLO-0504_Florero-Dorado_340.jpg',
      drive_file_id: '1DZYuUBwIr5anSzqu5RlgQJR3-oG9KlPt',
      drive_url: 'https://drive.google.com/file/d/1DZYuUBwIr5anSzqu5RlgQJR3-oG9KlPt/view',
      ocr_extracted_text: 'FLORERO VENDIDO DE LA NOTA 0504 · Florero dorado textura rayada · $340 MXN · Enviado por Araceli Altamirano (adgsucursal.apizaco@gmail.com)',
      ocr_model: 'gmail_verified',
      source: 'gmail_sync',
      created_at: '2026-12-19T18:55:20.000Z'
    }
  ];

  const seedPath = path.join(__dirname, 'data', 'auditoria_semanas_45_51.json');

  function loadSeedData() {
    try {
      if (fs.existsSync(seedPath)) {
        return JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      }
    } catch (err) {
      console.error('[Audit] Error reading seed JSON:', err.message);
    }
    return {
      source_file: 'Sin archivo',
      branch: 'Sucursal Apizaco',
      period: '',
      email_crossref_source: '',
      updated_at: '',
      notas: [],
      retiros_y_gastos: [],
      cross_reference: []
    };
  }

  function ensureAuditSeeded() {
    const seed = loadSeedData();
    const existingDataset = db.prepare("SELECT id FROM audit_datasets WHERE id = 'active'").get();
    if (!existingDataset && seed.notas.length > 0) {
      db.prepare(`
        INSERT INTO audit_datasets (id, source_file, branch, period, payload_json, updated_by, updated_at)
        VALUES ('active', ?, ?, ?, ?, 'system_seed', ?)
      `).run(
        seed.source_file || '',
        seed.branch || 'Sucursal Apizaco',
        seed.period || '',
        JSON.stringify({
          source_file: seed.source_file,
          branch: seed.branch,
          period: seed.period,
          email_crossref_source: seed.email_crossref_source,
          updated_at: seed.updated_at,
          notas: seed.notas,
          retiros_y_gastos: seed.retiros_y_gastos
        }),
        new Date().toISOString()
      );
    }

    const existingCR = db.prepare('SELECT COUNT(*) AS cnt FROM audit_crossref_items').get();
    if ((!existingCR || existingCR.cnt === 0) && Array.isArray(seed.cross_reference)) {
      const ins = db.prepare(`
        INSERT OR IGNORE INTO audit_crossref_items (
          id, nota, severity, category, email_date, email_subject,
          photo_verified, excel_ref, difference_mxn, summary, status,
          resolution_note, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'system_seed', ?)
      `);
      const now = new Date().toISOString();
      for (const item of seed.cross_reference) {
        ins.run(
          item.id, item.nota, item.severity || 'medium', item.category || 'discrepancy',
          item.email_date || '', item.email_subject || '', item.photo_verified || '',
          item.excel_ref || '', Number(item.difference_mxn || 0), item.summary || '',
          item.status || 'pendiente', now
        );
      }
    }

    const insMov = db.prepare(`
      INSERT OR IGNORE INTO audit_movement_log (
        id, nota, sku, item_description, price_mxn, status, reason,
        sender_name, sender_email, email_subject, email_received_at,
        from_folder, to_folder, photo_url, note_photo_url, drive_file_id,
        drive_url, ocr_extracted_text, ocr_model, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insInbox = db.prepare(`
      INSERT OR IGNORE INTO admin_email_inbox (
        id, account_email, account_label, sender_name, sender_email, subject, body_preview, received_at,
        status_tag, nota, photo_url, drive_url, attachments_json, is_read, source, created_at
      ) VALUES (?, 'mueblesadgoficial@gmail.com', 'Oficial ADG', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)
    `);
    for (const m of SEED_MOVEMENTS) {
      insMov.run(
        m.id, m.nota, m.sku, m.item_description, m.price_mxn, m.status, m.reason,
        m.sender_name, m.sender_email, m.email_subject, m.email_received_at,
        m.from_folder, m.to_folder, m.photo_url, m.note_photo_url, m.drive_file_id,
        m.drive_url, m.ocr_extracted_text, m.ocr_model, m.source, m.created_at
      );
      insInbox.run(
        `EML-${m.id}`,
        m.sender_name,
        m.sender_email,
        m.email_subject,
        `${m.item_description} ($${Number(m.price_mxn || 0).toLocaleString('es-MX')} MXN) · ${m.to_folder}`,
        m.email_received_at,
        m.status,
        m.nota,
        m.photo_url,
        m.drive_url,
        m.source,
        m.created_at
      );
    }

    const existingAccs = db.prepare('SELECT COUNT(*) AS cnt FROM admin_gmail_accounts').get();
    if (!existingAccs || existingAccs.cnt === 0) {
      const now = new Date().toISOString();
      const insAcc = db.prepare(`
        INSERT OR IGNORE INTO admin_gmail_accounts (
          id, email, label, enabled, allowed_senders, subject_keywords,
          allowed_extensions, only_with_attachments, created_at, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
      `);
      insAcc.run(
        'GMAIL-OFICIAL',
        'mueblesadgoficial@gmail.com',
        'Oficial ADG',
        'adgsucursal.apizaco@gmail.com, adgmuebles.apizaco@gmail.com',
        'APARTADO, VENTA, LIQUIDADO, NOTA, FLORERO, PEDIDO',
        'jpg, jpeg, png, xlsx, pdf',
        0,
        now,
        now
      );
      insAcc.run(
        'GMAIL-SUCURSAL',
        'adgsucursal.apizaco@gmail.com',
        'Sucursal Apizaco',
        '',
        '',
        'jpg, jpeg, png, xlsx, pdf',
        0,
        now,
        now
      );
    }
  }

  ensureAuditSeeded();

  const uploadMem = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 12 * 1024 * 1024 }
  });

  const auditPhotoDir = path.join(__dirname, 'public', 'audit_photos');
  try { fs.mkdirSync(auditPhotoDir, { recursive: true }); } catch (_) {}

  function formatMxTimestamp(d = new Date()) {
    const dd = String(d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit' })).padStart(2, '0');
    const mm = String(d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', month: '2-digit' })).padStart(2, '0');
    const yyyy = d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', year: 'numeric' });
    const hhmm = d.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false });
    return `${dd}-${mm}-${yyyy} ${hhmm} MX`;
  }

  async function runAuditPhotoOcr(buffer, mimeType = 'image/jpeg') {
    if (!aiClient || !buffer || !buffer.length) return { parsed: null, model: null, error: null };
    const apiKey = process.env.VISION_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey || apiKey.startsWith('TU_API_KEY')) {
      return { parsed: null, model: null, error: 'Sin clave VISION_API_KEY / GEMINI_API_KEY.' };
    }
    const prompt = `Eres el motor OCR de A.D.G. Muebles & Artesanías (Apizaco, Tlaxcala).
Analiza esta foto de nota manuscrita o artículo movido y extrae EXCLUSIVAMENTE un JSON válido:
{
  "nota": "número de nota ej. 0512 o vacío",
  "status": "APARTADO" | "LIQUIDADO",
  "client": "nombre del cliente si aparece o vacío",
  "item_description": "descripción clara del artículo o mueble",
  "price_mxn": 0,
  "deposit_mxn": 0,
  "delivery_date": "YYYY-MM-DD o vacío",
  "raw_text": "texto completo legible de la nota o etiqueta"
}`;
    try {
      const res = await aiClient.callGeminiVisionWithFallback(apiKey, [
        { text: prompt },
        { inline_data: { mime_type: mimeType || 'image/jpeg', data: buffer.toString('base64') } }
      ], { responseMimeType: 'application/json', timeoutMs: 25000, totalTimeoutMs: 45000 });
      if (!res.ok) return { parsed: null, model: res.model || null, error: res.error || 'Gemini Vision error' };
      const parsed = res.json || aiClient.tryParseJson(res.text || '');
      return { parsed: parsed && typeof parsed === 'object' ? parsed : null, model: res.model || null, error: null };
    } catch (err) {
      return { parsed: null, model: null, error: err.message };
    }
  }

  app.get('/api/audit/summary', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    try {
      ensureAuditSeeded();
      const row = db.prepare("SELECT * FROM audit_datasets WHERE id = 'active'").get();
      const dataset = row ? JSON.parse(row.payload_json) : loadSeedData();
      const notas = Array.isArray(dataset.notas) ? dataset.notas : [];
      const retiros = Array.isArray(dataset.retiros_y_gastos) ? dataset.retiros_y_gastos : [];
      const crossRef = db.prepare(`
        SELECT * FROM audit_crossref_items
        ORDER BY
          CASE status WHEN 'pendiente' THEN 0 ELSE 1 END,
          CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'new' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
          nota ASC
      `).all();

      // Build weekly summary
      const weekMap = new Map();
      for (const n of notas) {
        if (!weekMap.has(n.semana)) {
          weekMap.set(n.semana, { semana: n.semana, registros: 0, totalNotas: 0, totalAbonado: 0, notasAc: 0, retirosGastos: 0 });
        }
        const w = weekMap.get(n.semana);
        w.registros += 1;
        w.totalNotas += Number(n.total_nota || 0);
        w.totalAbonado += Number(n.abono_liq || 0);
        if (/a\/c/i.test(String(n.estatus || ''))) w.notasAc += 1;
      }
      for (const r of retiros) {
        if (!weekMap.has(r.semana)) {
          weekMap.set(r.semana, { semana: r.semana, registros: 0, totalNotas: 0, totalAbonado: 0, notasAc: 0, retirosGastos: 0 });
        }
        weekMap.get(r.semana).retirosGastos += Number(r.monto || 0);
      }
      const byWeek = [...weekMap.values()].sort((a, b) => a.semana - b.semana);

      // Cross-check against live ERP transactions table
      const erpNotesSet = new Set();
      try {
        const erpRows = db.prepare("SELECT note_number FROM transactions WHERE note_number IS NOT NULL AND note_number != ''").all();
        for (const r of erpRows) {
          const digits = String(r.note_number).replace(/\D/g, '');
          if (digits) erpNotesSet.add(digits.padStart(4, '0'));
        }
      } catch (_) {}

      const notasWithErp = notas.map((n) => {
        const digits = String(n.nota || '').replace(/\D/g, '');
        return {
          ...n,
          in_erp_db: !!(digits && erpNotesSet.has(digits.padStart(4, '0')))
        };
      });

      const totalNotas = notas.reduce((s, n) => s + Number(n.total_nota || 0), 0);
      const totalAbonado = notas.reduce((s, n) => s + Number(n.abono_liq || 0), 0);
      const totalRetirosGastos = retiros.reduce((s, r) => s + Number(r.monto || 0), 0);
      const autoAlerts = detectAutoAnomalies(notas);
      const movementLog = db.prepare('SELECT * FROM audit_movement_log ORDER BY created_at DESC LIMIT 250').all();

      res.json({
        ok: true,
        meta: {
          source_file: dataset.source_file || row?.source_file || '',
          branch: dataset.branch || 'Sucursal Apizaco',
          period: dataset.period || '',
          email_crossref_source: dataset.email_crossref_source || 'adgsucursal.apizaco@gmail.com -> mueblesadgoficial@gmail.com',
          updated_at: dataset.updated_at || row?.updated_at || ''
        },
        kpis: {
          notasCount: notas.length,
          retirosCount: retiros.length,
          totalNotas: Math.round(totalNotas * 100) / 100,
          totalAbonado: Math.round(totalAbonado * 100) / 100,
          totalSaldoEstimado: Math.max(0, Math.round((totalNotas - totalAbonado) * 100) / 100),
          totalRetirosGastos: Math.round(totalRetirosGastos * 100) / 100,
          flujoNetoEstimado: Math.round((totalAbonado - totalRetirosGastos) * 100) / 100,
          openCrossRefAlerts: crossRef.filter((c) => c.status !== 'resuelto').length,
          resolvedCrossRefAlerts: crossRef.filter((c) => c.status === 'resuelto').length,
          autoMathAlerts: autoAlerts.length,
          movementLogCount: movementLog.length
        },
        byWeek,
        cross_reference: crossRef,
        movement_log: movementLog,
        auto_alerts: autoAlerts,
        notas: notasWithErp,
        retiros_y_gastos: retiros
      });
    } catch (err) {
      console.error('[Audit API] Error:', err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/audit/movements', requireAuth, requirePermission('verReportesFinancieros'), uploadMem.single('photo'), async (req, res) => {
    try {
      const b = req.body || {};
      let savedPhotoUrl = String(b.photo_url || '').trim();
      let ocrMeta = { parsed: null, model: null, error: null };

      if (req.file && req.file.buffer) {
        const ext = (path.extname(req.file.originalname || '') || '.jpg').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const safeName = `MOV_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
        fs.writeFileSync(path.join(auditPhotoDir, safeName), req.file.buffer);
        savedPhotoUrl = `/audit_photos/${safeName}`;
        if (b.run_ocr !== 'false' && b.run_ocr !== '0') {
          ocrMeta = await runAuditPhotoOcr(req.file.buffer, req.file.mimetype);
        }
      }

      const ext = ocrMeta.parsed || {};
      const nota = String(b.nota || ext.nota || '').trim() || 'S/N';
      const rawStatus = String(b.status || ext.status || b.email_subject || '').toUpperCase();
      const status = /APARTAD|A\/C/.test(rawStatus) ? 'APARTADO' : 'LIQUIDADO';
      const sku = String(b.sku || '').trim();
      const itemDescription = String(b.item_description || ext.item_description || '').trim() || `Movimiento Nota ${nota}`;
      const priceMxn = parseNum(b.price_mxn !== undefined && b.price_mxn !== '' ? b.price_mxn : ext.price_mxn);
      const senderName = String(b.sender_name || req.user?.display_name || req.user?.username || 'Sucursal Apizaco').trim();
      const senderEmail = String(b.sender_email || 'adgsucursal.apizaco@gmail.com').trim();
      const emailSubject = String(b.email_subject || `${status} DE LA NOTA ${nota}`).trim();
      const emailReceivedAt = String(b.email_received_at || '').trim() || formatMxTimestamp();
      const fromFolder = String(b.from_folder || 'SUCURSAL ACCESORIO').trim();
      const toFolder = String(b.to_folder || (status === 'APARTADO' ? 'SUCURSAL ACC.APARTADO' : 'Ventas Sucursal')).trim();
      const reason = String(b.reason || `${emailSubject} — registrado con respaldo fotográfico.`).trim();
      const driveUrl = String(b.drive_url || '').trim();
      const id = `MOV-${nota.replace(/[^A-Za-z0-9]/g, '') || 'ADG'}-${Date.now().toString().slice(-5)}`;
      const createdAt = new Date().toISOString();

      db.prepare(`
        INSERT INTO audit_movement_log (
          id, nota, sku, item_description, price_mxn, status, reason,
          sender_name, sender_email, email_subject, email_received_at,
          from_folder, to_folder, photo_url, note_photo_url, drive_file_id,
          drive_url, ocr_extracted_text, ocr_model, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
      `).run(
        id, nota, sku, itemDescription, priceMxn, status, reason,
        senderName, senderEmail, emailSubject, emailReceivedAt,
        fromFolder, toFolder, savedPhotoUrl, savedPhotoUrl,
        driveUrl, String(ext.raw_text || '').slice(0, 1500), ocrMeta.model || '',
        req.file ? 'ocr_camera' : 'manual', createdAt
      );

      let gcalSync = null;
      if ((b.auto_schedule === 'true' || b.auto_schedule === '1') && typeof syncEventToGoogleCalendar === 'function') {
        const evDate = /^\d{4}-\d{2}-\d{2}$/.test(String(ext.delivery_date || b.date || ''))
          ? String(ext.delivery_date || b.date)
          : (typeof getTlaxcalaDateStr === 'function' ? getTlaxcalaDateStr() : createdAt.slice(0, 10));
        const evType = status === 'APARTADO' ? 'Apartado' : 'Entrega';
        const evObj = {
          id: `CAP-${Date.now().toString().slice(-6)}`,
          unit: 'Sucursal',
          type: evType,
          date: evDate,
          title: `${evType} (Nota ${nota}): ${itemDescription}`,
          client: String(ext.client || b.client || senderName).trim(),
          address: typeof resolveOriginAddress === 'function' ? resolveOriginAddress('Sucursal') : 'Sucursal Apizaco',
          amount: priceMxn,
          deposit_amount: parseNum(ext.deposit_mxn || 0),
          note_number: nota,
          decoracion_detalle: reason,
          receipt_image_url: driveUrl || savedPhotoUrl || UNIFIED_GOOGLE_CALENDAR_EMBED_URL || '',
          dispatch_origin: 'Sucursal Apizaco'
        };
        db.prepare(`
          INSERT INTO calendar_events (
            id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
            decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin, special_dispatch,
            client_phone, checklist_json, balance_to_collect
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, '', ?, ?)
        `).run(
          evObj.id, evObj.unit, evObj.type, evObj.date, evObj.title, evObj.client, evObj.address,
          evObj.amount, evObj.deposit_amount, evObj.note_number, evObj.decoracion_detalle,
          evObj.receipt_image_url, evObj.dispatch_origin,
          typeof defaultChecklistForTitle === 'function' ? defaultChecklistForTitle(itemDescription, reason) : '[]',
          Math.max(0, evObj.amount - evObj.deposit_amount)
        );
        gcalSync = await syncEventToGoogleCalendar(evObj);
      }

      res.json({
        ok: true,
        id,
        nota,
        status,
        photo_url: savedPhotoUrl,
        ocr_used: !!ocrMeta.parsed,
        ocr_model: ocrMeta.model,
        ocr_error: ocrMeta.error,
        gcalSync
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Helper: evaluate per-account Gmail filter rules before ingesting
  function evaluateAccountFilter(accountRow, payload) {
    if (!accountRow) return { allowed: true };
    if (!accountRow.enabled) {
      return { allowed: false, reason: `La cuenta ${accountRow.email} está pausada en el panel.` };
    }
    const splitList = (s) => String(s || '').split(/[,;\n]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const sender = String(payload.sender_email || '').trim().toLowerCase();
    const subject = String(payload.email_subject || '').trim().toLowerCase();
    const body = String(payload.reason || payload.item_description || '').trim().toLowerCase();
    const rawAttachments = Array.isArray(payload.attachment_names)
      ? payload.attachment_names
      : String(payload.attachment_names || '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
    const hasPhotoOrAtt = !!(payload.image_base64 || payload.photo_url || rawAttachments.length > 0);

    const allowedSenders = splitList(accountRow.allowed_senders);
    if (allowedSenders.length > 0 && sender && !allowedSenders.some((a) => sender.includes(a))) {
      return { allowed: false, reason: `Remitente ${sender} fuera del filtro de ${accountRow.email}.` };
    }

    if (accountRow.only_with_attachments && !hasPhotoOrAtt) {
      return { allowed: false, reason: `Omitido porque ${accountRow.email} solo sincroniza correos con adjuntos.` };
    }

    const keywords = splitList(accountRow.subject_keywords);
    if (keywords.length > 0) {
      const hay = `${subject} ${body} ${rawAttachments.join(' ').toLowerCase()}`;
      if (!keywords.some((kw) => hay.includes(kw))) {
        return { allowed: false, reason: `Asunto "${payload.email_subject || ''}" no coincide con palabras clave de ${accountRow.email}.` };
      }
    }

    const allowedExts = splitList(accountRow.allowed_extensions).map((e) => e.replace(/^\./, ''));
    if (allowedExts.length > 0 && rawAttachments.length > 0) {
      const matchesAnyExt = rawAttachments.some((fname) => {
        const ext = String(fname || '').split('.').pop().toLowerCase();
        return ext && allowedExts.includes(ext);
      });
      if (!matchesAnyExt) {
        return { allowed: false, reason: `Tipo de archivo adjunto fuera de extensiones permitidas (${allowedExts.join(', ')}).` };
      }
    }

    return { allowed: true, attachmentNames: rawAttachments };
  }

  function resolveSyncSecret() {
    const direct = process.env.ADG_SYNC_SECRET || process.env.SYNC_SECRET || process.env.WEBHOOK_SECRET || process.env.GMAIL_SYNC_SECRET || process.env.ADG_WEBHOOK_SECRET;
    if (direct && String(direct).trim()) return String(direct).trim();
    for (const [k, v] of Object.entries(process.env || {})) {
      const norm = String(k || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      if ((norm === 'ADGSYNCSECRET' || norm === 'SYNCSECRET' || norm === 'WEBHOOKSECRET') && v && String(v).trim()) {
        return String(v).trim();
      }
    }
    return '';
  }

  const recentWebhookPings = [];
  function recordWebhookPing(entry) {
    recentWebhookPings.unshift({ at: new Date().toISOString(), ...entry });
    if (recentWebhookPings.length > 25) recentWebhookPings.length = 25;
    console.log('[Gmail Webhook]', JSON.stringify(entry));
  }

  // Automated Gmail Apps Script / External OCR webhook ingestion endpoint (Multi-Account + Filtering)
  app.post('/api/audit/ingest-webhook', async (req, res) => {
    const b = req.body || {};
    const accountEmail = String(b.account_email || 'mueblesadgoficial@gmail.com').trim().toLowerCase();
    const subjectLog = String(b.email_subject || '').trim().slice(0, 120);
    const senderLog = String(b.sender_email || '').trim().slice(0, 100);
    try {
      const configuredSecret = resolveSyncSecret();
      const providedSecret = String(req.headers['x-adg-sync-secret'] || b.secret || '').trim();
      if (!configuredSecret || providedSecret !== configuredSecret) {
        recordWebhookPing({ account_email: accountEmail, sender_email: senderLog, subject: subjectLog, status: 401, outcome: 'unauthorized', reason: 'Secret inválido o faltante' });
        return res.status(401).json({ ok: false, error: 'Webhook no autorizado (configura ADG_SYNC_SECRET).' });
      }
      if (b.test_ping) {
        recordWebhookPing({ account_email: accountEmail, sender_email: senderLog, subject: 'TEST PING', status: 200, outcome: 'test_ok', reason: 'Conexión y clave verificadas' });
        return res.json({ ok: true, test: true, account_email: accountEmail, message: 'Conexión exitosa con ERP ADG.' });
      }
      const accountRow = db.prepare('SELECT * FROM admin_gmail_accounts WHERE LOWER(email) = ?').get(accountEmail);
      const filterCheck = evaluateAccountFilter(accountRow, b);
      if (!filterCheck.allowed) {
        recordWebhookPing({ account_email: accountEmail, sender_email: senderLog, subject: subjectLog, status: 200, outcome: 'skipped', reason: filterCheck.reason });
        return res.json({ ok: true, skipped: true, account_email: accountEmail, reason: filterCheck.reason });
      }
      const accountLabel = String(b.account_label || accountRow?.label || accountEmail).trim();
      const attachmentNames = filterCheck.attachmentNames || (Array.isArray(b.attachment_names) ? b.attachment_names : []);

      let savedPhotoUrl = String(b.photo_url || '').trim();
      let ocrMeta = { parsed: null, model: null, error: null };

      if (b.image_base64) {
        const buf = Buffer.from(String(b.image_base64).replace(/^data:[^;]+;base64,/, ''), 'base64');
        const safeName = `WH_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
        fs.writeFileSync(path.join(auditPhotoDir, safeName), buf);
        savedPhotoUrl = `/audit_photos/${safeName}`;
        ocrMeta = await runAuditPhotoOcr(buf, b.mime_type || 'image/jpeg');
      }

      const ext = ocrMeta.parsed || {};
      const subject = String(b.email_subject || '').trim();
      const statusHay = `${b.status || ''} ${subject} ${ext.status || ''}`;
      const isDesapartado = /\bDESAPARTAD|\bCANCEL\w*\s+APARTAD|\bLIBER\w*\s+APARTAD/i.test(statusHay);
      const isApartado = !isDesapartado && /APARTAD|A\/C/i.test(statusHay);
      const isLiquidado = !isDesapartado && !isApartado && /VENTA|LIQUIDAD|VENDID|FLORERO|PAGO/i.test(statusHay);
      const status = isDesapartado ? 'DESAPARTADO' : (isApartado ? 'APARTADO' : (isLiquidado ? 'LIQUIDADO' : 'GENERAL'));
      const nota = String(b.nota || ext.nota || (subject.match(/\b(\d{3,5})\b/) || [])[1] || 'S/N').trim();
      const id = `MOV-WH-${nota.replace(/[^A-Za-z0-9]/g, '') || 'ADG'}-${Date.now().toString().slice(-5)}`;
      const toFolder = String(b.to_folder || '').trim() || (status === 'APARTADO' ? 'SUCURSAL ACC.APARTADO' : (status === 'DESAPARTADO' ? 'SUCURSAL ACCESORIO' : 'Ventas Sucursal'));

      const nowIso = new Date().toISOString();
      const senderName = String(b.sender_name || accountLabel || 'Sucursal Apizaco').trim();
      const senderEmail = String(b.sender_email || accountEmail).trim();
      const receivedAt = String(b.email_received_at || formatMxTimestamp()).trim();
      const driveUrl = String(b.drive_url || '').trim();
      const itemDesc = String(b.item_description || ext.item_description || subject || `Nota ${nota}`).trim();
      const reasonText = String(b.reason || `Ingesta automática (${accountLabel}): ${subject}`).trim();

      if (status === 'APARTADO' || status === 'DESAPARTADO' || status === 'LIQUIDADO') {
        db.prepare(`
          INSERT INTO audit_movement_log (
            id, nota, sku, item_description, price_mxn, status, reason,
            sender_name, sender_email, email_subject, email_received_at,
            from_folder, to_folder, photo_url, note_photo_url, drive_file_id,
            drive_url, ocr_extracted_text, ocr_model, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'gmail_webhook', ?)
        `).run(
          id,
          nota,
          String(b.sku || '').trim(),
          itemDesc,
          parseNum(b.price_mxn ?? ext.price_mxn ?? 0),
          status,
          reasonText,
          senderName,
          senderEmail,
          subject,
          receivedAt,
          String(b.from_folder || 'SUCURSAL ACCESORIO').trim(),
          toFolder,
          savedPhotoUrl,
          savedPhotoUrl,
          String(b.drive_file_id || '').trim(),
          driveUrl,
          String(ext.raw_text || '').slice(0, 1500),
          ocrMeta.model || '',
          nowIso
        );
      }

      // Also save directly into Admin Email Inbox tab (📬 Correo / Inbox) tagged with account_email (deduplicated)
      const emailId = `EML-${Date.now().toString().slice(-7)}-${Math.random().toString(36).slice(2, 5)}`;
      let duplicateEmail = false;
      try {
        const dup = db.prepare(`
          SELECT id FROM admin_email_inbox
          WHERE LOWER(account_email) = ? AND LOWER(sender_email) = ? AND subject = ? AND received_at = ?
          LIMIT 1
        `).get(accountEmail, senderEmail.toLowerCase(), subject || `Nota ${nota}`, receivedAt);
        if (dup) {
          duplicateEmail = true;
        } else {
          db.prepare(`
            INSERT INTO admin_email_inbox (
              id, account_email, account_label, sender_name, sender_email, subject, body_preview, received_at,
              status_tag, nota, photo_url, drive_url, attachments_json, is_read, source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'gmail_webhook', ?)
          `).run(
            emailId,
            accountEmail,
            accountLabel,
            senderName,
            senderEmail,
            subject || `Nota ${nota}`,
            String(ext.raw_text || reasonText || itemDesc).slice(0, 600),
            receivedAt,
            status,
            nota,
            savedPhotoUrl,
            driveUrl,
            JSON.stringify(attachmentNames),
            nowIso
          );
        }
      } catch (_) {}

      recordWebhookPing({
        account_email: accountEmail,
        sender_email: senderLog,
        subject: subjectLog,
        status: 200,
        outcome: duplicateEmail ? 'duplicate' : 'ingested',
        reason: ocrMeta.error ? `Guardado (OCR aviso: ${String(ocrMeta.error).slice(0, 60)})` : (duplicateEmail ? 'Ya estaba en bandeja' : 'Guardado en Correo Admin')
      });

      res.json({
        ok: true,
        id,
        email_id: emailId,
        duplicate: duplicateEmail,
        account_email: accountEmail,
        account_label: accountLabel,
        nota,
        status,
        to_folder: toFolder,
        photo_url: savedPhotoUrl,
        ocr_model: ocrMeta.model
      });
    } catch (err) {
      recordWebhookPing({ account_email: accountEmail, sender_email: senderLog, subject: subjectLog, status: 500, outcome: 'error', reason: err.message });
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Admin-only Email Inbox API (strictly verModoDueno) with Multi-Gmail Accounts & Filters
  app.get('/api/admin/inbox', requireAuth, requirePermission('verModoDueno'), (_req, res) => {
    try {
      ensureAuditSeeded();
      const messages = db.prepare('SELECT * FROM admin_email_inbox ORDER BY created_at DESC LIMIT 300').all();
      const accounts = db.prepare('SELECT * FROM admin_gmail_accounts ORDER BY created_at ASC').all();
      const unreadCount = messages.filter((m) => !m.is_read).length;
      const syncSecretConfigured = !!resolveSyncSecret();
      res.json({
        ok: true,
        unreadCount,
        totalCount: messages.length,
        syncSecretConfigured,
        webhookUrl: '/api/audit/ingest-webhook',
        recentWebhookPings,
        accounts,
        messages
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/admin/inbox/accounts', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    try {
      const b = req.body || {};
      const email = String(b.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        return res.status(400).json({ ok: false, error: 'Ingresa un correo Gmail válido.' });
      }
      const label = String(b.label || email.split('@')[0]).trim();
      const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;
      const allowedSenders = String(b.allowed_senders || '').trim();
      const subjectKeywords = String(b.subject_keywords || '').trim();
      const allowedExtensions = String(b.allowed_extensions || 'jpg, jpeg, png, xlsx, pdf').trim();
      const onlyWithAtt = b.only_with_attachments ? 1 : 0;
      const now = new Date().toISOString();

      const existing = db.prepare('SELECT id FROM admin_gmail_accounts WHERE LOWER(email) = ? OR id = ?').get(email, String(b.id || ''));
      if (existing) {
        db.prepare(`
          UPDATE admin_gmail_accounts
          SET email = ?, label = ?, enabled = ?, allowed_senders = ?, subject_keywords = ?,
              allowed_extensions = ?, only_with_attachments = ?, updated_at = ?
          WHERE id = ?
        `).run(email, label, enabled, allowedSenders, subjectKeywords, allowedExtensions, onlyWithAtt, now, existing.id);
        return res.json({ ok: true, id: existing.id, email, label, updated: true });
      }

      const id = `GMAIL-${Date.now().toString().slice(-6)}`;
      db.prepare(`
        INSERT INTO admin_gmail_accounts (
          id, email, label, enabled, allowed_senders, subject_keywords,
          allowed_extensions, only_with_attachments, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, email, label, enabled, allowedSenders, subjectKeywords, allowedExtensions, onlyWithAtt, now, now);
      res.json({ ok: true, id, email, label, created: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/admin/inbox/accounts/:id', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      db.prepare('DELETE FROM admin_gmail_accounts WHERE id = ?').run(id);
      res.json({ ok: true, id });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/admin/inbox/:id/read', requireAuth, requirePermission('verModoDueno'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const isRead = req.body?.is_read === false || req.body?.is_read === 0 ? 0 : 1;
      db.prepare('UPDATE admin_email_inbox SET is_read = ? WHERE id = ?').run(isRead, id);
      res.json({ ok: true, id, is_read: isRead });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/audit/crossref/:id/status', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const status = req.body?.status === 'resuelto' ? 'resuelto' : 'pendiente';
      const note = String(req.body?.resolution_note || '').trim();
      const existing = db.prepare('SELECT id FROM audit_crossref_items WHERE id = ?').get(id);
      if (!existing) return res.status(404).json({ ok: false, error: 'Registro de cruce no encontrado.' });

      db.prepare(`
        UPDATE audit_crossref_items
        SET status = ?, resolution_note = ?, updated_by = ?, updated_at = ?
        WHERE id = ?
      `).run(status, note, req.user?.username || 'admin', new Date().toISOString(), id);

      res.json({ ok: true, id, status, resolution_note: note });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/audit/crossref', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
    try {
      const b = req.body || {};
      const nota = String(b.nota || '').trim();
      if (!nota) return res.status(400).json({ ok: false, error: 'Ingresa el número de nota.' });
      const id = `CR-${nota.replace(/[^A-Za-z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;
      db.prepare(`
        INSERT INTO audit_crossref_items (
          id, nota, severity, category, email_date, email_subject,
          photo_verified, excel_ref, difference_mxn, summary, status,
          resolution_note, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', '', ?, ?)
      `).run(
        id,
        nota,
        ['critical', 'high', 'medium', 'new'].includes(b.severity) ? b.severity : 'medium',
        b.category === 'missing_in_excel' ? 'missing_in_excel' : 'discrepancy',
        String(b.email_date || '').trim(),
        String(b.email_subject || '').trim(),
        String(b.photo_verified || '').trim(),
        String(b.excel_ref || '').trim(),
        parseNum(b.difference_mxn),
        String(b.summary || '').trim(),
        req.user?.username || 'admin',
        new Date().toISOString()
      );
      res.json({ ok: true, id });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/audit/upload-xlsx', requireAuth, requirePermission('verReportesFinancieros'), uploadMem.single('file'), (req, res) => {
    try {
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ ok: false, error: 'Sube un archivo Excel (.xlsx) válido.' });
      }
      const parsed = parseAuditWorkbookBuffer(req.file.buffer, req.file.originalname || 'Auditoria.xlsx');
      if (!parsed.notas.length) {
        return res.status(400).json({ ok: false, error: 'No se encontraron filas de notas válidas en el archivo Excel.' });
      }

      const prevRow = db.prepare("SELECT payload_json FROM audit_datasets WHERE id = 'active'").get();
      const prevMeta = prevRow ? JSON.parse(prevRow.payload_json) : {};
      const nextPayload = {
        ...parsed,
        email_crossref_source: prevMeta.email_crossref_source || 'adgsucursal.apizaco@gmail.com -> mueblesadgoficial@gmail.com'
      };

      db.prepare(`
        INSERT OR REPLACE INTO audit_datasets (id, source_file, branch, period, payload_json, updated_by, updated_at)
        VALUES ('active', ?, ?, ?, ?, ?, ?)
      `).run(
        parsed.source_file,
        parsed.branch,
        parsed.period,
        JSON.stringify(nextPayload),
        req.user?.username || 'admin',
        new Date().toISOString()
      );

      const autoAlerts = detectAutoAnomalies(parsed.notas);
      res.json({
        ok: true,
        source_file: parsed.source_file,
        period: parsed.period,
        notasCount: parsed.notas.length,
        retirosCount: parsed.retiros_y_gastos.length,
        autoMathAlerts: autoAlerts.length
      });
    } catch (err) {
      console.error('[Audit Upload XLSX] Error:', err);
      res.status(400).json({ ok: false, error: `Error al leer Excel: ${err.message}` });
    }
  });
};
