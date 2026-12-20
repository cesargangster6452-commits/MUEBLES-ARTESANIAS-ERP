(function () {
  'use strict';

  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let activeFurn = { sku: '', title: 'Mueble A.D.G.', image_url: '', price: 0 };
  let publicConfig = {
    enabled: true,
    name: 'Vendedor Público IA (Catálogo Digital)',
    icon: '🛍️',
    welcomeMessage: 'Consulta nuestros 651 Precios de Tienda oficiales, aparta con 30% o visualiza un mueble en tu habitación.',
    layawayPct: 30,
    whatsappPhone: '',
    enableTryInRoom: true,
    totalOfficialPrices: 651
  };

  function isInsideInternalErp() {
    if (typeof window.ADG_BRIDGE?.isAuthenticated === 'function' && window.ADG_BRIDGE.isAuthenticated()) {
      return true;
    }
    if (sessionStorage.getItem('adg_erp_token')) {
      return true;
    }
    const appMain = document.getElementById('app-main');
    if (appMain && !appMain.classList.contains('hidden')) {
      return true;
    }
    return false;
  }

  function isLightboxVisible() {
    const lb = document.getElementById('adg-product-lightbox');
    return !!(lb && !lb.classList.contains('hidden'));
  }

  function syncFabVisibility() {
    const fab = document.getElementById('adg-ai-fab');
    const modal = document.getElementById('adg-ai-public-modal');
    if (!fab) return;
    if (isInsideInternalErp()) {
      fab.classList.add('hidden');
      if (modal && !modal.dataset.openedFromLightbox) {
        modal.classList.add('hidden');
      }
      return;
    }
    if (isLightboxVisible() || publicConfig.enabled === false) {
      fab.classList.add('hidden');
    } else {
      fab.classList.remove('hidden');
    }
  }

  function applyPublicConfigToUi() {
    const titleEl = document.getElementById('addon-ai-title');
    const welcomeEl = document.getElementById('addon-ai-welcome');
    const roomSection = document.getElementById('addon-room-section');
    const fab = document.getElementById('adg-ai-fab');
    const pausedBanner = document.getElementById('addon-ai-paused');
    const formEl = document.getElementById('addon-ai-form');

    if (titleEl) {
      titleEl.textContent = `${publicConfig.icon || '🛋️'} ${publicConfig.name || 'Asesor IA 24/7'} & "Pruébalo en tu Sala"`;
    }
    if (welcomeEl) {
      welcomeEl.textContent = publicConfig.welcomeMessage || `Consulta nuestros ${publicConfig.totalOfficialPrices || 651} Precios de Tienda oficiales, aparta con ${publicConfig.layawayPct || 30}% o visualiza un mueble en tu habitación.`;
    }
    if (roomSection) {
      roomSection.classList.toggle('hidden', publicConfig.enableTryInRoom === false);
    }
    if (fab) {
      fab.textContent = publicConfig.enableTryInRoom === false
        ? `💬 ${publicConfig.name || 'Vendedor IA'}`
        : '💬 Vendedor IA + Pruébalo en tu Sala';
    }
    if (pausedBanner) {
      pausedBanner.classList.toggle('hidden', publicConfig.enabled !== false);
    }
    if (formEl) {
      formEl.classList.toggle('hidden', publicConfig.enabled === false);
    }
    syncFabVisibility();
  }

  async function refreshConfig() {
    try {
      const r = await fetch('/api/public/ai-config');
      if (!r.ok) return publicConfig;
      const data = await r.json();
      if (data && data.ok) {
        publicConfig = { ...publicConfig, ...data };
        applyPublicConfigToUi();
      }
    } catch (_) {}
    return publicConfig;
  }

  function updateSelectedFurnitureBanner() {
    const msg = document.getElementById('addon-room-msg');
    const badge = document.getElementById('addon-selected-furn-badge');
    if (badge) {
      if (activeFurn.title) {
        badge.innerHTML = `Mueble activo: <strong class="text-white">${esc(activeFurn.title)}</strong>${activeFurn.sku ? ` <span class="text-cyan-300">(${esc(activeFurn.sku)})</span>` : ''}${Number(activeFurn.price) > 0 ? ` · <span class="text-amber-300">${esc(mxn(activeFurn.price))}</span>` : ''}`;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
    if (msg && activeFurn.title) {
      msg.textContent = `Mueble seleccionado: ${activeFurn.title}. Sube una foto de tu sala o comedor para verlo en tu espacio.`;
    }
  }

  function openTryInRoom(item = {}) {
    mountPublicAiTools();
    refreshConfig();
    activeFurn = {
      sku: String(item.sku || '').trim(),
      title: String(item.title || 'Mueble A.D.G.').trim(),
      image_url: String(item.image_url || '').trim(),
      price: Number(item.price) || 0
    };
    const modal = document.getElementById('adg-ai-public-modal');
    if (modal) {
      modal.dataset.openedFromLightbox = '1';
      modal.classList.remove('hidden');
      updateSelectedFurnitureBanner();
      const stage = document.getElementById('addon-room-section');
      if (stage && typeof stage.scrollIntoView === 'function') {
        stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }

  function mountPublicAiTools() {
    if (document.getElementById('adg-ai-fab')) {
      syncFabVisibility();
      return;
    }

    const fab = document.createElement('button');
    fab.id = 'adg-ai-fab';
    fab.type = 'button';
    fab.className = 'fixed bottom-4 right-4 z-[9550] min-h-[44px] px-4 py-2.5 rounded-full bg-[#1b1714] text-[#f3dfb4] border border-[#c9a66b]/60 font-bold text-xs shadow-2xl hover:bg-[#2a231d] transition cursor-pointer flex items-center gap-1.5';
    fab.innerHTML = '<span>💬</span><span class="hidden sm:inline">Asesor IA · Pruébalo en tu Sala</span><span class="sm:hidden">Asesor IA</span>';
    document.body.appendChild(fab);

    const modal = document.createElement('div');
    modal.id = 'adg-ai-public-modal';
    modal.className = 'hidden fixed inset-0 z-[9750] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto';
    modal.innerHTML = `
      <div class="bg-slate-900 border border-white/15 rounded-2xl max-w-3xl w-full p-4 sm:p-5 space-y-4 my-auto max-h-[92vh] overflow-y-auto text-white">
        <div class="flex items-center justify-between gap-2 border-b border-white/10 pb-3">
          <div>
            <h3 id="addon-ai-title" class="text-base font-bold">🛋️ Asesor IA 24/7 &amp; "Pruébalo en tu Sala"</h3>
            <p id="addon-ai-welcome" class="text-xs text-slate-400">${esc(publicConfig.welcomeMessage)}</p>
          </div>
          <button type="button" id="btn-close-ai-pub" class="min-h-[44px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold cursor-pointer">Cerrar ✕</button>
        </div>

        <div id="addon-ai-paused" class="hidden p-3 rounded-xl bg-amber-500/15 border border-amber-400/40 text-xs text-amber-200">
          ⏸️ El Vendedor Público IA está pausado temporalmente. Contáctanos directo por WhatsApp para cotizar cualquier mueble.
        </div>

        <form id="addon-ai-form" class="flex flex-col sm:flex-row gap-2">
          <input id="addon-ai-input" type="text" placeholder="Ej: Busco comedor con 6 sillas en chocolate menor a $20,000" class="flex-1 min-h-[44px] px-3.5 py-2.5 text-base sm:text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
          <button type="submit" id="addon-ai-submit" class="min-h-[44px] px-4 py-2.5 rounded-xl text-xs font-extrabold bg-amber-400 hover:bg-amber-300 text-slate-950 cursor-pointer shrink-0">Buscar con IA</button>
        </form>
        <div id="addon-ai-out" class="space-y-2 text-xs"></div>

        <div id="addon-room-section" class="pt-3 border-t border-white/10 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-bold text-cyan-300">🏠 Pruébalo en tu Sala (IA)</span>
            <label class="min-h-[44px] inline-flex items-center px-4 py-2 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-extrabold cursor-pointer">
              📷 Subir foto de tu habitación
              <input id="addon-room-file" type="file" accept="image/*" class="hidden" />
            </label>
          </div>
          <p id="addon-selected-furn-badge" class="hidden text-xs bg-slate-950/90 border border-cyan-400/30 rounded-xl px-3 py-2 text-slate-300"></p>
          <p id="addon-room-msg" class="text-xs text-slate-400">Elige un mueble arriba (o desde el catálogo) y sube la foto de tu sala o comedor.</p>
          <div id="addon-room-stage" class="hidden relative rounded-xl overflow-hidden bg-slate-950 border border-white/10 min-h-[220px] flex items-center justify-center">
            <img id="addon-room-img" alt="Vista previa habitación" class="max-h-80 w-full object-contain" />
            <img id="addon-furn-img" alt="Mueble ADG" class="hidden absolute bottom-3 left-1/2 -translate-x-1/2 w-44 sm:w-48 rounded-lg shadow-2xl border border-white/30" />
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    fab.addEventListener('click', () => {
      delete modal.dataset.openedFromLightbox;
      modal.classList.remove('hidden');
      refreshConfig();
    });
    document.getElementById('btn-close-ai-pub').addEventListener('click', () => {
      delete modal.dataset.openedFromLightbox;
      modal.classList.add('hidden');
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        delete modal.dataset.openedFromLightbox;
        modal.classList.add('hidden');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
        delete modal.dataset.openedFromLightbox;
        modal.classList.add('hidden');
      }
    });

    document.getElementById('addon-ai-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const inputEl = document.getElementById('addon-ai-input');
      const submitBtn = document.getElementById('addon-ai-submit');
      const q = inputEl.value.trim();
      if (!q) return;
      const out = document.getElementById('addon-ai-out');
      out.innerHTML = `<p class="text-cyan-300">⏳ Consultando Precios de Tienda oficiales y stock en vivo...</p>`;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const r = await fetch('/api/public/ai-advisor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: q })
        });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || 'No se pudo consultar al asesor.');

        const recs = Array.isArray(data.recommendations) ? data.recommendations : [];
        const fallbackPct = Number(data.layawayPct || publicConfig.layawayPct || 30);
        const cards = recs.map((rec, i) => {
          const pct = Number(rec.layawayPct || fallbackPct);
          const dep = rec.layawayDeposit ?? rec.layaway30 ?? rec.deposit30 ?? Math.round((Number(rec.precio || rec.price) || 0) * (pct / 100));
          const waHref = rec.whatsappUrl || rec.whatsapp_url || '#';
          return `
            <div class="p-3 rounded-xl bg-slate-950 border border-white/10 flex flex-col justify-between gap-2">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="font-bold text-white leading-snug">${esc(rec.nombre || rec.title)}</div>
                  <div class="text-[11px] text-slate-400 mt-0.5">${esc(rec.clave || rec.sku)}${rec.medidas ? ` · ${esc(rec.medidas)} cm` : ''}</div>
                  <div class="text-[11px] text-emerald-300 mt-0.5">${esc(rec.stock_status || rec.stockLabel || '')}</div>
                </div>
                <div class="text-right shrink-0">
                  <div class="font-extrabold text-amber-300 text-sm">${esc(mxn(rec.precio || rec.price))}</div>
                  <div class="text-[10px] text-purple-300">Aparta ${pct}%: ${esc(mxn(dep))}</div>
                </div>
              </div>
              <div class="flex flex-wrap gap-1.5 pt-1 border-t border-white/5">
                ${publicConfig.enableTryInRoom !== false ? `<button type="button" data-pick-i="${i}" class="addon-pick-furn flex-1 min-h-[38px] px-2.5 py-1.5 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold cursor-pointer">🏠 Ver en mi Sala</button>` : ''}
                <a href="${esc(waHref)}" target="_blank" rel="noopener noreferrer" class="min-h-[38px] inline-flex items-center justify-center px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/40 text-emerald-200 font-bold">📲 WhatsApp</a>
              </div>
            </div>
          `;
        }).join('');

        out.innerHTML = `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-cyan-400/25 text-slate-100 leading-relaxed">${esc(data.reply)}</div>
          ${recs.length ? `<div class="grid grid-cols-1 md:grid-cols-2 gap-2">${cards}</div>` : ''}
        `;

        out.querySelectorAll('.addon-pick-furn').forEach((b) => {
          b.addEventListener('click', () => {
            const rec = recs[Number(b.dataset.pickI)];
            if (rec) {
              activeFurn = {
                sku: rec.clave || rec.sku || '',
                title: rec.nombre || rec.title || 'Mueble A.D.G.',
                image_url: rec.image_url || '',
                price: Number(rec.precio || rec.price) || 0
              };
              updateSelectedFurnitureBanner();
            }
          });
        });
      } catch (err) {
        out.innerHTML = `<p class="text-rose-400">Error: ${esc(err.message)}</p>`;
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    document.getElementById('addon-room-file').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const msg = document.getElementById('addon-room-msg');
      msg.textContent = '⏳ Generando vista previa en tu sala con IA...';
      try {
        const fd = new FormData();
        fd.append('room_photo', f);
        fd.append('sku', activeFurn.sku || '');
        fd.append('title', activeFurn.title || 'Mueble A.D.G.');
        fd.append('image_url', activeFurn.image_url || '');
        const r = await fetch('/api/public/try-in-room', { method: 'POST', body: fd });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || 'Error generando vista previa.');

        const stage = document.getElementById('addon-room-stage');
        const rImg = document.getElementById('addon-room-img');
        const fImg = document.getElementById('addon-furn-img');
        stage.classList.remove('hidden');

        const aiImgUrl = data.image_data_url || data.preview_url;
        if ((data.mode === 'gemini_image' || data.mode === 'gemini_ai_render') && aiImgUrl) {
          rImg.src = aiImgUrl;
          fImg.classList.add('hidden');
          msg.textContent = data.message || `✨ Vista fotorrealista generada con Gemini IA para ${activeFurn.title}.`;
        } else {
          rImg.src = data.room_url || '';
          if (data.furniture_url) {
            fImg.src = data.furniture_url;
            fImg.classList.remove('hidden');
          } else {
            fImg.classList.add('hidden');
          }
          msg.textContent = data.message || 'Vista previa lista en tu espacio.';
        }
      } catch (err) {
        msg.textContent = `Error: ${err.message}`;
      } finally {
        e.target.value = '';
      }
    });

    window.addEventListener('adg:auth-changed', syncFabVisibility);
    window.addEventListener('adg:lightbox-changed', syncFabVisibility);
    const appMain = document.getElementById('app-main');
    if (appMain && typeof MutationObserver === 'function') {
      const obs = new MutationObserver(syncFabVisibility);
      obs.observe(appMain, { attributes: true, attributeFilter: ['class'] });
    }
    syncFabVisibility();
    refreshConfig();
  }

  window.ADG_PUBLIC_AI = {
    openTryInRoom,
    syncFabVisibility,
    refreshConfig
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountPublicAiTools);
  else mountPublicAiTools();
})();
