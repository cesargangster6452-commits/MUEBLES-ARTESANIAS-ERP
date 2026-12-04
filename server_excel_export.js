/**
 * Zero-dependency OpenXML (.xlsx) and UTF-8 BOM (.csv) exporter
 * Built on Node.js native zlib.deflateRawSync + IEEE 802.3 CRC32 for A.D.G. ERP.
 */
const zlib = require('zlib');

// Precomputed IEEE 802.3 CRC32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function stripXmlControlChars(str) {
  // Remove illegal XML 1.0 control characters (keep \t, \n, \r)
  return String(str).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function escapeXml(str) {
  return stripXmlControlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetter(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetName(rawName, usedLowerSet, fallbackIdx) {
  let cleaned = stripXmlControlChars(rawName || '')
    .replace(/[:\\/?*\[\]]/g, ' ')
    .replace(/^'+|'+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) cleaned = `Hoja${fallbackIdx}`;
  if (cleaned.length > 31) cleaned = cleaned.slice(0, 31).trim();

  let candidate = cleaned;
  let counter = 2;
  while (usedLowerSet.has(candidate.toLowerCase())) {
    const suffix = ` ${counter}`;
    const base = cleaned.slice(0, Math.max(1, 31 - suffix.length)).trim();
    candidate = `${base}${suffix}`;
    counter++;
  }
  usedLowerSet.add(candidate.toLowerCase());
  return candidate;
}

function buildCellXml(cellRef, val, styleIdx) {
  if (val === null || val === undefined || val === '') {
    return `<c r="${cellRef}" s="${styleIdx}"/>`;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return `<c r="${cellRef}" s="${styleIdx}" t="n"><v>${val}</v></c>`;
  }
  if (typeof val === 'boolean') {
    return `<c r="${cellRef}" s="${styleIdx}" t="b"><v>${val ? 1 : 0}</v></c>`;
  }
  const text = escapeXml(String(val));
  return `<c r="${cellRef}" s="${styleIdx}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function buildWorksheetXml(sheet) {
  const headers = Array.isArray(sheet.headers) ? sheet.headers : [];
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];

  let maxCols = headers.length;
  for (const r of rows) {
    if (Array.isArray(r) && r.length > maxCols) maxCols = r.length;
  }

  const colWidths = new Array(maxCols).fill(10);
  for (let c = 0; c < headers.length; c++) {
    const len = String(headers[c] ?? '').length;
    if (len + 4 > colWidths[c]) colWidths[c] = Math.min(55, len + 4);
  }
  for (const r of rows) {
    if (!Array.isArray(r)) continue;
    for (let c = 0; c < r.length; c++) {
      const val = r[c];
      const str = val === null || val === undefined ? '' : String(val);
      const firstLineLen = str.split(/\r?\n/)[0].length;
      if (firstLineLen + 3 > colWidths[c]) colWidths[c] = Math.min(55, firstLineLen + 3);
    }
  }

  const colsXml = maxCols > 0
    ? `<cols>${colWidths.map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';

  const rowXmlParts = [];
  let rowNum = 1;

  if (headers.length > 0) {
    const headerCells = headers
      .map((h, c) => buildCellXml(`${colIndexToLetter(c)}${rowNum}`, h === null || h === undefined ? '' : String(h), 1))
      .join('');
    rowXmlParts.push(`<row r="${rowNum}" ht="22" customHeight="1">${headerCells}</row>`);
    rowNum++;
  }

  for (const r of rows) {
    const arr = Array.isArray(r) ? r : [];
    const cells = arr
      .map((val, c) => buildCellXml(`${colIndexToLetter(c)}${rowNum}`, val, 0))
      .join('');
    rowXmlParts.push(`<row r="${rowNum}">${cells}</row>`);
    rowNum++;
  }

  const totalRows = Math.max(1, rowNum - 1);
  const totalCols = Math.max(1, maxCols);
  const dimRef = `A1:${colIndexToLetter(totalCols - 1)}${totalRows}`;

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    `<dimension ref="${dimRef}"/>`,
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>',
    '<sheetFormatPr defaultRowHeight="18"/>',
    colsXml,
    `<sheetData>${rowXmlParts.join('')}</sheetData>`,
    '</worksheet>'
  ].join('');
}

function buildStylesXml() {
  // Note: Excel requires fillId 0 = none and fillId 1 = gray125 before custom fills (fillId 2)
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<fonts count="2">',
    '<font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>',
    '</fonts>',
    '<fills count="3">',
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill>',
    '</fills>',
    '<borders count="2">',
    '<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border>',
    '<left style="thin"><color rgb="FFCBD5E1"/></left>',
    '<right style="thin"><color rgb="FFCBD5E1"/></right>',
    '<top style="thin"><color rgb="FFCBD5E1"/></top>',
    '<bottom style="thin"><color rgb="FFCBD5E1"/></bottom>',
    '<diagonal/>',
    '</border>',
    '</borders>',
    '<cellStyleXfs count="1">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>',
    '</cellStyleXfs>',
    '<cellXfs count="2">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>',
    '</cellXfs>',
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '</styleSheet>'
  ].join('');
}

function getDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return { dosDate, dosTime };
}

function buildZipBuffer(files) {
  const { dosDate, dosTime } = getDosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const uncompressed = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
    const compressed = zlib.deflateRawSync(uncompressed, { level: 6 });
    const checksum = crc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // compression method: DEFLATE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra field length

    localParts.push(localHeader, nameBuf, compressed);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4);         // version made by
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10);         // compression method: DEFLATE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // extra field length
    centralHeader.writeUInt16LE(0, 32);         // comment length
    centralHeader.writeUInt16LE(0, 34);         // disk number start
    centralHeader.writeUInt16LE(0, 36);         // internal attrs
    centralHeader.writeUInt32LE(0, 38);         // external attrs
    centralHeader.writeUInt32LE(offset, 42);    // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);        // End of Central Directory signature
  eocd.writeUInt16LE(0, 4);                 // disk number
  eocd.writeUInt16LE(0, 6);                 // start disk
  eocd.writeUInt16LE(files.length, 8);      // entries on this disk
  eocd.writeUInt16LE(files.length, 10);     // total entries
  eocd.writeUInt32LE(centralDir.length, 12);// central dir size
  eocd.writeUInt32LE(offset, 16);           // central dir offset
  eocd.writeUInt16LE(0, 20);                // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildXlsxBuffer(sheets) {
  const inputSheets = Array.isArray(sheets) && sheets.length > 0
    ? sheets
    : [{ name: 'Hoja1', headers: [], rows: [] }];

  const usedNames = new Set();
  const normalizedSheets = inputSheets.map((s, idx) => ({
    name: sanitizeSheetName(s?.name, usedNames, idx + 1),
    headers: Array.isArray(s?.headers) ? s.headers : [],
    rows: Array.isArray(s?.rows) ? s.rows : []
  }));

  const sheetOverrides = normalizedSheets.map((_, idx) =>
    `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join('');

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    sheetOverrides,
    '</Types>'
  ].join('');

  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>'
  ].join('');

  const workbookSheetsXml = normalizedSheets.map((s, idx) =>
    `<sheet name="${escapeXml(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`
  ).join('');

  const workbookXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    `<sheets>${workbookSheetsXml}</sheets>`,
    '</workbook>'
  ].join('');

  const wbRelsItems = normalizedSheets.map((_, idx) =>
    `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`
  );
  wbRelsItems.push(
    `<Relationship Id="rId${normalizedSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
  );

  const workbookRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    wbRelsItems.join(''),
    '</Relationships>'
  ].join('');

  const files = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: buildStylesXml() }
  ];

  normalizedSheets.forEach((sheet, idx) => {
    files.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: buildWorksheetXml(sheet)
    });
  });

  return buildZipBuffer(files);
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvUtf8Bom(headers, rows) {
  const lines = [];
  if (Array.isArray(headers) && headers.length > 0) {
    lines.push(headers.map(escapeCsvCell).join(','));
  }
  if (Array.isArray(rows)) {
    for (const r of rows) {
      const arr = Array.isArray(r) ? r : [];
      lines.push(arr.map(escapeCsvCell).join(','));
    }
  }
  return '\uFEFF' + lines.join('\r\n') + (lines.length ? '\r\n' : '');
}

module.exports = {
  buildXlsxBuffer,
  buildCsvUtf8Bom,
  colIndexToLetter,
  sanitizeSheetName
};
