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
          addr: 'Av. Xicohténcatl 710, Col. Centro, Apizaco, Tlaxcala',
          contact: 'Tel. 241-417-91-75 | Cel. 241-132-62-13 | adgsucursal.apizaco@gmail.com',
          footer: `A.D.G. Muebles Sucursal — Orden de Entrega Nota ${d.noteNumber}`
        }
      : {
          title: 'ORDEN DE ENTREGA - A.D.G. MUEBLES MATRIZ',
          addr: 'Av. Juárez esq. 2 de Abril, Apizaco, Tlaxcala',
          contact: 'Tel. 241-417-91-75 | Cel. 241-132-62-13 | mueblesadgoficial@gmail.com',
          footer: `A.D.G. Muebles Matriz — Orden de Entrega Nota ${d.noteNumber}`
        };

    const gmapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(d.address || storeHeader.addr)}`;
    const amapsUrl = `https://maps.apple.com/?q=${encodeURIComponent(d.address || storeHeader.addr)}`;
    const logoUrl = `${window.location.origin}/logo-original.jpg`;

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
        <p>${esc(storeHeader.addr)}</p>
        <p>${esc(storeHeader.contact)}</p>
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
