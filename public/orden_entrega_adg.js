/* ==========================================================================
   A.D.G. MUEBLES & ARTESANÍAS — ORDEN DE ENTREGA OFICIAL REUTILIZABLE (OCR)
   Reemplaza el texto "A.D.G. MUEBLES" por el Logo Oficial ADG + Auto-llenado
   ========================================================================== */
(function () {
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtMXN(n) {
    const val = Number(n) || 0;
    return '$' + val.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function extractFromRawText(raw) {
    const txt = String(raw || '');
    const noteMatch = txt.match(/(?:nota|folio|no\.?)\s*[:#-]?\s*([A-Z0-9-]{2,10})/i);
    const phoneMatch = txt.match(/(?:tel[eé]fono|cel|tel\.?|whatsapp)\s*[:#-]?\s*([0-9\s\-\/]{8,30})/i);
    const depositMatch = txt.match(/(?:anticipo|a\s*cuenta|abono)\s*[:$]?\s*\$?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const fleteMatch = txt.match(/(?:flete|env[ií]o)\s*[:$]?\s*\$?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const descMatch = txt.match(/descuento\s*\(?-?\s*([0-9]+(?:\.[0-9]+)?)\s*%\)?/i);
    return {
      noteNumber: noteMatch ? noteMatch[1].trim() : '',
      phone: phoneMatch ? phoneMatch[1].trim() : '',
      deposit: depositMatch ? Number(depositMatch[1].replace(/,/g, '')) : 0,
      flete: fleteMatch ? Number(fleteMatch[1].replace(/,/g, '')) : 0,
      discountPct: descMatch ? Number(descMatch[1]) : 0
    };
  }

  function readOcrFormData() {
    const unit = document.getElementById('f-unit')?.value || 'Sucursal';
    const client = document.getElementById('f-client')?.value?.trim() || 'CLIENTE A.D.G.';
    const payment = document.getElementById('f-payment')?.value || 'Transferencia';
    const deliveryDate = document.getElementById('f-delivery-date')?.value || '';
    const address = document.getElementById('f-delivery-address')?.value?.trim() || '';
    const timestamp = document.getElementById('f-timestamp')?.value || new Date().toISOString().slice(0, 10);
    const rawText = document.getElementById('ocr-raw-text')?.value || '';
    const origin = document.getElementById('ocr-origin-label')?.textContent?.trim() || unit;
    const extracted = extractFromRawText(rawText);

    const items = [];
    document.querySelectorAll('#ocr-items-container > div').forEach((row) => {
      const inputs = row.querySelectorAll('input, select');
      let desc = '';
      let qty = 1;
      let price = 0;
      inputs.forEach((inp) => {
        const ph = (inp.placeholder || '').toLowerCase();
        const type = (inp.type || '').toLowerCase();
        if (inp.tagName === 'SELECT') return;
        if (type === 'number') {
          if (ph.includes('cant') || Number(inp.value) <= 20 && qty === 1 && !ph.includes('precio') && !ph.includes('monto')) {
            qty = Math.max(1, Number(inp.value) || 1);
          } else {
            price = Number(inp.value) || 0;
          }
        } else if (inp.value && !desc) {
          desc = inp.value.trim();
        }
      });
      if (desc) {
        items.push({
          qty,
          ubi: origin,
          desc,
          l: '—',
          a: '—',
          f: '—',
          obs: price > 0 ? fmtMXN(price) : 'Por confirmar',
          flete: 'Incluido*',
          manPiso: 'Por confirmar',
          unitPrice: price
        });
      }
    });

    const subtotal = items.reduce((acc, it) => acc + (it.qty * it.unitPrice), 0);
    const discountAmt = Math.round(subtotal * (extracted.discountPct / 100));
    const subtotalAfterDesc = Math.max(0, subtotal - discountAmt);
    const totalNota = subtotalAfterDesc + extracted.flete;
    const saldo = Math.max(0, totalNota - extracted.deposit);

    return {
      unit,
      client,
      payment,
      orderDate: timestamp.slice(0, 10),
      deliveryDate,
      address,
      noteNumber: extracted.noteNumber || String(Date.now()).slice(-4),
      phone: extracted.phone || '',
      vendor: (window.currentUser && window.currentUser.nombre) ? window.currentUser.nombre : '',
      status: 'Pedido enviado y agendado',
      items,
      subtotal,
      discountPct: extracted.discountPct,
      discountAmt,
      subtotalAfterDesc,
      flete: extracted.flete,
      totalNota,
      deposit: extracted.deposit,
      saldo,
      observations: rawText && !rawText.startsWith('Selecciona una imagen')
        ? rawText.slice(0, 380)
        : 'Confirmar estado de muebles al recibir. Cualquier duda comunicarse a tienda.'
    };
  }

  function buildPrintableOrderHtml(d) {
    const isSucursal = String(d.unit || '').toLowerCase().includes('sucursal');
    const storeHeader = isSucursal
      ? {
          title: 'ORDEN DE ENTREGA - A.D.G. MUEBLES SUCURSAL',
          addr: 'Calle Xicohténcatl No. 701, Col. Centro, Apizaco, Tlaxcala',
          contact: 'Tel. 241 417 91 75 | Cel. 241 132 62 13 | adgsucursal.apizaco@gmail.com',
          footer: `A.D.G. Muebles Sucursal — Orden de Entrega Nota ${d.noteNumber}`
        }
      : {
          title: 'ORDEN DE ENTREGA - A.D.G. MUEBLES MATRIZ',
          addr: '',
          contact: '',
          footer: `A.D.G. Muebles Matriz — Orden de Entrega Nota ${d.noteNumber}`
        };

    const gmapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(d.address || storeHeader.addr || 'Apizaco, Tlaxcala')}`;
    const amapsUrl = `https://maps.apple.com/?q=${encodeURIComponent(d.address || storeHeader.addr || 'Apizaco, Tlaxcala')}`;
    const logoUrl = 'data:image/jpeg;base64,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';

    const rowsHtml = (d.items.length ? d.items : [{
      qty: 1, ubi: d.unit, desc: 'Artículo según nota capturada', l: '—', a: '—', f: '—', obs: '—', flete: 'Por confirmar', manPiso: 'Por confirmar'
    }]).map((it) => `
      <tr>
        <td class="c">${esc(it.qty)}</td>
        <td class="c">${esc(it.ubi)}</td>
        <td><strong>${esc(it.desc)}</strong></td>
        <td class="c">${esc(it.l)}</td>
        <td class="c">${esc(it.a)}</td>
        <td class="c">${esc(it.f)}</td>
        <td>${esc(it.obs)}</td>
        <td class="c">${esc(it.flete)}</td>
        <td class="c">${esc(it.manPiso)}</td>
      </tr>
    `).join('');

    return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Orden de Entrega ADG · Nota ${esc(d.noteNumber)}</title>
  <style>
    @page { size: letter; margin: 12mm; }
    * { box-sizing: border-box; font-family: Arial, Helvetica, sans-serif; }
    body { margin: 0; padding: 18px; color: #1c1917; background: #fff; font-size: 11px; }
    .no-print { display: flex; gap: 10px; justify-content: flex-end; margin-bottom: 14px; }
    .no-print button { padding: 9px 16px; border-radius: 8px; border: none; font-weight: 700; cursor: pointer; font-size: 12px; }
    .btn-print { background: #5a1219; color: #fff; }
    .btn-close { background: #e7e5e4; color: #1c1917; }
    @media print { .no-print { display: none !important; } body { padding: 0; } }
    .top-bar { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 12px; }
    .brand-logo { display: flex; align-items: center; gap: 10px; }
    .brand-logo img { height: 58px; width: auto; border-radius: 8px; object-fit: contain; border: 1px solid #d6d3d1; padding: 2px; background: #fff; }
    .store-info h1 { margin: 0; font-size: 15px; color: #1c1917; letter-spacing: 0.3px; }
    .store-info p { margin: 2px 0 0; font-size: 10px; color: #44403c; }
    .note-box { border: 2px solid #5a1219; border-radius: 4px; min-width: 125px; text-align: center; overflow: hidden; }
    .note-box .lbl { background: #f8f1f2; color: #5a1219; font-weight: 800; font-size: 9px; padding: 4px 8px; border-bottom: 1px solid #e7d5d7; }
    .note-box .val { font-size: 20px; font-weight: 900; color: #1c1917; padding: 6px 10px; }
    .section-bar { background: #5a1219; color: #fff; font-weight: 800; font-size: 10.5px; padding: 5px 10px; letter-spacing: 0.4px; margin-top: 8px; }
    table { width: 100%; border-collapse: collapse; }
    .info-tbl td { border: 1px solid #d6d3d1; padding: 5px 8px; vertical-align: middle; }
    .info-tbl td.k { background: #faf7f7; font-weight: 800; color: #44403c; width: 14%; font-size: 10px; }
    .info-tbl td.v { width: 36%; }
    .items-tbl { margin-top: 10px; }
    .items-tbl th { background: #5a1219; color: #fff; font-size: 9.5px; padding: 6px 5px; border: 1px solid #5a1219; text-align: center; }
    .items-tbl td { border: 1px solid #d6d3d1; padding: 6px 6px; font-size: 10.5px; vertical-align: top; }
    .items-tbl td.c { text-align: center; }
    .bottom-grid { display: flex; gap: 14px; margin-top: 12px; align-items: stretch; }
    .obs-box { flex: 1.3; border: 1px solid #d6b8bc; background: #fcf8f8; padding: 10px; border-radius: 3px; }
    .obs-box h3 { margin: 0 0 6px; font-size: 10.5px; color: #5a1219; }
    .obs-box p { margin: 0; white-space: pre-wrap; line-height: 1.45; font-size: 10px; color: #292524; }
    .totals-box { flex: 0.9; }
    .totals-tbl td { border: 1px solid #d6d3d1; padding: 5px 8px; font-size: 10.5px; }
    .totals-tbl td.r { text-align: right; font-weight: 700; }
    .totals-tbl tr.saldo td { background: #f8f1f2; font-weight: 900; color: #5a1219; font-size: 11.5px; border-top: 2px solid #5a1219; }
    .confirm-box { margin-top: 14px; border: 1px solid #d6b8bc; background: #fcf8f8; text-align: center; padding: 8px 12px; font-weight: 800; font-size: 10px; color: #292524; }
    .sig-grid { display: flex; gap: 28px; margin-top: 22px; }
    .sig-col { flex: 1; text-align: center; }
    .sig-area { height: 68px; border: 1px dashed #a8a29e; border-radius: 4px; margin-bottom: 6px; }
    .sig-line { border-top: 1.5px solid #44403c; padding-top: 5px; font-weight: 800; font-size: 10px; }
    .sig-sub { font-size: 9.5px; color: #57534e; margin-top: 2px; }
    .footer-line { display: flex; justify-content: space-between; margin-top: 18px; font-size: 9px; color: #78716c; border-top: 1px solid #e7e5e4; padding-top: 6px; }
    a { color: #1d4ed8; font-weight: 700; }
  </style>
</head>
<body>
  <div class="no-print">
    <button class="btn-print" onclick="window.print()">🖨️ Imprimir / Guardar PDF</button>
    <button class="btn-close" onclick="window.close()">Cerrar</button>
  </div>

  <div class="top-bar">
    <div class="brand-logo">
      <img src="${esc(logoUrl)}" alt="Logo A.D.G." />
      <div class="store-info">
        <h1>${esc(storeHeader.title)}</h1>
        ${storeHeader.addr ? `<p>${esc(storeHeader.addr)}</p>` : ''}
        ${storeHeader.contact ? `<p>${esc(storeHeader.contact)}</p>` : ''}
      </div>
    </div>
    <div class="note-box">
      <div class="lbl">NOTA DE VENTA</div>
      <div class="val">${esc(d.noteNumber)}</div>
    </div>
  </div>

  <div class="section-bar">DATOS DEL CLIENTE Y PROGRAMACIÓN DE ENTREGA</div>
  <table class="info-tbl">
    <tr>
      <td class="k">CLIENTE:</td><td class="v"><strong>${esc(d.client)}</strong></td>
      <td class="k">FECHA PEDIDO:</td><td class="v">${esc(d.orderDate)}</td>
    </tr>
    <tr>
      <td class="k">TELÉFONO:</td><td class="v">${esc(d.phone || 'Por confirmar')}</td>
      <td class="k">F.E. (ENTREGA):</td><td class="v"><strong>${esc(d.deliveryDate || 'Por confirmar')}</strong></td>
    </tr>
    <tr>
      <td class="k">DIRECCIÓN:</td><td class="v" colspan="3">${esc(d.address || 'Recoger en tienda')}</td>
    </tr>
    <tr>
      <td class="k">NAVEGACIÓN:</td>
      <td class="v" colspan="3">
        <a href="${esc(gmapsUrl)}" target="_blank">Abrir ruta en Google Maps (Android / Web)</a> &nbsp;|&nbsp;
        <a href="${esc(amapsUrl)}" target="_blank">Abrir ruta en Apple Maps (iPhone)</a>
      </td>
    </tr>
    <tr>
      <td class="k">VENDEDOR:</td><td class="v">${esc(d.vendor || '')}</td>
      <td class="k">ESTATUS:</td><td class="v">${esc(d.status)}</td>
    </tr>
  </table>

  <table class="items-tbl">
    <thead>
      <tr>
        <th style="width:6%">CANT.</th>
        <th style="width:10%">UBI</th>
        <th style="width:32%">NOMBRE / DESCRIPCIÓN</th>
        <th style="width:4%">L</th>
        <th style="width:4%">A</th>
        <th style="width:4%">F</th>
        <th style="width:18%">OBS</th>
        <th style="width:10%">FLETE</th>
        <th style="width:12%">MAN/PISO</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>

  <div class="bottom-grid">
    <div class="obs-box">
      <h3>OBSERVACIONES DE LA NOTA ${esc(d.noteNumber)}</h3>
      <p>${esc(d.observations)}</p>
    </div>
    <div class="totals-box">
      <table class="totals-tbl">
        <tr><td>Subtotal Muebles (Lista):</td><td class="r">${fmtMXN(d.subtotal)}</td></tr>
        ${d.discountPct > 0 ? `<tr><td>Descuento (-${esc(d.discountPct)}%):</td><td class="r">-${fmtMXN(d.discountAmt)}</td></tr>` : ''}
        <tr><td>Subtotal c/Desc.:</td><td class="r">${fmtMXN(d.subtotalAfterDesc)}</td></tr>
        <tr><td>Flete:</td><td class="r">${fmtMXN(d.flete)}</td></tr>
        <tr><td><strong>Total Nota:</strong></td><td class="r">${fmtMXN(d.totalNota)}</td></tr>
        <tr><td>A Cuenta (${esc(d.payment)}):</td><td class="r">${fmtMXN(d.deposit)}</td></tr>
        <tr class="saldo"><td>SALDO RESTANTE:</td><td class="r">${fmtMXN(d.saldo)}</td></tr>
      </table>
    </div>
  </div>

  <div class="confirm-box">
    YO EL C. ${esc(d.client.toUpperCase())}, CONFIRMO LA RECEPCIÓN DE LOS MUEBLES AQUÍ SEÑALADOS Y RATIFICO QUE LOS RECIBO EN BUEN ESTADO Y SIN DESPERFECTOS.
  </div>

  <div class="sig-grid">
    <div class="sig-col">
      <div class="sig-area"></div>
      <div class="sig-line">FIRMA DE CONFORMIDAD</div>
      <div class="sig-sub">Cliente: ${esc(d.client)}</div>
    </div>
    <div class="sig-col">
      <div class="sig-area"></div>
      <div class="sig-line">NOMBRE Y FIRMA DE QUIEN ENTREGA</div>
      <div class="sig-sub">${isSucursal ? 'A.D.G. Muebles Sucursal' : 'A.D.G. Muebles Matriz'}</div>
    </div>
  </div>

  <div class="footer-line">
    <span>${esc(storeHeader.footer)}</span>
    <span>Página 1 de 1</span>
  </div>
</body>
</html>`;
  }

  function openOrdenEntregaFromOcr() {
    const data = readOcrFormData();
    const html = buildPrintableOrderHtml(data);
    const win = window.open('', '_blank', 'width=920,height=1050');
    if (!win) {
      alert('Permite las ventanas emergentes para ver/imprimir la Orden de Entrega ADG.');
      return;
    }
    win.document.open();
    win.document.write(html);
    win.document.close();
  }

  // Compresión automática de fotos grandes de celular antes de OCR (reduce 8-12MB -> ~250KB)
  function attachMobileOcrCompression() {
    const input = document.getElementById('ocr-file-input');
    if (!input || input.dataset.adgCompressBound) return;
    input.dataset.adgCompressBound = '1';

    input.addEventListener('change', (e) => {
      if (input.dataset.adgCompressedOnce === '1') {
        input.dataset.adgCompressedOnce = '0';
        return;
      }
      const file = input.files && input.files[0];
      if (!file || !file.type.startsWith('image/') || file.size < 1100 * 1024) return;

      e.stopImmediatePropagation();
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxSide = 1600;
        let w = img.width;
        let h = img.height;
        if (w > maxSide || h > maxSide) {
          const scale = maxSide / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob((blob) => {
          if (!blob) return;
          const compressed = new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
          const dt = new DataTransfer();
          dt.items.add(compressed);
          input.dataset.adgCompressedOnce = '1';
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }, 'image/jpeg', 0.82);
      };
      img.onerror = () => URL.revokeObjectURL(url);
      img.src = url;
    }, true);
  }

  function initOrdenEntrega() {
    const btn = document.getElementById('btn-generate-orden-entrega');
    if (btn) btn.addEventListener('click', openOrdenEntregaFromOcr);
    attachMobileOcrCompression();
  }

  window.ADG_ORDEN_ENTREGA = { openFromOcr: openOrdenEntregaFromOcr };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initOrdenEntrega);
  } else {
    initOrdenEntrega();
  }
})();
