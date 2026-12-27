(function () {
  const mxn = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-MX');

  function mountPublicAiTools() {
    if (document.getElementById('adg-ai-fab')) return;

    const fab = document.createElement('button');
    fab.id = 'adg-ai-fab';
    fab.type = 'button';
    fab.className = 'fixed bottom-5 right-5 z-[9550] px-4 py-2.5 rounded-full bg-gradient-to-r from-cyan-400 to-amber-300 text-slate-950 font-extrabold text-xs shadow-2xl hover:scale-105 transition cursor-pointer';
    fab.textContent = '💬 Vendedor IA + Pruébalo en tu Sala';
    document.body.appendChild(fab);

    const modal = document.createElement('div');
    modal.id = 'adg-ai-public-modal';
    modal.className = 'hidden fixed inset-0 z-[9700] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto';
    modal.innerHTML = `
      <div class="bg-slate-900 border border-white/15 rounded-2xl max-w-3xl w-full p-5 space-y-4 my-auto max-h-[92vh] overflow-y-auto text-white">
        <div class="flex items-center justify-between border-b border-white/10 pb-3">
          <div>
            <h3 class="text-base font-bold">🛋️ Asesor IA 24/7 &amp; "Ver en mi Espacio"</h3>
            <p class="text-xs text-slate-400">Busca en los 651 precios oficiales de A.D.G. Muebles o sube foto de tu sala.</p>
          </div>
          <button type="button" id="btn-close-ai-pub" class="px-3 py-1 rounded-lg bg-white/10 text-xs font-bold cursor-pointer">Cerrar ✕</button>
        </div>

        <form id="addon-ai-form" class="flex flex-col sm:flex-row gap-2">
          <input id="addon-ai-input" type="text" placeholder="Ej: Busco comedor de 6 sillas en chocolate que no pase de $20,000" class="flex-1 px-3.5 py-2 text-xs rounded-xl bg-slate-950 border border-white/15 text-white" />
          <button type="submit" class="px-4 py-2 rounded-xl text-xs font-bold bg-amber-400 text-slate-950 cursor-pointer shrink-0">Buscar con IA</button>
        </form>
        <div id="addon-ai-out" class="space-y-2 text-xs"></div>

        <div class="pt-3 border-t border-white/10 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-bold text-cyan-300">🏠 Pruébalo en tu Sala (IA)</span>
            <label class="px-3 py-1.5 rounded-lg bg-cyan-400 text-slate-950 text-xs font-bold cursor-pointer">
              📷 Subir foto de tu habitación
              <input id="addon-room-file" type="file" accept="image/*" class="hidden" />
            </label>
          </div>
          <p id="addon-room-msg" class="text-xs text-slate-400">Sube la foto de tu sala/comedor para visualizar cómo luce un mueble A.D.G. en tu espacio.</p>
          <div id="addon-room-stage" class="hidden relative rounded-xl overflow-hidden bg-slate-950 border border-white/10 min-h-[220px] flex items-center justify-center">
            <img id="addon-room-img" alt="Vista previa habitación" class="max-h-72 w-full object-contain" />
            <img id="addon-furn-img" alt="Mueble ADG" class="hidden absolute bottom-3 left-1/2 -translate-x-1/2 w-48 rounded-lg shadow-2xl border border-white/30" />
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    let activeFurn = { sku: 'COM-10CAR', title: 'B69 · Buffet Carla Melamina', image_url: '/catalog-photos/B69.jpg' };

    fab.addEventListener('click', () => modal.classList.remove('hidden'));
    document.getElementById('btn-close-ai-pub').addEventListener('click', () => modal.classList.add('hidden'));

    document.getElementById('addon-ai-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = document.getElementById('addon-ai-input').value.trim();
      if (!q) return;
      const out = document.getElementById('addon-ai-out');
      out.innerHTML = `<p class="text-cyan-300">⏳ Consultando 651 precios y stock en vivo...</p>`;
      try {
        const r = await fetch('/api/public/ai-advisor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: q })
        });
        const data = await r.json();
        const cards = (data.recommendations || []).map((rec, i) => `
          <div class="p-2.5 rounded-xl bg-slate-950 border border-white/10 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-bold text-white truncate">${rec.title}</div>
              <div class="text-slate-400">${rec.sku} · ${rec.medidas} cm · <span class="text-emerald-300">${rec.stockLabel}</span></div>
            </div>
            <div class="text-right shrink-0">
              <div class="font-bold text-amber-300">${mxn(rec.price)}</div>
              <button type="button" data-pick-i="${i}" class="addon-pick-furn px-2 py-0.5 rounded bg-cyan-400 text-slate-950 font-bold cursor-pointer">Usar en Sala</button>
            </div>
          </div>
        `).join('');
        out.innerHTML = `<p class="font-semibold text-white">${data.reply}</p><div class="grid grid-cols-1 md:grid-cols-2 gap-2">${cards}</div>`;
        out.querySelectorAll('.addon-pick-furn').forEach((b) => {
          b.addEventListener('click', () => {
            const rec = data.recommendations[Number(b.dataset.pickI)];
            if (rec) {
              activeFurn = { sku: rec.sku, title: rec.title, image_url: rec.image_url };
              document.getElementById('addon-room-msg').textContent = `Mueble seleccionado: ${rec.title}. Ahora sube la foto de tu sala.`;
            }
          });
        });
      } catch (err) {
        out.innerHTML = `<p class="text-rose-400">Error: ${err.message}</p>`;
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
        fd.append('sku', activeFurn.sku);
        fd.append('title', activeFurn.title);
        fd.append('image_url', activeFurn.image_url);
        const r = await fetch('/api/public/try-in-room', { method: 'POST', body: fd });
        const data = await r.json();
        const stage = document.getElementById('addon-room-stage');
        const rImg = document.getElementById('addon-room-img');
        const fImg = document.getElementById('addon-furn-img');
        stage.classList.remove('hidden');
        if (data.mode === 'gemini_ai_render' && data.preview_url) {
          rImg.src = data.preview_url;
          fImg.classList.add('hidden');
          msg.textContent = `✨ Vista fotorrealista generada con Gemini IA para ${activeFurn.title}.`;
        } else {
          rImg.src = data.room_url;
          fImg.src = data.furniture_url;
          fImg.classList.remove('hidden');
          msg.textContent = data.note || 'Vista previa lista en tu espacio.';
        }
      } catch (err) {
        msg.textContent = `Error: ${err.message}`;
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountPublicAiTools);
  else mountPublicAiTools();
})();
