/**
 * A.D.G. Muebles & Artesanías — Centro de Precios, Catálogos de Salas e Inventarios
 * Estética Editorial Luxury sincronizada con la página principal:
 * Alabaster (#F8F5F0), Deep Espresso (#1B1714), Champagne Gold (#B08D57 / #C9A66B)
 */
(function () {
  let docsData = null;
  let activeDocTab = 'store_prices';
  let searchQuery = '';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getAuthToken() {
    return sessionStorage.getItem('adg_erp_token') || localStorage.getItem('adg_auth_token') || '';
  }

  function fmtDateMx(iso) {
    if (!iso) return 'Sin fecha';
    try {
      const d = new Date(iso);
      return d.toLocaleString('es-MX', {
        timeZone: 'America/Mexico_City',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }) + ' MX';
    } catch (_) {
      return String(iso).slice(0, 16);
    }
  }

  function fmtPrice(val) {
    if (val === null || val === undefined || val === '') return '—';
    if (typeof val === 'number' && Number.isFinite(val)) {
      return '$' + val.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return String(val);
  }

  function getVisibleTabs() {
    const base = [
      { id: 'store_prices', label: '💰 Precios de Tienda', count: (docsData?.storePrices || []).length },
      { id: 'comedores', label: '🍽️ Comedores 2026', count: (docsData?.comedoresPrices || []).length },
      { id: 'salas_catalogo', label: '🛋️ Catálogo de Salas', badge: 'PDF' },
      { id: 'salas_precios', label: '🏷️ Precios de Salas', badge: 'PDF' }
    ];
    if (docsData?.isAdmin) {
      base.push(
        { id: 'inv_bodega', label: '📦 Bodega ADG', count: (docsData?.invBodega || []).length, adminOnly: true },
        { id: 'inv_msf', label: '🏭 Inventario MSF', count: (docsData?.invMsf || []).length, adminOnly: true }
      );
    }
    return base;
  }

  function filterRows(rows, fields) {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => fields.some((k) => String(r[k] ?? '').toLowerCase().includes(q)));
  }

  function renderTableContent() {
    const body = document.getElementById('adg-docs-body');
    if (!body || !docsData) return;

    const tok = getAuthToken();

    if (activeDocTab === 'store_prices') {
      const rows = filterRows(docsData.storePrices || [], ['linea', 'tipo', 'clave', 'nombre', 'medidas', 'precio', 'observaciones']);
      if (!rows.length) {
        body.innerHTML = emptyState('No se encontraron artículos en Lista de Precios de Tienda.');
        return;
      }
      body.innerHTML = `
        <div class="text-[11px] text-[#6d5a42] px-1 flex flex-wrap justify-between gap-2">
          <span>Mostrando <strong>${rows.length}</strong> de ${(docsData.storePrices || []).length} artículos · Precio de Tienda</span>
          <span>Fuente: ${esc(docsData.sources?.storePrices || 'LISTA DE PRECIOS ADG 2026')}</span>
        </div>
        <div class="overflow-x-auto rounded-2xl border border-[#e3dacb] bg-white shadow-sm">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr style="background:#1B1714;color:#F8F5F0;">
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Clave</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Artículo</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] hidden sm:table-cell">Línea / Tipo</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] hidden md:table-cell">Medidas (L×A×F)</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] text-right">Precio Tienda</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#efe9df]">
              ${rows.slice(0, 400).map((r) => `
                <tr class="hover:bg-[#fbf6ec] transition">
                  <td class="px-3 py-2.5 font-mono text-[11px] text-[#7a6348] whitespace-nowrap">${esc(r.clave || '—')}</td>
                  <td class="px-3 py-2.5">
                    <div class="font-semibold text-[#1B1714]">${esc(r.nombre || '—')}</div>
                    ${r.observaciones ? `<div class="text-[10.5px] text-[#6d5a42] mt-0.5">${esc(r.observaciones)}</div>` : ''}
                    <div class="sm:hidden text-[10.5px] text-[#8c7a66] mt-0.5">${esc([r.linea, r.tipo, r.medidas].filter(Boolean).join(' · '))}</div>
                  </td>
                  <td class="px-3 py-2.5 text-[#5c5248] hidden sm:table-cell whitespace-nowrap">${esc([r.linea, r.tipo].filter(Boolean).join(' · ') || '—')}</td>
                  <td class="px-3 py-2.5 text-[#5c5248] hidden md:table-cell whitespace-nowrap">${esc(r.medidas || '—')}</td>
                  <td class="px-3 py-2.5 text-right font-extrabold text-[#8c6429] whitespace-nowrap">${esc(fmtPrice(r.precio))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
      return;
    }

    if (activeDocTab === 'comedores') {
      const rows = filterRows(docsData.comedoresPrices || [], ['clave', 'nombre', 'medidas', 'precio', 'observaciones']);
      if (!rows.length) {
        body.innerHTML = emptyState('No se encontraron comedores para ese filtro.');
        return;
      }
      body.innerHTML = `
        <div class="text-[11px] text-[#6d5a42] px-1 flex flex-wrap justify-between gap-2">
          <span>Mostrando <strong>${rows.length}</strong> de ${(docsData.comedoresPrices || []).length} combinaciones de comedores</span>
          <span>Fuente: ${esc(docsData.sources?.comedoresPrices || 'PRECIOS DE COMEDORES 2026')}</span>
        </div>
        <div class="overflow-x-auto rounded-2xl border border-[#e3dacb] bg-white shadow-sm">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr style="background:#1B1714;color:#F8F5F0;">
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Clave</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Comedor y Configuración</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] hidden sm:table-cell">Medidas</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] text-right">Precio Tienda</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#efe9df]">
              ${rows.slice(0, 400).map((r) => `
                <tr class="hover:bg-[#fbf6ec] transition">
                  <td class="px-3 py-2.5 font-mono text-[11px] text-[#7a6348] whitespace-nowrap">${esc(r.clave || '—')}</td>
                  <td class="px-3 py-2.5">
                    <div class="font-semibold text-[#1B1714]">${esc(r.nombre || '—')}</div>
                    ${r.observaciones ? `<div class="text-[10.5px] text-[#6d5a42] mt-0.5">${esc(r.observaciones)}</div>` : ''}
                  </td>
                  <td class="px-3 py-2.5 text-[#5c5248] hidden sm:table-cell whitespace-nowrap">${esc(r.medidas || '—')}</td>
                  <td class="px-3 py-2.5 text-right font-extrabold text-[#8c6429] whitespace-nowrap">${esc(fmtPrice(r.precio))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
      return;
    }

    if (activeDocTab === 'salas_catalogo' || activeDocTab === 'salas_precios') {
      const pdfMeta = (docsData.pdfs || []).find((p) => p.slug === activeDocTab);
      if (!pdfMeta) {
        body.innerHTML = emptyState('PDF no disponible.');
        return;
      }
      const streamUrl = `${pdfMeta.url}?token=${encodeURIComponent(tok)}`;
      body.innerHTML = `
        <div class="rounded-2xl border border-[#d8cbb6] bg-[#faf8f5] p-4 sm:p-5 space-y-4 shadow-sm">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 style="font-family:'Cormorant Garamond',Georgia,serif;" class="text-xl sm:text-2xl font-bold text-[#1B1714] leading-tight">${esc(pdfMeta.title)}</h4>
              <p class="text-xs text-[#6d5a42] mt-0.5">${esc(pdfMeta.subtitle)} · Sincronizado directo desde Google Drive</p>
            </div>
            <a href="${esc(streamUrl)}" target="_blank" rel="noopener noreferrer"
               class="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold shadow-sm transition"
               style="background:#1B1714;color:#F8F5F0;border:1px solid #C9A66B;">
              📄 Abrir PDF en Pantalla Completa ↗
            </a>
          </div>
          <div class="w-full rounded-xl overflow-hidden border border-[#d8cbb6] bg-white">
            <iframe src="${esc(streamUrl)}" title="${esc(pdfMeta.title)}" class="w-full" style="height:680px;border:0;"></iframe>
          </div>
          <p class="text-[11px] text-[#7a6348]">En tablet o celular, si el visor integrado solo muestra la primera página, usa <strong>Abrir PDF en Pantalla Completa ↗</strong>.</p>
        </div>
      `;
      return;
    }

    if (activeDocTab === 'inv_bodega' && docsData.isAdmin) {
      const rows = filterRows(docsData.invBodega || [], ['cantidad', 'nombre', 'tapiz', 'color', 'ubicacion']);
      if (!rows.length) {
        body.innerHTML = emptyState('No hay registros en Inventario Bodega ADG para ese filtro.');
        return;
      }
      body.innerHTML = `
        <div class="text-[11px] text-[#6d5a42] px-1 flex flex-wrap justify-between gap-2">
          <span>Mostrando <strong>${rows.length}</strong> de ${(docsData.invBodega || []).length} salas en Bodega ADG (Solo Admin)</span>
          <span>Fuente: ${esc(docsData.sources?.invBodega || 'INVENTARIO DE SALAS EN BODEGA ADG')}</span>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          ${rows.map((r) => `
            <div class="rounded-2xl border border-[#e3dacb] bg-white p-4 shadow-sm space-y-2 hover:border-[#B08D57] transition">
              <div class="flex items-start justify-between gap-2">
                <h4 style="font-family:'Cormorant Garamond',Georgia,serif;" class="text-lg font-bold text-[#1B1714] leading-tight">${esc(r.nombre || 'Sala')}</h4>
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap" style="background:#1B1714;color:#ebd08e;">${esc(r.cantidad || '1')}</span>
              </div>
              <div class="text-xs text-[#4a4036] space-y-1">
                <p><strong>Tapiz:</strong> ${esc(r.tapiz || '—')}</p>
                <p><strong>Color:</strong> ${esc(r.color || '—')}</p>
              </div>
              ${r.ubicacion ? `<p class="text-[11px] px-2.5 py-1.5 rounded-lg bg-[#fbf6ec] border border-[#eadcc4] text-[#5b472b] font-semibold">📍 ${esc(r.ubicacion)}</p>` : ''}
            </div>
          `).join('')}
        </div>
      `;
      return;
    }

    if (activeDocTab === 'inv_msf' && docsData.isAdmin) {
      const rows = filterRows(docsData.invMsf || [], ['clave', 'nombre', 'tipo', 'color', 'medidas', 'linea', 'acabado', 'comentario']);
      if (!rows.length) {
        body.innerHTML = emptyState('No se encontraron registros en Inventario MSF.');
        return;
      }
      body.innerHTML = `
        <div class="text-[11px] text-[#6d5a42] px-1 flex flex-wrap justify-between gap-2">
          <span>Mostrando <strong>${rows.length}</strong> de ${(docsData.invMsf || []).length} artículos · Inventario MSF (Solo Admin)</span>
          <span>Fuente: ${esc(docsData.sources?.invMsf || 'INVENTARIO MSF 2025.xlsx')}</span>
        </div>
        <div class="overflow-x-auto rounded-2xl border border-[#e3dacb] bg-white shadow-sm">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr style="background:#1B1714;color:#F8F5F0;">
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Clave</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px]">Artículo</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] hidden sm:table-cell">Color / Acabado</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] hidden md:table-cell">Medidas</th>
                <th class="px-3 py-3 font-semibold uppercase tracking-wider text-[10px] text-center">Stock</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#efe9df]">
              ${rows.slice(0, 400).map((r) => {
                const st = Number(r.stock || 0);
                const badgeCls = st > 0
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : (st < 0 ? 'bg-rose-50 text-rose-800 border-rose-200' : 'bg-[#f4efe7] text-[#6d5a42] border-[#e3dacb]');
                return `
                  <tr class="hover:bg-[#fbf6ec] transition">
                    <td class="px-3 py-2.5 font-mono text-[11px] text-[#7a6348] whitespace-nowrap">${esc(r.clave || '—')}</td>
                    <td class="px-3 py-2.5">
                      <div class="font-semibold text-[#1B1714]">${esc(r.nombre || '—')}</div>
                      <div class="text-[10.5px] text-[#8c7a66]">${esc([r.tipo, r.linea, r.comentario].filter(Boolean).join(' · '))}</div>
                    </td>
                    <td class="px-3 py-2.5 text-[#5c5248] hidden sm:table-cell">${esc([r.color, r.acabado].filter(Boolean).join(' / ') || '—')}</td>
                    <td class="px-3 py-2.5 text-[#5c5248] hidden md:table-cell whitespace-nowrap">${esc(r.medidas || '—')}</td>
                    <td class="px-3 py-2.5 text-center whitespace-nowrap">
                      <span class="inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${badgeCls}">${st}</span>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  }

  function emptyState(msg) {
    return `<div class="rounded-2xl border border-dashed border-[#d8cbb6] bg-[#faf8f5] p-10 text-center text-xs text-[#6d5a42]">${esc(msg)}</div>`;
  }

  function renderReferenceDocsUI() {
    const root = document.getElementById('reference-docs-root');
    if (!root || !docsData) return;

    const tabs = getVisibleTabs();
    if (!tabs.some((t) => t.id === activeDocTab)) activeDocTab = tabs[0].id;

    root.innerHTML = `
      <div class="rounded-3xl border border-[#e3dacb] p-5 sm:p-6 shadow-sm space-y-5" style="background:#F8F5F0;color:#1B1714;">
        <div class="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-4 border-b border-[#e3dacb]">
          <div class="space-y-1">
            <div class="w-10 h-0.5 rounded-full" style="background:#B08D57;"></div>
            <p class="text-[10.5px] uppercase tracking-[0.22em] font-bold text-[#8c6429]">Documentos Oficiales · Actualización Diaria</p>
            <h2 style="font-family:'Cormorant Garamond',Georgia,serif;" class="text-2xl sm:text-3xl font-bold text-[#1B1714] leading-tight">
              ${docsData.isAdmin ? 'Precios, Catálogos de Salas e Inventarios' : 'Precios y Catálogos de Salas'}
            </h2>
            <p class="text-xs text-[#6d5a42]">Última actualización: <strong>${esc(fmtDateMx(docsData.updatedAt))}</strong> · Sincronización automática diaria 06:00 AM MX.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${docsData.isAdmin ? `
              <button type="button" id="btn-docs-sync-now" class="px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition shadow-sm" style="background:#1B1714;color:#ebd08e;border:1px solid #C9A66B;">
                ↻ Actualizar de Drive
              </button>
            ` : ''}
          </div>
        </div>

        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div class="flex items-center gap-1.5 overflow-x-auto pb-1">
            ${tabs.map((t) => {
              const active = t.id === activeDocTab;
              return `<button type="button" data-doc-tab="${esc(t.id)}"
                class="px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap cursor-pointer border transition"
                style="${active ? 'background:#1B1714;color:#F8F5F0;border-color:#C9A66B;' : 'background:#ffffff;color:#4a4036;border-color:#e3dacb;'}">
                ${esc(t.label)}${t.count !== undefined ? ` <span class="opacity-75 font-normal">(${t.count})</span>` : (t.badge ? ` <span class="px-1.5 py-0.5 rounded bg-[#B08D57]/20 text-[10px]">${esc(t.badge)}</span>` : '')}
              </button>`;
            }).join('')}
          </div>
          <div class="w-full lg:w-72 ${activeDocTab.startsWith('salas_') ? 'hidden' : ''}">
            <input id="adg-docs-search" type="text" value="${esc(searchQuery)}" placeholder="Buscar clave, modelo, color..."
              class="w-full px-3.5 py-2 rounded-xl text-xs bg-white border border-[#d8cbb6] text-[#1B1714] focus:outline-none focus:ring-2" style="--tw-ring-color:#B08D57;" />
          </div>
        </div>

        <div id="adg-docs-sync-msg" class="hidden text-xs px-3 py-2 rounded-xl border border-[#C9A66B]/60 bg-[#fbf6ec] text-[#5b472b]"></div>
        <div id="adg-docs-body" class="space-y-3"></div>
      </div>
    `;

    root.querySelectorAll('[data-doc-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeDocTab = btn.getAttribute('data-doc-tab');
        renderReferenceDocsUI();
      });
    });

    const searchInp = document.getElementById('adg-docs-search');
    if (searchInp) {
      searchInp.addEventListener('input', (e) => {
        searchQuery = e.target.value || '';
        renderTableContent();
      });
    }

    const syncBtn = document.getElementById('btn-docs-sync-now');
    if (syncBtn) {
      syncBtn.addEventListener('click', async () => {
        const msgEl = document.getElementById('adg-docs-sync-msg');
        syncBtn.disabled = true;
        syncBtn.textContent = 'Sincronizando...';
        try {
          const r = await fetch('/api/docs/sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${getAuthToken()}` }
          });
          const d = await r.json();
          if (msgEl) {
            msgEl.classList.remove('hidden');
            msgEl.textContent = d.ok
              ? `✅ Sincronización completada (${d.updatedCount || 0} hoja(s) actualizadas desde Drive; copias previas conservadas donde falte compartir con la cuenta de servicio).`
              : `⚠️ ${d.error || 'Error al sincronizar.'}`;
          }
          await loadReferenceDocs();
        } catch (err) {
          if (msgEl) {
            msgEl.classList.remove('hidden');
            msgEl.textContent = `⚠️ Error de red: ${err.message}`;
          }
        } finally {
          syncBtn.disabled = false;
          syncBtn.textContent = '↻ Actualizar de Drive';
        }
      });
    }

    renderTableContent();
  }

  async function loadReferenceDocs() {
    const root = document.getElementById('reference-docs-root');
    if (!root) return;
    const tok = getAuthToken();
    if (!tok) return;
    root.innerHTML = '<div class="rounded-2xl border border-[#e3dacb] bg-[#F8F5F0] p-8 text-center text-xs text-[#6d5a42]">Cargando precios y catálogos de salas...</div>';
    try {
      const r = await fetch('/api/docs/reference', { headers: { Authorization: `Bearer ${tok}` } });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || `HTTP ${r.status}`);
      docsData = d;
      renderReferenceDocsUI();
    } catch (err) {
      root.innerHTML = `<div class="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-xs text-rose-800 font-semibold">Error cargando documentos: ${esc(err.message)}</div>`;
    }
  }

  window.loadReferenceDocs = loadReferenceDocs;
})();
