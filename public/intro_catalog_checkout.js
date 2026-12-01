/* ==========================================================================
   A.D.G. MUEBLES & ARTESANÍAS — INTRO SPLASH, LIGHTBOX, CHECKOUT & UPLOAD BTN
   ========================================================================== */
(function () {
  'use strict';

  let publicCatalogCache = [];
  let publicBranches = {
    Matriz: { name: 'Sucursal Matriz', address: 'Avenida Juárez esq. 2 de Abril, Apizaco, Tlaxcala' },
    Sucursal: { name: 'Sucursal Centro', address: 'Calle Xicohténcatl 701, Apizaco Centro, Tlaxcala' }
  };
  let isPublicCatalogMode = false;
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

  function notifyToast(msg, type) {
    if (typeof window.showAdgToast === 'function') {
      window.showAdgToast(msg, type);
      return;
    }
    let stack = document.getElementById('toast-container');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'toast-container';
      stack.className = 'fixed bottom-5 right-5 z-[100] space-y-2 max-w-sm';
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

  function inferItemStore(item) {
    if (!item) return 'Matriz';
    const sm = Number(item.stock_matriz || 0);
    const ss = Number(item.stock_sucursal || 0);
    if (ss > 0 && sm <= 0) return 'Sucursal';
    if (sm > 0 && ss <= 0) return 'Matriz';
    const txt = `${item.title || ''} ${item.description || ''}`.toLowerCase();
    if (txt.includes('sucursal') && !txt.includes('matriz')) return 'Sucursal';
    return 'Matriz';
  }

  // ========================================================================
  // 1. INTRO SPLASH SCREEN (ONLY ON APP START)
  // ========================================================================
  function mountIntroSplash() {
    if (document.getElementById('adg-intro-splash')) return;

    const splash = document.createElement('div');
    splash.id = 'adg-intro-splash';
    splash.innerHTML = `
      <div class="splash-orb splash-orb-1"></div>
      <div class="splash-orb splash-orb-2"></div>
      <div class="splash-card">
        <div class="splash-logo-pill">
          <img src="logo-original.jpg" alt="A.D.G. Muebles &amp; Artesanías" />
        </div>
        <h1 class="splash-brand-title">A.D.G. MUEBLES &amp; ARTESANÍAS</h1>
        <p class="splash-brand-sub">Elegancia, Innovación y Calidad · Apizaco, Tlaxcala</p>
        <div class="splash-divider"></div>
        <div class="splash-creator">
          <span>✦</span>
          <span>Una creación de César Cedeño</span>
          <span>✦</span>
        </div>
        <div class="splash-actions">
          <button type="button" id="btn-splash-enter" class="splash-btn-primary">
            🚀 Entrar a la App
          </button>
          <button type="button" id="btn-splash-catalogs" class="splash-btn-catalog">
            📚 Ver Catálogos
          </button>
        </div>
        <p class="splash-footer-note">Matriz Av. Juárez · Sucursal Centro Xicohténcatl · Bodega Atotonilco</p>
      </div>
    `;
    document.body.prepend(splash);

    // Barra superior para Modo Catálogo Público (sin login)
    const pubBar = document.createElement('div');
    pubBar.id = 'adg-public-catalog-bar';
    pubBar.className = 'hidden';
    pubBar.innerHTML = `
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-3 flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="logo-original-wrap">
            <img src="logo-original.jpg" alt="A.D.G." class="logo-original-img" />
          </div>
          <div>
            <p class="text-sm font-bold text-white leading-tight">A.D.G. CATÁLOGO DIGITAL</p>
            <p class="text-[11px] text-amber-300 font-semibold">Una creación de César Cedeño · Toca cualquier foto para ampliar y comprar</p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" id="btn-pub-back-splash" class="btn-secondary px-3 py-1.5 rounded-xl text-xs font-semibold">
            ← Inicio
          </button>
          <button type="button" id="btn-pub-open-login" class="btn-neon px-3.5 py-1.5 rounded-xl text-xs font-bold">
            🔐 Entrar al ERP
          </button>
        </div>
      </div>
    `;
    document.body.insertBefore(pubBar, document.getElementById('app-header') || document.body.firstChild);

    document.getElementById('btn-splash-enter').addEventListener('click', () => {
      closeIntroSplash();
      exitPublicCatalogMode();
    });

    document.getElementById('btn-splash-catalogs').addEventListener('click', async () => {
      closeIntroSplash();
      await openInAppCatalogs();
    });

    document.getElementById('btn-pub-back-splash').addEventListener('click', () => {
      exitPublicCatalogMode();
      showIntroSplash();
    });

    document.getElementById('btn-pub-open-login').addEventListener('click', () => {
      exitPublicCatalogMode();
    });

    window.showAdgIntroSplash = showIntroSplash;
  }

  function showIntroSplash() {
    const splash = document.getElementById('adg-intro-splash');
    if (!splash) return;
    splash.classList.remove('hidden', 'splash-closing');
  }

  function closeIntroSplash() {
    const splash = document.getElementById('adg-intro-splash');
    if (!splash) return;
    splash.classList.add('splash-closing');
    setTimeout(() => {
      splash.classList.add('hidden');
      splash.classList.remove('splash-closing');
    }, 380);
  }

  // ========================================================================
  // 2. ABRIR CATÁLOGOS DENTRO DE LA APP (LOGUEADO O MODO CLIENTE PÚBLICO)
  // ========================================================================
  async function openInAppCatalogs() {
    const appHeader = document.getElementById('app-header');
    const isLoggedIn = appHeader && !appHeader.classList.contains('hidden');

    if (isLoggedIn) {
      const catTabBtn = document.querySelector('.tab-btn[data-tab="catalogs"]');
      if (catTabBtn && !catTabBtn.classList.contains('hidden')) {
        catTabBtn.click();
        return;
      }
    }

    // Modo Catálogo Público dentro de la misma app (#view-catalogs)
    isPublicCatalogMode = true;
    document.getElementById('login-screen')?.classList.add('hidden');
    document.getElementById('adg-public-catalog-bar')?.classList.remove('hidden');
    document.getElementById('app-main')?.classList.remove('hidden');

    // Ocultar otros módulos y mostrar únicamente #view-catalogs
    ['view-ocr', 'view-calendar', 'view-inventory', 'view-reports', 'view-deliveries'].forEach((id) => {
      document.getElementById(id)?.classList.add('hidden');
    });
    document.getElementById('view-catalogs')?.classList.remove('hidden');

    await loadAndRenderPublicCatalog();
  }

  function exitPublicCatalogMode() {
    if (!isPublicCatalogMode) return;
    isPublicCatalogMode = false;
    document.getElementById('adg-public-catalog-bar')?.classList.add('hidden');
    const appHeader = document.getElementById('app-header');
    const isLoggedIn = appHeader && !appHeader.classList.contains('hidden');
    if (!isLoggedIn) {
      document.getElementById('app-main')?.classList.add('hidden');
      document.getElementById('login-screen')?.classList.remove('hidden');
    }
  }

  async function loadAndRenderPublicCatalog() {
    const grid = document.getElementById('catalog-grid');
    if (grid) {
      grid.innerHTML = '<div class="col-span-full card p-8 text-center text-sm text-cyan-300">Cargando catálogo oficial A.D.G...</div>';
    }
    try {
      const res = await fetch('/api/public/catalog');
      const data = await res.json();
      if (data && data.ok) {
        publicCatalogCache = data.items || [];
        if (data.branches) publicBranches = data.branches;
      }
    } catch (err) {
      notifyToast('Error cargando catálogo: ' + err.message, 'error');
    }
    renderPublicCatalogGrid('Disponible');
  }

  let activePublicFolder = 'Disponible';

  function renderPublicCatalogGrid(folder) {
    if (!isPublicCatalogMode) return;
    if (folder) activePublicFolder = folder;

    const items = publicCatalogCache || [];
    const cntDisp = items.filter((i) => i.folder_status === 'Disponible').length;
    const cntApt = items.filter((i) => i.folder_status === 'Apartado').length;
    const cntVend = items.filter((i) => i.folder_status === 'Vendido').length;
    const elD = document.getElementById('cat-count-disp');
    const elA = document.getElementById('cat-count-apt');
    const elV = document.getElementById('cat-count-vend');
    if (elD) elD.textContent = cntDisp;
    if (elA) elA.textContent = cntApt;
    if (elV) elV.textContent = cntVend;

    const catSel = document.getElementById('cat-category-filter');
    if (catSel) {
      const prev = catSel.value || 'Todas';
      const cats = [...new Set(items.map((i) => i.category).filter(Boolean))];
      catSel.innerHTML = '<option value="Todas">Todas las categorías</option>' +
        cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      if (cats.includes(prev)) catSel.value = prev;
    }

    const q = (document.getElementById('cat-search')?.value || '').toLowerCase();
    const catFilter = catSel ? catSel.value : 'Todas';

    const filtered = items.filter((it) => {
      if (it.folder_status !== activePublicFolder) return false;
      if (catFilter !== 'Todas' && it.category !== catFilter) return false;
      if (q && !`${it.title} ${it.sku} ${it.category} ${it.description}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const grid = document.getElementById('catalog-grid');
    if (!grid) return;
    if (!filtered.length) {
      grid.innerHTML = `<div class="col-span-full card p-10 text-center text-sm text-slate-400">No hay artículos en <strong>${esc(activePublicFolder)}</strong> con este filtro.</div>`;
      return;
    }

    grid.innerHTML = filtered.map((it) => {
      const statusBadge = it.folder_status === 'Apartado'
        ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-500/25 text-purple-200 border border-purple-400/40">📁 APARTADO</span>'
        : it.folder_status === 'Vendido'
          ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/25 text-emerald-200 border border-emerald-400/40">✓ VENDIDO</span>'
          : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-cyan-500/20 text-cyan-200 border border-cyan-400/40">DISPONIBLE</span>';

      return `
        <div class="card overflow-hidden flex flex-col" data-catalog-card-id="${esc(it.id)}">
          <div class="relative h-52 bg-slate-900 overflow-hidden adg-zoomable-wrap" data-open-lightbox="${esc(it.id)}">
            <img src="${esc(it.image_url)}" alt="${esc(it.title)}" class="w-full h-full object-cover" />
            <div class="absolute top-2.5 left-2.5 flex items-center gap-1.5">
              ${statusBadge}
              <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-black/70 text-slate-200 border border-white/15">${esc(it.category)}</span>
            </div>
            <span class="adg-zoom-pill">🔍 Ampliar / Comprar</span>
          </div>
          <div class="p-4 flex-1 flex flex-col justify-between gap-3">
            <div class="space-y-1.5">
              <div class="flex items-start justify-between gap-2">
                <h3 class="text-sm font-bold text-white leading-snug">${esc(it.title)}</h3>
                <span class="text-sm font-bold text-cyan-300 whitespace-nowrap">${fmtMXN(it.price)}</span>
              </div>
              <p class="text-[11px] text-slate-400">${esc(it.description || '')}</p>
              <div class="flex items-center gap-2 text-[11px] pt-1">
                <span class="px-2 py-0.5 rounded-lg bg-slate-800 border border-white/10 text-slate-200">🏢 Matriz: <strong>${it.stock_matriz}</strong></span>
                <span class="px-2 py-0.5 rounded-lg bg-slate-800 border border-white/10 text-slate-200">🏬 Sucursal: <strong>${it.stock_sucursal}</strong></span>
              </div>
            </div>
            <div class="pt-2 border-t border-white/10">
              ${it.folder_status === 'Disponible' ? `
                <button type="button" data-open-lightbox="${esc(it.id)}" class="btn-neon w-full py-2 text-xs">
                  🔍 Ver en Grande y Comprar
                </button>
              ` : `
                <button type="button" data-open-lightbox="${esc(it.id)}" class="btn-secondary w-full py-2 rounded-xl text-xs font-semibold">
                  🔍 Ver Imagen en Grande
                </button>
              `}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // ========================================================================
  // 3. ENLARGED IMAGE LIGHTBOX + COMPRAR -> ENTREGA/RECOGER -> COMPRA -> WA
  // ========================================================================
  function mountLightboxModal() {
    if (document.getElementById('adg-product-lightbox')) return;
    const lb = document.createElement('div');
    lb.id = 'adg-product-lightbox';
    lb.className = 'hidden';
    lb.innerHTML = `
      <div class="lb-dialog" role="dialog" aria-modal="true">
        <div class="flex items-center justify-between px-5 py-3.5 border-b border-white/10 bg-slate-950/70">
          <div class="min-w-0">
            <p id="lb-step-badge" class="text-[10px] font-bold uppercase tracking-widest text-cyan-400">Vista Ampliada</p>
            <h3 id="lb-header-title" class="text-sm sm:text-base font-bold text-white truncate">Artículo A.D.G.</h3>
          </div>
          <button type="button" id="lb-close-btn" class="w-9 h-9 rounded-xl bg-white/5 hover:bg-white/15 border border-white/10 text-slate-200 text-lg font-bold flex items-center justify-center cursor-pointer">&times;</button>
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
  }

  function findCatalogItemById(itemId) {
    // Buscar en caché público o en las tarjetas del DOM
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
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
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
  }

  // PASO 1: Imagen en Grande + Botón "Comprar" (y "Apartar")
  function renderLightboxStep1() {
    const it = activeLightboxItem;
    document.getElementById('lb-step-badge').textContent = `${it.category || 'Catálogo A.D.G.'} · Vista Ampliada`;
    document.getElementById('lb-header-title').textContent = it.title;
    const isAvailable = it.folder_status === 'Disponible';
    const inferredStore = inferItemStore(it);

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-4">
        <div class="lb-image-stage rounded-2xl border border-white/10">
          <img src="${esc(it.image_url)}" alt="${esc(it.title)}" />
        </div>
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-2xl bg-slate-900/80 border border-white/10">
          <div class="space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-xl font-extrabold text-cyan-300">${fmtMXN(it.price)} MXN</span>
              <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 border border-white/10 text-slate-200">🏢 Matriz: ${it.stock_matriz}</span>
              <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 border border-white/10 text-slate-200">🏬 Sucursal: ${it.stock_sucursal}</span>
              <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 border border-amber-400/40 text-amber-300">Tienda origen: ${inferredStore}</span>
            </div>
            <p class="text-xs text-slate-300">${esc(it.description || 'Mueble / Artesanía oficial A.D.G.')}</p>
          </div>
          <div class="flex flex-wrap items-center gap-2.5 shrink-0">
            ${isAvailable ? `
              <button type="button" id="lb-btn-comprar" class="btn-neon px-6 py-3 text-sm font-extrabold">
                🛒 Comprar
              </button>
              <button type="button" id="lb-btn-apartar" class="px-5 py-3 rounded-xl bg-purple-600/25 hover:bg-purple-600/40 border border-purple-400/50 text-purple-200 text-sm font-bold cursor-pointer transition">
                📌 Apartar
              </button>
            ` : `
              <span class="px-4 py-2 rounded-xl bg-slate-800 border border-white/15 text-xs font-bold text-amber-300">
                Estado actual: ${esc(it.folder_status)}
              </span>
            `}
          </div>
        </div>
      </div>
    `;

    document.getElementById('lb-btn-comprar')?.addEventListener('click', () => {
      checkoutDraft.orderType = 'Venta';
      renderLightboxStep2();
    });
    document.getElementById('lb-btn-apartar')?.addEventListener('click', () => {
      checkoutDraft.orderType = 'Apartado';
      renderLightboxStep2();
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
            <p class="text-xs text-cyan-300 font-semibold">${fmtMXN(it.price)} MXN · Origen: ${esc(storeInfo.name)}</p>
          </div>
        </div>

        <div>
          <p class="text-sm font-bold text-white mb-3">¿Cómo deseas recibir tu pedido?</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button type="button" id="lb-opt-delivery" class="lb-option-card space-y-2">
              <div class="text-2xl">🚚</div>
              <p class="text-base font-extrabold text-cyan-300">Entrega a domicilio</p>
              <p class="text-xs text-slate-300">Ingresa tu dirección y teléfono. Lo agendamos automáticamente en Google Calendar de la tienda correspondiente.</p>
            </button>
            <button type="button" id="lb-opt-pickup" class="lb-option-card space-y-2">
              <div class="text-2xl">🏬</div>
              <p class="text-base font-extrabold text-amber-300">Recoger en tienda</p>
              <p class="text-xs text-slate-300">Pasa directamente por tu artículo en <strong>${esc(storeInfo.name)}</strong> (${esc(storeInfo.address)}).</p>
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

  // PASO 3: Formulario de Datos del Cliente (Dirección + Teléfono para entrega, o Datos para recoger)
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
            <p class="font-bold">📍 Punto de recolección asignado:</p>
            <p>${esc(storeInfo.name)} — ${esc(storeInfo.address)}</p>
          </div>
        `}

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Tienda de origen</label>
            <select id="lb-f-store" class="w-full px-3 py-2.5 text-sm">
              <option value="Matriz" ${checkoutDraft.storeUnit === 'Matriz' ? 'selected' : ''}>🏢 Matriz (Stock: ${it.stock_matriz})</option>
              <option value="Sucursal" ${checkoutDraft.storeUnit === 'Sucursal' ? 'selected' : ''}>🏬 Sucursal (Stock: ${it.stock_sucursal})</option>
            </select>
          </div>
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
      checkoutDraft.storeUnit = document.getElementById('lb-f-store').value;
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
    const deposit = isApt ? Math.round(total * 0.3) : total;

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
              ${isApt ? `<p class="text-xs text-purple-300 font-semibold">Anticipo sugerido (30%): ${fmtMXN(deposit)} MXN · Saldo: ${fmtMXN(total - deposit)} MXN</p>` : ''}
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-3 border-t border-white/10 text-xs">
            <p><span class="text-slate-400">Tienda Origen:</span> <strong>${esc(storeInfo.name)}</strong></p>
            <p><span class="text-slate-400">Modalidad:</span> <strong>${esc(checkoutDraft.deliveryMode)}</strong></p>
            <p><span class="text-slate-400">Cliente:</span> <strong>${esc(checkoutDraft.clientName)}</strong></p>
            <p><span class="text-slate-400">Teléfono:</span> <strong>${esc(checkoutDraft.clientPhone)}</strong></p>
            <p class="sm:col-span-2"><span class="text-slate-400">${isDelivery ? 'Dirección de entrega' : 'Recoger en'}:</span> <strong>${esc(isDelivery ? checkoutDraft.deliveryAddress : storeInfo.address)}</strong></p>
            <p><span class="text-slate-400">Fecha agendada:</span> <strong>${esc(checkoutDraft.deliveryDate)}</strong></p>
            ${checkoutDraft.notes ? `<p><span class="text-slate-400">Notas:</span> <strong>${esc(checkoutDraft.notes)}</strong></p>` : ''}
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

        <div class="p-3 rounded-xl bg-emerald-500/10 border border-emerald-400/30 text-[11px] text-emerald-200 space-y-1">
          <p class="font-bold">⚡ Al confirmar este pedido automáticamente:</p>
          <p>• Se enviará alerta <strong>VENDIDO / APARTADO</strong> a todos los dispositivos de empleados y por correo (SendGrid).</p>
          <p>• Se agendará automáticamente en <strong>Google Calendar (${esc(checkoutDraft.storeUnit)})</strong>.</p>
          <p>• Podrás enviar el resumen completo por <strong>WhatsApp</strong> en 1 clic.</p>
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
      btn.textContent = 'Procesando pedido y agendando...';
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

      // Refrescar catálogo (tanto público como si está logueado)
      if (isPublicCatalogMode) {
        loadAndRenderPublicCatalog().catch(() => {});
      } else if (typeof window.__adgSyncState === 'function') {
        window.__adgSyncState().catch(() => {});
      }

      renderLightboxStep5(data);
      notifyToast(`✅ Pedido ${data.orderId} registrado y notificado a ${data.storeName}.`);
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

  // PASO 5: Pedido Confirmado + Botón WhatsApp
  function renderLightboxStep5(data) {
    const it = activeLightboxItem;
    document.getElementById('lb-step-badge').textContent = '¡Pedido Registrado con Éxito!';
    document.getElementById('lb-header-title').textContent = `Folio ${data.orderId} · ${data.storeName}`;

    const gcalSynced = Array.isArray(data.gcalResults) && data.gcalResults.some((g) => g.synced);

    document.getElementById('lb-body').innerHTML = `
      <div class="space-y-5 text-center">
        <div class="w-16 h-16 rounded-full bg-emerald-500/20 border-2 border-emerald-400 mx-auto flex items-center justify-center text-3xl">
          ✅
        </div>
        <div>
          <h4 class="text-xl font-extrabold text-white">¡Gracias, ${esc(checkoutDraft.clientName)}!</h4>
          <p class="text-xs text-slate-300 mt-1">Tu ${data.orderType === 'Apartado' ? 'apartado' : 'compra'} de <strong>${esc(it.title)}</strong> fue registrado con el folio <strong class="text-cyan-300">${esc(data.orderId)}</strong>.</p>
        </div>

        <div class="text-left p-4 rounded-2xl bg-slate-900/80 border border-white/10 text-xs space-y-1.5">
          <p>🏬 <strong>Tienda notificada:</strong> ${esc(data.storeName)} (${esc(data.storeUnit)})</p>
          <p>🚚 <strong>Modalidad:</strong> ${esc(data.deliveryMode)} · Fecha: <strong>${esc(data.scheduledDate)}</strong></p>
          <p>🔔 <strong>Alerta a empleados:</strong> Enviada al panel de notificaciones y dispositivos registrados (${data.pushSent || 0} push)</p>
          <p>📧 <strong>Correo a tienda (SendGrid/SMTP):</strong> ${esc(data.emailStatus || 'registrado')}</p>
          <p>📅 <strong>Google Calendar (${esc(data.storeUnit)}):</strong> ${gcalSynced ? 'Agendado en Google Calendar ✓' : 'Agendado en Calendario Operativo ERP ✓'}</p>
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
  // 4. EVENT DELEGATION PARA ABRIR LIGHTBOX AL TOCAR CUALQUIER IMAGEN
  // ========================================================================
  function bindCatalogDelegation() {
    document.addEventListener('click', (e) => {
      // Clic en botón o contenedor con data-open-lightbox
      const trigger = e.target.closest('[data-open-lightbox]');
      if (trigger) {
        const itemId = trigger.getAttribute('data-open-lightbox');
        if (itemId) openProductLightbox(itemId);
        return;
      }

      // En el catálogo normal (logueado), permitir clic directo en cualquier imagen dentro de #catalog-grid
      const img = e.target.closest('#catalog-grid img');
      if (img) {
        const card = img.closest('.card');
        if (!card) return;
        const explicitId = card.getAttribute('data-catalog-card-id') ||
          card.querySelector('[data-cat-report]')?.getAttribute('data-cat-report') ||
          card.querySelector('[data-cat-abono]')?.getAttribute('data-cat-abono') ||
          card.querySelector('[data-cat-replace]')?.getAttribute('data-cat-replace') ||
          card.querySelector('[data-open-lightbox]')?.getAttribute('data-open-lightbox');
        if (explicitId) {
          openProductLightbox(explicitId);
        }
      }
    });

    // Filtros en Modo Catálogo Público
    document.querySelectorAll('.cat-folder-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isPublicCatalogMode) renderPublicCatalogGrid(btn.dataset.catFolder);
      });
    });
    document.getElementById('cat-search')?.addEventListener('input', () => {
      if (isPublicCatalogMode) renderPublicCatalogGrid();
    });
    document.getElementById('cat-category-filter')?.addEventListener('change', () => {
      if (isPublicCatalogMode) renderPublicCatalogGrid();
    });
  }

  // ========================================================================
  // 5. MÓDULO 1: BOTÓN EXPLÍCITO "SUBIR IMAGEN" (DESARROLLADOR, ADMIN, ADMINISTRADORA)
  // ========================================================================
  function bindModule1UploadButtons() {
    // 1A: Botón "Subir Imagen" sin forzar cámara en móviles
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
          badge.textContent = `✅ Imagen cargada: ${file.name}`;
          badge.classList.remove('hidden');
        }
        notifyToast(`📤 Imagen subida: ${file.name}`);
      });
    }

    // 1B: Botón "Subir Imagen" en Estudio Fotos ADG + IA
    const btnStudioUpload = document.getElementById('btn-studio-upload-image');
    const studioFileInput = document.getElementById('studio-file-input');
    if (btnStudioUpload && studioFileInput) {
      btnStudioUpload.addEventListener('click', () => studioFileInput.click());
      studioFileInput.addEventListener('change', () => {
        const file = studioFileInput.files && studioFileInput.files[0];
        const badge = document.getElementById('studio-upload-status');
        if (file && badge) {
          badge.textContent = `✅ Imagen cargada: ${file.name}`;
          badge.classList.remove('hidden');
        }
      });
    }
  }

  // Inicializar al cargar el DOM
  function initAll() {
    mountIntroSplash();
    mountLightboxModal();
    bindCatalogDelegation();
    bindModule1UploadButtons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
