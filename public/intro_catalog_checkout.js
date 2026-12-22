/* ==========================================================================
   A.D.G. MUEBLES & ARTESANÍAS — CLIENT DIGITAL CATALOG, LIGHTBOX & CHECKOUT
   ========================================================================== */
(function () {
  'use strict';

  let publicCatalogCache = [];
  let publicLayawayPct = 30;
  let publicWhatsapp = { Matriz: '', Sucursal: '', oficial: '' };
  let publicBranches = {
    Matriz: { name: 'Sucursal Matriz', address: 'Avenida Juárez esq. 2 de Abril, Apizaco, Tlaxcala' },
    Sucursal: { name: 'Sucursal Centro', address: 'Calle Xicohténcatl 701, Apizaco Centro, Tlaxcala' },
    Bodega: { name: 'Bodega A.D.G.', address: 'Calle Domingo Arenas, San Antonio Atotonilco, Tlaxcala' }
  };
  let isClientCatalogMode = false;
  let activeLightboxItem = null;
  let checkoutDraft = {
    orderType: 'Venta',
    deliveryMode: 'Entrega a domicilio',
    storeUnit: 'Matriz',
    clientName: '',
    clientPhone: '',
    deliveryAddress: '',
    deliveryDate: '',
    quantity: 1,
    paymentMethod: 'Transferencia',
    notes: ''
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtMXN(n) {
    return '$' + (Number(n) || 0).toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  function getTlaxcalaDateStr(offsetDays = 0) {
    try {
      const dt = new Date(Date.now() + offsetDays * 86400000);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(dt);
    } catch (_) {
      return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
    }
  }

  function notifyToast(msg, type) {
    if (typeof window.showAdgToast === 'function') {
      window.showAdgToast(msg, type);
      return;
    }
    let stack = document.getElementById('toast-container');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'toast-container';
      stack.className = 'fixed bottom-5 right-5 z-[9900] space-y-2 max-w-sm';
      document.body.appendChild(stack);
    }
    const el = document.createElement('div');
    const bg = type === 'error'
      ? 'bg-rose-600 text-white'
      : type === 'info'
        ? 'bg-slate-800 text-cyan-200 border border-cyan-400/40'
        : 'bg-emerald-600 text-white';
    el.className = `toast-enter px-4 py-3 rounded-xl text-xs font-semibold shadow-xl ${bg}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function isConsultOnlyItem(item) {
    if (!item) return false;
    const loc = String(item.pickup_location || '').trim().toLowerCase();
    const cat = String(item.category || '').trim().toLowerCase();
    const desc = String(item.description || '').toLowerCase();
    if (loc === 'consultar' || cat === 'selección destacada' || cat === 'seleccion destacada') return true;
    const totalStock = Number(item.stock_matriz || 0) + Number(item.stock_sucursal || 0) + Number(item.stock_bodega || 0) + Number(item.stock_tlaloc || 0);
    return totalStock === 0 && /selecionad|galería de muestra|consultar/i.test(desc);
  }

  function inferItemStore(item) {
    if (!item) return 'Matriz';
    const sm = Number(item.stock_matriz || 0);
    const ss = Number(item.stock_sucursal || 0);
    if (ss > 0 && sm <= 0) return 'Sucursal';
    if (sm > 0 && ss <= 0) return 'Matriz';
    const txt = `${item.title || ''} ${item.description || ''} ${item.pickup_location || ''}`.toLowerCase();
    if (txt.includes('sucursal') && !txt.includes('matriz')) return 'Sucursal';
    return 'Matriz';
  }

  function needsBodegaTransfer(item) {
    if (!item || isConsultOnlyItem(item)) return false;
    const sm = Number(item.stock_matriz || 0);
    const ss = Number(item.stock_sucursal || 0);
    const sb = Number(item.stock_bodega || 0);
    const loc = `${item.pickup_location || ''} ${item.description || ''}`.toLowerCase();
    const inStoreNow = sm > 0 || ss > 0;
    if (inStoreNow) return false;
    return sb > 0 || loc.includes('bodega');
  }

  function getStoreLocationMeta(item) {
    if (isConsultOnlyItem(item)) {
      const atotAddr = 'Calle Domingo Arenas, San Antonio Atotonilco, Tlaxcala';
      return {
        consultOnly: true,
        badge: '🔍 Consultar',
        label: 'Catálogo de Muestra · Consultar disponibilidad',
        address: atotAddr,
        mapsUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(atotAddr)
      };
    }
    if (needsBodegaTransfer(item)) {
      const b = publicBranches.Bodega || { name: 'Bodega A.D.G.', address: 'Calle Domingo Arenas, San Antonio Atotonilco, Tlaxcala' };
      return {
        consultOnly: false,
        badge: '📦 Bodega · 1–2 días',
        label: `Disponible en ${b.name} (entrega 1–2 días hábiles)`,
        address: b.address,
        mapsUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(b.address)
      };
    }
    const unit = inferItemStore(item);
    const b = publicBranches[unit] || (unit === 'Sucursal'
      ? { name: 'Sucursal Centro', address: 'Calle Xicohténcatl 701, Apizaco Centro, Tlaxcala' }
      : { name: 'Sucursal Matriz', address: 'Avenida Juárez esq. 2 de Abril, Apizaco, Tlaxcala' });
    return {
      consultOnly: false,
      badge: unit === 'Sucursal' ? '🏬 Sucursal' : '🏢 Matriz',
      label: `Disponible en ${b.name}`,
      address: b.address,
      mapsUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(b.address)
    };
  }

  function fmtPriceOrQuote(val) {
    const n = Number(val || 0);
    return n > 0 ? fmtMXN(n) : 'Cotizar';
  }

  // ========================================================================
  // 1. VISTA DE CATÁLOGO DIGITAL EXCLUSIVA PARA CLIENTES (SIN DATOS INTERNOS)
  // ========================================================================
  function mountClientCatalogView() {
    if (document.getElementById('adg-client-catalog-view')) return;

    const view = document.createElement('div');
    view.id = 'adg-client-catalog-view';
    view.className = 'hidden';
    view.innerHTML = `
      <header class="adg-client-header">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-4">
            <img src="logo-original.jpg" alt="A.D.G. Muebles" class="adg-brand-logo-lg" />
            <div>
              <h1 class="adg-serif text-2xl sm:text-3xl font-bold tracking-[0.14em] text-[#1b1714] leading-none">A.D.G. MUEBLES</h1>
              <p class="text-[11px] uppercase tracking-[0.22em] text-[#8c6d3b] font-semibold mt-1">Apizaco, Tlaxcala · Colección Exclusiva</p>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <button type="button" id="btn-client-back-login" class="px-4 py-2 rounded-full text-xs font-semibold border border-[#d6cab8] bg-white hover:border-[#1b1714] text-[#3a3129] transition cursor-pointer">
              🔒 Acceso Empleados
            </button>
          </div>
        </div>
      </header>

      <main class="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 pb-24 space-y-6">
        <div class="adg-editorial-hero px-6 py-7 sm:px-8 sm:py-8 flex flex-col md:flex-row md:items-end justify-between gap-5">
          <div class="space-y-2.5 max-w-xl">
            <div class="adg-gold-rule"></div>
            <p class="text-[11px] uppercase tracking-[0.26em] text-[#d8b87a] font-semibold">Showroom Digital Oficial</p>
            <h2 class="adg-serif text-3xl sm:text-4xl font-semibold text-[#faf6ef] leading-tight">Diseño y Elegancia para tu Hogar</h2>
            <p class="text-xs sm:text-sm text-[#d6cdc0] leading-relaxed">Explora nuestra selección curada. Toca cualquier pieza para verla en detalle, solicitar precio por WhatsApp o apartarla en minutos.</p>
          </div>
          <div class="w-full md:w-72">
            <input id="adg-client-search" type="text" placeholder="Buscar espejo, jarrón, color..." class="w-full" />
            <select id="adg-client-category" class="hidden">
              <option value="Todas">Todas las categorías</option>
            </select>
          </div>
        </div>

        <div id="adg-client-cat-pills" class="adg-cat-pills"></div>

        <div id="adg-client-catalog-grid" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6"></div>
      </main>
    `;

    document.body.appendChild(view);

    document.getElementById('btn-client-back-login').addEventListener('click', exitClientCatalogMode);
    document.getElementById('adg-client-search').addEventListener('input', renderClientCatalogGrid);
    document.getElementById('adg-client-category').addEventListener('change', renderClientCatalogGrid);

    const loginCatBtn = document.getElementById('btn-login-view-catalogs');
    if (loginCatBtn) {
      loginCatBtn.addEventListener('click', openClientCatalogMode);
    }
  }

  let publicWhatsappNumbers = { Matriz: '', Sucursal: '' };

  function buildQuoteWhatsappUrl(it) {
    const locMeta = getStoreLocationMeta(it);
    const unit = inferItemStore(it);
    const phone = ((unit === 'Sucursal' ? publicWhatsappNumbers.Sucursal : publicWhatsappNumbers.Matriz) || publicWhatsappNumbers.Sucursal || publicWhatsappNumbers.Matriz || '522411326213').replace(/\D/g, '');
    const msg = `Hola A.D.G. Muebles 👋 Quiero preguntar disponibilidad de: ${it.title} (Código: ${it.sku || it.id}) — ${locMeta.label}. ¿Está disponible y cuál es su precio?`;
    return `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`;
  }

  async function openClientCatalogMode() {
    mountClientCatalogView();
    isClientCatalogMode = true;
    document.getElementById('login-screen')?.classList.add('hidden');
    document.getElementById('app-header')?.classList.add('hidden');
    document.getElementById('app-main')?.classList.add('hidden');
    document.getElementById('adg-client-catalog-view')?.classList.remove('hidden');

    const grid = document.getElementById('adg-client-catalog-grid');
    if (grid) {
      grid.innerHTML = '<div class="col-span-full adg-boutique-card p-10 text-center text-sm adg-gold-text">Cargando catálogo A.D.G...</div>';
    }

    try {
      const res = await fetch('/api/public/catalog');
      const data = await res.json();
      if (data && data.ok) {
        publicCatalogCache = data.items || [];
        if (Number(data.layawayPct) >= 5) publicLayawayPct = Number(data.layawayPct);
        if (data.whatsapp) publicWhatsapp = data.whatsapp;
        if (data.branches) publicBranches = data.branches;
        if (data.whatsapp) publicWhatsappNumbers = data.whatsapp;
      }
    } catch (err) {
      notifyToast('Error cargando catálogo: ' + err.message, 'error');
    }

    renderClientCatalogGrid();
  }

  function exitClientCatalogMode() {
    isClientCatalogMode = false;
    document.getElementById('adg-client-catalog-view')?.classList.add('hidden');
    const isLoggedIn = Boolean(sessionStorage.getItem('adg_erp_token') || (typeof window.ADG_BRIDGE?.isAuthenticated === 'function' && window.ADG_BRIDGE.isAuthenticated()));
    if (isLoggedIn) {
      document.getElementById('app-header')?.classList.remove('hidden');
      document.getElementById('app-main')?.classList.remove('hidden');
    } else {
      document.getElementById('login-screen')?.classList.remove('hidden');
    }
  }

  function renderClientCatalogGrid() {
    if (!isClientCatalogMode) return;

    const availableItems = (publicCatalogCache || []).filter((i) => i.folder_status === 'Disponible');

    const catSel = document.getElementById('adg-client-category');
    const prev = catSel ? (catSel.value || 'Todas') : 'Todas';
    const cats = [...new Set(availableItems.map((i) => i.category).filter(Boolean))];
    if (catSel) {
      catSel.innerHTML = '<option value="Todas">Todas las categorías</option>' +
        cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      if (cats.includes(prev)) catSel.value = prev;
    }

    const pillsWrap = document.getElementById('adg-client-cat-pills');
    const catFilter = catSel ? catSel.value : 'Todas';
    if (pillsWrap) {
      const allCats = ['Todas', ...cats];
      pillsWrap.innerHTML = allCats.map((c) => {
        const count = c === 'Todas' ? availableItems.length : availableItems.filter((i) => i.category === c).length;
        const activeCls = catFilter === c ? 'active' : '';
        return `<button type="button" data-pill-cat="${esc(c)}" class="adg-cat-pill ${activeCls}">${esc(c)} (${count})</button>`;
      }).join('');
      pillsWrap.querySelectorAll('[data-pill-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (catSel) catSel.value = btn.getAttribute('data-pill-cat') || 'Todas';
          renderClientCatalogGrid();
        });
      });
    }

    const q = (document.getElementById('adg-client-search')?.value || '').toLowerCase();

    const filtered = availableItems.filter((it) => {
      if (catFilter !== 'Todas' && it.category !== catFilter) return false;
      if (q && !`${it.title} ${it.sku || ''} ${it.category} ${it.description}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const grid = document.getElementById('adg-client-catalog-grid');
    if (!grid) return;

    if (!filtered.length) {
      grid.innerHTML = '<div class="col-span-full adg-boutique-card p-10 text-center text-sm text-stone-400">No se encontraron artículos disponibles con ese filtro.</div>';
      return;
    }

    grid.innerHTML = filtered.map((it) => {
      const isBodega = needsBodegaTransfer(it);
      const consultOnly = isConsultOnlyItem(it);
      const locMeta = getStoreLocationMeta(it);
      const hasPrice = Number(it.price || 0) > 0;
      const waAvailUrl = buildQuoteWhatsappUrl(it);
      const detailsText = String(it.description || '').trim() || 'Colección oficial A.D.G. Muebles.';
      const skuText = String(it.sku || it.id || '').trim();
      return `
      <div class="adg-boutique-card overflow-hidden flex flex-col" data-catalog-card-id="${esc(it.id)}">
        <div class="relative adg-photo-stage adg-zoomable-wrap" data-open-lightbox="${esc(it.id)}">
          <img src="${esc(it.image_url)}" alt="${esc(it.title)}" loading="lazy" />
          <div class="absolute top-2.5 left-2.5 z-10 flex flex-wrap gap-1">
            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-white/92 text-[#3a3129] border border-[#e3dacb] shadow-sm">${esc(it.category)}</span>
            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${consultOnly ? 'bg-amber-900/90 text-amber-100' : 'bg-[#1b1714]/88 text-[#ebd08e]'}">${esc(locMeta.badge)}</span>
          </div>
          <div class="absolute bottom-2.5 right-2.5 z-10">
            <span class="px-2.5 py-1 rounded-full text-[11px] font-extrabold shadow-md border ${hasPrice ? 'bg-[#1b1714]/92 text-[#ebd08e] border-[#c9a66b]/70' : 'bg-white/92 text-[#5b472b] border-[#d8cbb6]'}">${hasPrice ? `${fmtMXN(it.price)} MXN` : (consultOnly ? 'Consultar' : 'Ver en foto')}</span>
          </div>
        </div>
        <div class="p-4 flex-1 flex flex-col justify-between gap-3">
          <div class="space-y-1.5">
            <div class="flex items-start justify-between gap-2">
              <h3 class="adg-serif text-lg font-bold text-[#1b1714] leading-snug">${esc(it.title)}</h3>
              <span class="text-xs uppercase tracking-wider font-bold adg-gold-text whitespace-nowrap pt-1">${consultOnly ? 'Consultar' : fmtPriceOrQuote(it.price)}</span>
            </div>
            ${skuText ? `<p class="text-[10px] font-mono uppercase tracking-wider text-[#8c7a66]">Código: ${esc(skuText)}</p>` : ''}
            <div class="text-xs text-[#4a4036] leading-relaxed bg-[#faf8f5] border border-[#efe9df] rounded-lg px-2.5 py-2 space-y-1.5">
              <p>${esc(detailsText)}</p>
              <p class="pt-1 border-t border-[#e7dfd3] text-[13px] font-extrabold text-[#1b1714]">💰 Precio: ${hasPrice ? `<span class="text-[#8c6429]">${fmtMXN(it.price)} MXN</span>` : '<span class="text-[#7a6348] text-xs">Ver precio en foto / Consultar</span>'}</p>
            </div>
            <div class="text-[11px] text-[#5b472b] bg-[#fbf6ec] border border-[#eadcc4] rounded-lg px-2.5 py-1.5 space-y-0.5">
              <p class="font-bold">${esc(locMeta.label)}</p>
              <p class="text-[10.5px] text-[#6d5a42]">📍 ${esc(locMeta.address)} · <a href="${esc(locMeta.mapsUrl)}" target="_blank" rel="noopener noreferrer" class="underline font-semibold text-[#8c6429]">Ver mapa ↗</a></p>
            </div>
          </div>
          <div class="pt-2.5 border-t border-[#efe9df] flex flex-col gap-2">
            <a href="${esc(waAvailUrl)}" target="_blank" rel="noopener noreferrer" class="lb-wa-btn">
              💬 Preguntar disponibilidad
            </a>
            ${!consultOnly && hasPrice ? `
              <button type="button" data-open-lightbox="${esc(it.id)}" class="adg-btn-obsidian w-full py-2.5 text-xs tracking-wide">
                Ver en Grande y Comprar
              </button>
            ` : `
              <button type="button" data-open-lightbox="${esc(it.id)}" class="adg-btn-outline-luxury w-full py-2 text-[11px]">
                ${consultOnly ? 'Ver en Grande / Detalles' : 'Ver en Grande / Apartar'}
              </button>
            `}
          </div>
        </div>
      </div>
    `;
    }).join('');
  }

  // ========================================================================
  // 2. ENLARGED IMAGE LIGHTBOX + COMPRAR -> ENTREGA/RECOGER -> COMPRA -> WA
  // ========================================================================
  function mountLightboxModal() {
    if (document.getElementById('adg-product-lightbox')) return;
    const lb = document.createElement('div');
    lb.id = 'adg-product-lightbox';
    lb.className = 'hidden';
    lb.innerHTML = `
      <div class="lb-dialog" role="dialog" aria-modal="true">
        <div class="flex items-center justify-between px-5 py-4 border-b border-[#e6ded2] bg-[#fffdf9]">
          <div class="min-w-0">
            <p id="lb-step-badge" class="text-[10px] font-bold uppercase tracking-[0.2em] text-[#9e7b43]">Vista Ampliada</p>
            <h3 id="lb-header-title" class="adg-serif text-xl sm:text-2xl font-bold text-[#1b1714] truncate">Pieza A.D.G. Muebles</h3>
          </div>
          <button type="button" id="lb-close-btn" class="w-9 h-9 rounded-full bg-white hover:bg-[#f2ece2] border border-[#dcd2c3] text-[#1b1714] text-lg font-bold flex items-center justify-center cursor-pointer">&times;</button>
        </div>
        <div id="lb-body" class="p-5"></div>
      </div>
    `;
    document.body.appendChild(lb);

    lb.addEventListener('click', (e) => {
      if (e.target === lb) closeLightbox();
    });
    document.getElementById('lb-close-btn').addEventListener('click', closeLightbox);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !lb.classList.contains('hidden')) closeLightbox();
    });
  }

  function closeLightbox() {
    document.getElementById('adg-product-lightbox')?.classList.add('hidden');
    window.dispatchEvent(new CustomEvent('adg:lightbox-changed', { detail: { open: false } }));
  }

  function findCatalogItemById(itemId) {
    let found = (publicCatalogCache || []).find((i) => String(i.id) === String(itemId));
    if (found) return found;
    if (Array.isArray(window.__adgCatalogItems)) {
      found = window.__adgCatalogItems.find((i) => String(i.id) === String(itemId));
      if (found) return found;
    }
    return null;
  }

  async function ensureCatalogLoadedForItem(itemId) {
    let item = findCatalogItemById(itemId);
    if (item) return item;
    try {
      const res = await fetch('/api/public/catalog');
      const data = await res.json();
      if (data && data.ok) {
        publicCatalogCache = data.items || [];
        if (Number(data.layawayPct) >= 5) publicLayawayPct = Number(data.layawayPct);
        if (data.whatsapp) publicWhatsapp = data.whatsapp;
        if (data.branches) publicBranches = data.branches;
        return findCatalogItemById(itemId);
      }
    } catch (_) {}
    return null;
  }

  async function openProductLightbox(itemId) {
    mountLightboxModal();
    const item = await ensureCatalogLoadedForItem(itemId);
    if (!item) return;

    activeLightboxItem = item;
    const tomorrow = getTlaxcalaDateStr(1);
    checkoutDraft = {
      orderType: 'Venta',
      deliveryMode: 'Entrega a domicilio',
      storeUnit: inferItemStore(item),
      clientName: '',
      clientPhone: '',
      deliveryAddress: '',
      deliveryDate: tomorrow,
      quantity: 1,
      paymentMethod: 'Transferencia',
      notes: ''
    };

    renderLightboxStep1();
    document.getElementById('adg-product-lightbox').classList.remove('hidden');
    window.dispatchEvent(new CustomEvent('adg:lightbox-changed', { detail: { open: true } }));
  }

  // PASO 1: Imagen en Grande + Ubicación de Tienda + Preguntar Disponibilidad / Comprar / Apartar
  function renderLightboxStep1() {
    const it = activeLightboxItem;
    document.getElementById('lb-step-badge').textContent = `${it.category || 'Catálogo A.D.G.'} · Vista Ampliada`;
    document.getElementById('lb-header-title').textContent = it.title;
    const isAvailable = it.folder_status === 'Disponible';
    const consultOnly = isConsultOnlyItem(it);
    const locMeta = getStoreLocationMeta(it);
    const inferredStore = inferItemStore(it);

    const isBodega = needsBodegaTransfer(it);
    const internalStockBadges = isClientCatalogMode
      ? ''
      : `
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 border border-white/10 text-slate-200">🏢 Matriz: ${it.stock_matriz || 0}</span>
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 border border-white/10 text-slate-200">🏬 Sucursal: ${it.stock_sucursal || 0}</span>
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 border border-white/10 text-amber-200">📦 Bodega: ${it.stock_bodega || 0}</span>
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 border border-amber-400/40 text-amber-300">Origen: ${consultOnly ? 'Consultar (Muestra)' : (isBodega ? 'Bodega A.D.G.' : inferredStore)}</span>
      `;
    const locationBoxHtml = `
      <div class="p-3 rounded-xl bg-[#fbf6ec] border border-[#e5d5b7] text-xs text-[#6b5026] space-y-1">
        <p class="font-bold">📍 ${esc(locMeta.label)}</p>
        <p class="text-[11px]">Dirección: ${esc(locMeta.address)} · <a href="${esc(locMeta.mapsUrl)}" target="_blank" rel="noopener noreferrer" class="underline font-bold text-[#8c6429]">Abrir en Google Maps ↗</a></p>
      </div>
    `;
    const waAvailUrl = buildQuoteWhatsappUrl(it);

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-4">
        <div class="lb-image-stage">
          <div class="lb-img-frame">
            <img src="${esc(it.image_url)}" alt="${esc(it.title)}" />
            <div class="adg-watermark-layer" aria-hidden="true">
              <div class="adg-watermark-logo-tile"></div>
            </div>
            <span class="adg-watermark-corner" aria-hidden="true"><img src="logo-original.jpg" alt="" /><span>A.D.G. MUEBLES</span></span>
          </div>
        </div>
        ${locationBoxHtml}
        <div class="flex flex-col gap-4 p-4 sm:p-5 rounded-xl bg-[#faf8f5] border border-[#e7dfd3]">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <span class="adg-serif text-2xl font-bold text-[#7a6348]">${consultOnly ? 'Consultar disponibilidad' : (Number(it.price || 0) > 0 ? `${fmtMXN(it.price)} MXN` : 'Cotizar precio')}</span>
              <div class="flex flex-wrap gap-1.5">${internalStockBadges}</div>
            </div>
            <p class="text-xs sm:text-sm text-[#5c5248] leading-relaxed">${esc(it.description || 'Colección oficial A.D.G. Muebles.')}</p>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full pt-2 border-t border-[#e9e1d6]">
            <a href="${esc(waAvailUrl)}" target="_blank" rel="noopener noreferrer" class="lb-wa-btn min-h-[44px]">
              💬 Preguntar disponibilidad
            </a>
            ${!consultOnly && isAvailable ? `
              <button type="button" id="lb-btn-comprar" class="${Number(it.price || 0) <= 0 ? 'adg-btn-taupe' : 'adg-btn-obsidian'} min-h-[44px] w-full px-4 py-2.5 text-xs">
                🛒 Comprar
              </button>
              <button type="button" id="lb-btn-apartar" class="adg-btn-taupe min-h-[44px] w-full px-4 py-2.5 text-xs">
                📌 Apartar
              </button>
            ` : (!consultOnly ? `
              <span class="px-4 py-2.5 rounded-lg bg-[#ebe4da] text-xs font-semibold text-[#5c5248] text-center">
                No disponible actualmente
              </span>
            ` : '')}
            <button type="button" id="lb-btn-try-in-room" class="adg-btn-outline-luxury min-h-[44px] w-full px-4 py-2.5 text-xs">
              🏠 Pruébalo en tu Sala
            </button>
          </div>
          <div class="pt-2 border-t border-[#e9e1d6]">
            <button type="button" id="lb-btn-store-pin-toggle" class="w-full py-2.5 px-3 rounded-lg border border-dashed border-[#c7b8a1] bg-[#f4efe6] hover:bg-[#ebe3d5] text-[#5b472b] text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition">
              🔒 Venta en tienda / Apartado →
            </button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('lb-btn-store-pin-toggle')?.addEventListener('click', () => {
      renderLightboxStoreReportScreen();
    });

    document.getElementById('lb-btn-try-in-room')?.addEventListener('click', () => {
      if (window.ADG_PUBLIC_AI && typeof window.ADG_PUBLIC_AI.openTryInRoom === 'function') {
        window.ADG_PUBLIC_AI.openTryInRoom({
          sku: it.sku || it.id || '',
          title: it.title || 'Mueble A.D.G.',
          image_url: it.image_url || '',
          price: Number(it.price) || 0
        });
      }
    });
    document.getElementById('lb-btn-comprar')?.addEventListener('click', () => {
      checkoutDraft.orderType = 'Venta';
      renderLightboxStep2();
    });
    document.getElementById('lb-btn-apartar')?.addEventListener('click', () => {
      checkoutDraft.orderType = 'Apartado';
      renderLightboxStep2();
    });
  }

  // PANTALLA DEDICADA: Reportar "Venta en tienda / Apartado" con PIN + Registro + Agenda
  function renderLightboxStoreReportScreen() {
    const it = activeLightboxItem;
    if (!it) return;
    const locMeta = getStoreLocationMeta(it);
    const defaultBranch = /sucursal/i.test(locMeta.label) ? 'Sucursal' : (/bodega/i.test(locMeta.label) ? 'Bodega' : 'Matriz');
    let selectedAction = 'Apartado';

    document.getElementById('lb-step-badge').textContent = '🔒 Reporte de Tienda · Autorización PIN';
    document.getElementById('lb-header-title').textContent = 'Venta en tienda / Apartado';

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-2">
          <button type="button" id="sr-back-btn" class="text-xs font-bold text-[#7a6348] hover:underline cursor-pointer">
            ← Volver al artículo
          </button>
          <span class="text-[11px] font-mono text-[#8c7a66]">Código: ${esc(it.sku || it.id)}</span>
        </div>

        <div class="flex items-center gap-3 p-3 rounded-xl bg-[#faf8f5] border border-[#e7dfd3]">
          <img src="${esc(it.image_url)}" alt="${esc(it.title)}" class="w-16 h-16 rounded-lg object-cover border border-[#dcd2c3] shrink-0 bg-white" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-bold text-[#1b1714] truncate">${esc(it.title)}</p>
            <p class="text-[11px] text-[#6d5a42] truncate">📍 ${esc(locMeta.label)}</p>
            <p class="text-xs font-bold text-[#8c6429] mt-0.5">${Number(it.price || 0) > 0 ? `${fmtMXN(it.price)} MXN` : 'Sin precio fijo'}</p>
          </div>
        </div>

        <form id="sr-report-form" class="space-y-3.5 text-xs">
          <div>
            <label class="block font-bold text-[#3a3129] mb-1.5">1. ¿Qué deseas reportar?</label>
            <div class="grid grid-cols-2 gap-2">
              <button type="button" id="sr-opt-apartado" class="py-2.5 px-3 rounded-xl border-2 border-[#b8860b] bg-[#fbf6ec] text-[#5b472b] font-extrabold text-xs cursor-pointer transition">
                📌 Apartado de tienda
              </button>
              <button type="button" id="sr-opt-venta" class="py-2.5 px-3 rounded-xl border-2 border-[#e3dacb] bg-white text-[#5c5248] font-bold text-xs cursor-pointer transition">
                ✅ Venta en tienda (Liquidado)
              </button>
            </div>
            <p id="sr-folder-hint" class="text-[11px] text-[#7a6348] mt-1">
              Ruta destino: <strong>SUCURSAL / MATRIZ ACC.APARTADO</strong> · Se oculta del catálogo público al confirmar.
            </p>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label for="sr-branch" class="block font-semibold text-[#3a3129] mb-1">Sucursal / Tienda</label>
              <select id="sr-branch" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 bg-white text-[#1b1714] font-semibold">
                <option value="Sucursal" ${defaultBranch === 'Sucursal' ? 'selected' : ''}>🏬 Sucursal Centro (Xicohténcatl 701)</option>
                <option value="Matriz" ${defaultBranch === 'Matriz' ? 'selected' : ''}>🏢 Sucursal Matriz (Av. Juárez)</option>
                <option value="Bodega" ${defaultBranch === 'Bodega' ? 'selected' : ''}>📦 Bodega Atotonilco</option>
              </select>
            </div>
            <div>
              <label for="sr-nota" class="block font-semibold text-[#3a3129] mb-1">No. de Nota</label>
              <input id="sr-nota" type="text" placeholder="Ej. 0512" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 text-[#1b1714]" />
            </div>
            <div>
              <label for="sr-staff" class="block font-semibold text-[#3a3129] mb-1">Quién reporta</label>
              <input id="sr-staff" type="text" placeholder="Ej. Araceli / Cesar" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 text-[#1b1714]" />
            </div>
            <div>
              <label for="sr-client" class="block font-semibold text-[#3a3129] mb-1">Cliente (opcional)</label>
              <input id="sr-client" type="text" placeholder="Nombre del cliente" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 text-[#1b1714]" />
            </div>
            <div>
              <label for="sr-amount" class="block font-semibold text-[#3a3129] mb-1">Total ($ MXN)</label>
              <input id="sr-amount" type="number" min="0" step="1" value="${Number(it.price || 0)}" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 text-[#1b1714]" />
            </div>
            <div>
              <label for="sr-deposit" class="block font-semibold text-[#3a3129] mb-1">Anticipo ($ MXN)</label>
              <input id="sr-deposit" type="number" min="0" step="1" value="0" class="w-full rounded-xl border border-[#d6cbb8] px-3 py-2 text-[#1b1714]" />
            </div>
          </div>

          <div class="p-3 rounded-xl bg-[#faf8f5] border border-[#e7dfd3] space-y-2">
            <label class="flex items-center gap-2 text-[11px] font-semibold text-[#3a3129] cursor-pointer">
              <input id="sr-sched-cal" type="checkbox" checked class="w-4 h-4 rounded accent-[#1b1714]" />
              <span>📅 Agendar también en Agenda Digital + Google Calendar (AGENDA ADG)</span>
            </label>
            <div class="flex items-center gap-2">
              <label for="sr-date" class="text-[11px] text-[#6d5a42] whitespace-nowrap">Fecha entrega / apartado:</label>
              <input id="sr-date" type="date" value="${esc(getTlaxcalaDateStr(0))}" class="rounded-lg border border-[#d6cbb8] px-2.5 py-1 text-xs text-[#1b1714] bg-white" />
            </div>
            <p class="text-[10.5px] text-[#7a6348]">📦 También se guardará automáticamente con foto en <strong>🔍 Auditoría → Registro de Movimientos</strong>.</p>
          </div>

          <div class="p-3.5 rounded-xl bg-[#1b1714] text-white space-y-2">
            <label for="sr-pin" class="block text-[11px] font-bold uppercase tracking-wider text-[#ebd08e]">
              🔒 PIN de autorización requerido
            </label>
            <div class="flex flex-col sm:flex-row gap-2">
              <input id="sr-pin" type="password" required autocomplete="off" placeholder="Ingresa tu PIN de tienda / dueño *" class="flex-1 rounded-lg border border-[#5c5248] bg-white px-3 py-2.5 text-xs font-mono text-[#1b1714]" />
              <button type="submit" id="sr-submit" class="px-5 py-2.5 rounded-lg bg-[#d4a853] hover:bg-[#c29640] text-[#1b1714] text-xs font-extrabold cursor-pointer whitespace-nowrap">
                Confirmar Reporte
              </button>
            </div>
            <p id="sr-error" class="hidden text-[11px] font-bold text-rose-300"></p>
          </div>
        </form>
      </div>
    `;

    function updateActionButtons() {
      const btnAp = document.getElementById('sr-opt-apartado');
      const btnVe = document.getElementById('sr-opt-venta');
      const hint = document.getElementById('sr-folder-hint');
      if (selectedAction === 'Apartado') {
        btnAp.className = 'py-2.5 px-3 rounded-xl border-2 border-[#b8860b] bg-[#fbf6ec] text-[#5b472b] font-extrabold text-xs cursor-pointer transition';
        btnVe.className = 'py-2.5 px-3 rounded-xl border-2 border-[#e3dacb] bg-white text-[#5c5248] font-bold text-xs cursor-pointer transition';
        if (hint) hint.innerHTML = 'Ruta destino: <strong>ACC.APARTADO</strong> · Se oculta del catálogo público al confirmar.';
      } else {
        btnVe.className = 'py-2.5 px-3 rounded-xl border-2 border-emerald-700 bg-emerald-50 text-emerald-900 font-extrabold text-xs cursor-pointer transition';
        btnAp.className = 'py-2.5 px-3 rounded-xl border-2 border-[#e3dacb] bg-white text-[#5c5248] font-bold text-xs cursor-pointer transition';
        if (hint) hint.innerHTML = 'Ruta destino: <strong>Liquidaciones</strong> · Se marca como vendido y sale del catálogo público.';
      }
    }

    document.getElementById('sr-back-btn')?.addEventListener('click', renderLightboxStep1);
    document.getElementById('sr-opt-apartado')?.addEventListener('click', () => { selectedAction = 'Apartado'; updateActionButtons(); });
    document.getElementById('sr-opt-venta')?.addEventListener('click', () => { selectedAction = 'Vendido'; updateActionButtons(); });
    document.getElementById('sr-pin')?.focus();

    document.getElementById('sr-report-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('sr-error');
      const btn = document.getElementById('sr-submit');
      if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
      if (btn) { btn.disabled = true; btn.textContent = 'Reportando...'; }
      try {
        const res = await fetch('/api/public/catalog/store-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            itemId: it.id,
            actionType: selectedAction,
            branch: document.getElementById('sr-branch')?.value || defaultBranch,
            noteNumber: document.getElementById('sr-nota')?.value.trim() || '',
            staffName: document.getElementById('sr-staff')?.value.trim() || 'Tienda ADG',
            clientName: document.getElementById('sr-client')?.value.trim() || '',
            amount: Number(document.getElementById('sr-amount')?.value || 0),
            depositAmount: Number(document.getElementById('sr-deposit')?.value || 0),
            alsoScheduleCalendar: !!document.getElementById('sr-sched-cal')?.checked,
            scheduleDate: document.getElementById('sr-date')?.value || '',
            pin: document.getElementById('sr-pin')?.value.trim() || ''
          })
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Respuesta inválida.' }));
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);

        publicCatalogCache = publicCatalogCache.filter((x) => String(x.id) !== String(it.id));
        renderClientCatalogGrid();

        document.getElementById('lb-step-badge').textContent = '✅ Reporte Completado';
        document.getElementById('lb-body').innerHTML = `
          <div class="p-5 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-3 text-xs text-emerald-950">
            <p class="text-base font-extrabold text-emerald-900">✅ ${data.folder_status === 'Vendido' ? 'Venta en tienda' : 'Apartado de tienda'} reportado correctamente</p>
            <p><strong>Artículo:</strong> ${esc(it.title)} (${esc(it.sku || it.id)})</p>
            <p><strong>Estatus / Carpeta:</strong> ${esc(data.folder_status)} → <strong>${esc(data.to_folder || '')}</strong> (ocultado del catálogo público)</p>
            <p><strong>Registro de Movimientos:</strong> Guardado con foto (${esc(data.movement_log_id || 'OK')})</p>
            ${data.calendar_event_id ? `<p><strong>Agenda Digital + Calendar:</strong> Agendado (${esc(data.calendar_event_id)})${data.gcalSync?.synced ? ' · Sincronizado con Google Calendar ✓' : ''}</p>` : ''}
            <button type="button" id="sr-done-close" class="w-full py-2.5 rounded-xl bg-[#1b1714] text-white font-bold cursor-pointer mt-2">
              Volver al Catálogo
            </button>
          </div>
        `;
        document.getElementById('sr-done-close')?.addEventListener('click', closeLightbox);
        notifyToast(`✅ ${data.folder_status === 'Vendido' ? 'Venta en tienda' : 'Apartado de tienda'} registrado.`);
      } catch (err) {
        if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Confirmar Reporte'; }
      }
    });
  }

  // PASO 2: Elegir "Entrega a domicilio" o "Recoger en tienda"
  function renderLightboxStep2() {
    const it = activeLightboxItem;
    const isApt = checkoutDraft.orderType === 'Apartado';
    document.getElementById('lb-step-badge').textContent = isApt ? 'Paso 1 de 3 · Apartar Artículo' : 'Paso 1 de 3 · Comprar Artículo';
    document.getElementById('lb-header-title').textContent = `${isApt ? 'Apartar' : 'Comprar'}: ${it.title}`;

    const storeInfo = publicBranches[checkoutDraft.storeUnit] || publicBranches.Matriz;

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-5">
        <div class="flex items-center gap-3 p-3.5 rounded-xl bg-slate-900/75 border border-white/10">
          <img src="${esc(it.image_url)}" alt="${esc(it.title)}" class="w-16 h-16 rounded-lg object-cover border border-white/10 shrink-0" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-bold text-white truncate">${esc(it.title)}</p>
            <p class="text-xs text-cyan-300 font-semibold">${fmtMXN(it.price)} MXN</p>
          </div>
        </div>

        <div>
          <p class="text-sm font-bold text-white mb-3">¿Cómo deseas recibir tu pedido?</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button type="button" id="lb-opt-delivery" class="lb-option-card space-y-2">
              <div class="text-2xl">🚚</div>
              <p class="text-base font-extrabold text-cyan-300">Entrega a domicilio</p>
              <p class="text-xs text-slate-300">Ingresa tu dirección y teléfono para coordinar y agendar la entrega en tu domicilio.</p>
            </button>
            <button type="button" id="lb-opt-pickup" class="lb-option-card space-y-2">
              <div class="text-2xl">🏬</div>
              <p class="text-base font-extrabold text-amber-300">Recoger en tienda</p>
              <p class="text-xs text-slate-300">Pasa directamente por tu artículo a <strong>${esc(storeInfo.name)}</strong> (${esc(storeInfo.address)}).</p>
            </button>
          </div>
        </div>

        <div class="flex justify-start pt-2">
          <button type="button" id="lb-back-1" class="btn-secondary px-4 py-2 rounded-xl text-xs font-semibold">← Volver a la imagen</button>
        </div>
      </div>
    `;

    document.getElementById('lb-opt-delivery').addEventListener('click', () => {
      checkoutDraft.deliveryMode = 'Entrega a domicilio';
      renderLightboxStep3();
    });
    document.getElementById('lb-opt-pickup').addEventListener('click', () => {
      checkoutDraft.deliveryMode = 'Recoger en tienda';
      renderLightboxStep3();
    });
    document.getElementById('lb-back-1').addEventListener('click', renderLightboxStep1);
  }

  // PASO 3: Formulario de Datos del Cliente
  function renderLightboxStep3() {
    const it = activeLightboxItem;
    const isDelivery = checkoutDraft.deliveryMode === 'Entrega a domicilio';
    document.getElementById('lb-step-badge').textContent = `Paso 2 de 3 · ${checkoutDraft.deliveryMode}`;
    document.getElementById('lb-header-title').textContent = isDelivery ? 'Datos de Entrega a Domicilio' : 'Datos para Recoger en Tienda';

    const storeInfo = publicBranches[checkoutDraft.storeUnit] || publicBranches.Matriz;

    document.getElementById('lb-body').innerHTML = `
      <form id="lb-customer-form" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Nombre completo *</label>
            <input id="lb-f-name" type="text" required value="${esc(checkoutDraft.clientName)}" placeholder="Ej. María López Hernández" class="w-full px-3.5 py-2.5 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Teléfono / WhatsApp *</label>
            <input id="lb-f-phone" type="tel" required value="${esc(checkoutDraft.clientPhone)}" placeholder="Ej. 241 123 4567" class="w-full px-3.5 py-2.5 text-sm" />
          </div>
        </div>

        ${isDelivery ? `
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Dirección exacta de entrega *</label>
            <textarea id="lb-f-address" rows="2" required placeholder="Calle, número exterior/interior, colonia, ciudad y referencias..." class="w-full px-3.5 py-2.5 text-sm">${esc(checkoutDraft.deliveryAddress)}</textarea>
          </div>
        ` : `
          <div class="p-3.5 rounded-xl bg-amber-500/10 border border-amber-400/35 text-xs text-amber-200 space-y-1">
            <p class="font-bold">📍 Punto de recolección:</p>
            <p>${esc(storeInfo.name)} — ${esc(storeInfo.address)}</p>
          </div>
        `}

        <div class="grid grid-cols-1 ${isClientCatalogMode ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-4">
          ${isClientCatalogMode ? '' : `
            <div>
              <label class="block text-xs font-semibold text-slate-300 mb-1">Tienda de origen</label>
              <select id="lb-f-store" class="w-full px-3 py-2.5 text-sm">
                <option value="Matriz" ${checkoutDraft.storeUnit === 'Matriz' ? 'selected' : ''}>🏢 Matriz (Stock: ${it.stock_matriz})</option>
                <option value="Sucursal" ${checkoutDraft.storeUnit === 'Sucursal' ? 'selected' : ''}>🏬 Sucursal (Stock: ${it.stock_sucursal})</option>
              </select>
            </div>
          `}
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">${isDelivery ? 'Fecha deseada de entrega' : 'Fecha para recoger'}</label>
            <input id="lb-f-date" type="date" value="${esc(checkoutDraft.deliveryDate)}" class="w-full px-3 py-2.5 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Cantidad</label>
            <input id="lb-f-qty" type="number" min="1" max="20" value="${checkoutDraft.quantity}" class="w-full px-3 py-2.5 text-sm" />
          </div>
        </div>

        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1">Notas o detalles adicionales (opcional)</label>
          <input id="lb-f-notes" type="text" value="${esc(checkoutDraft.notes)}" placeholder="Ej. Color preferido, horario de entrega, etc." class="w-full px-3.5 py-2.5 text-sm" />
        </div>

        <div class="flex items-center justify-between pt-2">
          <button type="button" id="lb-back-2" class="btn-secondary px-4 py-2 rounded-xl text-xs font-semibold">← Cambiar modalidad</button>
          <button type="submit" class="btn-neon px-6 py-2.5 text-sm font-extrabold">Continuar a Compra →</button>
        </div>
      </form>
    `;

    document.getElementById('lb-back-2').addEventListener('click', renderLightboxStep2);
    document.getElementById('lb-customer-form').addEventListener('submit', (e) => {
      e.preventDefault();
      checkoutDraft.clientName = document.getElementById('lb-f-name').value.trim();
      checkoutDraft.clientPhone = document.getElementById('lb-f-phone').value.trim();
      checkoutDraft.deliveryAddress = isDelivery ? document.getElementById('lb-f-address').value.trim() : '';
      const storeSel = document.getElementById('lb-f-store');
      if (storeSel) checkoutDraft.storeUnit = storeSel.value;
      checkoutDraft.deliveryDate = document.getElementById('lb-f-date').value;
      checkoutDraft.quantity = Math.max(1, Number(document.getElementById('lb-f-qty').value) || 1);
      checkoutDraft.notes = document.getElementById('lb-f-notes').value.trim();
      renderLightboxStep4();
    });
  }

  // PASO 4: Pantalla de Compra / Confirmación de Pedido
  function renderLightboxStep4() {
    const it = activeLightboxItem;
    const isApt = checkoutDraft.orderType === 'Apartado';
    const isDelivery = checkoutDraft.deliveryMode === 'Entrega a domicilio';
    const storeInfo = publicBranches[checkoutDraft.storeUnit] || publicBranches.Matriz;
    const total = (Number(it.price) || 0) * checkoutDraft.quantity;
    const deposit = isApt ? Math.round(total * (publicLayawayPct / 100)) : total;

    document.getElementById('lb-step-badge').textContent = 'Paso 3 de 3 · Pantalla de Compra';
    document.getElementById('lb-header-title').textContent = isApt ? 'Confirmar Apartado' : 'Confirmar Compra';

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-5">
        <div class="p-4 rounded-2xl bg-slate-900/85 border border-cyan-400/30 space-y-3">
          <div class="flex items-center gap-3.5">
            <img src="${esc(it.image_url)}" alt="${esc(it.title)}" class="w-20 h-20 rounded-xl object-cover border border-white/15 shrink-0" />
            <div class="min-w-0 flex-1">
              <p class="text-base font-bold text-white">${esc(it.title)}</p>
              <p class="text-xs text-slate-300">Cantidad: <strong>${checkoutDraft.quantity}</strong> · Precio unitario: ${fmtMXN(it.price)}</p>
              <p class="text-lg font-extrabold text-cyan-300 mt-1">Total: ${fmtMXN(total)} MXN</p>
              ${isApt ? `<p class="text-xs text-purple-300 font-semibold">Anticipo mínimo (${publicLayawayPct}%): ${fmtMXN(deposit)} MXN · Saldo: ${fmtMXN(total - deposit)} MXN</p>` : ''}
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-3 border-t border-white/10 text-xs">
            <p><span class="text-slate-400">Modalidad:</span> <strong>${esc(checkoutDraft.deliveryMode)}</strong></p>
            <p><span class="text-slate-400">Fecha:</span> <strong>${esc(checkoutDraft.deliveryDate)}</strong></p>
            <p><span class="text-slate-400">Cliente:</span> <strong>${esc(checkoutDraft.clientName)}</strong></p>
            <p><span class="text-slate-400">Teléfono:</span> <strong>${esc(checkoutDraft.clientPhone)}</strong></p>
            <p class="sm:col-span-2"><span class="text-slate-400">${isDelivery ? 'Dirección de entrega' : 'Sucursal para recoger'}:</span> <strong>${esc(isDelivery ? checkoutDraft.deliveryAddress : `${storeInfo.name} — ${storeInfo.address}`)}</strong></p>
            ${checkoutDraft.notes ? `<p class="sm:col-span-2"><span class="text-slate-400">Notas:</span> <strong>${esc(checkoutDraft.notes)}</strong></p>` : ''}
          </div>
        </div>

        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1.5">Método de pago</label>
          <select id="lb-f-payment" class="w-full px-3.5 py-2.5 text-sm">
            <option value="Transferencia" ${checkoutDraft.paymentMethod === 'Transferencia' ? 'selected' : ''}>🏦 Transferencia Bancaria</option>
            <option value="Efectivo" ${checkoutDraft.paymentMethod === 'Efectivo' ? 'selected' : ''}>💵 Efectivo (en tienda / contra entrega)</option>
            <option value="Tarjeta" ${checkoutDraft.paymentMethod === 'Tarjeta' ? 'selected' : ''}>💳 Tarjeta de Débito / Crédito</option>
          </select>
        </div>

        <p id="lb-submit-error" class="hidden text-xs font-semibold text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2"></p>

        <div class="flex items-center justify-between pt-1">
          <button type="button" id="lb-back-3" class="btn-secondary px-4 py-2 rounded-xl text-xs font-semibold">← Editar datos</button>
          <button type="button" id="lb-btn-confirm-order" class="btn-neon px-6 py-3 text-sm font-extrabold">
            ✅ ${isApt ? 'Confirmar Apartado' : 'Confirmar Compra'}
          </button>
        </div>
      </div>
    `;

    document.getElementById('lb-back-3').addEventListener('click', renderLightboxStep3);
    document.getElementById('lb-btn-confirm-order').addEventListener('click', submitCatalogCheckout);
  }

  async function submitCatalogCheckout() {
    const btn = document.getElementById('lb-btn-confirm-order');
    const errEl = document.getElementById('lb-submit-error');
    if (errEl) errEl.classList.add('hidden');
    checkoutDraft.paymentMethod = document.getElementById('lb-f-payment')?.value || 'Transferencia';

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Procesando pedido...';
    }

    try {
      const headers = { 'Content-Type': 'application/json' };
      const tok = sessionStorage.getItem('adg_erp_token');
      if (tok) headers['Authorization'] = `Bearer ${tok}`;

      const res = await fetch('/api/catalog/checkout', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          itemId: activeLightboxItem.id,
          order_type: checkoutDraft.orderType,
          delivery_mode: checkoutDraft.deliveryMode,
          store_unit: checkoutDraft.storeUnit,
          client_name: checkoutDraft.clientName,
          client_phone: checkoutDraft.clientPhone,
          delivery_address: checkoutDraft.deliveryAddress,
          delivery_date: checkoutDraft.deliveryDate,
          quantity: checkoutDraft.quantity,
          payment_method: checkoutDraft.paymentMethod,
          notes: checkoutDraft.notes
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'No se pudo completar el pedido.');
      }

      if (isClientCatalogMode) {
        openClientCatalogMode().catch(() => {});
      } else if (typeof window.__adgSyncState === 'function') {
        window.__adgSyncState().catch(() => {});
      }

      renderLightboxStep5(data);
      notifyToast(`✅ Pedido ${data.orderId} confirmado.`);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
      if (btn) {
        btn.disabled = false;
        btn.textContent = checkoutDraft.orderType === 'Apartado' ? '✅ Confirmar Apartado' : '✅ Confirmar Compra';
      }
    }
  }

  // PASO 5: Confirmación Limpia + Botón WhatsApp
  function renderLightboxStep5(data) {
    const it = activeLightboxItem;
    document.getElementById('lb-step-badge').textContent = '¡Pedido Registrado con Éxito!';
    document.getElementById('lb-header-title').textContent = `Folio ${data.orderId}`;

    const gcalArr = Array.isArray(data.gcalResults) ? data.gcalResults : [];
    const gcalOk = gcalArr.length > 0 && gcalArr.some((g) => g && g.synced);
    const gcalErr = gcalArr.find((g) => g && g.error)?.error || '';
    const gcalText = gcalOk
      ? 'Agendado ✓'
      : (gcalErr ? `Pendiente (${gcalErr.slice(0, 60)})` : 'Registrado en Calendario ERP');

    const internalStatus = isClientCatalogMode
      ? ''
      : `
        <p>🔔 <strong>Alerta a empleados:</strong> Enviada (${data.pushSent || 0} push)</p>
        <p>📧 <strong>Correo a tienda:</strong> ${esc(data.emailStatus || 'registrado')}</p>
        <p>📅 <strong>Google Calendar (${esc(data.storeUnit)}):</strong> ${esc(gcalText)}</p>
      `;

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-5 text-center">
        <div class="w-16 h-16 rounded-full bg-emerald-500/20 border-2 border-emerald-400 mx-auto flex items-center justify-center text-3xl">
          ✅
        </div>
        <div>
          <h4 class="text-xl font-extrabold text-white">¡Gracias, ${esc(checkoutDraft.clientName)}!</h4>
          <p class="text-xs text-slate-300 mt-1">Tu ${data.orderType === 'Apartado' ? 'apartado' : 'compra'} de <strong>${esc(it.title)}</strong> quedó registrado con el folio <strong class="text-cyan-300">${esc(data.orderId)}</strong>.</p>
        </div>

        <div class="text-left p-4 rounded-2xl bg-slate-900/80 border border-white/10 text-xs space-y-1.5">
          <p>🏬 <strong>Sucursal asignada:</strong> ${esc(data.storeName)}</p>
          <p>🚚 <strong>Modalidad:</strong> ${esc(data.deliveryMode)} · Fecha: <strong>${esc(data.scheduledDate)}</strong></p>
          <p>💰 <strong>Total:</strong> ${fmtMXN(data.totalAmount)} MXN</p>
          ${internalStatus}
        </div>

        <div class="space-y-2.5">
          <a href="${esc(data.whatsappUrl)}" target="_blank" rel="noopener noreferrer" class="lb-wa-btn">
            💬 Enviar Resumen del Pedido por WhatsApp
          </a>
          <button type="button" id="lb-done-close" class="btn-secondary w-full py-2.5 rounded-xl text-xs font-semibold">
            Cerrar y Seguir Viendo el Catálogo
          </button>
        </div>
      </div>
    `;

    document.getElementById('lb-done-close').addEventListener('click', closeLightbox);
  }

  // ========================================================================
  // 3. EVENT DELEGATION PARA ABRIR LIGHTBOX AL TOCAR CUALQUIER IMAGEN
  // ========================================================================
  function bindCatalogDelegation() {
    document.addEventListener('click', (e) => {
      const trigger = e.target.closest('[data-open-lightbox]');
      if (trigger) {
        const itemId = trigger.getAttribute('data-open-lightbox');
        if (itemId) openProductLightbox(itemId);
        return;
      }

      const img = e.target.closest('#catalog-grid img, #adg-client-catalog-grid img');
      if (img) {
        const card = img.closest('.card, .adg-boutique-card, [data-catalog-card-id]');
        if (!card) return;
        const explicitId = card.getAttribute('data-catalog-card-id') ||
          card.querySelector('[data-cat-report]')?.getAttribute('data-cat-report') ||
          card.querySelector('[data-cat-abono]')?.getAttribute('data-cat-abono') ||
          card.querySelector('[data-cat-replace]')?.getAttribute('data-cat-replace') ||
          card.querySelector('[data-open-lightbox]')?.getAttribute('data-open-lightbox');
        if (explicitId) openProductLightbox(explicitId);
      }
    });
  }

  // ========================================================================
  // 4. MÓDULO 1: BOTÓN EXPLÍCITO "SUBIR IMAGEN" (DESARROLLADOR, ADMIN, ADMINISTRADORA)
  // ========================================================================
  function bindModule1UploadButtons() {
    const btnOcrUpload = document.getElementById('btn-m1-upload-image');
    const ocrGalleryInput = document.getElementById('m1-gallery-file-input');
    const ocrMainInput = document.getElementById('ocr-file-input');

    if (btnOcrUpload && ocrGalleryInput) {
      btnOcrUpload.addEventListener('click', () => ocrGalleryInput.click());
      ocrGalleryInput.addEventListener('change', () => {
        const file = ocrGalleryInput.files && ocrGalleryInput.files[0];
        if (!file) return;
        if (ocrMainInput) {
          const dt = new DataTransfer();
          dt.items.add(file);
          ocrMainInput.files = dt.files;
          ocrMainInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const badge = document.getElementById('m1-upload-status');
        if (badge) {
          badge.textContent = `📤 Analizando imagen: ${file.name}...`;
          badge.classList.remove('hidden');
        }
      });
    }

    const btnStudioUpload = document.getElementById('btn-studio-upload-image');
    const studioFileInput = document.getElementById('studio-file-input');
    if (btnStudioUpload && studioFileInput) {
      btnStudioUpload.addEventListener('click', () => studioFileInput.click());
      studioFileInput.addEventListener('change', () => {
        const file = studioFileInput.files && studioFileInput.files[0];
        const badge = document.getElementById('studio-upload-status');
        if (file && badge) {
          badge.textContent = `📤 Imagen cargada: ${file.name} — analizando detalles y medidas...`;
          badge.classList.remove('hidden');
        }
      });
    }
  }

  function initAll() {
    mountClientCatalogView();
    mountLightboxModal();
    bindCatalogDelegation();
    bindModule1UploadButtons();
    // Client-First: abrir Catálogo Boutique de inmediato sin parpadeo del login si no hay sesión activa
    const appHeader = document.getElementById('app-header');
    const isLoggedIn = appHeader && !appHeader.classList.contains('hidden');
    const hasToken = !!(sessionStorage.getItem('adg_erp_token') || localStorage.getItem('adg_auth_token'));
    if (!isLoggedIn && !hasToken) {
      openClientCatalogMode();
    }
  }

  window.ADG_CLIENT_CATALOG = {
    closeLightbox,
    exitClientCatalogMode,
    openProductLightbox
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
