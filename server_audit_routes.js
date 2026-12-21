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
  const { db, requireAuth, requirePermission } = deps;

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
  `);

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
  }

  ensureAuditSeeded();

  const uploadMem = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 12 * 1024 * 1024 }
  });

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
          autoMathAlerts: autoAlerts.length
        },
        byWeek,
        cross_reference: crossRef,
        auto_alerts: autoAlerts,
        notas: notasWithErp,
        retiros_y_gastos: retiros
      });
    } catch (err) {
      console.error('[Audit API] Error:', err);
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
