if (process.env.SKIP_DOTENV !== '1') require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const { DatabaseSync } = require('node:sqlite');
const { google } = require('googleapis');
const aiClient = require('./server_ai_client');
const excelExport = require('./server_excel_export');

let _idSeq = 0;
function nextEntityId(prefix) {
  _idSeq = (_idSeq + 1) % 1000;
  return `${prefix}-${Date.now().toString().slice(-6)}${String(_idSeq).padStart(3, '0')}`;
}

function getTlaxcalaDateStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(safe);
}

function getTlaxcalaTimestampStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(safe);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hh = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hh}:${map.minute}:${map.second}`;
}

function parseYmdToUtcMs(ymd) {
  const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(ms) ? null : ms;
}

function addDaysYmd(ymd, deltaDays) {
  const ms = parseYmdToUtcMs(ymd);
  if (ms === null) return ymd;
  return new Date(ms + Number(deltaDays || 0) * 86400000).toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const app = express();
const PORT = process.env.PORT || 3000;

const uploadsDir = path.join(__dirname, 'uploads');
const catalogUploadsDir = path.join(uploadsDir, 'catalog');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
if (!fs.existsSync(catalogUploadsDir)) fs.mkdirSync(catalogUploadsDir, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));
app.use('/uploads', express.static(uploadsDir));

// =========================================================
// 0. DIRECCIONES REALES EXACTAS — APIZACO & ATOTONILCO, TLAXCALA
// =========================================================
const BRANCH_LOCATIONS = {
  Matriz: {
    name: 'Sucursal Matriz',
    address: 'Avenida Juárez esq. 2 de Abril, Apizaco, Tlaxcala'
  },
  Sucursal: {
    name: 'Sucursal Centro',
    address: 'Calle Xicohténcatl 701, Apizaco Centro, Tlaxcala'
  },
  Bodega: {
    name: 'Bodega San Antonio Atotonilco',
    address: 'Calle Domingo Arenas, San Antonio Atotonilco, Tlaxcala'
  },
  Tlaloc: {
    name: 'Bodega Tlaloc',
    address: 'San Mateo Tlaloc, Municipio de Ixtacuixtla / Atotonilco, Tlaxcala'
  },
  TallerMSF: {
    name: 'Taller MSF Muebles San Francisco, Tlaloc',
    address: 'Taller MSF — Muebles San Francisco, Tlaloc, Tlaxcala (a minutos de San Antonio Atotonilco)'
  }
};

function resolveOriginAddress(originName) {
  const s = String(originName || '').toLowerCase();
  if (s.includes('msf') || s.includes('san francisco') || s.includes('taller')) {
    return BRANCH_LOCATIONS.TallerMSF.address;
  }
  if (s.includes('tlaloc')) {
    return BRANCH_LOCATIONS.Tlaloc.address;
  }
  if (s.includes('bodega') || s.includes('atotonilco') || s.includes('domingo arenas')) {
    return BRANCH_LOCATIONS.Bodega.address;
  }
  if (s.includes('sucursal') && !s.includes('matriz')) {
    return BRANCH_LOCATIONS.Sucursal.address;
  }
  return BRANCH_LOCATIONS.Matriz.address;
}

function resolveStockColumn(locationName) {
  const s = String(locationName || '').toLowerCase();
  if (!s) return null;
  if (s.includes('msf') || s.includes('san francisco') || s.includes('taller')) return null;
  if (s.includes('tlaloc')) return 'stock_tlaloc';
  if (s.includes('bodega') || s.includes('atotonilco') || s.includes('domingo arenas')) return 'stock_bodega';
  if (s.includes('sucursal') && !s.includes('matriz')) return 'stock_sucursal';
  if (s.includes('matriz')) return 'stock_matriz';
  return null;
}

// =========================================================
// 1. BASE DE DATOS SQLITE (v3 con auto-migración segura)
// =========================================================
const dbPath = process.env.DB_PATH || './data/muebles_artesanias.db';
const isMemoryDb = dbPath === ':memory:';
const dbDir = isMemoryDb ? '' : path.dirname(dbPath);
if (!isMemoryDb && dbDir && !fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

let db = new DatabaseSync(dbPath);
try {
  const hasUsers = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
  const hasTx = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='transactions'").get();
  if (hasTx && !hasUsers) {
    db.close();
    const backupPath = `${dbPath}.v1.bak`;
    fs.renameSync(dbPath, backupPath);
    db = new DatabaseSync(dbPath);
  }
} catch (migErr) {
  console.warn('[SQLite] Verificación v1->v2:', migErr.message);
}

db.exec('PRAGMA foreign_keys = ON;');
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

// Auto-migración segura v2 -> v3 -> v4 para columnas y secuencias nuevas
function ensureColumn(table, colDef) {
  const colName = colDef.split(/\s+/)[0];
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(colName)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef};`);
  }
}
db.exec(`
  CREATE TABLE IF NOT EXISTS studio_sequences (
    prefix TEXT PRIMARY KEY,
    last_number INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    subscription_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS owner_decisions (
    id TEXT PRIMARY KEY,
    badge TEXT NOT NULL,
    tone TEXT NOT NULL DEFAULT 'warning',
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    action_label TEXT NOT NULL,
    effect_type TEXT NOT NULL,
    payload_json TEXT DEFAULT '{}',
    resolved INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    rejection_reason TEXT DEFAULT '',
    agent_id TEXT DEFAULT '',
    resolved_at TEXT,
    resolved_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_configs (
    agent_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '🤖',
    enabled INTEGER NOT NULL DEFAULT 1,
    autonomy_mode TEXT NOT NULL DEFAULT 'Supervisado',
    schedule_label TEXT NOT NULL DEFAULT 'Diario 08:30',
    schedule_cron TEXT NOT NULL DEFAULT '30 8 * * *',
    timezone TEXT NOT NULL DEFAULT 'America/Mexico_City',
    system_prompt TEXT DEFAULT '',
    thresholds_json TEXT DEFAULT '{}',
    channels_json TEXT DEFAULT '{"push":true,"email":false,"decisions":true,"whatsapp":false}',
    data_scope TEXT DEFAULT 'global',
    is_custom INTEGER NOT NULL DEFAULT 0,
    ai_enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT DEFAULT '',
    last_summary TEXT DEFAULT 'Pendiente de primera ejecución.',
    last_findings_count INTEGER NOT NULL DEFAULT 0,
    runs_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    trigger_type TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'ok',
    findings_count INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL,
    details_json TEXT DEFAULT '[]',
    findings_json TEXT DEFAULT '[]',
    ai_used INTEGER NOT NULL DEFAULT 0,
    model TEXT DEFAULT '',
    autonomy_mode TEXT DEFAULT 'Supervisado',
    actions_taken_json TEXT DEFAULT '[]',
    error_message TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jarvis_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL DEFAULT 'default',
    username TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
    content TEXT NOT NULL,
    reply_html TEXT DEFAULT '',
    tool_calls_json TEXT DEFAULT '[]',
    pending_action_json TEXT DEFAULT NULL,
    action_status TEXT DEFAULT '',
    model TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workshop_replenishments (
    id TEXT PRIMARY KEY,
    transaction_id TEXT,
    note_number TEXT DEFAULT '',
    sale_unit TEXT NOT NULL DEFAULT 'Matriz',
    sku TEXT DEFAULT '',
    item_description TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    client TEXT DEFAULT '',
    workshop_name TEXT NOT NULL DEFAULT 'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)',
    source_location TEXT NOT NULL DEFAULT 'Taller MSF Muebles San Francisco, Tlaloc',
    status TEXT NOT NULL DEFAULT 'Pendiente'
      CHECK (status IN ('Pendiente', 'Pedido a MSF', 'En Producción', 'Recibido', 'Cancelado')),
    priority TEXT NOT NULL DEFAULT 'Normal',
    needs_replenishment_email INTEGER NOT NULL DEFAULT 1,
    email_sent INTEGER NOT NULL DEFAULT 0,
    email_sent_at TEXT DEFAULT '',
    email_sent_by TEXT DEFAULT '',
    email_recipient TEXT DEFAULT '',
    email_status TEXT DEFAULT 'pendiente',
    whatsapp_sent INTEGER NOT NULL DEFAULT 0,
    notes TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_by_role TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS discount_authorizations (
    id TEXT PRIMARY KEY,
    decision_id TEXT DEFAULT '',
    sku TEXT DEFAULT '',
    item_description TEXT NOT NULL,
    official_price REAL NOT NULL DEFAULT 0,
    authorized_price REAL NOT NULL DEFAULT 0,
    discount_pct REAL DEFAULT 0,
    requested_by TEXT DEFAULT '',
    approved_by TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Pendiente' CHECK (status IN ('Pendiente', 'Aprobado', 'Usado', 'Rechazado')),
    reason TEXT DEFAULT '',
    used_transaction_id TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    resolved_at TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS vidrios_inventory (
    id TEXT PRIMARY KEY,
    section TEXT NOT NULL DEFAULT 'existencia' CHECK (section IN ('existencia', 'pedido_navisa', 'apartado')),
    modelo TEXT NOT NULL,
    para_mesa TEXT DEFAULT '',
    medidas TEXT DEFAULT '',
    largo_cm REAL,
    ancho_cm REAL,
    diametro_cm REAL,
    shape TEXT NOT NULL DEFAULT 'rectangular',
    espesor TEXT DEFAULT '6mm',
    thickness_mm REAL DEFAULT 6,
    tipo_vidrio TEXT DEFAULT 'Templado 6mm canto pulido',
    model_keywords TEXT DEFAULT '[]',
    qty_total INTEGER NOT NULL DEFAULT 0,
    qty_available INTEGER NOT NULL DEFAULT 0,
    qty_reserved INTEGER NOT NULL DEFAULT 0,
    stock_atotonilco INTEGER NOT NULL DEFAULT 0,
    stock_tlaloc INTEGER NOT NULL DEFAULT 0,
    stock_matriz INTEGER NOT NULL DEFAULT 0,
    stock_sucursal INTEGER NOT NULL DEFAULT 0,
    location_group TEXT DEFAULT 'Oficina / Bodega Atotonilco',
    location_label TEXT DEFAULT 'Bodega San Antonio Atotonilco',
    location_raw TEXT DEFAULT '',
    status TEXT DEFAULT 'Disponible',
    status_raw TEXT DEFAULT '',
    supplier TEXT DEFAULT 'Bodega ADG',
    note_number TEXT DEFAULT '',
    order_date TEXT DEFAULT '',
    delivery_date TEXT DEFAULT '',
    weight_kg_est REAL DEFAULT 0,
    notes TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  );
`);

ensureColumn('inventory', 'cost_price REAL NOT NULL DEFAULT 0');
ensureColumn('inventory', 'stock_bodega INTEGER NOT NULL DEFAULT 0');
ensureColumn('inventory', 'stock_tlaloc INTEGER NOT NULL DEFAULT 0');
ensureColumn('inventory', "location_note TEXT DEFAULT ''");
ensureColumn('inventory', 'weight_kg REAL DEFAULT 0');
ensureColumn('inventory', 'volume_m3 REAL DEFAULT 0');

ensureColumn('transactions', 'cost_total REAL NOT NULL DEFAULT 0');

ensureColumn('catalog_items', "layaway_phone TEXT DEFAULT ''");
ensureColumn('catalog_items', 'stock_bodega INTEGER NOT NULL DEFAULT 0');
ensureColumn('catalog_items', 'stock_tlaloc INTEGER NOT NULL DEFAULT 0');
ensureColumn('catalog_items', "pickup_location TEXT DEFAULT ''");

ensureColumn('calendar_events', "assigned_driver TEXT DEFAULT 'conductor1'");
ensureColumn('calendar_events', "delivery_status TEXT DEFAULT 'Pendiente'");
ensureColumn('calendar_events', "client_phone TEXT DEFAULT ''");
ensureColumn('calendar_events', 'client_confirmed_home INTEGER NOT NULL DEFAULT 0');
ensureColumn('calendar_events', "checklist_json TEXT DEFAULT '[]'");
ensureColumn('calendar_events', 'balance_to_collect REAL DEFAULT 0');
ensureColumn('calendar_events', 'balance_collected INTEGER NOT NULL DEFAULT 0');
ensureColumn('calendar_events', "balance_payment_method TEXT DEFAULT ''");
ensureColumn('calendar_events', "delivery_photo_url TEXT DEFAULT ''");
ensureColumn('calendar_events', "incident_photo_url TEXT DEFAULT ''");
ensureColumn('calendar_events', "incident_reason TEXT DEFAULT ''");
ensureColumn('calendar_events', "driver_availability_status TEXT DEFAULT 'Pendiente'");
ensureColumn('calendar_events', "driver_proposed_date TEXT DEFAULT ''");
ensureColumn('calendar_events', "driver_proposed_time TEXT DEFAULT ''");
ensureColumn('calendar_events', "driver_proposed_note TEXT DEFAULT ''");
ensureColumn('calendar_events', "driver_confirmed_at TEXT DEFAULT ''");
ensureColumn('calendar_events', "driver_confirmed_by TEXT DEFAULT ''");
ensureColumn('calendar_events', 'cargo_weight_kg REAL DEFAULT 0');
ensureColumn('calendar_events', "pickup_location TEXT DEFAULT ''");
ensureColumn('calendar_events', "route_zone TEXT DEFAULT ''");
ensureColumn('calendar_events', "load_position TEXT DEFAULT ''");
ensureColumn('calendar_events', 'load_priority INTEGER DEFAULT 0');
ensureColumn('calendar_events', "external_source TEXT DEFAULT ''");
ensureColumn('calendar_events', "external_uid TEXT DEFAULT ''");
ensureColumn('calendar_events', "gcal_event_id TEXT DEFAULT ''");

ensureColumn('owner_decisions', "status TEXT NOT NULL DEFAULT 'pending'");
ensureColumn('owner_decisions', "rejection_reason TEXT DEFAULT ''");
ensureColumn('owner_decisions', "agent_id TEXT DEFAULT ''");

ensureColumn('agent_configs', "schedule_cron TEXT NOT NULL DEFAULT ''");
ensureColumn('agent_configs', "timezone TEXT NOT NULL DEFAULT 'America/Mexico_City'");
ensureColumn('agent_configs', "system_prompt TEXT DEFAULT ''");
ensureColumn('agent_configs', "thresholds_json TEXT DEFAULT ''");
ensureColumn('agent_configs', "channels_json TEXT DEFAULT ''");
ensureColumn('agent_configs', "data_scope TEXT DEFAULT ''");
ensureColumn('agent_configs', 'is_custom INTEGER NOT NULL DEFAULT 0');
ensureColumn('agent_configs', 'ai_enabled INTEGER NOT NULL DEFAULT 1');
ensureColumn('agent_configs', "created_at TEXT DEFAULT ''");
ensureColumn('agent_configs', "updated_at TEXT DEFAULT ''");

ensureColumn('agent_runs', "findings_json TEXT DEFAULT '[]'");
ensureColumn('agent_runs', 'ai_used INTEGER NOT NULL DEFAULT 0');
ensureColumn('agent_runs', "model TEXT DEFAULT ''");
ensureColumn('agent_runs', "autonomy_mode TEXT DEFAULT 'Supervisado'");
ensureColumn('agent_runs', "actions_taken_json TEXT DEFAULT '[]'");
ensureColumn('agent_runs', "error_message TEXT DEFAULT ''");

// Actualizar referencias antiguas de Bodega San Antonio Totoltepec -> San Antonio Atotonilco
try {
  db.prepare(`UPDATE calendar_events SET dispatch_origin = ? WHERE dispatch_origin LIKE '%Totoltepec%'`)
    .run('Bodega San Antonio Atotonilco');
  db.prepare(`UPDATE transactions SET origin_location = ? WHERE origin_location LIKE '%Totoltepec%'`)
    .run('Bodega San Antonio Atotonilco');
} catch (_) {}

function runTransaction(fn) {
  db.exec('BEGIN');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function hashPassword(plain) {
  const salt = 'adg_muebles_erp_2026_salt';
  return crypto.createHash('sha256').update(`${salt}:${String(plain)}`).digest('hex');
}

// =========================================================
// 2. LOS 4 ROLES BÁSICOS Y PERMISOS GRANULARES
// =========================================================
const DRIVER_VEHICLE = {
  tipo: 'Nissan Pickup Caja Seca',
  dimensionesMaximas: { altoMetros: 2.10, largoMetros: 3.20, anchoMetros: 2.15 },
  copete: { anchoMetros: 0.50, altoMetros: 0.40 },
  capacidadVolumenMetrosCubicos: 14.5,
  capacidadPesoKg: 1250
};

const FULL_ADMIN_PERMS = {
  subirNotas: true,
  editarFotosNotas: true,
  estudioFotografico: true,
  verCatalogo: true,
  editarCatalogoFotos: true,
  reportarDesdeCatalogo: true,
  liberarApartado: true,
  verInventarioAmbasTiendas: true,
  gestionarCaja: true,
  verCalendarioOperativo: true,
  verRutaAsignadaGoogleMaps: true,
  confirmarEntrega: true,
  verDetalleCargaDimensiones: true,
  verReportesFinancieros: true,
  verBitacora: true,
  gestionarUsuarios: true,
  devTools: true,
  verModoDueno: true,
  autorizarDescuentos: true,
  panelAdministracion: true,
  copilotoMatriz: true,
  copilotoChofer: true,
  moduloCaptura: true
};

const STORE_WORKER_STRICT_PERMS = {
  subirNotas: true, // 1. Captura OCR (solo notas, sin Estudio Fotográfico)
  editarFotosNotas: false,
  estudioFotografico: false,
  verCatalogo: false,
  editarCatalogoFotos: false,
  reportarDesdeCatalogo: false,
  liberarApartado: false,
  verInventarioAmbasTiendas: false,
  gestionarCaja: true, // 3. Saldo / Arqueo de Caja esperado (sin Inventario ni Reportes internos)
  verCalendarioOperativo: true, // 2. Calendario / Agenda Digital
  verRutaAsignadaGoogleMaps: false,
  confirmarEntrega: false,
  verDetalleCargaDimensiones: false,
  verReportesFinancieros: false,
  verBitacora: false,
  gestionarUsuarios: false,
  devTools: false,
  verModoDueno: false,
  autorizarDescuentos: false,
  panelAdministracion: false,
  copilotoMatriz: false,
  copilotoChofer: false,
  moduloCaptura: false
};

const ADMINISTRADORA_PERMS = { ...STORE_WORKER_STRICT_PERMS };
const VENDEDORA_PERMS = { ...STORE_WORKER_STRICT_PERMS };
const DRIVER_PERMS = {
  ...STORE_WORKER_STRICT_PERMS,
  subirNotas: false,
  gestionarCaja: false,
  verCalendarioOperativo: true,
  confirmarEntrega: true,
  verRutaAsignadaGoogleMaps: true,
  verDetalleCargaDimensiones: true
};

const CAPTURA_PERMS = {
  subirNotas: false,
  editarFotosNotas: false,
  estudioFotografico: false,
  verCatalogo: false,
  editarCatalogoFotos: false,
  reportarDesdeCatalogo: false,
  liberarApartado: false,
  verInventarioAmbasTiendas: false,
  gestionarCaja: false,
  verCalendarioOperativo: false,
  verRutaAsignadaGoogleMaps: false,
  confirmarEntrega: false,
  verDetalleCargaDimensiones: false,
  verReportesFinancieros: false,
  verBitacora: false,
  gestionarUsuarios: false,
  devTools: false,
  verModoDueno: false,
  autorizarDescuentos: false,
  panelAdministracion: false,
  copilotoMatriz: false,
  copilotoChofer: false,
  moduloCaptura: true
};

// 4 Roles Básicos: ADMIN, ADMINISTRADORA, VENDEDORA, CHOFER_LOGISTICA
const DEFAULT_USERS = [
  { username: 'admin', password: 'adg2026', display_name: 'Dueño / Administrador', role: 'ADMIN', unit: 'Global', permissions: FULL_ADMIN_PERMS },
  { username: 'administradora', password: 'adg2026', display_name: 'Administradora', role: 'ADMINISTRADORA', unit: 'Global', permissions: ADMINISTRADORA_PERMS },
  { username: 'vendedora', password: 'tienda123', display_name: 'Vendedora / Tienda', role: 'VENDEDORA', unit: 'Global', permissions: VENDEDORA_PERMS },
  { username: 'conductor1', password: process.env.DRIVER_PIN || '1111', display_name: 'Chofer / Entregas', role: 'CHOFER_LOGISTICA', unit: 'Logística', permissions: DRIVER_PERMS }
];

function ensureUsersSeeded() {
  const ins = db.prepare(`
    INSERT OR IGNORE INTO users (username, password_hash, display_name, role, unit, permissions_json, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  const now = new Date().toISOString();
  for (const u of DEFAULT_USERS) {
    ins.run(u.username, hashPassword(u.password), u.display_name, u.role, u.unit, JSON.stringify(u.permissions), now);
  }
  // Limpiar cuentas heredadas fuera de los 4 roles básicos
  db.prepare(`DELETE FROM users WHERE username IN ('desarrollador', 'matriz1', 'matriz2', 'sucursal1', 'sucursal2', 'conductor2')`).run();
  // Sincronizar permisos estrictos por rol (4 roles básicos)
  db.prepare(`UPDATE users SET role = 'ADMIN', permissions_json = ? WHERE username = 'admin'`).run(JSON.stringify(FULL_ADMIN_PERMS));
  db.prepare(`UPDATE users SET role = 'ADMINISTRADORA', permissions_json = ? WHERE username = 'administradora'`).run(JSON.stringify(ADMINISTRADORA_PERMS));
  db.prepare(`UPDATE users SET role = 'VENDEDORA', permissions_json = ? WHERE username = 'vendedora'`).run(JSON.stringify(VENDEDORA_PERMS));
  db.prepare(`UPDATE users SET role = 'CHOFER_LOGISTICA', permissions_json = ? WHERE username = 'conductor1'`).run(JSON.stringify(DRIVER_PERMS));
}

function makeCatalogSvgPlaceholder(title, subtitle, accentColor = '#00f2fe') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="420" viewBox="0 0 600 420">
    <defs>
      <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#0f172a"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </linearGradient>
    </defs>
    <rect width="600" height="420" fill="url(#bg)"/>
    <rect x="24" y="24" width="552" height="372" rx="18" fill="none" stroke="${accentColor}" stroke-opacity="0.45" stroke-width="2"/>
    <text x="300" y="185" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="26" fill="#f8fafc">${title}</text>
    <text x="300" y="226" text-anchor="middle" font-family="sans-serif" font-size="16" fill="${accentColor}">${subtitle}</text>
    <text x="300" y="340" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#94a3b8">A.D.G. Muebles &amp; Artesanías · Apizaco, Tlaxcala</text>
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function defaultChecklistForTitle(title, decoracion) {
  const items = [
    { label: `Artículo principal: ${title || 'Mueble'}`, checked: false },
    { label: 'Bolsa de tornillería y herramienta de armado', checked: false },
    { label: 'Cobijas protectoras, cartón y emplaye', checked: false }
  ];
  if (decoracion && decoracion.trim()) {
    items.splice(1, 0, { label: `Decoración / Accesorios: ${decoracion.trim()}`, checked: false });
  }
  return JSON.stringify(items);
}

function seedDemoData(forceReset = false) {
  ensureUsersSeeded();
  const count = db.prepare('SELECT COUNT(*) AS c FROM inventory').get().c;
  if (count > 0 && !forceReset) return;

  runTransaction(() => {
    if (forceReset) {
      db.prepare('DELETE FROM transaction_items').run();
      db.prepare('DELETE FROM transactions').run();
      db.prepare('DELETE FROM calendar_events').run();
      db.prepare('DELETE FROM inventory').run();
      db.prepare('DELETE FROM layaway_payments').run();
      db.prepare('DELETE FROM catalog_items').run();
      db.prepare('DELETE FROM transfers').run();
      db.prepare('DELETE FROM fuel_logs').run();
      db.prepare('DELETE FROM order_notes').run();
      db.prepare('DELETE FROM cash_register_days').run();
      db.prepare('DELETE FROM webhook_logs').run();
      db.prepare('DELETE FROM workshop_replenishments').run();
      db.prepare('DELETE FROM discount_authorizations').run();
      db.prepare('DELETE FROM expenses').run();
      db.prepare('DELETE FROM payables').run();
      db.prepare('DELETE FROM owner_decisions').run();
      db.prepare('DELETE FROM jarvis_messages').run();
      db.prepare('DELETE FROM agent_runs').run();
    }

    const insInv = db.prepare(`
      INSERT INTO inventory (sku, description, category, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, location_note, unit_price, min_stock)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let realInv = [];
    try {
      const invFile = path.join(__dirname, 'data', 'real_inventory.json');
      if (fs.existsSync(invFile)) realInv = JSON.parse(fs.readFileSync(invFile, 'utf8'));
    } catch (_) {}
    for (const row of realInv) {
      insInv.run(
        row.sku,
        row.description,
        row.category || 'Muebles',
        Number(row.stock_matriz) || 0,
        Number(row.stock_sucursal) || 0,
        Number(row.stock_bodega) || 0,
        Number(row.stock_tlaloc) || 0,
        row.location_note || '',
        Number(row.unit_price) || 0,
        Number(row.min_stock) || 1
      );
    }

    const insCat = db.prepare(`
      INSERT INTO catalog_items (
        id, sku, title, category, description, price, stock_matriz, stock_sucursal,
        stock_bodega, pickup_location,
        image_url, folder_status, layaway_note_no, layaway_client, layaway_decoracion, created_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admin', ?)
    `);
    const nowIso = new Date().toISOString();
    let realCat = [];
    try {
      const catFile = path.join(__dirname, 'data', 'real_catalog.json');
      if (fs.existsSync(catFile)) realCat = JSON.parse(fs.readFileSync(catFile, 'utf8'));
    } catch (_) {}
    for (const c of realCat) {
      insCat.run(
        c.id, c.sku, c.title, c.category || 'Muebles', c.description || '',
        c.price || 0, c.stock_matriz || 0, c.stock_sucursal || 0,
        c.stock_bodega || 0, c.pickup_location || '',
        c.image_url, c.folder_status || 'Disponible',
        c.layaway_note_no || null, c.layaway_client || null, c.layaway_decoracion || null,
        nowIso
      );
    }

    db.prepare(`INSERT INTO studio_sequences (prefix, last_number) VALUES ('B', 69) ON CONFLICT(prefix) DO UPDATE SET last_number = MAX(last_number, 69)`).run();

    const todayStr = getTlaxcalaDateStr();
    const insCash = db.prepare(`
      INSERT OR REPLACE INTO cash_register_days (unit, date, fondo_inicial, efectivo_contado)
      VALUES (?, ?, ?, ?)
    `);
    insCash.run('Matriz', todayStr, 0, null);
    insCash.run('Sucursal', todayStr, 0, null);

    db.prepare(`
      INSERT INTO activity_logs (created_at, username, user_display_name, user_role, unit, action, entity_type, entity_id, detail, email_status)
      VALUES (?, 'admin', 'Dueño / Administrador', 'ADMIN', 'Global', 'sistema.inicializado', 'system', 'INIT', 'Sistema A.D.G. Muebles & Artesanías v5 Pro cargado con inventario y catálogo reales.', 'local')
    `).run(nowIso);
  });
}

function ensureVidriosSeeded() {
  try {
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM vidrios_inventory').get().c;
    if (cnt > 0) return;
    const vidriosFile = path.join(__dirname, 'data', 'real_vidrios.json');
    if (!fs.existsSync(vidriosFile)) return;
    const parsed = JSON.parse(fs.readFileSync(vidriosFile, 'utf8'));
    const items = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed) ? parsed : []);
    if (!items.length) return;
    const nowIso = new Date().toISOString();
    const ins = db.prepare(`
      INSERT OR IGNORE INTO vidrios_inventory (
        id, section, modelo, para_mesa, medidas, largo_cm, ancho_cm, diametro_cm, shape,
        espesor, thickness_mm, tipo_vidrio, model_keywords, qty_total, qty_available, qty_reserved,
        stock_atotonilco, stock_tlaloc, stock_matriz, stock_sucursal, location_group, location_label,
        location_raw, status, status_raw, supplier, note_number, order_date, delivery_date,
        weight_kg_est, notes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    runTransaction(() => {
      for (const v of items) {
        ins.run(
          v.id,
          v.section || 'existencia',
          v.modelo || v.para_mesa || 'Vidrio ADG',
          v.para_mesa || '',
          v.medidas || v.medida_raw || '',
          v.largo_cm ?? null,
          v.ancho_cm ?? null,
          v.diametro_cm ?? null,
          v.shape || 'rectangular',
          v.espesor || `${v.thickness_mm || 6}mm`,
          Number(v.thickness_mm) || 6,
          v.tipo_vidrio || v.finish || 'Templado 6mm canto pulido',
          JSON.stringify(Array.isArray(v.model_keywords) ? v.model_keywords : []),
          Number(v.qty_total) || 0,
          Number(v.qty_available) || 0,
          Number(v.qty_reserved) || 0,
          Number(v.stock_atotonilco) || 0,
          Number(v.stock_tlaloc) || 0,
          Number(v.stock_matriz) || 0,
          Number(v.stock_sucursal) || 0,
          v.location_group || 'Oficina / Bodega Atotonilco',
          v.location_label || 'Bodega San Antonio Atotonilco',
          v.location_raw || '',
          v.status || 'Disponible',
          v.status_raw || '',
          v.supplier || 'Bodega ADG',
          v.note_number || '',
          v.order_date || '',
          v.delivery_date || '',
          Number(v.weight_kg_est) || 0,
          v.notes || '',
          nowIso
        );
      }
    });
  } catch (err) {
    console.warn('[Vidrios Seed] No se pudo cargar data/real_vidrios.json:', err.message);
  }
}

seedDemoData(false);
ensureVidriosSeeded();

// =========================================================
// 3. GOOGLE CLOUD (DRIVE + CALENDAR + SUBCARPETA APARTADOS)
// =========================================================
let googleAuthClient = null;
let serviceAccountMeta = { loaded: false, projectId: null, clientEmail: null };

function initGoogleAuth() {
  try {
    let credentials = null;
    if (process.env.GOOGLE_SERVICE_ACCOUNT_BASE64) {
      credentials = JSON.parse(Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8'));
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      const keyPath = path.resolve(__dirname, process.env.GOOGLE_APPLICATION_CREDENTIALS);
      if (fs.existsSync(keyPath)) {
        credentials = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
      }
    } else if (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_PRIVATE_KEY) {
      credentials = {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: String(process.env.GOOGLE_PRIVATE_KEY).replace(/\\n/g, '\n'),
        project_id: process.env.GOOGLE_PROJECT_ID || 'adg-muebles'
      };
    }

    if (credentials && credentials.client_email && credentials.private_key) {
      googleAuthClient = new google.auth.GoogleAuth({
        credentials,
        scopes: [
          'https://www.googleapis.com/auth/drive',
          'https://www.googleapis.com/auth/calendar'
        ]
      });
      serviceAccountMeta = {
        loaded: true,
        projectId: credentials.project_id,
        clientEmail: credentials.client_email
      };
      console.log(`[Google Auth] Cuenta de servicio cargada: ${credentials.client_email} (${credentials.project_id})`);
    }
  } catch (err) {
    console.error('[Google Auth] Error al inicializar credenciales:', err.message);
  }
}

initGoogleAuth();

async function ensureApartadosSubfolder(drive, parentFolderId) {
  try {
    const q = `mimeType='application/vnd.google-apps.folder' and name='APARTADOS' and '${parentFolderId}' in parents and trashed=false`;
    const list = await drive.files.list({ q, fields: 'files(id, name)', pageSize: 1 });
    if (list.data.files && list.data.files.length > 0) return list.data.files[0].id;
    const created = await drive.files.create({
      requestBody: { name: 'APARTADOS', mimeType: 'application/vnd.google-apps.folder', parents: [parentFolderId] },
      fields: 'id'
    });
    return created.data.id;
  } catch (err) {
    return parentFolderId;
  }
}

async function uploadToGoogleDrive(filePath, fileName, mimeType, unit, toApartadosSubfolder = false) {
  const folderId = unit === 'Sucursal'
    ? process.env.GOOGLE_DRIVE_FOLDER_SUCURSAL
    : process.env.GOOGLE_DRIVE_FOLDER_MATRIZ;

  const localUrl = `/uploads/${path.relative(uploadsDir, filePath).replace(/\\/g, '/')}`;
  if (!googleAuthClient || !folderId || folderId.startsWith('ID_CARPETA')) {
    return { uploaded: false, url: localUrl, localUrl };
  }

  try {
    const drive = google.drive({ version: 'v3', auth: googleAuthClient });
    const targetParent = toApartadosSubfolder ? await ensureApartadosSubfolder(drive, folderId) : folderId;
    const response = await drive.files.create({
      requestBody: { name: fileName, parents: [targetParent] },
      media: { mimeType: mimeType || 'image/jpeg', body: fs.createReadStream(filePath) },
      fields: 'id, webViewLink'
    });
    return {
      uploaded: true,
      fileId: response.data.id,
      url: response.data.webViewLink || `https://drive.google.com/file/d/${response.data.id}/view`,
      localUrl
    };
  } catch (err) {
    console.error('[Google Drive] Error al subir archivo:', err.message);
    return { uploaded: false, error: err.message, url: localUrl, localUrl };
  }
}

const LIVE_CALENDAR_ID_MATRIZ = (process.env.GOOGLE_CALENDAR_ID_MATRIZ && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID_MATRIZ.trim()))
  ? process.env.GOOGLE_CALENDAR_ID_MATRIZ.trim()
  : '9bd488c956952968aa180c1895cb7f52a3eae2d2d1820986df4e5c40e19a123b@group.calendar.google.com';
const LIVE_CALENDAR_ID_SUCURSAL = (process.env.GOOGLE_CALENDAR_ID_SUCURSAL && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID_SUCURSAL.trim()))
  ? process.env.GOOGLE_CALENDAR_ID_SUCURSAL.trim()
  : '86059b120c4bbee0311d311978d97e1223006752611b4b23d696f09e234c618d@group.calendar.google.com';

function resolveTargetCalendarId(unit = 'Sucursal') {
  const explicitUnified = (process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG.trim()))
    ? process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG.trim()
    : ((process.env.GOOGLE_CALENDAR_ID && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID.trim()))
      ? process.env.GOOGLE_CALENDAR_ID.trim()
      : '');
  if (explicitUnified) return explicitUnified;
  return String(unit || '').toLowerCase().includes('matriz') ? LIVE_CALENDAR_ID_MATRIZ : LIVE_CALENDAR_ID_SUCURSAL;
}

const UNIFIED_GOOGLE_CALENDAR_ID = resolveTargetCalendarId('Sucursal');
const UNIFIED_GOOGLE_CALENDAR_ICS_URL = (
  process.env.GOOGLE_CALENDAR_ICS_URL && /^https?:\/\//i.test(process.env.GOOGLE_CALENDAR_ICS_URL.trim())
    ? process.env.GOOGLE_CALENDAR_ICS_URL.trim()
    : `https://calendar.google.com/calendar/ical/${encodeURIComponent(UNIFIED_GOOGLE_CALENDAR_ID)}/public/basic.ics`
);
const UNIFIED_GOOGLE_CALENDAR_EMBED_URL = `https://calendar.google.com/calendar/embed?src=${encodeURIComponent(UNIFIED_GOOGLE_CALENDAR_ID)}&ctz=America%2FMexico_City`;

let cachedAgendaAdgCalendarId = null;
const DEFAULT_AGENDA_ADG_CALENDAR_ID = UNIFIED_GOOGLE_CALENDAR_ID;

async function resolveAgendaAdgCalendarId() {
  const configured = process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG
    || process.env.GOOGLE_CALENDAR_ID
    || DEFAULT_AGENDA_ADG_CALENDAR_ID;
  if (configured && !configured.startsWith('ID_CALENDARIO')) return configured;
  if (cachedAgendaAdgCalendarId) return cachedAgendaAdgCalendarId;
  if (!googleAuthClient) return null;
  try {
    const calendar = google.calendar({ version: 'v3', auth: googleAuthClient });
    const list = await calendar.calendarList.list();
    const match = (list.data.items || []).find((c) => /agenda\s*adg/i.test(String(c.summary || '')));
    if (match && match.id) {
      cachedAgendaAdgCalendarId = match.id;
      return match.id;
    }
  } catch (err) {
    console.error('[Google Calendar] Error buscando AGENDA ADG:', err.message);
  }
  return null;
}

let lastGoogleCalendarSync = {
  ok: false,
  source: '',
  syncedAt: '',
  totalInFeed: 0,
  imported: 0,
  skippedDuplicates: 0,
  calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
  icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
  error: ''
};

function unescapeIcsText(val = '') {
  return String(val || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseIcsDateToIso(rawVal = '') {
  const s = String(rawVal || '').trim();
  const dateOnly = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;

  const utcDt = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (utcDt) {
    const dt = new Date(`${utcDt[1]}-${utcDt[2]}-${utcDt[3]}T${utcDt[4]}:${utcDt[5]}:${utcDt[6]}Z`);
    if (!Number.isNaN(dt.getTime())) return getTlaxcalaDateStr(dt);
  }

  const localDt = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/);
  if (localDt) return `${localDt[1]}-${localDt[2]}-${localDt[3]}`;

  return '';
}

function normalizeExternalCalendarEvent({ uid, date, summary, description, location }) {
  const safeSummary = String(summary || 'Evento Google Calendar').trim();
  const safeDesc = String(description || '').trim();
  const safeLoc = String(location || '').trim();
  const combined = `${safeSummary}\n${safeDesc}\n${safeLoc}`;

  let unit = 'Matriz';
  if (/\bsucursal\b/i.test(combined) && !/\[matriz/i.test(safeSummary)) {
    unit = 'Sucursal';
  }

  let type = 'Entrega';
  if (/\bentrada\b/i.test(safeSummary)) type = 'Entrada';
  else if (/\bsalida\b/i.test(safeSummary)) type = 'Salida';
  else if (/\bapartado\b/i.test(safeSummary)) type = 'Apartado';

  const clientMatch = safeDesc.match(/Cliente\s*:\s*([^\n]+)/i);
  const amountMatch = safeDesc.match(/Total\s*:\s*\$?([\d,]+(?:\.\d+)?)/i);
  const depositMatch = safeDesc.match(/Anticipo\s*:\s*\$?([\d,]+(?:\.\d+)?)/i);
  const noteMatch = safeDesc.match(/Nota\s*:\s*([^\n]+)/i);

  return {
    uid: String(uid || `${date}-${safeSummary}`).trim(),
    date,
    unit,
    type,
    title: safeSummary,
    client: clientMatch ? clientMatch[1].trim() : (safeSummary.slice(0, 80) || 'Google Calendar'),
    address: safeLoc || 'Google Calendar (Agenda Unificada)',
    description: safeDesc,
    amount: amountMatch ? Number(String(amountMatch[1]).replace(/,/g, '')) || 0 : 0,
    deposit_amount: depositMatch ? Number(String(depositMatch[1]).replace(/,/g, '')) || 0 : 0,
    note_number: noteMatch ? noteMatch[1].trim() : ''
  };
}

function parseIcsEvents(icsText = '') {
  const unfolded = String(icsText || '').replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
  const lines = unfolded.split('\n');
  const parsed = [];
  let current = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (line === 'END:VEVENT') {
      if (current && current.date && String(current.status || '').toUpperCase() !== 'CANCELLED') {
        parsed.push(normalizeExternalCalendarEvent(current));
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const rawKey = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const key = rawKey.split(';')[0].toUpperCase();

    if (key === 'UID') current.uid = value.trim();
    else if (key === 'SUMMARY') current.summary = unescapeIcsText(value);
    else if (key === 'DESCRIPTION') current.description = unescapeIcsText(value);
    else if (key === 'LOCATION') current.location = unescapeIcsText(value);
    else if (key === 'STATUS') current.status = value.trim();
    else if (key === 'DTSTART' && !current.date) current.date = parseIcsDateToIso(value);
  }

  return parsed;
}

function applyImportedCalendarEvents(feedEvents) {
  let imported = 0;
  let skippedDuplicates = 0;

  runTransaction(() => {
    // Elimina eventos previamente importados de calendarios anteriores o borrados
    db.prepare(`DELETE FROM calendar_events WHERE external_source IS NOT NULL AND external_source != ''`).run();

    const localRows = db.prepare(`SELECT id, date, title, gcal_event_id FROM calendar_events WHERE external_source IS NULL OR external_source = ''`).all();
    const existingGcalIds = new Set(localRows.map((r) => String(r.gcal_event_id || '').trim()).filter(Boolean));
    const existingSignatures = new Set(localRows.map((r) => `${r.date}|${String(r.title || '').trim().toLowerCase()}`));

    const ins = db.prepare(`
      INSERT OR REPLACE INTO calendar_events (
        id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
        decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin,
        external_source, external_uid, gcal_event_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const ev of feedEvents) {
      const cleanTitle = ev.title.replace(/^\[(Matriz|Sucursal)\s*-\s*(Entrega|Entrada|Salida|Apartado)\]\s*/i, '').trim();
      const sigRaw = `${ev.date}|${ev.title.trim().toLowerCase()}`;
      const sigClean = `${ev.date}|${cleanTitle.toLowerCase()}`;
      const uidBase = ev.uid.replace(/@google\.com$/i, '');

      if (existingGcalIds.has(ev.uid) || existingGcalIds.has(uidBase) || existingSignatures.has(sigRaw) || existingSignatures.has(sigClean)) {
        skippedDuplicates++;
        continue;
      }

      const hash = crypto.createHash('sha1').update(`${ev.uid}|${ev.date}`).digest('hex').slice(0, 12);
      const evId = `GCAL-${hash}`;
      ins.run(
        evId,
        ev.unit,
        ev.type,
        ev.date,
        ev.title,
        ev.client,
        ev.address,
        ev.amount,
        ev.deposit_amount,
        ev.note_number,
        ev.description.slice(0, 600),
        UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
        '',
        ev.unit === 'Sucursal' ? 'Sucursal Apizaco' : 'Sucursal Matriz',
        UNIFIED_GOOGLE_CALENDAR_ID,
        ev.uid,
        ev.uid
      );
      imported++;
    }
  });

  return { imported, skippedDuplicates };
}

async function fetchEventsFromGoogleCalendarApi() {
  if (!googleAuthClient) {
    throw new Error('Google Service Account no configurada');
  }
  const calendar = google.calendar({ version: 'v3', auth: googleAuthClient });
  const timeMin = new Date(Date.now() - 180 * 86400000).toISOString();
  const explicitUnified = (process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG.trim()))
    ? process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG.trim()
    : ((process.env.GOOGLE_CALENDAR_ID && !/^(ID_CALENDARIO|id_calendario)/i.test(process.env.GOOGLE_CALENDAR_ID.trim()))
      ? process.env.GOOGLE_CALENDAR_ID.trim()
      : '');
  const targets = explicitUnified
    ? [explicitUnified]
    : [...new Set([LIVE_CALENDAR_ID_SUCURSAL, LIVE_CALENDAR_ID_MATRIZ].filter(Boolean))];
  const merged = [];
  const readErrors = [];
  for (const calId of targets) {
    try {
      const resp = await calendar.events.list({
        calendarId: calId,
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
        timeMin
      }, { timeout: 10000 });
      const items = Array.isArray(resp.data?.items) ? resp.data.items : [];
      for (const it of items) {
        if (String(it.status || '').toLowerCase() === 'cancelled') continue;
        const startDate = it.start?.date
          || (it.start?.dateTime ? getTlaxcalaDateStr(new Date(it.start.dateTime)) : '');
        if (!startDate) continue;
        const unitHint = explicitUnified ? '' : (calId === LIVE_CALENDAR_ID_MATRIZ ? '[Matriz] ' : '[Sucursal] ');
        merged.push(normalizeExternalCalendarEvent({
          uid: it.id || it.iCalUID || `${startDate}-${it.summary || 'evento'}`,
          date: startDate,
          summary: (!unitHint || String(it.summary || '').startsWith('[')) ? (it.summary || 'Evento Google Calendar') : `${unitHint}${it.summary || 'Evento Google Calendar'}`,
          description: it.description || '',
          location: it.location || ''
        }));
      }
    } catch (e) {
      readErrors.push(`${calId}: ${e.message}`);
      console.warn('[Google Calendar] Warning reading calendar', calId, e.message);
    }
  }
  if (targets.length > 0 && readErrors.length === targets.length) {
    throw new Error(readErrors.join(' | '));
  }
  return merged;
}

async function syncFromUnifiedGoogleCalendarIcs() {
  const syncedAt = new Date().toISOString();
  let icsErr = '';

  // 1. Intenta primero el feed público .ics
  try {
    const resp = await fetch(UNIFIED_GOOGLE_CALENDAR_ICS_URL, {
      headers: { Accept: 'text/calendar, text/plain, */*' },
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} al descargar calendario .ics`);
    }
    const icsText = await resp.text();
    if (!icsText.includes('BEGIN:VCALENDAR')) {
      throw new Error('La respuesta del enlace .ics no es un calendario iCal válido');
    }
    const feedEvents = parseIcsEvents(icsText);
    const { imported, skippedDuplicates } = applyImportedCalendarEvents(feedEvents);
    lastGoogleCalendarSync = {
      ok: true,
      source: 'ics',
      syncedAt,
      totalInFeed: feedEvents.length,
      imported,
      skippedDuplicates,
      calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
      icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
      error: ''
    };
    return lastGoogleCalendarSync;
  } catch (err) {
    icsErr = err.message;
  }

  // 2. Respaldo automático: si el calendario es privado (HTTP 404 en .ics), leer vía Google Calendar API v3
  if (googleAuthClient) {
    try {
      const apiEvents = await fetchEventsFromGoogleCalendarApi();
      const { imported, skippedDuplicates } = applyImportedCalendarEvents(apiEvents);
      lastGoogleCalendarSync = {
        ok: true,
        source: 'google_api',
        syncedAt,
        totalInFeed: apiEvents.length,
        imported,
        skippedDuplicates,
        calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
        icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
        error: ''
      };
      return lastGoogleCalendarSync;
    } catch (apiErr) {
      icsErr = `Feed .ics: ${icsErr} | API Cuenta de Servicio (${serviceAccountMeta.clientEmail || 'service account'}): ${apiErr.message}`;
    }
  }

  lastGoogleCalendarSync = {
    ok: false,
    source: '',
    syncedAt,
    totalInFeed: 0,
    imported: 0,
    skippedDuplicates: 0,
    calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
    icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
    error: icsErr
  };
  console.error('[Google Calendar] Error al sincronizar agenda unificada:', icsErr);
  return lastGoogleCalendarSync;
}

async function syncEventToGoogleCalendar(ev) {
  const calendarId = resolveTargetCalendarId(ev.unit);

  if (ev.gcal_event_id) {
    return { synced: true, alreadySynced: true, eventId: ev.gcal_event_id, calendarId };
  }

  if (!googleAuthClient || !calendarId || /^(ID_CALENDARIO|id_calendario)/i.test(calendarId)) {
    return { synced: false, reason: 'google_service_account_no_configurada', calendarId };
  }

  try {
    const calendar = google.calendar({ version: 'v3', auth: googleAuthClient });
    const nextDay = new Date(`${ev.date}T12:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const endDate = nextDay.toISOString().slice(0, 10);

    const descParts = [
      `Unidad: ${ev.unit}`,
      `Tipo: ${ev.type}`,
      ev.note_number ? `Nota: ${ev.note_number}` : '',
      `Cliente: ${ev.client}`,
      `Origen: ${ev.dispatch_origin || 'Sucursal Matriz'} (${resolveOriginAddress(ev.dispatch_origin)})`,
      `Total: $${ev.amount || 0}`,
      ev.deposit_amount ? `Anticipo: $${ev.deposit_amount} | Saldo por cobrar: $${Math.max(0, (ev.amount || 0) - ev.deposit_amount)}` : '',
      ev.decoracion_detalle ? `Decoración / Detalles: ${ev.decoracion_detalle}` : '',
      `Respaldo Nota Drive: ${ev.receipt_image_url || 'N/A'}`
    ].filter(Boolean).join('\n');

    const created = await calendar.events.insert({
      calendarId,
      requestBody: {
        summary: `[${ev.unit} - ${ev.type}] ${ev.title}`,
        location: ev.address || resolveOriginAddress(ev.unit),
        description: descParts,
        start: { date: ev.date },
        end: { date: endDate }
      }
    }, { timeout: 8000 });
    if (ev.id && created.data?.id) {
      try {
        db.prepare(`UPDATE calendar_events SET gcal_event_id = ? WHERE id = ?`).run(created.data.id, ev.id);
      } catch (_) {}
    }
    return { synced: true, htmlLink: created.data.htmlLink, eventId: created.data.id, calendarId };
  } catch (err) {
    console.error('[Google Calendar] Error al sincronizar evento:', err.message);
    return { synced: false, error: err.message, calendarId };
  }
}

async function syncAllWithUnifiedGoogleCalendar(targetUnit = null) {
  const pull = await syncFromUnifiedGoogleCalendarIcs();
  let pushed = 0;
  const pushErrors = [];

  if (googleAuthClient) {
    const rows = targetUnit
      ? db.prepare(`SELECT * FROM calendar_events WHERE unit = ? AND (external_source IS NULL OR external_source = '') AND (gcal_event_id IS NULL OR gcal_event_id = '')`).all(targetUnit)
      : db.prepare(`SELECT * FROM calendar_events WHERE (external_source IS NULL OR external_source = '') AND (gcal_event_id IS NULL OR gcal_event_id = '')`).all();

    for (const ev of rows) {
      const r = await syncEventToGoogleCalendar(ev);
      if (r.synced && !r.alreadySynced) pushed++;
      else if (!r.synced && r.error) pushErrors.push(`${ev.id}: ${r.error}`);
    }
  }

  return {
    pull,
    pushed,
    pushErrors,
    calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
    icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
    embedUrl: UNIFIED_GOOGLE_CALENDAR_EMBED_URL
  };
}

const callGeminiVisionWithFallback = aiClient.callGeminiVisionWithFallback;

async function runGeminiVisionOCR(filePath, mimeType, opts = {}) {
  const apiKey = process.env.VISION_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey || apiKey.startsWith('TU_API_KEY')) {
    return opts.withMeta ? { parsed: null, model: null, error: 'Falta VISION_API_KEY / GEMINI_API_KEY en el servidor.' } : null;
  }

  try {
    const base64Data = fs.readFileSync(filePath).toString('base64');
    const prompt = `Analiza esta nota o recibo de venta/apartado de "A.D.G. Muebles & Artesanías" (Apizaco / San Antonio Atotonilco, Tlaxcala).
REGLAS ESTRICTAS DE INTERPRETACIÓN A.D.G. 2026:
1. PRECIO DE TIENDA: Usa y extrae únicamente el Precio de Tienda (precio público al cliente final en MXN), nunca costos de fábrica.
2. REGLA "COMEDOR CON N SILLAS": Cuando una nota venda un comedor completo (ej. Mesa Onix 160*76*100 con 6 sillas Roma, o Comedor con 4/6/8 sillas), escribe el artículo combinado como "COMEDOR [MODELO/MEDIDAS] [VARIANTE CUBO NORMAL/HUECO si aplica] CON [N] SILLAS [MODELO DE SILLA]" (ej. "COMEDOR ONIX 160*76*100 CUBO NORMAL CON 6 SILLAS ROMA") para validarlo contra la tabla oficial PRECIOS DE COMEDORES 2026.
3. DISTINCIÓN DE MODELO Y VARIANTES: Distingue exactamente variante (ej. CUBO NORMAL vs CUBO HUECO, MELAMINA vs CHOCOLATE vs BLANCO, 3-2-1 vs ESCUADRA vs RECLINABLE, P.Z por pieza vs juego completo, INCLUYE DECORACIÓN).
4. Si la nota menciona "Bodega", "Atotonilco", "Tlaloc", "Taller MSF" o "Domingo Arenas", inclúyelo tal cual en raw_text y decoracion_detalle.

Devuelve EXCLUSIVAMENTE un JSON válido (sin markdown ni texto extra):
{
  "raw_text": "texto completo legible de la nota",
  "note_number": "número de nota ej. Nota 0510",
  "client": "nombre del cliente",
  "client_phone": "teléfono del cliente si aparece o vacío",
  "location_unit": "Matriz" | "Sucursal",
  "movement_type": "Venta" | "Apartado" | "Entrada" | "Salida" | "Gasto",
  "payment_method": "Efectivo" | "Tarjeta" | "Transferencia",
  "total_venta": 0,
  "deposit_amount": 0,
  "layaway_date": "YYYY-MM-DD o vacío",
  "layaway_due_date": "YYYY-MM-DD o vacío",
  "requires_delivery": true | false,
  "delivery_date": "YYYY-MM-DD o vacío",
  "delivery_address": "dirección si aparece o vacío",
  "decoracion_detalle": "toda la decoración, accesorios, tapiz, color, medidas o notas especiales",
  "rotation_degrees": 0,
  "note_bbox_norm_1000": [0, 0, 1000, 1000],
  "items": [
    { "category": "Muebles" | "Artesanías", "description": "descripción con regla COMEDOR CON N SILLAS y variante exacta", "quantity": 1, "unit_price": 0 }
  ]
}
NOTA SOBRE ORIENTACIÓN Y RECORTE:
- "rotation_degrees": grados en sentido horario (0, 90, 180 o 270) necesarios para dejar la nota escrita derecha y legible.
- "note_bbox_norm_1000": [ymin, xmin, ymax, xmax] en escala 0 a 1000 (después de aplicar rotation_degrees) delimitando EXCLUSIVAMENTE el papel de la nota o recibo, recortando mesa, piso, manos y fondo alrededor.`;

    const aiRes = await callGeminiVisionWithFallback(apiKey, [
      { text: prompt },
      { inline_data: { mime_type: mimeType || 'image/jpeg', data: base64Data } }
    ], {
      responseMimeType: 'application/json',
      timeoutMs: 25000,
      totalTimeoutMs: 45000
    });
    if (!aiRes.ok) throw new Error(aiRes.error || 'Gemini Vision error');
    const text = aiRes.text || aiRes.raw?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const parsed = aiRes.json || aiClient.tryParseJson(text);
    if (!parsed || typeof parsed !== 'object') throw new Error('Respuesta OCR no contiene JSON válido');
    return opts.withMeta ? { parsed, model: aiRes.model || null, error: null } : parsed;
  } catch (err) {
    console.error('[Gemini Vision OCR] Fallback a extracción manual:', err.message);
    return opts.withMeta ? { parsed: null, model: null, error: err.message } : null;
  }
}

// =========================================================
// 4. CORREO SMTP AUTOMÁTICO + COPIA A CESAR + BITÁCORA TOTAL
// =========================================================
const REPORT_COPY_EMAIL = process.env.REPORT_COPY_EMAIL || 'cesar6452gangster@gmail.com';
const SMTP_PORT_NUM = Number(process.env.SMTP_PORT || 465);
const mailTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: SMTP_PORT_NUM,
  secure: SMTP_PORT_NUM === 465,
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 8000,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

async function sendNotificationEmail({ to, cc, subject, html, text }) {
  const recipients = Array.isArray(to) ? to.filter(Boolean) : [to].filter(Boolean);
  if (!recipients.length) return 'sin_destinatario';

  const ccList = cc
    ? (Array.isArray(cc) ? cc : [cc]).filter((e) => e && !recipients.includes(e))
    : [];
  const errors = [];

  // 1. Google Apps Script Web App Webhook (100% gratis por HTTPS 443 usando tu Gmail; funciona en Render Free)
  const scriptUrl = String(process.env.GMAIL_SCRIPT_URL || '').trim();
  if (scriptUrl && /^https:\/\/script\.google\.com\/macros\/s\//i.test(scriptUrl)) {
    try {
      const resp = await fetch(scriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'follow',
        body: JSON.stringify({
          to: recipients,
          cc: ccList,
          subject,
          text: text || '',
          html: html || '',
          secret: String(process.env.GMAIL_SCRIPT_SECRET || '').trim()
        }),
        signal: AbortSignal.timeout(12000)
      });
      const rawTxt = await resp.text().catch(() => '');
      const hitLogin = /accounts\.google\.com|ServiceLogin/i.test(resp.url || '');
      if (resp.ok && !hitLogin) {
        let parsed = null;
        try { parsed = JSON.parse(rawTxt); } catch (_) {}
        if (parsed && parsed.ok === false) {
          throw new Error(parsed.error || 'Apps Script rechazó la solicitud');
        }
        if ((parsed && parsed.ok === true) || !/<!DOCTYPE html/i.test(rawTxt)) {
          return 'enviado_apps_script';
        }
        throw new Error('La URL de Apps Script no devolvió JSON (verifica "Acceso: Cualquier persona")');
      }
      throw new Error(hitLogin ? 'Apps Script requiere acceso público ("Anyone")' : `HTTP ${resp.status}: ${rawTxt.slice(0, 120)}`);
    } catch (err) {
      errors.push(`apps_script: ${err.message}`);
      console.error('[Apps Script Email] Error:', err.message);
    }
  }

  // 2. Brevo REST API (HTTPS 443 — 300 correos gratis/día con Gmail verificado)
  const brevoKey = String(process.env.BREVO_API_KEY || '').trim();
  if (brevoKey && !brevoKey.startsWith('TU_')) {
    try {
      const fromEmail = (process.env.BREVO_FROM || process.env.SENDGRID_FROM || process.env.SMTP_USER || REPORT_COPY_EMAIL || 'orders@adgmuebles.com').trim();
      const body = {
        sender: { name: 'A.D.G. Muebles & Artesanías ERP', email: fromEmail },
        to: recipients.map((email) => ({ email })),
        subject: subject || 'Notificación A.D.G. ERP',
        ...(text ? { textContent: text } : {}),
        ...(html ? { htmlContent: html } : {})
      };
      if (ccList.length) body.cc = ccList.map((email) => ({ email }));
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      });
      if (resp.ok || resp.status === 201 || resp.status === 202) return 'enviado_brevo';
      const errTxt = await resp.text().catch(() => '');
      errors.push(`brevo HTTP ${resp.status}: ${errTxt.slice(0, 140)}`);
      console.error('[Brevo] Error HTTP:', resp.status, errTxt.slice(0, 200));
    } catch (err) {
      errors.push(`brevo: ${err.message}`);
      console.error('[Brevo] Error enviando correo:', err.message);
    }
  }

  // 3. SendGrid REST API (si SENDGRID_API_KEY está configurado)
  if (process.env.SENDGRID_API_KEY && !process.env.SENDGRID_API_KEY.startsWith('TU_')) {
    try {
      const fromEmail = process.env.SENDGRID_FROM || process.env.SMTP_USER || REPORT_COPY_EMAIL || 'orders@adgmuebles.com';
      const personalization = {
        to: recipients.map((email) => ({ email }))
      };
      if (ccList.length) personalization.cc = ccList.map((email) => ({ email }));
      const content = [];
      if (text) content.push({ type: 'text/plain', value: text });
      if (html) content.push({ type: 'text/html', value: html });
      if (!content.length) content.push({ type: 'text/plain', value: subject || 'Notificación A.D.G. ERP' });

      const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.SENDGRID_API_KEY.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          personalizations: [personalization],
          from: { email: fromEmail, name: 'A.D.G. Muebles & Artesanías ERP' },
          subject,
          content
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (resp.ok || resp.status === 202) return 'enviado_sendgrid';
      const errTxt = await resp.text().catch(() => '');
      errors.push(`sendgrid HTTP ${resp.status}: ${errTxt.slice(0, 140)}`);
      console.error('[SendGrid] Error HTTP:', resp.status, errTxt.slice(0, 200));
    } catch (err) {
      errors.push(`sendgrid: ${err.message}`);
      console.error('[SendGrid] Error enviando correo:', err.message);
    }
  }

  // 4. Fallback a SMTP Nodemailer (Gmail / SMTP estándar)
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return errors.length ? `error_email: ${errors.join(' | ')}` : 'sin_smtp';
  }
  try {
    await mailTransporter.sendMail({
      from: `"A.D.G. Muebles & Artesanías ERP" <${process.env.SMTP_USER}>`,
      to: recipients.join(', '),
      cc: ccList.length ? ccList.join(', ') : undefined,
      subject,
      text,
      html
    });
    return 'enviado';
  } catch (err) {
    console.error('[SMTP] Error enviando correo:', err.message);
    return errors.length ? `error_email: ${errors.join(' | ')} | smtp: ${err.message}` : `error_smtp: ${err.message}`;
  }
}

// =========================================================
// 4B. NOTIFICACIONES WEB PUSH (VAPID + RFC 8291 NATIVO NODE)
// =========================================================
const VAPID_KEYS_PATH = isMemoryDb ? null : path.join(dbDir, 'vapid-keys.json');
function loadOrCreateVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
      privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
      subject: (process.env.VAPID_SUBJECT || `mailto:${process.env.SMTP_USER || 'admin@adgmuebles.com'}`).trim()
    };
  }
  if (!isMemoryDb && VAPID_KEYS_PATH) {
    try {
      if (fs.existsSync(VAPID_KEYS_PATH)) {
        const saved = JSON.parse(fs.readFileSync(VAPID_KEYS_PATH, 'utf8'));
        if (saved.publicKey && saved.privateKey) return saved;
      }
    } catch (_) {}
  }
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pubRaw = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
  const generated = {
    publicKey: pubRaw.toString('base64url'),
    privateKey: jwk.d,
    subject: `mailto:${process.env.SMTP_USER || 'admin@adgmuebles.com'}`
  };
  if (!isMemoryDb && VAPID_KEYS_PATH) {
    try { fs.writeFileSync(VAPID_KEYS_PATH, JSON.stringify(generated, null, 2)); } catch (_) {}
  }
  return generated;
}
const VAPID_CONFIG = loadOrCreateVapidKeys();

function buildVapidAuthHeader(endpointUrl) {
  const u = new URL(endpointUrl);
  const audience = `${u.protocol}//${u.host}`;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({ aud: audience, exp, sub: VAPID_CONFIG.subject })).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;

  const pubBuf = Buffer.from(VAPID_CONFIG.publicKey, 'base64url');
  const x = pubBuf.subarray(1, 33).toString('base64url');
  const y = pubBuf.subarray(33, 65).toString('base64url');
  const keyObj = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d: VAPID_CONFIG.privateKey },
    format: 'jwk'
  });
  const sig = crypto.sign('sha256', Buffer.from(signingInput), { key: keyObj, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${signingInput}.${sig}, k=${VAPID_CONFIG.publicKey}`;
}

async function sendWebPushToSubscription(sub, payloadObj) {
  const uaPublic = Buffer.from(sub.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.keys.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const infoWebPush = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, infoWebPush, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const plaintext = Buffer.concat([Buffer.from(JSON.stringify(payloadObj), 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const body = Buffer.concat([salt, rsBuf, Buffer.from([asPublic.length]), asPublic, encrypted]);

  const resp = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': buildVapidAuthHeader(sub.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
      'Urgency': 'high'
    },
    body
  });
  if (resp.status === 404 || resp.status === 410) {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(sub.endpoint);
    return false;
  }
  return resp.ok;
}

const OWNER_ONLY_ACTION_RE = /^(owner\.|jarvis\.|agente\.(?!(?:agente_)?(?:admin|matriz|chofer)(?:\.|$))|venta\.rapida|dev\.|usuario\.|sistema\.)/i;
const ADMIN_EXEC_ALLOWED_RE = /^(agente\.(?:agente_)?admin|taller\.msf_|reposicion\.|payables\.|caja\.|estudio\.|apartados?\.|admin\.|movimiento\.|catalogo\.|inventario\.|entrega\.|traspaso\.|logistica\.|ocr\.|pedido\.|agenda\.)/i;
const DRIVER_ALLOWED_RE = /^(entrega\.|traspaso\.|logistica\.|chofer\.|agente\.(?:agente_)?chofer|vidrio\.alerta)/i;
const MATRIZ_ALLOWED_RE = /^(matriz\.|agente\.(?:agente_)?matriz|taller\.msf_|reposicion\.recordatorio|reposicion\.correo|entrega\.disponibilidad|movimiento\.|catalogo\.|inventario\.|entrega\.|traspaso\.|apartados?\.|ocr\.|pedido\.|agenda\.)/i;
const MATRIZ_DENIED_RE = /^(caja\.|payables\.|estudio\.|agente\.(?:agente_)?(?:admin|chofer)|usuario\.|dev\.|chofer\.|movimiento\.gasto\b|ocr\.batch_commit\b)/i;
const SUCURSAL_ALLOWED_RE = /^(movimiento\.|catalogo\.|inventario\.|entrega\.|traspaso\.|apartados?\.|ocr\.|pedido\.|agenda\.)/i;
const SUCURSAL_DENIED_RE = /^(caja\.|payables\.|estudio\.|agente\.|usuario\.|dev\.|matriz\.|chofer\.|admin\.|reposicion\.|taller\.|movimiento\.gasto\b|ocr\.batch_commit\b)/i;

function canUserSeeAction(user, action) {
  if (!user) return false;
  const act = String(action || '').trim();
  const role = String(user.role || '').toUpperCase();
  const perms = user.permisos || user.permissions || {};

  if (role === 'ADMIN' || role === 'DESARROLLADOR' || perms.verModoDueno === true) {
    return true;
  }

  if (OWNER_ONLY_ACTION_RE.test(act)) {
    return false;
  }

  if (role === 'ADMINISTRADORA') {
    if (/^(agente\.(?:agente_)?(?:matriz|chofer)|matriz\.|chofer\.)/i.test(act)) return false;
    return ADMIN_EXEC_ALLOWED_RE.test(act);
  }

  if (role === 'CHOFER_LOGISTICA') {
    return DRIVER_ALLOWED_RE.test(act);
  }

  if (role === 'VENDEDORA' || role === 'TRABAJADORA_MATRIZ' || role === 'TRABAJADORA_SUCURSAL') {
    if (MATRIZ_DENIED_RE.test(act)) return false;
    return MATRIZ_ALLOWED_RE.test(act);
  }

  return false;
}

function resolveNotificationUrl(action) {
  const act = String(action || '').trim();
  if (/^(owner\.|jarvis\.|agente\.(?!(?:agente_)?(?:admin|matriz|chofer)(?:\.|$))|venta\.rapida)/i.test(act)) return '/#owner-agents';
  if (/^(agente\.(?:agente_)?admin|taller\.msf_|reposicion\.|payables\.|admin\.)/i.test(act)) return '/#admin-exec';
  if (/^(matriz\.|agente\.(?:agente_)?matriz)/i.test(act)) return '/#matriz-copilot';
  if (/^(entrega\.|traspaso\.|logistica\.|chofer\.|agente\.(?:agente_)?chofer|vidrio\.)/i.test(act)) return '/#driver-copilot';
  return '/';
}

async function dispatchWebPushForEvent({ unit, action, title, body, actorUsername }) {
  try {
    const rows = db.prepare(`
      SELECT ps.endpoint, ps.subscription_json, u.username, u.display_name, u.role, u.unit, u.permissions_json, u.active
      FROM push_subscriptions ps
      JOIN users u ON u.username = ps.username
      WHERE u.active = 1
    `).all();
    if (!rows.length) return 0;

    const targetUrl = resolveNotificationUrl(action);
    let sentCount = 0;

    for (const row of rows) {
      if (actorUsername && row.username === actorUsername) continue;
      const subUser = serializeUser(row);
      if (!canUserSeeAction(subUser, action)) continue;
      try {
        const sub = JSON.parse(row.subscription_json);
        if (sub && sub.endpoint && sub.keys?.p256dh && sub.keys?.auth) {
          const ok = await sendWebPushToSubscription(sub, {
            title: title || `A.D.G. ERP (${unit || 'Global'})`,
            body: body || 'Nueva actualización operativa en el sistema.',
            tag: `adg-${action || 'update'}`,
            url: targetUrl
          });
          if (ok) sentCount++;
        }
      } catch (_) {}
    }
    return sentCount;
  } catch (_) {
    return 0;
  }
}

function recordActivityAndNotify(user, secondArg, targetArg, detailsArg, extraOpts) {
  let opts;
  if (typeof secondArg === 'string') {
    opts = {
      ...(extraOpts && typeof extraOpts === 'object' ? extraOpts : {}),
      action: secondArg,
      entityId: targetArg || '',
      detail: detailsArg || ''
    };
  } else {
    opts = secondArg && typeof secondArg === 'object' ? secondArg : {};
  }

  const {
    unit,
    action,
    entityType = 'system',
    entityId = '',
    detail = '',
    emailSubject,
    emailHtml,
    sendEmail = true,
    sendPush = true
  } = opts;

  const now = getTlaxcalaTimestampStr();
  const uname = user ? user.username : 'sistema';
  const udisplay = user ? user.display_name : 'Sistema';
  const urole = user ? user.role : 'SYSTEM';
  const uunit = unit || (user ? user.unit : 'Global');

  const inserted = db.prepare(`
    INSERT INTO activity_logs (created_at, username, user_display_name, user_role, unit, action, entity_type, entity_id, detail, email_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(now, uname, udisplay, urole, uunit, action, entityType, entityId || '', detail, sendEmail ? 'enviando' : 'solo_bitacora');

  const logId = inserted.lastInsertRowid;

  if (sendPush !== false && !/^auth\.|^dev\.backup\./i.test(action || '')) {
    dispatchWebPushForEvent({
      unit: uunit,
      action,
      title: `A.D.G. ERP · ${uunit}`,
      body: `${udisplay}: ${detail}`,
      actorUsername: user ? user.username : null
    }).catch(() => {});
  }

  if (sendEmail && REPORT_COPY_EMAIL) {
    const subj = emailSubject || `[A.D.G. ERP · ${uunit}] ${action} — ${udisplay}`;
    const bodyHtml = emailHtml || `
      <div style="font-family:sans-serif;max-width:620px;border:1px solid #e2e8f0;border-radius:12px;padding:20px;">
        <h2 style="margin-top:0;color:#0f172a;">A.D.G. Muebles &amp; Artesanías — Reporte Automático</h2>
        <p><strong>Usuario:</strong> ${escapeHtml(udisplay)} (<code>${escapeHtml(uname)}</code> · ${escapeHtml(urole)})</p>
        <p><strong>Unidad:</strong> ${escapeHtml(uunit)}</p>
        <p><strong>Acción:</strong> ${escapeHtml(action)}</p>
        <p><strong>Fecha/Hora:</strong> ${escapeHtml(now)}</p>
        <div style="background:#f8fafc;border-left:4px solid #0284c7;padding:12px;margin-top:12px;">${escapeHtml(detail)}</div>
      </div>
    `;
    sendNotificationEmail({ to: REPORT_COPY_EMAIL, subject: subj, html: bodyHtml })
      .then((status) => {
        try { db.prepare('UPDATE activity_logs SET email_status = ? WHERE id = ?').run(status, logId); } catch (_) {}
      })
      .catch(() => {});
  }

  return logId;
}

// =========================================================
// 5. MIDDLEWARE DE AUTENTICACIÓN Y PERMISOS
// =========================================================
function serializeUser(row) {
  if (!row) return null;
  let perms = {};
  try { perms = JSON.parse(row.permissions_json); } catch (_) {}
  const isDriver = row.role === 'CHOFER_LOGISTICA';
  return {
    username: row.username,
    display_name: row.display_name,
    nombre: row.display_name,
    role: row.role,
    rol: row.role,
    unit: row.unit,
    active: !!row.active,
    permisos: perms,
    vehiculoAsignado: isDriver ? DRIVER_VEHICLE : null
  };
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (req.query.token || '');
  if (!token) return res.status(401).json({ ok: false, error: 'Sesión requerida.' });
  const sess = db.prepare(`
    SELECT u.* FROM sessions s
    JOIN users u ON u.username = s.username
    WHERE s.token = ? AND u.active = 1
  `).get(token);
  if (!sess) return res.status(401).json({ ok: false, error: 'Sesión inválida o usuario desactivado.' });
  req.user = serializeUser(sess);
  req.authToken = token;
  next();
}

function requirePermission(permKey) {
  return (req, res, next) => {
    if (!req.user || !req.user.permisos || req.user.permisos[permKey] !== true) {
      return res.status(403).json({ ok: false, error: `Acceso denegado: tu usuario (${req.user?.display_name || 'desconocido'}) no tiene permiso para esta acción.` });
    }
    next();
  };
}

function requireAnyPermission(...permKeys) {
  return (req, res, next) => {
    const perms = req.user?.permisos || {};
    if (permKeys.some((k) => perms[k] === true)) return next();
    return res.status(403).json({ ok: false, error: `Acceso denegado: tu usuario (${req.user?.display_name || 'desconocido'}) no tiene permiso para esta acción.` });
  };
}

function extraerDatosLogisticosOCR(textoCompletoImagen) {
  const txt = String(textoCompletoImagen || '');
  const datosLogistica = {
    ubicacionOrigen: 'Sucursal Matriz',
    direccionOrigen: BRANCH_LOCATIONS.Matriz.address,
    requiereDespachoEspecial: false
  };
  if (/msf|san\s+francisco|taller/i.test(txt)) {
    datosLogistica.ubicacionOrigen = BRANCH_LOCATIONS.TallerMSF.name;
    datosLogistica.direccionOrigen = BRANCH_LOCATIONS.TallerMSF.address;
    datosLogistica.requiereDespachoEspecial = true;
  } else if (/tlaloc/i.test(txt)) {
    datosLogistica.ubicacionOrigen = BRANCH_LOCATIONS.Tlaloc.name;
    datosLogistica.direccionOrigen = BRANCH_LOCATIONS.Tlaloc.address;
    datosLogistica.requiereDespachoEspecial = true;
  } else if (/bodega|atotonilco|domingo arenas/i.test(txt)) {
    datosLogistica.ubicacionOrigen = BRANCH_LOCATIONS.Bodega.name;
    datosLogistica.direccionOrigen = BRANCH_LOCATIONS.Bodega.address;
    datosLogistica.requiereDespachoEspecial = true;
  } else if (/sucursal|xicohtencatl|xicotencatl/i.test(txt)) {
    datosLogistica.ubicacionOrigen = BRANCH_LOCATIONS.Sucursal.name;
    datosLogistica.direccionOrigen = BRANCH_LOCATIONS.Sucursal.address;
  }
  return datosLogistica;
}

function getPublicIntegrationStatus() {
  return {
    sqlite: true,
    googleServiceAccount: serviceAccountMeta.loaded,
    driveConfigured: !!(serviceAccountMeta.loaded && (process.env.GOOGLE_DRIVE_FOLDER_MATRIZ || process.env.GOOGLE_DRIVE_FOLDER_SUCURSAL)),
    calendarConfigured: !!(serviceAccountMeta.loaded && (process.env.GOOGLE_CALENDAR_ID_AGENDA_ADG || process.env.GOOGLE_CALENDAR_ID || process.env.GOOGLE_CALENDAR_ID_MATRIZ || process.env.GOOGLE_CALENDAR_ID_SUCURSAL || cachedAgendaAdgCalendarId)),
    visionConfigured: !!(process.env.VISION_API_KEY && !process.env.VISION_API_KEY.startsWith('TU_API_KEY')),
    smtpConfigured: !!(process.env.SMTP_USER && process.env.SMTP_PASS),
    sendgridConfigured: !!(process.env.SENDGRID_API_KEY && !process.env.SENDGRID_API_KEY.startsWith('TU_')),
    gmailScriptConfigured: /^https:\/\/script\.google\.com\/macros\/s\//i.test(String(process.env.GMAIL_SCRIPT_URL || '').trim()),
    brevoConfigured: !!(process.env.BREVO_API_KEY && !process.env.BREVO_API_KEY.startsWith('TU_')),
    pushConfigured: !!(VAPID_CONFIG && VAPID_CONFIG.publicKey)
  };
}

function getIntegrationStatus() {
  return {
    ...getPublicIntegrationStatus(),
    googleProjectId: serviceAccountMeta.projectId,
    googleClientEmail: serviceAccountMeta.clientEmail,
    reportCopyEmail: REPORT_COPY_EMAIL
  };
}

function resolveOptionalAuthUser(req) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (req.query?.token || '');
    if (!token) return null;
    const sess = db.prepare(`
      SELECT u.* FROM sessions s
      JOIN users u ON u.username = s.username
      WHERE s.token = ? AND u.active = 1
    `).get(token);
    return sess ? serializeUser(sess) : null;
  } catch (_) {
    return null;
  }
}

function normalizePickupLabel(rawLoc, fallbackUnit = 'Matriz') {
  const s = String(rawLoc || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s.includes('msf') || s.includes('san francisco') || s.includes('taller')) return 'Taller MSF (Tlaloc)';
  if (s.includes('tlaloc')) return 'Bodega Tlaloc';
  if (s.includes('bodega') || s.includes('atotonilco') || s.includes('domingo arenas') || s.includes('oficina')) return 'Bodega San Antonio Atotonilco';
  if (s.includes('sucursal') && !s.includes('matriz')) return 'Sucursal Centro';
  if (s.includes('centro') && !s.includes('matriz')) return 'Sucursal Centro';
  if (s.includes('matriz')) return 'Sucursal Matriz';
  const f = String(fallbackUnit || '').toLowerCase();
  if (f.includes('msf') || f.includes('taller')) return 'Taller MSF (Tlaloc)';
  if (f.includes('tlaloc')) return 'Bodega Tlaloc';
  if (f.includes('bodega') || f.includes('atotonilco')) return 'Bodega San Antonio Atotonilco';
  if (f.includes('sucursal')) return 'Sucursal Centro';
  return 'Sucursal Matriz';
}

function resolvePickupLocation(itemDescOrSku, defaultUnit = 'Matriz') {
  const isObj = itemDescOrSku && typeof itemDescOrSku === 'object';
  const explicitPickup = isObj ? String(itemDescOrSku.pickup_location || '').trim() : '';
  if (explicitPickup) return normalizePickupLabel(explicitPickup, defaultUnit);

  const catalogId = isObj ? String(itemDescOrSku.catalog_item_id || itemDescOrSku.id || '').trim() : '';
  const sku = isObj
    ? String(itemDescOrSku.sku || itemDescOrSku.clave || '').trim()
    : (/^[A-Za-z]{2,4}-[A-Za-z0-9.-]+$/i.test(String(itemDescOrSku || '').trim()) ? String(itemDescOrSku).trim() : '');
  const desc = isObj
    ? String(itemDescOrSku.description || itemDescOrSku.title || itemDescOrSku.nombre || '').trim()
    : String(itemDescOrSku || '').trim();
  const isGlassQuery = /^vid-/i.test(sku) || /\bvidrio\b|\bcristal\b/i.test(desc);

  let catRow = null;
  try {
    if (catalogId) {
      catRow = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(catalogId);
    }
    if (!catRow && sku) {
      catRow = db.prepare('SELECT * FROM catalog_items WHERE UPPER(COALESCE(sku, \'\')) = UPPER(?) LIMIT 1').get(sku);
    }
    if (!catRow && desc) {
      catRow = db.prepare('SELECT * FROM catalog_items WHERE LOWER(title) = LOWER(?) LIMIT 1').get(desc);
    }
  } catch (_) {}

  if (catRow) {
    if (String(catRow.pickup_location || '').trim()) {
      return normalizePickupLabel(catRow.pickup_location, defaultUnit);
    }
    if (Number(catRow.stock_bodega) > 0) return 'Bodega San Antonio Atotonilco';
    if (Number(catRow.stock_tlaloc) > 0) return 'Bodega Tlaloc';
  }

  let invRow = null;
  try {
    if (sku) {
      invRow = db.prepare('SELECT * FROM inventory WHERE UPPER(sku) = UPPER(?) LIMIT 1').get(sku);
    }
    if (!invRow && desc) {
      invRow = db.prepare('SELECT * FROM inventory WHERE LOWER(description) = LOWER(?) LIMIT 1').get(desc);
    }
    if (!invRow && desc) {
      const descNorm = String(desc).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const allInv = db.prepare('SELECT * FROM inventory').all();
      invRow = allInv.find((row) => {
        if (!isGlassQuery && /^VID-/i.test(row.sku)) return false;
        const rowNorm = String(row.description || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return rowNorm && (rowNorm === descNorm || (descNorm.length >= 6 && rowNorm.includes(descNorm)));
      }) || null;
    }
  } catch (_) {}

  if (invRow) {
    if (Number(invRow.stock_bodega) > 0) return 'Bodega San Antonio Atotonilco';
    if (Number(invRow.stock_tlaloc) > 0) return 'Bodega Tlaloc';
  }

  // Check active workshop replenishments (Taller MSF Tlaloc)
  try {
    let repRow = null;
    if (sku) {
      repRow = db.prepare(`
        SELECT id FROM workshop_replenishments
        WHERE status IN ('Pendiente', 'Pedido a MSF', 'En Producción')
          AND UPPER(COALESCE(sku, '')) = UPPER(?)
        ORDER BY created_at DESC LIMIT 1
      `).get(sku);
    }
    if (!repRow && desc) {
      repRow = db.prepare(`
        SELECT id FROM workshop_replenishments
        WHERE status IN ('Pendiente', 'Pedido a MSF', 'En Producción')
          AND LOWER(item_description) = LOWER(?)
        ORDER BY created_at DESC LIMIT 1
      `).get(desc);
    }
    if (repRow) return 'Taller MSF (Tlaloc)';
  } catch (_) {}

  // Check Matriz vs Sucursal stock on matched inventory/catalog row
  const mQty = Number(invRow?.stock_matriz || 0) + Number(catRow?.stock_matriz || 0);
  const sQty = Number(invRow?.stock_sucursal || 0) + Number(catRow?.stock_sucursal || 0);
  const prefersSucursal = String(defaultUnit || '').toLowerCase().includes('sucursal');
  if (prefersSucursal && sQty > 0) return 'Sucursal Centro';
  if (mQty > 0) return 'Sucursal Matriz';
  if (sQty > 0) return 'Sucursal Centro';

  // Explicit text hints inside item description
  const hint = desc.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (/\b(taller\s*msf|msf|muebles\s+san\s+francisco)\b/.test(hint)) return 'Taller MSF (Tlaloc)';
  if (/\btlaloc\b/.test(hint)) return 'Bodega Tlaloc';
  if (/\b(bodega|atotonilco|domingo\s+arenas)\b/.test(hint)) return 'Bodega San Antonio Atotonilco';

  return normalizePickupLabel('', defaultUnit);
}

function getExpiringLayaways(warnDays = 3) {
  const daysLimit = Number.isFinite(Number(warnDays)) ? Math.max(0, Math.floor(Number(warnDays))) : 3;
  const todayStr = getTlaxcalaDateStr();
  const todayMs = parseYmdToUtcMs(todayStr);
  const rows = db.prepare(`
    SELECT id, sku, title, layaway_note_no, layaway_client, layaway_phone, layaway_due_date, price, layaway_deposit
    FROM catalog_items
    WHERE folder_status = 'Apartado'
      AND TRIM(COALESCE(layaway_due_date, '')) != ''
    ORDER BY layaway_due_date ASC
  `).all();

  const result = [];
  for (const r of rows) {
    const dueMs = parseYmdToUtcMs(r.layaway_due_date);
    if (dueMs === null || todayMs === null) continue;
    const daysLeft = Math.round((dueMs - todayMs) / 86400000);
    if (daysLeft > daysLimit) continue;
    result.push({
      ...r,
      daysLeft,
      balance: Math.max(0, Number(r.price || 0) - Number(r.layaway_deposit || 0)),
      overdue: daysLeft < 0
    });
  }
  return result;
}

function buildFrontendState(requestUser) {
  const isOwner = requestUser?.permisos?.verModoDueno === true;
  const canSeeCash = requestUser?.permisos?.gestionarCaja === true;
  const canSeeDevOrOwner = requestUser?.permisos?.devTools === true || isOwner;
  const isDriver = String(requestUser?.role || '').toUpperCase() === 'CHOFER_LOGISTICA' && !isOwner;

  let transactions = [];
  if (!isDriver) {
    const txRows = db.prepare('SELECT * FROM transactions ORDER BY timestamp DESC').all();
    const itemRows = db.prepare('SELECT * FROM transaction_items ORDER BY id ASC').all();
    const itemsByTx = new Map();
    for (const it of itemRows) {
      if (!itemsByTx.has(it.transaction_id)) itemsByTx.set(it.transaction_id, []);
      itemsByTx.get(it.transaction_id).push({
        category: it.category,
        description: it.description,
        quantity: it.quantity,
        unit_price: it.unit_price
      });
    }

    const filteredTxRows = (!isOwner && !canSeeCash)
      ? txRows.filter((t) => {
          if (t.movement_type === 'Gasto') return false;
          if (/jarvis/i.test(String(t.client || ''))) return false;
          return true;
        })
      : txRows;

    transactions = filteredTxRows.map((t) => ({
      id: t.id,
      timestamp: t.timestamp,
      receipt_image_url: t.receipt_image_url,
      location_unit: t.location_unit,
      client: t.client,
      movement_type: t.movement_type,
      payment_method: t.payment_method,
      deposit_amount: t.deposit_amount || 0,
      note_number: t.note_number || '',
      layaway_date: t.layaway_date || '',
      layaway_due_date: t.layaway_due_date || '',
      decoracion_detalle: t.decoracion_detalle || '',
      catalog_item_id: t.catalog_item_id || '',
      catalog_image_url: t.catalog_image_url || '',
      created_by: t.created_by || '',
      items: itemsByTx.get(t.id) || [],
      financial_summary: {
        subtotal_muebles: t.subtotal_muebles,
        subtotal_artesanias: t.subtotal_artesanias,
        total_venta: t.total_venta
      },
      scheduling: {
        requires_delivery: !!t.requires_delivery,
        delivery_date: t.delivery_date || '',
        delivery_address: t.delivery_address || '',
        ubicacionOrigen: t.origin_location || 'Sucursal Matriz',
        requiereDespachoEspecial: !!t.special_dispatch
      }
    }));
  }

  const inventory = isDriver ? [] : db.prepare('SELECT * FROM inventory ORDER BY category, sku').all().map((row) => {
    const out = {
      ...row,
      stock_bodega: Number(row.stock_bodega) || 0,
      stock_tlaloc: Number(row.stock_tlaloc) || 0,
      location_note: row.location_note || '',
      weight_kg: Number(row.weight_kg) || 0,
      volume_m3: Number(row.volume_m3) || 0
    };
    if (!isOwner) {
      delete out.cost_price;
    }
    return out;
  });

  let catalogItems = [];
  if (!isDriver) {
    const paymentRows = db.prepare('SELECT * FROM layaway_payments ORDER BY id DESC').all();
    const paymentsByItem = new Map();
    for (const p of paymentRows) {
      if (!paymentsByItem.has(p.catalog_item_id)) paymentsByItem.set(p.catalog_item_id, []);
      paymentsByItem.get(p.catalog_item_id).push(p);
    }
    catalogItems = db.prepare('SELECT * FROM catalog_items ORDER BY updated_at DESC, id ASC').all().map((c) => ({
      ...c,
      stock_bodega: Number(c.stock_bodega) || 0,
      stock_tlaloc: Number(c.stock_tlaloc) || 0,
      pickup_location: c.pickup_location || '',
      payments: paymentsByItem.get(c.id) || []
    }));
  }

  const noteRows = db.prepare('SELECT * FROM order_notes ORDER BY id ASC').all();
  const notesByEvent = new Map();
  for (const n of noteRows) {
    if (!notesByEvent.has(n.event_id)) notesByEvent.set(n.event_id, []);
    notesByEvent.get(n.event_id).push(n);
  }

  const evRows = db.prepare('SELECT * FROM calendar_events ORDER BY date ASC, id ASC').all();
  const calendarEvents = evRows.map((ev) => {
    let checklist = [];
    try { checklist = JSON.parse(ev.checklist_json || '[]'); } catch (_) {}
    if (!checklist.length && ev.type === 'Entrega') {
      try { checklist = JSON.parse(defaultChecklistForTitle(ev.title, ev.decoracion_detalle)); } catch (_) {}
    }
    return {
      id: ev.id,
      unit: ev.unit,
      type: ev.type,
      date: ev.date,
      title: ev.title,
      client: ev.client,
      address: ev.address,
      amount: ev.amount,
      deposit_amount: ev.deposit_amount || 0,
      note_number: ev.note_number || '',
      decoracion_detalle: ev.decoracion_detalle || '',
      receipt_image_url: ev.receipt_image_url,
      catalog_image_url: ev.catalog_image_url || '',
      transaction_id: ev.transaction_id,
      dispatch_origin: ev.dispatch_origin || 'Sucursal Matriz',
      dispatch_origin_address: resolveOriginAddress(ev.pickup_location || ev.dispatch_origin),
      requiereDespachoEspecial: !!ev.special_dispatch,
      cargo: {
        volumenM3: Number(ev.cargo_volume_m3) || 0,
        largoM: Number(ev.cargo_length_m) || 0,
        altoM: Number(ev.cargo_height_m) || 0,
        pesoKg: Number(ev.cargo_weight_kg) || 0
      },
      assignedDriver: ev.assigned_driver || 'conductor1',
      deliveryStatus: ev.delivered ? 'Entregado' : (ev.delivery_status || 'Pendiente'),
      delivery_status: ev.delivered ? 'Entregado' : (ev.delivery_status || 'Pendiente'),
      clientPhone: ev.client_phone || '',
      clientConfirmedHome: !!ev.client_confirmed_home,
      checklist,
      balanceToCollect: Number(ev.balance_to_collect) || 0,
      balance_to_collect: Number(ev.balance_to_collect) || 0,
      balanceCollected: !!ev.balance_collected,
      balance_collected: !!ev.balance_collected,
      balancePaymentMethod: ev.balance_payment_method || '',
      deliveryPhotoUrl: ev.delivery_photo_url || '',
      incidentPhotoUrl: ev.incident_photo_url || '',
      incidentReason: ev.incident_reason || '',
      orderNotes: notesByEvent.get(ev.id) || [],
      delivered: !!ev.delivered,
      deliveredAt: ev.delivered_at || '',
      deliveredBy: ev.delivered_by || '',
      clientEmail: ev.client_email || '',
      satisfactionRating: ev.satisfaction_rating || 0,
      satisfactionComment: ev.satisfaction_comment || '',
      marbleClauseAccepted: !!ev.marble_clause_accepted,
      signatureDataUrl: ev.signature_data_url || '',
      driver_availability_status: ev.driver_availability_status || 'Pendiente',
      driver_proposed_date: ev.driver_proposed_date || '',
      driver_proposed_time: ev.driver_proposed_time || '',
      driver_proposed_note: ev.driver_proposed_note || '',
      driver_confirmed_at: ev.driver_confirmed_at || '',
      driver_confirmed_by: ev.driver_confirmed_by || '',
      cargo_weight_kg: Number(ev.cargo_weight_kg) || 0,
      pickup_location: ev.pickup_location || ev.dispatch_origin || 'Sucursal Matriz',
      route_zone: ev.route_zone || '',
      load_position: ev.load_position || '',
      load_priority: Number(ev.load_priority) || 0,
      externalSource: ev.external_source || '',
      externalUid: ev.external_uid || '',
      gcalEventId: ev.gcal_event_id || ''
    };
  });

  const cashM = canSeeCash ? db.prepare(`SELECT * FROM cash_register_days WHERE unit = 'Matriz' ORDER BY date DESC LIMIT 1`).get() : null;
  const cashS = canSeeCash ? db.prepare(`SELECT * FROM cash_register_days WHERE unit = 'Sucursal' ORDER BY date DESC LIMIT 1`).get() : null;
  const cashRegister = canSeeCash ? {
    Matriz: {
      fondo_inicial: cashM ? cashM.fondo_inicial : 5000,
      efectivo_contado: cashM && cashM.efectivo_contado !== null ? String(cashM.efectivo_contado) : ''
    },
    Sucursal: {
      fondo_inicial: cashS ? cashS.fondo_inicial : 3000,
      efectivo_contado: cashS && cashS.efectivo_contado !== null ? String(cashS.efectivo_contado) : ''
    }
  } : null;

  const webhooks = isDriver ? [] : db.prepare('SELECT * FROM webhook_logs ORDER BY id DESC LIMIT 40').all().map((w) => ({
    time: String(w.created_at || '').slice(11, 19) || '00:00:00',
    unit: w.unit,
    event: w.event_name,
    detail: w.detail
  }));

  const transfers = db.prepare('SELECT * FROM transfers ORDER BY updated_at DESC LIMIT 50').all();
  const fuelLogs = db.prepare('SELECT * FROM fuel_logs ORDER BY id DESC LIMIT 50').all();
  const expiringLayaways = isDriver ? [] : getExpiringLayaways();

  const canSeeActivity = requestUser?.permisos?.verBitacora === true;
  const activityLogs = canSeeActivity
    ? db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 200').all()
        .filter((row) => canUserSeeAction(requestUser, row.action))
        .slice(0, 150)
    : [];

  if (requestUser && requestUser.role === 'CAPTURA_AGENDA') {
    return {
      transactions: [],
      inventory: [],
      catalogItems: [],
      calendarEvents,
      transfers: [],
      fuelLogs: [],
      expiringLayaways: [],
      cashRegister: null,
      webhooks: [],
      activityLogs: [],
      cierreLog: [],
      branchLocations: BRANCH_LOCATIONS,
      integrationStatus: getPublicIntegrationStatus()
    };
  }

  return {
    transactions,
    inventory,
    catalogItems,
    calendarEvents,
    transfers,
    fuelLogs,
    expiringLayaways,
    cashRegister,
    webhooks,
    activityLogs,
    cierreLog: [],
    branchLocations: BRANCH_LOCATIONS,
    integrationStatus: canSeeDevOrOwner ? getIntegrationStatus() : getPublicIntegrationStatus()
  };
}

// =========================================================
// 6. ENDPOINTS PÚBLICOS: HEALTH, LOGIN & CONFIG STATUS
// =========================================================
app.get('/api/health', (_req, res) => {
  try {
    const row = db.prepare('SELECT 1 AS ok').get();
    return res.json({
      ok: true,
      uptime: Math.floor(process.uptime()),
      tz: 'America/Mexico_City',
      db: row?.ok === 1
    });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      uptime: Math.floor(process.uptime()),
      tz: 'America/Mexico_City',
      db: false,
      error: err.message
    });
  }
});

app.get('/api/config/status', (req, res) => {
  const caller = resolveOptionalAuthUser(req);
  const canSeeInfraMeta = !!(caller && (caller.permisos?.devTools === true || caller.permisos?.verModoDueno === true));
  res.json({
    ok: true,
    status: canSeeInfraMeta ? getIntegrationStatus() : getPublicIntegrationStatus(),
    branchLocations: BRANCH_LOCATIONS
  });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  const pass = String(password || '').trim();
  if (!uname || !pass) return res.status(400).json({ ok: false, error: 'Ingresa tu usuario y contraseña.' });

  const row = db.prepare('SELECT * FROM users WHERE LOWER(username) = ? AND active = 1').get(uname);
  if (!row || row.password_hash !== hashPassword(pass)) {
    return res.status(401).json({ ok: false, error: 'Usuario o contraseña incorrectos (o cuenta desactivada).' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)').run(token, row.username, new Date().toISOString());

  const userObj = serializeUser(row);
  recordActivityAndNotify(userObj, {
    unit: userObj.unit,
    action: 'auth.login',
    entityType: 'session',
    entityId: row.username,
    detail: `Inicio de sesión de ${userObj.display_name} (${userObj.role})`,
    sendEmail: false
  });

  res.json({ ok: true, token, usuario: userObj });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.authToken);
  recordActivityAndNotify(req.user, {
    unit: req.user.unit,
    action: 'auth.logout',
    entityType: 'session',
    entityId: req.user.username,
    detail: `Cierre de sesión de ${req.user.display_name}`,
    sendEmail: false
  });
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ok: true, usuario: req.user });
});

// =========================================================
// 7. GESTIÓN DE USUARIOS, ALTAS, BAJAS Y CONTRASEÑAS (ADMIN / DEV)
// =========================================================
app.get('/api/users', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
  const rows = db.prepare('SELECT username, display_name, role, unit, permissions_json, active, created_at FROM users ORDER BY rowid ASC').all();
  res.json({ ok: true, users: rows.map(serializeUser) });
});

app.post('/api/users', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
  const { username, password, displayName, role, unit } = req.body || {};
  const uname = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  const pass = String(password || '').trim();
  if (!uname || pass.length < 4 || !displayName) {
    return res.status(400).json({ ok: false, error: 'Ingresa usuario válido, nombre y contraseña (mín. 4 caracteres).' });
  }
  const exists = db.prepare('SELECT username FROM users WHERE LOWER(username) = ?').get(uname);
  if (exists) return res.status(409).json({ ok: false, error: `El usuario @${uname} ya existe.` });

  const effectiveRole = ['ADMIN', 'ADMINISTRADORA', 'VENDEDORA', 'CHOFER_LOGISTICA'].includes(role) ? role : 'VENDEDORA';
  let perms = VENDEDORA_PERMS;
  if (effectiveRole === 'ADMIN') perms = FULL_ADMIN_PERMS;
  else if (effectiveRole === 'ADMINISTRADORA') perms = ADMINISTRADORA_PERMS;
  else if (effectiveRole === 'CHOFER_LOGISTICA') perms = DRIVER_PERMS;

  const effectiveUnit = effectiveRole === 'CHOFER_LOGISTICA' ? 'Logística' : (unit || 'Global');
  db.prepare(`
    INSERT INTO users (username, password_hash, display_name, role, unit, permissions_json, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `).run(uname, hashPassword(pass), displayName.trim(), effectiveRole, effectiveUnit, JSON.stringify(perms), new Date().toISOString());

  recordActivityAndNotify(req.user, {
    unit: unit || 'Global',
    action: 'usuario.creado',
    entityType: 'user',
    entityId: uname,
    detail: `${req.user.display_name} creó el usuario "${displayName.trim()}" (@${uname} · ${effectiveRole} · ${unit || 'Matriz'}).`,
    sendEmail: true
  });

  res.json({ ok: true, username: uname, role: effectiveRole });
});

app.put('/api/users/:username/password', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
  const targetUsername = String(req.params.username || '').trim().toLowerCase();
  const { newPassword, displayName } = req.body || {};
  if (!newPassword || String(newPassword).trim().length < 4) {
    return res.status(400).json({ ok: false, error: 'La nueva contraseña debe tener al menos 4 caracteres.' });
  }
  const existing = db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').get(targetUsername);
  if (!existing) return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });

  db.prepare('UPDATE users SET password_hash = ?, display_name = ? WHERE username = ?')
    .run(hashPassword(String(newPassword).trim()), (displayName || existing.display_name).trim(), existing.username);

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'usuario.password.actualizada',
    entityType: 'user',
    entityId: existing.username,
    detail: `${req.user.display_name} actualizó la contraseña de "${existing.display_name}" (@${existing.username}).`,
    sendEmail: true
  });

  res.json({ ok: true, message: `Contraseña actualizada para ${existing.username}` });
});

app.put('/api/users/:username/active', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
  const targetUsername = String(req.params.username || '').trim().toLowerCase();
  if (targetUsername === req.user.username) {
    return res.status(400).json({ ok: false, error: 'No puedes desactivar tu propia cuenta activa.' });
  }
  const existing = db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').get(targetUsername);
  if (!existing) return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });

  const nextActive = req.body?.active ? 1 : 0;
  db.prepare('UPDATE users SET active = ? WHERE username = ?').run(nextActive, existing.username);
  if (!nextActive) db.prepare('DELETE FROM sessions WHERE username = ?').run(existing.username);

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: nextActive ? 'usuario.activado' : 'usuario.desactivado',
    entityType: 'user',
    entityId: existing.username,
    detail: `${req.user.display_name} ${nextActive ? 'activó' : 'desactivó'} la cuenta de "${existing.display_name}" (@${existing.username}).`,
    sendEmail: true
  });

  res.json({ ok: true, active: !!nextActive });
});

// =========================================================
// 8. PANEL EXCLUSIVO DESARROLLADOR: DIAGNÓSTICO EN VIVO + BACKUP
// =========================================================
app.post('/api/dev/diagnostics', requireAuth, requirePermission('devTools'), async (req, res) => {
  const checks = {
    sqlite: { ok: false, detail: '' },
    googleAuth: { ok: false, detail: '' },
    googleDrive: { ok: false, detail: '' },
    googleCalendar: { ok: false, detail: '' },
    visionOcr: { ok: false, detail: '' },
    smtpEmail: { ok: false, detail: '' }
  };

  try {
    const c = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    checks.sqlite = { ok: true, detail: `SQLite activo (${c} usuarios, archivo ${dbPath})` };
  } catch (e) {
    checks.sqlite = { ok: false, detail: e.message };
  }

  checks.googleAuth = serviceAccountMeta.loaded
    ? { ok: true, detail: `Cuenta de servicio: ${serviceAccountMeta.clientEmail}` }
    : { ok: false, detail: 'Falta archivo secrets/google-service-account.json' };

  if (googleAuthClient && process.env.GOOGLE_DRIVE_FOLDER_MATRIZ) {
    try {
      const drive = google.drive({ version: 'v3', auth: googleAuthClient });
      const r = await drive.files.get({ fileId: process.env.GOOGLE_DRIVE_FOLDER_MATRIZ, fields: 'id, name' });
      checks.googleDrive = { ok: true, detail: `Conectado a carpeta "${r.data.name}" + Sucursal lista` };
    } catch (e) {
      checks.googleDrive = { ok: false, detail: `Error Drive: ${e.message}` };
    }
  } else {
    checks.googleDrive = { ok: false, detail: 'Falta GOOGLE_DRIVE_FOLDER_MATRIZ en .env' };
  }

  const agendaCalId = await resolveAgendaAdgCalendarId();
  if (googleAuthClient && agendaCalId) {
    try {
      const calendar = google.calendar({ version: 'v3', auth: googleAuthClient });
      const r = await calendar.calendars.get({ calendarId: agendaCalId });
      checks.googleCalendar = { ok: true, detail: `Conectado a calendario "${r.data.summary}" (AGENDA ADG)` };
    } catch (e) {
      checks.googleCalendar = { ok: false, detail: `Comparte el calendario "AGENDA ADG" con ${serviceAccountMeta.clientEmail} (${e.message})` };
    }
  } else {
    checks.googleCalendar = { ok: false, detail: 'Falta GOOGLE_CALENDAR_ID_AGENDA_ADG en .env (o compartir "AGENDA ADG" con la cuenta de servicio)' };
  }

  if (process.env.VISION_API_KEY && !process.env.VISION_API_KEY.startsWith('TU_API_KEY')) {
    try {
      const diagRes = await callGeminiVisionWithFallback(process.env.VISION_API_KEY, [{ text: 'OK' }], { timeoutMs: 12000 });
      if (!diagRes || !diagRes.ok) throw new Error((diagRes && diagRes.error) || 'Gemini Vision error');
      checks.visionOcr = { ok: true, detail: `Gemini Flash Vision OCR conectado y verificado en vivo (${diagRes.model || '3.5/3.8 fallback'})` };
    } catch (e) {
      checks.visionOcr = { ok: false, detail: `Error conexión Vision: ${e.message}` };
    }
  } else {
    checks.visionOcr = { ok: false, detail: 'Sin VISION_API_KEY en .env (OCR en modo captura manual/asistida)' };
  }

  const scriptUrlDiag = String(process.env.GMAIL_SCRIPT_URL || '').trim();
  const brevoKeyDiag = String(process.env.BREVO_API_KEY || '').trim();
  if (scriptUrlDiag && /^https:\/\/script\.google\.com\/macros\/s\//i.test(scriptUrlDiag)) {
    checks.smtpEmail = {
      ok: true,
      detail: `Google Apps Script Webhook configurado por HTTPS (envía directo vía Gmail → copias a ${CAPTURA_COPY_EMAIL})`
    };
  } else if (brevoKeyDiag && !brevoKeyDiag.startsWith('TU_')) {
    try {
      const br = await fetch('https://api.brevo.com/v3/account', {
        headers: { 'api-key': brevoKeyDiag, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000)
      });
      if (br.ok) {
        checks.smtpEmail = { ok: true, detail: `Brevo API conectado por HTTPS (from: ${process.env.BREVO_FROM || REPORT_COPY_EMAIL})` };
      } else {
        const txt = await br.text().catch(() => '');
        checks.smtpEmail = { ok: false, detail: `Brevo HTTP ${br.status}: ${txt.slice(0, 120)}` };
      }
    } catch (e) {
      checks.smtpEmail = { ok: false, detail: `Brevo timeout/error: ${e.message}` };
    }
  } else if (process.env.SENDGRID_API_KEY && !process.env.SENDGRID_API_KEY.startsWith('TU_')) {
    try {
      const sg = await fetch('https://api.sendgrid.com/v3/user/profile', {
        headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY.trim()}` },
        signal: AbortSignal.timeout(6000)
      });
      if (sg.ok) {
        checks.smtpEmail = { ok: true, detail: `SendGrid API conectado (from: ${process.env.SENDGRID_FROM || REPORT_COPY_EMAIL})` };
      } else {
        const txt = await sg.text().catch(() => '');
        checks.smtpEmail = { ok: false, detail: `SendGrid HTTP ${sg.status}: ${txt.slice(0, 120)}` };
      }
    } catch (e) {
      checks.smtpEmail = { ok: false, detail: `SendGrid timeout/error: ${e.message}` };
    }
  } else if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    try {
      await mailTransporter.verify();
      checks.smtpEmail = { ok: true, detail: `SMTP conectado (${process.env.SMTP_USER} → copias a ${REPORT_COPY_EMAIL})` };
    } catch (e) {
      const isTimeout = /timeout|ETIMEDOUT|ECONNREFUSED/i.test(e.message || '');
      checks.smtpEmail = {
        ok: false,
        detail: isTimeout
          ? `SMTP bloqueado por timeout (${e.message}). Nota: Render Free bloquea puertos SMTP 465/587; configura GMAIL_SCRIPT_URL (gratis vía Gmail), BREVO_API_KEY o SENDGRID_API_KEY + SENDGRID_FROM (HTTPS).`
          : `Gmail rechazó login SMTP: usa una Contraseña de Aplicación de 16 letras (${e.message})`
      };
    }
  } else {
    checks.smtpEmail = { ok: false, detail: 'Falta GMAIL_SCRIPT_URL, BREVO_API_KEY, SENDGRID_API_KEY o SMTP_USER/SMTP_PASS en .env' };
  }

  res.json({ ok: true, checks });
});

app.get('/api/dev/backup', requireAuth, requirePermission('devTools'), (req, res) => {
  const fullPath = path.resolve(__dirname, dbPath);
  if (!fs.existsSync(fullPath)) return res.status(404).json({ ok: false, error: 'Base de datos no encontrada.' });
  const stamp = getTlaxcalaDateStr();
  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'dev.backup.descargado',
    entityType: 'system',
    entityId: stamp,
    detail: `${req.user.display_name} descargó respaldo completo de base de datos (${stamp}).`,
    sendEmail: false
  });
  res.download(fullPath, `adg_muebles_backup_${stamp}.db`);
});

// =========================================================
// 9. ESTADO COMPLETO, NOTIFICACIONES EN VIVO Y RESET DEMO
// =========================================================
app.get('/api/state', requireAuth, (req, res) => {
  res.json({ ok: true, state: buildFrontendState(req.user) });
});

app.get('/api/notifications/since', requireAuth, (req, res) => {
  const afterId = Number(req.query.afterId) || 0;
  const rows = db.prepare(`
    SELECT id, created_at, user_display_name, unit, action, detail
    FROM activity_logs
    WHERE id > ?
    ORDER BY id DESC
    LIMIT 100
  `).all(afterId);
  const filtered = rows.filter((r) => canUserSeeAction(req.user, r.action)).slice(0, 30);
  const notifications = filtered.map((r) => ({
    id: r.id,
    created_at: r.created_at,
    action: r.action,
    unit: r.unit,
    user_display_name: r.user_display_name,
    detail: r.detail,
    title: `${r.action} (${r.unit})`,
    body: `${r.user_display_name}: ${r.detail}`,
    url: resolveNotificationUrl(r.action)
  }));
  const latestId = rows.length ? rows[0].id : afterId;
  res.json({ ok: true, notifications, items: notifications, latestId });
});

app.get('/api/push/public-key', requireAuth, (req, res) => {
  res.json({
    ok: true,
    enabled: !!(VAPID_CONFIG && VAPID_CONFIG.publicKey),
    publicKey: VAPID_CONFIG ? VAPID_CONFIG.publicKey : ''
  });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ ok: false, error: 'Suscripción Web Push inválida.' });
  }
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO push_subscriptions (endpoint, username, subscription_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      username = excluded.username,
      subscription_json = excluded.subscription_json,
      updated_at = excluded.updated_at
  `).run(String(sub.endpoint), req.user.username, JSON.stringify(sub), nowIso, nowIso);
  res.json({ ok: true });
});

app.post('/api/push/test', requireAuth, async (req, res) => {
  const rows = db.prepare('SELECT endpoint, subscription_json FROM push_subscriptions WHERE username = ?').all(req.user.username);
  let sent = 0;
  for (const r of rows) {
    try {
      const sub = JSON.parse(r.subscription_json);
      if (await sendWebPushToSubscription(sub, {
        title: '🔔 A.D.G. Muebles & Artesanías ERP',
        body: `Prueba exitosa para ${req.user.display_name}. Notificaciones push activas.`,
        tag: 'adg-push-test',
        url: '/'
      })) {
        sent++;
      }
    } catch (_) {}
  }
  res.json({ ok: true, sent, total: rows.length });
});

app.post('/api/reset-demo', requireAuth, requirePermission('gestionarUsuarios'), (req, res) => {
  seedDemoData(true);
  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'sistema.reset_demo',
    entityType: 'system',
    entityId: 'RESET',
    detail: `${req.user.display_name} restauró los datos de demostración.`,
    sendEmail: true
  });
  res.json({ ok: true, state: buildFrontendState(req.user) });
});

// =========================================================
// 10. SUBIDA DE FOTOS Y MOTOR OCR
// =========================================================
const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'image/avif'
]);
const ALLOWED_IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|heic|heif|bmp|avif)$/i;
const FORBIDDEN_UPLOAD_EXT_RE = /\.(html?|svg|js|mjs|cjs|exe|sh|bat|cmd|php|xml|xhtml|dll|scr)$/i;

function safeImageFileFilter(_req, file, cb) {
  const mime = String(file?.mimetype || '').toLowerCase().trim();
  const origName = String(file?.originalname || '').trim();
  const ext = path.extname(origName).toLowerCase();

  if (FORBIDDEN_UPLOAD_EXT_RE.test(origName) || mime === 'image/svg+xml' || mime.includes('html') || mime.includes('javascript')) {
    const err = new Error('Tipo de archivo no permitido por seguridad. Solo se aceptan imágenes JPG, PNG, WEBP o GIF.');
    err.status = 400;
    err.code = 'INVALID_FILE_TYPE';
    return cb(err);
  }
  const mimeOk = ALLOWED_IMAGE_MIMES.has(mime);
  const extOk = !ext || ALLOWED_IMAGE_EXT_RE.test(origName);
  if (!mimeOk || !extOk) {
    const err = new Error('Archivo inválido: sube únicamente una imagen válida (JPG, PNG, WEBP, GIF, HEIC).');
    err.status = 400;
    err.code = 'INVALID_FILE_TYPE';
    return cb(err);
  }
  return cb(null, true);
}

const UPLOAD_LIMITS = { fileSize: 10 * 1024 * 1024 };

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safe}`);
  }
});
const upload = multer({ storage, fileFilter: safeImageFileFilter, limits: UPLOAD_LIMITS });

const catalogStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, catalogUploadsDir),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `cat_${Date.now()}_${safe}`);
  }
});
const uploadCatalog = multer({ storage: catalogStorage, fileFilter: safeImageFileFilter, limits: UPLOAD_LIMITS });

const CAPTURA_COPY_EMAIL = (process.env.CAPTURA_COPY_EMAIL || 'mueblesadgoficial@gmail.com')
  .trim()
  .replace(/^mueblesadgoficial@google\.com$/i, 'mueblesadgoficial@gmail.com');
const CAPTURA_PROTOCOL_MESSAGE = 'SE ACTUALIZA LA AGENDA DIGITAL DE ADG. RECUERDA QUE AL CAPTURAR LA IMAGEN TIENES QUE SEGUIR EL PROTOCOLO.';

app.get('/api/install/android.apk', (_req, res) => {
  const apkPath = path.join(__dirname, 'public', 'downloads', 'ADG-Muebles-ERP.apk');
  if (!fs.existsSync(apkPath)) {
    return res.status(404).json({ ok: false, error: 'APK no disponible todavía en el servidor.' });
  }
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.download(apkPath, 'ADG-Muebles-ERP.apk');
});

app.get('/api/install/ios.mobileconfig', (req, res) => {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'muebles-artesanias-erp.onrender.com').split(',')[0].trim();
  const appUrl = `${forwardedProto}://${host}/`;
  let iconBase64 = '';
  try {
    const iconApple = path.join(__dirname, 'public', 'apple-touch-icon.png');
    const iconPng = path.join(__dirname, 'public', 'logo.png');
    const iconFile = fs.existsSync(iconApple) ? iconApple : (fs.existsSync(iconPng) ? iconPng : null);
    if (iconFile) iconBase64 = fs.readFileSync(iconFile).toString('base64');
  } catch (_) {}

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>ADG Muebles ERP</string>
      <key>PayloadDescription</key>
      <string>Acceso directo pantalla completa para A.D.G. Muebles y Artesanias ERP</string>
      <key>PayloadDisplayName</key>
      <string>ADG Muebles ERP</string>
      <key>PayloadIdentifier</key>
      <string>com.adgmuebles.erp.webclip</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>6A4F89C2-3B1D-4D12-9F0E-112233445566</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${escapeHtml(appUrl)}</string>
      ${iconBase64 ? `<key>Icon</key><data>${iconBase64}</data>` : ''}
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Instala A.D.G. Muebles ERP en la pantalla de inicio de tu iPhone o iPad.</string>
  <key>PayloadDisplayName</key>
  <string>ADG Muebles ERP (iOS)</string>
  <key>PayloadIdentifier</key>
  <string>com.adgmuebles.erp.ios.profile</string>
  <key>PayloadOrganization</key>
  <string>A.D.G. Muebles y Artesanias</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>9E7C41B0-8A2F-4C91-B321-665544332211</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>`;

  res.setHeader('Content-Type', 'application/x-apple-aspen-config; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ADG-Muebles-ERP-iOS.mobileconfig"');
  res.send(xml);
});

app.post('/api/ocr/procesar', requireAuth, requireAnyPermission('subirNotas', 'moduloCaptura'), upload.single('nota'), async (req, res) => {
  try {
    const unit = req.body.location_unit || (req.user.unit === 'Sucursal' ? 'Sucursal' : 'Matriz');
    const autoSchedule = req.body.auto_schedule === 'true' || req.body.auto_schedule === '1' || req.body.auto_schedule === true;
    const fileName = req.file ? req.file.originalname : `IMG_${Date.now()}.jpg`;
    let receiptUrl = `gdrive://${unit.toLowerCase()}/notas/${fileName}`;
    let localUrl = null;
    let driveUploaded = false;
    let extracted = null;
    let ocrModel = null;
    let ocrError = null;

    if (req.file) {
      const [driveRes, ocrRes] = await Promise.all([
        uploadToGoogleDrive(req.file.path, fileName, req.file.mimetype, unit, false),
        runGeminiVisionOCR(req.file.path, req.file.mimetype, { withMeta: true })
      ]);
      receiptUrl = driveRes.url;
      localUrl = driveRes.localUrl || `/uploads/${req.file.filename}`;
      driveUploaded = driveRes.uploaded;
      extracted = ocrRes ? ocrRes.parsed : null;
      ocrModel = ocrRes ? ocrRes.model : null;
      ocrError = ocrRes ? ocrRes.error : null;
    }

    const rawText = (extracted && extracted.raw_text)
      || req.body.textoSimulado
      || `[NOTA SUBIDA: ${fileName}]\nUnidad: ${unit}\nVerifica cliente, anticipo, fecha de apartado/vencimiento, entrega y decoración antes de confirmar.`;
    const datosLogistica = extraerDatosLogisticosOCR(rawText);

    let autoScheduled = false;
    let calendarEvent = null;
    let gcalSync = null;
    let movementLogId = null;

    if (autoSchedule && (extracted || req.file)) {
      const ext = extracted || {};
      const resolvedUnit = ext.location_unit === 'Sucursal' || ext.location_unit === 'Matriz' ? ext.location_unit : unit;
      const isApartado = /apartado|a\/c/i.test(String(ext.movement_type || rawText));
      const eventType = isApartado
        ? 'Apartado'
        : (['Entrada', 'Salida'].includes(ext.movement_type) ? ext.movement_type : 'Entrega');
      const rawDate = String(ext.delivery_date || ext.layaway_due_date || ext.layaway_date || '').trim();
      const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : getTlaxcalaDateStr();
      const noteNumber = String(ext.note_number || '').trim();
      const client = String(ext.client || '').trim() || `Cliente ${noteNumber || 'Nota OCR'}`;
      const clientPhone = String(ext.client_phone || '').trim();
      const titleRaw = Array.isArray(ext.items) && ext.items.length
        ? ext.items.map((it) => `${Number(it.quantity) || 1}x ${it.description || 'Mueble'}`).join(' + ')
        : `Nota capturada por OCR (${fileName})`;
      const address = String(ext.delivery_address || '').trim() || (resolvedUnit === 'Sucursal' ? resolveOriginAddress('Sucursal') : 'Por confirmar');
      const amount = Math.max(0, Number(ext.total_venta) || 0);
      const depositAmount = Math.max(0, Number(ext.deposit_amount) || 0);
      const balanceDue = Math.max(0, amount - depositAmount);
      const decoracionDetalle = String(ext.decoracion_detalle || '').trim();
      const dispatchOrigin = datosLogistica.ubicacionOrigen || (resolvedUnit === 'Sucursal' ? 'Sucursal Apizaco' : 'Sucursal Matriz');
      const specialDispatch = datosLogistica.requiereDespachoEspecial || /bodega|atotonilco/i.test(dispatchOrigin) ? 1 : 0;

      const evId = nextEntityId('CAP');
      const evTitle = `${eventType}${noteNumber ? ' (' + noteNumber + ')' : ''}: ${titleRaw}`;
      const evObj = {
        id: evId,
        unit: resolvedUnit,
        type: eventType,
        date,
        title: evTitle,
        client,
        address,
        amount,
        deposit_amount: depositAmount,
        note_number: noteNumber,
        decoracion_detalle: decoracionDetalle,
        receipt_image_url: receiptUrl || localUrl || UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
        dispatch_origin: dispatchOrigin
      };

      db.prepare(`
        INSERT INTO calendar_events (
          id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
          decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin, special_dispatch,
          client_phone, checklist_json, balance_to_collect
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
      `).run(
        evObj.id, evObj.unit, evObj.type, evObj.date, evObj.title, evObj.client, evObj.address,
        evObj.amount, evObj.deposit_amount, evObj.note_number, evObj.decoracion_detalle,
        evObj.receipt_image_url, evObj.dispatch_origin, specialDispatch, clientPhone,
        defaultChecklistForTitle(titleRaw, decoracionDetalle), balanceDue
      );

      gcalSync = await syncEventToGoogleCalendar(evObj);
      autoScheduled = true;
      calendarEvent = evObj;

      // Also log into Audit Movement Log with photo for full traceability
      try {
        movementLogId = `MOV-OCR-${Date.now().toString().slice(-6)}`;
        const nowMx = new Date();
        const dd = String(nowMx.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit' })).padStart(2, '0');
        const mm = String(nowMx.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', month: '2-digit' })).padStart(2, '0');
        const yyyy = nowMx.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', year: 'numeric' });
        const hhmm = nowMx.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false });
        const mxStamp = `${dd}-${mm}-${yyyy} ${hhmm} MX`;
        const statusLabel = isApartado ? 'APARTADO' : 'LIQUIDADO';
        const toFolder = isApartado ? 'SUCURSAL ACC.APARTADO' : 'Liquidaciones Sucursal';
        db.prepare(`
          INSERT INTO audit_movement_log (
            id, nota, sku, item_description, price_mxn, status, reason,
            sender_name, sender_email, email_subject, email_received_at,
            from_folder, to_folder, photo_url, note_photo_url, drive_file_id,
            drive_url, ocr_extracted_text, ocr_model, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 'ocr_camera', ?)
        `).run(
          movementLogId,
          noteNumber || 'S/N',
          '',
          titleRaw,
          amount,
          statusLabel,
          `Captura OCR en tienda (${resolvedUnit}) · Cliente: ${client} · Agendado ${date}`,
          req.user.display_name || req.user.username,
          req.user.email || `${req.user.username}@adg-erp`,
          `OCR Tienda · ${evTitle}`,
          mxStamp,
          'SUCURSAL ACCESORIO',
          toFolder,
          localUrl || receiptUrl,
          localUrl || receiptUrl,
          driveUploaded ? receiptUrl : '',
          rawText.slice(0, 1500),
          ocrModel || '',
          new Date().toISOString()
        );
      } catch (logErr) {
        console.warn('[OCR -> audit_movement_log] skipped:', logErr.message);
      }
    }

    recordActivityAndNotify(req.user, {
      unit,
      action: autoScheduled ? 'ocr.nota.auto_agendada' : 'ocr.nota.procesada',
      entityType: 'ocr',
      entityId: calendarEvent ? calendarEvent.id : fileName,
      detail: `Nota "${fileName}" procesada (${driveUploaded ? 'Google Drive' : 'local'}${ocrModel ? ` · OCR ${ocrModel}` : ''}${autoScheduled ? ` · Auto-agendada ${calendarEvent.date}` : ''}). Enlace: ${receiptUrl}`,
      sendEmail: false
    });

    res.json({
      ok: true,
      receipt_image_url: receiptUrl,
      local_image_url: localUrl,
      drive_uploaded: driveUploaded,
      vision_used: !!extracted,
      ocr_model: ocrModel,
      ocr_error: ocrError,
      extracted,
      logistics: datosLogistica,
      raw_text: rawText,
      auto_scheduled: autoScheduled,
      calendar_event: calendarEvent,
      gcalSync,
      movement_log_id: movementLogId,
      calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
      calendarEmbedUrl: UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
      state: autoScheduled ? buildFrontendState(req.user) : undefined
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Guardar versión limpia (enderezada, recortada y con zoom solo en la nota)
app.post('/api/ocr/save-cleaned', requireAuth, requireAnyPermission('subirNotas', 'moduloCaptura'), (req, res) => {
  try {
    const dataUrl = String(req.body?.cleaned_base64 || '').trim();
    const calendarEventId = String(req.body?.calendar_event_id || '').trim();
    const movementLogId = String(req.body?.movement_log_id || '').trim();
    if (!dataUrl || !dataUrl.includes('base64,')) {
      return res.status(400).json({ ok: false, error: 'Imagen limpia inválida.' });
    }
    const base64 = dataUrl.split('base64,')[1];
    const buf = Buffer.from(base64, 'base64');
    if (!buf.length || buf.length > 10 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: 'Tamaño de imagen limpia fuera de rango.' });
    }
    const fileName = `nota_limpia_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
    const outPath = path.join(UPLOADS_DIR, fileName);
    fs.writeFileSync(outPath, buf);
    const localUrl = `/uploads/${fileName}`;

    if (calendarEventId) {
      try {
        db.prepare('UPDATE calendar_events SET receipt_image_url = ? WHERE id = ?').run(localUrl, calendarEventId);
      } catch (_) {}
    }
    if (movementLogId) {
      try {
        db.prepare('UPDATE audit_movement_log SET photo_url = ?, note_photo_url = ? WHERE id = ?').run(localUrl, localUrl, movementLogId);
      } catch (_) {}
    }
    res.json({ ok: true, local_image_url: localUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/captura/agendar', requireAuth, requireAnyPermission('moduloCaptura', 'subirNotas'), async (req, res) => {
  try {
    const body = req.body || {};
    const unit = body.unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    const validTypes = ['Entrega', 'Apartado', 'Entrada', 'Salida'];
    const eventType = validTypes.includes(body.event_type) ? body.event_type : 'Entrega';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '').trim())
      ? String(body.date).trim()
      : getTlaxcalaDateStr();
    const client = String(body.client || '').trim();
    const titleRaw = String(body.title || '').trim();
    if (!client) return res.status(400).json({ ok: false, error: 'Ingresa el nombre del cliente para agendar.' });
    if (!titleRaw) return res.status(400).json({ ok: false, error: 'Ingresa el concepto o mueble a agendar.' });

    const noteNumber = String(body.note_number || '').trim();
    const clientPhone = String(body.client_phone || '').trim();
    const address = String(body.address || '').trim() || resolveOriginAddress(unit);
    const amount = Math.max(0, Number(body.amount) || 0);
    const depositAmount = Math.max(0, Number(body.deposit_amount) || 0);
    const balanceDue = Math.max(0, amount - depositAmount);
    const decoracionDetalle = String(body.decoracion_detalle || body.notes || '').trim();
    const rawText = String(body.raw_text || '').trim();
    const receiptImageUrl = String(body.receipt_image_url || '').trim() || UNIFIED_GOOGLE_CALENDAR_EMBED_URL;

    const logistica = extraerDatosLogisticosOCR(`${titleRaw}\n${decoracionDetalle}\n${rawText}\n${address}`);
    const dispatchOrigin = String(body.dispatch_origin || '').trim() || logistica.ubicacionOrigen || (unit === 'Sucursal' ? 'Sucursal Apizaco' : 'Sucursal Matriz');
    const specialDispatch = logistica.requiereDespachoEspecial || /bodega|atotonilco/i.test(dispatchOrigin) ? 1 : 0;

    const evId = nextEntityId('CAP');
    const evTitle = `${eventType}${noteNumber ? ' (' + noteNumber + ')' : ''}: ${titleRaw}`;
    const evObj = {
      id: evId,
      unit,
      type: eventType,
      date,
      title: evTitle,
      client,
      address,
      amount,
      deposit_amount: depositAmount,
      note_number: noteNumber,
      decoracion_detalle: decoracionDetalle,
      receipt_image_url: receiptImageUrl,
      dispatch_origin: dispatchOrigin
    };

    db.prepare(`
      INSERT INTO calendar_events (
        id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
        decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin, special_dispatch,
        client_phone, checklist_json, balance_to_collect
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      evObj.id,
      evObj.unit,
      evObj.type,
      evObj.date,
      evObj.title,
      evObj.client,
      evObj.address,
      evObj.amount,
      evObj.deposit_amount,
      evObj.note_number,
      evObj.decoracion_detalle,
      evObj.receipt_image_url,
      '',
      evObj.dispatch_origin,
      specialDispatch,
      clientPhone,
      defaultChecklistForTitle(titleRaw, decoracionDetalle),
      balanceDue
    );

    const gcalSync = await syncEventToGoogleCalendar(evObj);

    const emailSubject = `[AGENDA DIGITAL ADG] ${eventType} · ${date} · ${client}${noteNumber ? ' (' + noteNumber + ')' : ''}`;
    const emailText = [
      CAPTURA_PROTOCOL_MESSAGE,
      '',
      `ID Agenda: ${evObj.id}`,
      `Capturado por: ${req.user.display_name} (${req.user.username})`,
      `Unidad: ${unit}`,
      `Tipo: ${eventType}`,
      `Fecha agendada: ${date}`,
      noteNumber ? `Folio / Nota: ${noteNumber}` : '',
      `Cliente: ${client}`,
      clientPhone ? `Teléfono: ${clientPhone}` : '',
      `Concepto / Muebles: ${titleRaw}`,
      `Origen de despacho: ${dispatchOrigin}`,
      `Dirección / Destino: ${address}`,
      `Total: $${amount.toLocaleString('es-MX')} MXN`,
      `Anticipo: $${depositAmount.toLocaleString('es-MX')} MXN | Saldo: $${balanceDue.toLocaleString('es-MX')} MXN`,
      decoracionDetalle ? `Detalles / Observaciones: ${decoracionDetalle}` : '',
      `Imagen / Respaldo nota: ${receiptImageUrl}`,
      `Google Calendar (${UNIFIED_GOOGLE_CALENDAR_ID}): ${gcalSync.synced ? (gcalSync.htmlLink || 'Sincronizado') : (gcalSync.error || gcalSync.reason || 'Pendiente autorización Service Account')}`,
      `Ver Agenda en vivo: ${UNIFIED_GOOGLE_CALENDAR_EMBED_URL}`
    ].filter(Boolean).join('\n');

    const emailHtml = `
      <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1c1917;border:1px solid #e7e5e4;border-radius:14px;overflow:hidden;">
        <div style="background:#0f172a;color:#f8fafc;padding:18px 20px;">
          <p style="margin:0;font-size:12px;letter-spacing:1px;color:#38bdf8;font-weight:bold;">A.D.G. MUEBLES &amp; ARTESANÍAS · MÓDULO CAPTURA</p>
          <h2 style="margin:6px 0 0;font-size:18px;">${escapeHtml(evObj.title)}</h2>
        </div>
        <div style="background:#fef3c7;border-bottom:1px solid #fcd34d;padding:12px 20px;color:#92400e;font-weight:bold;font-size:13px;">
          ⚠️ ${escapeHtml(CAPTURA_PROTOCOL_MESSAGE)}
        </div>
        <div style="padding:18px 20px;font-size:13px;line-height:1.6;">
          <p style="margin:0 0 8px;"><strong>Fecha agendada:</strong> ${escapeHtml(date)} &nbsp;|&nbsp; <strong>Unidad:</strong> ${escapeHtml(unit)} &nbsp;|&nbsp; <strong>Tipo:</strong> ${escapeHtml(eventType)}</p>
          <p style="margin:0 0 8px;"><strong>Cliente:</strong> ${escapeHtml(client)}${clientPhone ? ` &nbsp;|&nbsp; <strong>Tel:</strong> ${escapeHtml(clientPhone)}` : ''}</p>
          ${noteNumber ? `<p style="margin:0 0 8px;"><strong>Folio / Nota:</strong> ${escapeHtml(noteNumber)}</p>` : ''}
          <p style="margin:0 0 8px;"><strong>Concepto / Muebles:</strong> ${escapeHtml(titleRaw)}</p>
          <p style="margin:0 0 8px;"><strong>Origen de despacho:</strong> ${escapeHtml(dispatchOrigin)}</p>
          <p style="margin:0 0 8px;"><strong>Dirección / Destino:</strong> ${escapeHtml(address)}</p>
          <p style="margin:0 0 8px;"><strong>Total:</strong> $${amount.toLocaleString('es-MX')} MXN &nbsp;|&nbsp; <strong>Anticipo:</strong> $${depositAmount.toLocaleString('es-MX')} MXN &nbsp;|&nbsp; <strong>Saldo:</strong> $${balanceDue.toLocaleString('es-MX')} MXN</p>
          ${decoracionDetalle ? `<p style="margin:0 0 8px;"><strong>Detalles / Observaciones:</strong> ${escapeHtml(decoracionDetalle)}</p>` : ''}
          <p style="margin:12px 0 6px;"><strong>Imagen / Respaldo:</strong> <a href="${escapeHtml(receiptImageUrl)}">${escapeHtml(receiptImageUrl)}</a></p>
          <p style="margin:0 0 6px;"><strong>Google Calendar:</strong> ${gcalSync.synced ? `<a href="${escapeHtml(gcalSync.htmlLink || UNIFIED_GOOGLE_CALENDAR_EMBED_URL)}">Ver evento sincronizado ↗</a>` : `Pendiente de escritura API (${escapeHtml(gcalSync.error || gcalSync.reason || 'configurar cuenta de servicio')}) · <a href="${escapeHtml(UNIFIED_GOOGLE_CALENDAR_EMBED_URL)}">Abrir agenda ↗</a>`}</p>
          <p style="margin:12px 0 0;font-size:11px;color:#78716c;">Capturado por: ${escapeHtml(req.user.display_name)} (${escapeHtml(req.user.username)}) · Folio interno: ${escapeHtml(evObj.id)}</p>
        </div>
      </div>
    `;

    const emailStatus = await sendNotificationEmail({
      to: CAPTURA_COPY_EMAIL,
      subject: emailSubject,
      text: emailText,
      html: emailHtml
    });

    db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
      getTlaxcalaTimestampStr(),
      unit,
      'captura.agenda.creada',
      `${evObj.id} (${eventType} ${date}) · GCal: ${gcalSync.synced ? 'OK' : (gcalSync.reason || gcalSync.error || 'pendiente')} · Correo ${CAPTURA_COPY_EMAIL}: ${emailStatus}`
    );

    recordActivityAndNotify(req.user, {
      unit,
      action: 'captura.agenda.agendado',
      entityType: 'calendar',
      entityId: evObj.id,
      detail: `CAPTURA agendó ${evObj.title} (${client}) para ${date}. GCal: ${gcalSync.synced ? 'OK' : 'pendiente'} · Correo: ${emailStatus}`,
      sendEmail: false
    });

    res.json({
      ok: true,
      id: evObj.id,
      event: evObj,
      gcalSync,
      emailStatus,
      emailTo: CAPTURA_COPY_EMAIL,
      protocolMessage: CAPTURA_PROTOCOL_MESSAGE,
      calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
      calendarEmbedUrl: UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
      state: buildFrontendState(req.user)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================
// 10B. LISTA DE PRECIOS ADG 2026 + ESTUDIO FOTOGRÁFICO ADG + COTIZADOR IA
// =========================================================
let ADG_PRICE_LIST = [];
function loadAdgPriceList() {
  try {
    const p = path.join(__dirname, 'data', 'price_list_adg.json');
    if (fs.existsSync(p)) {
      ADG_PRICE_LIST = JSON.parse(fs.readFileSync(p, 'utf8'));
      console.log(`[Lista Precios ADG] Cargados ${ADG_PRICE_LIST.length} artículos oficiales de LISTA DE PRECIOS ADG 2026.`);
    }
  } catch (err) {
    console.warn('[Lista Precios ADG] No se pudo cargar JSON:', err.message);
  }
}
loadAdgPriceList();

function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSkuCode(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMatchText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bcomedor([a-z]{3,})/g, 'comedor $1')
    .replace(/\bonix(\d)/g, 'onix $1')
    .replace(/[^a-z0-9\s.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MATCH_STOP_WORDS = new Set([
  'de', 'del', 'la', 'el', 'las', 'los', 'en', 'con', 'para', 'por',
  'un', 'una', 'unos', 'unas', 'al', 'y', 'o', 'a', 'tono', 'color',
  'estilo', 'tipo', 'pz', 'pza', 'pieza', 'piezas', 'mueble', 'muebles',
  'nota', 'juego', 'precio', 'tienda', 'oficial', 'adg', 'cubierta', 'marco',
  'silla', 'sillas', 'comedor', 'buffet', 'bufetera', 'comoda', 'cajonera',
  'credenza', 'trinchador', 'buro', 'buros', 'cabecera', 'cabeceras',
  'base', 'bases', 'closet', 'ropero', 'mesa', 'mesas', 'librero', 'libreros',
  'tocador', 'tocadores', 'consola', 'consolas', 'banca', 'bancas', 'banco',
  'bancos', 'vitrina', 'vitrinas', 'cantina', 'cantinas', 'bar', 'barra',
  'escritorio', 'escritorios', 'pijamera', 'despencero', 'alacena', 'lateral', 'centro'
]);

const SPANISH_CATEGORY_SPECS = [
  {
    key: 'COMEDOR',
    re: /\bcomedor(?:es)?\b/,
    match: (p) => String(p.linea || '').toUpperCase() === 'COMEDORES' || p.source === 'PRECIOS DE COMEDORES 2026'
  },
  {
    key: 'BUFFET_COMODA',
    re: /\b(buffets?|bufeteras?|buferas?|credenzas?|trinchador(?:es)?|comodas?|cajoneras?)\b/,
    match: (p, qNorm) => {
      const tipo = String(p.tipo || '').toUpperCase();
      const linea = String(p.linea || '').toUpperCase();
      if (tipo === 'COM' && linea !== 'COMEDORES') return true;
      if (/\bcomodas?\b/.test(qNorm) && tipo === 'TOC' && /comoda/i.test(String(p.observaciones || ''))) return true;
      return false;
    }
  },
  {
    key: 'SILLA',
    re: /\bsillas?\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'SIL'
  },
  {
    key: 'BURO',
    re: /\bburos?\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'BUR'
  },
  {
    key: 'CABECERA',
    re: /\b(cabeceras?|respaldos?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'CAB'
  },
  {
    key: 'BASE',
    re: /\b(bases?|box)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'BAS'
  },
  {
    key: 'CLOSET',
    re: /\b(closets?|roperos?|guardarropas?)\b/,
    match: (p) => {
      const tipo = String(p.tipo || '').toUpperCase();
      if (tipo === 'CLO') return true;
      return tipo === 'COM' && /ropero/i.test(String(p.nombre || ''));
    }
  },
  {
    key: 'MESA_CENTRO',
    re: /\bmesa\s+(?:de\s+)?centro\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'CEN'
  },
  {
    key: 'MESA_LATERAL',
    re: /\bmesa\s+lateral\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'LAT'
  },
  {
    key: 'LIBRERO',
    re: /\b(libreros?|chimeneas?|chim\b|esquiner[oa]s?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'LIB'
  },
  {
    key: 'TOCADOR',
    re: /\b(tocador(?:es)?|espejos?|lunas?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'TOC'
  },
  {
    key: 'CONSOLA',
    re: /\b(consolas?|recibidor(?:es)?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'CON'
  },
  {
    key: 'BANCA',
    re: /\b(bancas?|bancos?|pijameras?|baul(?:es)?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'BAN'
  },
  {
    key: 'VITRINA',
    re: /\b(vitrinas?|despenceros?|alacenas?)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'VIT'
  },
  {
    key: 'CANTINA',
    re: /\b(cantinas?|barras?|\bbar\b)\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'BAR'
  },
  {
    key: 'ESCRITORIO',
    re: /\bescritorios?\b/,
    match: (p) => String(p.tipo || '').toUpperCase() === 'ESC'
  },
  {
    key: 'MESA',
    re: /\bmesas?\b/,
    match: (p) => ['CEN', 'LAT'].includes(String(p.tipo || '').toUpperCase()) || String(p.linea || '').toUpperCase() === 'COMEDORES'
  }
];

function extractFinishSignals(textNorm) {
  return {
    blanco: /\bblanco\b|\bblc\b/.test(textNorm),
    chocolate: /\bchocolate\b|\bcho\b/.test(textNorm),
    melamina: /\bmelamina\b|\bmel\b/.test(textNorm),
    onix: /\bonix\b/.test(textNorm),
    tapiz: /\btapiz/.test(textNorm),
    rustico: /\brustic[oa]\b|\brus\b/.test(textNorm)
  };
}

function scoreVariantDisambiguation(row, contextTextNorm, unitPrice, tolerance = 0) {
  const lineaUp = String(row.linea || '').toUpperCase();
  const hay = normalizeMatchText(`${row.nombre || ''} ${row.linea || ''} ${row.medidas || ''} ${row.observaciones || ''}`);
  const obsNorm = normalizeMatchText(row.observaciones || '');
  const medNorm = normalizeMatchText(row.medidas || '');
  const finish = extractFinishSignals(contextTextNorm);

  let score = 150;

  // 1. Finish / linea alignment (strongest disambiguator for BUR-02MAZ-70, BUR-12COR, etc.)
  if (finish.blanco) score += lineaUp === 'BLANCO' ? 70 : -35;
  if (finish.chocolate) score += (lineaUp === 'CHO' || hay.includes('chocolate')) ? 50 : -20;
  if (finish.melamina) score += (lineaUp === 'MEL' || hay.includes('melamina')) ? 50 : -20;
  if (finish.onix) score += (lineaUp === 'ONI' || hay.includes('onix')) ? 50 : -20;

  // 2. Observaciones / variant cues (LEÑO, PATAS, ESPEJO vs COMPLETO, SANTO TOMAS vs ONIX)
  if (/\bsin\s+leno\b/.test(contextTextNorm)) {
    score += obsNorm.includes('sin leno') ? 65 : -30;
  } else if (/\bcon\s+leno\b/.test(contextTextNorm) || /\bcold\b|\bhot\b/.test(contextTextNorm)) {
    if (obsNorm.includes('con leno')) score += 45;
    if (obsNorm.includes('sin leno')) score -= 35;
    if (/\bcold\b/.test(contextTextNorm)) score += obsNorm.includes('cold') ? 55 : -25;
    if (/\bhot\b/.test(contextTextNorm)) score += obsNorm.includes('hot') ? 55 : -25;
  }

  if (/\bsin\s+patas\b/.test(contextTextNorm)) {
    score += !obsNorm.includes('patas') ? 55 : -30;
  } else if (/\b(patas|plata|dorad[oa]s?)\b/.test(contextTextNorm)) {
    score += obsNorm.includes('patas') ? 60 : -25;
  }

  if (/\bespejo\b/.test(contextTextNorm) && !/\bcompleto\b/.test(contextTextNorm)) {
    score += obsNorm.includes('espejo') ? 60 : -25;
  } else if (/\bcompleto\b/.test(contextTextNorm)) {
    score += obsNorm.includes('completo') || obsNorm.includes('clompleto') ? 55 : -25;
  }

  if (/\bsanto\s*tomas\b/.test(contextTextNorm)) {
    score += obsNorm.includes('santo tomas') ? 55 : -20;
  }

  // 3. Dimension matching (CEN-02GAR 90 vs 100, LIB-22ESQ 129 vs 169.5, TOC-01HOL 114.8 vs 120, TOC-01MHO 90 vs 110)
  const medNumbers = [...new Set((medNorm.match(/\d+(?:\.\d+)?/g) || []))];
  const ctxNumbers = new Set(contextTextNorm.match(/\d+(?:\.\d+)?/g) || []);
  for (const num of medNumbers) {
    if (ctxNumbers.has(num)) score += 30;
  }

  // 4. General distinctive token overlap
  const ctxTokens = contextTextNorm.split(' ').filter((w) => (w.length >= 2 || /^\d+$/.test(w)) && !['de', 'la', 'el', 'en', 'con'].includes(w));
  for (const tk of ctxTokens) {
    if (hay.includes(tk)) score += 10;
  }

  // 5. Price proximity tie-breaker (lower weight than explicit finish/obs so wrong price on BLANCO still selects BLANCO)
  const rowPrice = Number(row.precio) || 0;
  if (Number.isFinite(unitPrice) && unitPrice > 0 && rowPrice > 0) {
    const diff = Math.abs(rowPrice - unitPrice);
    if (diff <= Math.max(0, tolerance)) score += 35;
    else if (diff <= 50) score += 20;
    else score += Math.max(0, Math.round(14 - (diff / Math.max(1, rowPrice)) * 20));
  }

  return score;
}

function getMatrizPriceTolerance() {
  try {
    const row = db.prepare("SELECT thresholds_json FROM agent_configs WHERE agent_id = 'agente_matriz'").get();
    if (!row || !row.thresholds_json) return 0;
    const parsed = JSON.parse(row.thresholds_json);
    if (parsed && parsed.priceToleranceMxn !== undefined && parsed.priceToleranceMxn !== null && parsed.priceToleranceMxn !== '') {
      const n = Number(parsed.priceToleranceMxn);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  } catch (_) {}
  return 0;
}

function matchOfficialPriceItem(item, priceList = ADG_PRICE_LIST) {
  const list = Array.isArray(priceList) ? priceList : ADG_PRICE_LIST;
  if (!list.length || item === null || item === undefined) {
    return { matched: false, item: null, officialPrice: 0, matchType: 'none', candidates: [] };
  }

  const isStr = typeof item === 'string';
  const rawSku = isStr ? '' : String(item.sku || item.clave || '').trim();
  const rawDesc = isStr
    ? String(item).trim()
    : String(item.description || item.name || item.nombre || '').trim();
  const extraParts = isStr
    ? ''
    : [item.finish, item.medidas, item.linea, item.observaciones].filter(Boolean).join(' ');
  const fullContext = `${rawDesc} ${extraParts}`.trim();
  const unitPrice = isStr ? 0 : (Number(item.unit_price ?? item.price) || 0);
  const tolerance = getMatrizPriceTolerance();

  // Build quick lookup by normalized SKU
  const bySkuMap = new Map();
  for (const p of list) {
    const k = normalizeSkuCode(p.clave);
    if (!k) continue;
    if (!bySkuMap.has(k)) bySkuMap.set(k, []);
    bySkuMap.get(k).push(p);
  }

  // Step 1: Exact SKU lookup (from explicit sku/clave OR embedded SKU in string/description)
  let candidateSkuKey = rawSku ? normalizeSkuCode(rawSku) : '';
  if (!candidateSkuKey || !bySkuMap.has(candidateSkuKey)) {
    const directStrKey = isStr ? normalizeSkuCode(rawDesc) : '';
    if (directStrKey && bySkuMap.has(directStrKey)) {
      candidateSkuKey = directStrKey;
    } else if (fullContext) {
      const codeMatches = fullContext.match(/\b([a-z]{2,4}-[a-z0-9]+(?:-[a-z0-9.]+)*(?:\s+esp)?)\b/gi) || [];
      for (const cand of codeMatches) {
        const k = normalizeSkuCode(cand);
        if (bySkuMap.has(k)) {
          candidateSkuKey = k;
          break;
        }
      }
    }
  }

  if (candidateSkuKey && bySkuMap.has(candidateSkuKey)) {
    const skuHits = bySkuMap.get(candidateSkuKey);
    if (skuHits.length === 1) {
      const hit = skuHits[0];
      return {
        matched: true,
        item: hit,
        officialPrice: Number(hit.precio) || 0,
        matchType: 'exact_sku',
        candidates: [hit]
      };
    }
    const ctxNorm = normalizeMatchText(fullContext);
    const ranked = skuHits
      .map((p, idx) => ({ item: p, score: scoreVariantDisambiguation(p, ctxNorm, unitPrice, tolerance), idx }))
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    const best = ranked[0].item;
    return {
      matched: true,
      item: best,
      officialPrice: Number(best.precio) || 0,
      matchType: 'sku_variant',
      candidates: ranked.map((r) => r.item)
    };
  }

  // Step 2: Category-aware name matching (NFD accents, 1-digit chair counts, tipo/linea mapping)
  const qNorm = normalizeMatchText(fullContext);
  if (!qNorm) {
    return { matched: false, item: null, officialPrice: 0, matchType: 'none', candidates: [] };
  }

  const detectedCat = SPANISH_CATEGORY_SPECS.find((spec) => spec.re.test(qNorm)) || null;
  const chairsMatch = qNorm.match(/\b(4|6|8|10)\s*sillas?\b/) || qNorm.match(/\bcon\s+(4|6|8|10)\b/);
  const chairsWanted = chairsMatch ? chairsMatch[1] : null;
  const finish = extractFinishSignals(qNorm);
  const wantCuboHueco = /\bhueco\b/.test(qNorm);
  const wantCuboNormal = /\bnormal\b/.test(qNorm);
  const wantConLuz = /\bcon\s+luz\b|\bcubo\s+en\s+onix\b/.test(qNorm);
  const sizeMatch = qNorm.match(/\b(kz|king\s*size|qz|queen\s*size|mat|matrimonial|ind|individual)\b/);
  const sizeCode = sizeMatch
    ? (/king|kz/.test(sizeMatch[1]) ? 'kz' : (/queen|qz/.test(sizeMatch[1]) ? 'qz' : (/mat/.test(sizeMatch[1]) ? 'mat' : 'ind')))
    : null;

  const allTokens = qNorm.split(' ').filter((w) => w.length >= 2 || /^\d+$/.test(w));
  const distinctiveTokens = allTokens.filter((w) => !MATCH_STOP_WORDS.has(w) && !(chairsWanted && w === chairsWanted));

  const pool = detectedCat ? list.filter((p) => detectedCat.match(p, qNorm)) : list;
  const effectivePool = pool.length ? pool : list;

  const scored = [];
  for (let idx = 0; idx < effectivePool.length; idx++) {
    const p = effectivePool[idx];
    const claveNorm = normalizeMatchText(p.clave);
    const nameNorm = normalizeMatchText(p.nombre);
    const obsNorm = normalizeMatchText(p.observaciones || '');
    const medNorm = normalizeMatchText(p.medidas || '');
    const lineaNorm = normalizeMatchText(p.linea || '');
    const lineaUp = String(p.linea || '').toUpperCase();
    const hay = `${claveNorm} ${nameNorm} ${lineaNorm} ${medNorm} ${obsNorm}`.trim();
    const nameWords = new Set(nameNorm.split(' ').filter(Boolean));
    const hayWords = new Set(hay.split(' ').filter(Boolean));

    let score = 0;
    let modelMatches = 0;

    if (claveNorm && (qNorm === claveNorm || qNorm.includes(claveNorm))) {
      score += 120;
      modelMatches++;
    }
    if (nameNorm && qNorm === nameNorm) {
      score += 100;
      modelMatches++;
    }
    if (nameNorm && nameNorm.length >= 4 && qNorm.includes(nameNorm)) {
      score += 55;
      modelMatches++;
    }
    if (qNorm.length >= 6 && nameNorm.includes(qNorm)) {
      score += 45;
      modelMatches++;
    }

    for (const tk of distinctiveTokens) {
      if (claveNorm === tk) {
        score += 45;
        modelMatches++;
      } else if (nameWords.has(tk)) {
        score += 40;
        modelMatches++;
      } else if (hayWords.has(tk)) {
        score += 24;
        modelMatches++;
      } else if (tk.length >= 4 && nameNorm.includes(tk)) {
        score += 22;
        modelMatches++;
      } else if (tk.length >= 4 && hay.includes(tk)) {
        score += 12;
        modelMatches++;
      }
    }

    // Require genuine distinctive token match (never match random item purely on category noun!)
    if (distinctiveTokens.length > 0 && modelMatches === 0) continue;
    if (distinctiveTokens.length === 0 && score < 40) continue;

    if (modelMatches >= 2) score += modelMatches * 10;

    // Comedor chair count exactness (huge weight so 8 sillas NEVER matches 6 sillas!)
    if (chairsWanted) {
      const hasRightChairs = new RegExp(`\\bcon\\s+${chairsWanted}\\s+sillas?\\b|\\b${chairsWanted}\\s+sillas?\\b`).test(nameNorm);
      const otherChairM = nameNorm.match(/\b(4|6|8|10)\s+sillas?\b/);
      if (hasRightChairs) score += 85;
      else if (otherChairM && otherChairM[1] !== chairsWanted) score -= 70;
    }

    // Finish / linea signals
    if (finish.blanco) score += lineaUp === 'BLANCO' ? 50 : -20;
    if (finish.melamina) score += (lineaUp === 'MEL' || nameNorm.includes('melamina')) ? 40 : -15;
    if (finish.chocolate) score += (lineaUp === 'CHO' || nameNorm.includes('chocolate')) ? 40 : -15;
    if (finish.onix) score += (lineaUp === 'ONI' || nameNorm.includes('onix') || obsNorm.includes('onix')) ? 35 : -10;

    // Comedor cubo variants
    if (wantCuboHueco) score += (hay.includes('cubo hueco') || String(p.clave || '').startsWith('COM-H-')) ? 40 : -20;
    if (wantCuboNormal) score += (hay.includes('cubo normal') || String(p.clave || '').startsWith('COM-N-')) ? 40 : -20;
    if (wantConLuz) score += hay.includes('con luz') ? 40 : -15;

    // Size code for bases/cabeceras (KZ/QZ/MAT/IND)
    if (sizeCode) {
      score += (nameWords.has(sizeCode) || claveNorm.includes(sizeCode)) ? 40 : -15;
    }

    // Duplicate-variant obs cues when searching by name (e.g. "Base Apolo KZ con patas", "Chimenea Keyla sin leño")
    if (/\bsin\s+leno\b/.test(qNorm)) score += obsNorm.includes('sin leno') ? 45 : -25;
    if (/\bcon\s+leno\b/.test(qNorm)) score += obsNorm.includes('con leno') ? 40 : -25;
    if (/\bpatas\b|\bplata\b|\bdorad/.test(qNorm)) score += obsNorm.includes('patas') ? 45 : -20;
    if (/\bespejo\b/.test(qNorm) && !/\bcompleto\b/.test(qNorm)) score += obsNorm.includes('espejo') ? 45 : -15;

    // Modest price tie-breaker only among already-strong matches
    if (Number.isFinite(unitPrice) && unitPrice > 0 && Number(p.precio) > 0) {
      const diff = Math.abs(Number(p.precio) - unitPrice);
      if (diff <= Math.max(0, tolerance)) score += 25;
      else if (diff <= 50) score += 12;
    }

    if (score >= 30) {
      scored.push({ item: p, score, idx });
    }
  }

  if (!scored.length) {
    return { matched: false, item: null, officialPrice: 0, matchType: 'none', candidates: [] };
  }

  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const best = scored[0].item;
  const candidates = scored.slice(0, 5).map((s) => ({ ...s.item, matchScore: s.score }));
  return {
    matched: true,
    item: best,
    officialPrice: Number(best.precio) || 0,
    matchType: 'name_category',
    candidates
  };
}

function findBestPriceListMatches(query, limit = 5) {
  const qNorm = normalizeMatchText(query);
  if (!qNorm) return [];

  const matched = matchOfficialPriceItem(String(query || ''), ADG_PRICE_LIST);
  if (matched.matched && matched.candidates.length >= Math.min(limit, 1)) {
    // If exact/variant SKU or strong category match, supplement up to limit if needed
    const out = matched.candidates.map((c) => ({ ...c, matchScore: c.matchScore || 180 }));
    if (out.length >= limit) return out.slice(0, limit);
    const seen = new Set(out.map((c) => `${c.clave}|${c.linea}|${c.precio}|${c.medidas}`));
    const tokens = qNorm.split(' ').filter((w) => w.length >= 2 || /^\d+$/.test(w));
    const extra = [];
    for (const item of ADG_PRICE_LIST) {
      const sig = `${item.clave}|${item.linea}|${item.precio}|${item.medidas}`;
      if (seen.has(sig)) continue;
      const hay = normalizeMatchText(`${item.clave} ${item.nombre} ${item.linea} ${item.medidas} ${item.observaciones || ''}`);
      let s = 0;
      for (const tk of tokens) {
        if (hay.includes(tk)) s += 15;
      }
      if (s >= 25) extra.push({ ...item, matchScore: s });
    }
    extra.sort((a, b) => b.matchScore - a.matchScore);
    return [...out, ...extra].slice(0, limit);
  }

  const tokens = qNorm.split(' ').filter((w) => w.length >= 2 || /^\d+$/.test(w));
  const scored = [];
  for (const item of ADG_PRICE_LIST) {
    const claveNorm = normalizeMatchText(item.clave);
    const nameNorm = normalizeMatchText(item.nombre);
    const hay = normalizeMatchText(`${item.clave} ${item.nombre} ${item.linea} ${item.medidas} ${item.observaciones || ''}`);
    let score = 0;
    for (const tk of tokens) {
      if (claveNorm.includes(tk)) score += 26;
      else if (nameNorm.includes(tk)) score += 20;
      else if (tk.length >= 3 && hay.includes(tk)) score += 12;
    }
    if (score >= 25) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({ ...s.item, matchScore: s.score }));
}

function verifyItemsAgainstPriceList(items) {
  const results = [];
  const questions = [];
  let allExact = true;
  const tolerance = getMatrizPriceTolerance();

  for (const it of (items || [])) {
    const desc = String(it?.description || '').trim();
    const rawSku = String(it?.sku || it?.clave || '').trim();
    const unitPrice = Number(it?.unit_price) || 0;

    const matchRes = matchOfficialPriceItem(it, ADG_PRICE_LIST);
    const top = matchRes.matched ? matchRes.item : null;

    if (!top) {
      allExact = false;
      results.push({
        sku: rawSku,
        description: desc,
        category: it?.category || '',
        note_price: unitPrice,
        status: 'not_found',
        matchType: 'none',
        tolerance,
        official_item: null,
        candidates: matchRes.candidates || []
      });
      questions.push(`❓ "${desc}" ($${unitPrice.toLocaleString('es-MX')}) no aparece exacto en la Lista de Precios ADG 2026. ¿Confirmas que el nombre y precio son correctos?`);
    } else {
      const diff = Math.abs(Number(matchRes.officialPrice) - unitPrice);
      if (diff <= tolerance) {
        results.push({
          sku: top.clave || rawSku,
          description: desc,
          category: it?.category || '',
          note_price: unitPrice,
          status: 'exact',
          matchType: matchRes.matchType,
          tolerance,
          official_item: top,
          candidates: matchRes.candidates
        });
      } else {
        allExact = false;
        results.push({
          sku: top.clave || rawSku,
          description: desc,
          category: it?.category || '',
          note_price: unitPrice,
          status: 'mismatch',
          matchType: matchRes.matchType,
          tolerance,
          official_item: top,
          difference: Number((unitPrice - Number(matchRes.officialPrice)).toFixed(2)),
          candidates: matchRes.candidates
        });
        questions.push(`⚠️ "${desc}": la nota indica $${unitPrice.toLocaleString('es-MX')}, pero en LISTA DE PRECIOS ADG 2026 (${top.clave || top.nombre}) el Precio de Tienda oficial es $${Number(matchRes.officialPrice).toLocaleString('es-MX')}. ¿Confirmas el precio o corriges al oficial?`);
      }
    }
  }

  return { allExact, tolerance, totalCatalogLoaded: ADG_PRICE_LIST.length, results, questions };
}

const PRICE_CATEGORY_MIN_BOUNDS = {
  CLO: 5000,
  BAR: 4000,
  COM: 3000,
  VIT: 3000,
  BAS: 2000,
  CAB: 2000,
  BUR: 1200,
  CEN: 1200,
  CON: 1200,
  ESC: 1200,
  LIB: 1200,
  SIL: 1200,
  TOC: 1200,
  BAN: 1000,
  LAT: 1000,
  ACC: 500
};

function detectPriceAnomalies(priceList = ADG_PRICE_LIST) {
  const list = Array.isArray(priceList) ? priceList : [];
  const anomalies = [];
  const reviewFlags = [];

  for (const item of list) {
    const precio = Number(item?.precio);
    const linea = String(item?.linea || '').toUpperCase();
    const tipo = String(item?.tipo || '').toUpperCase();
    const isComedor = linea === 'COMEDORES' || item?.source === 'PRECIOS DE COMEDORES 2026';

    let reason = '';
    if (!Number.isFinite(precio) || precio <= 0) {
      reason = 'Precio inválido o menor/igual a $0';
    } else if (!Number.isInteger(precio)) {
      reason = `Precio con decimales atípicos ($${precio})`;
    } else if (precio < 500) {
      reason = `Precio por debajo del mínimo global ($${precio} < $500)`;
    } else if (precio > 50000) {
      reason = `Precio por encima del máximo global ($${precio.toLocaleString('es-MX')} > $50,000)`;
    } else if (isComedor && (precio < 12000 || precio > 45000)) {
      reason = `Precio de Comedor fuera de rango ($${precio.toLocaleString('es-MX')}, esperado $12,000–$45,000)`;
    } else if (!isComedor && PRICE_CATEGORY_MIN_BOUNDS[tipo] && precio < PRICE_CATEGORY_MIN_BOUNDS[tipo]) {
      reason = `Precio bajo para categoría ${tipo} ($${precio.toLocaleString('es-MX')} < $${PRICE_CATEGORY_MIN_BOUNDS[tipo].toLocaleString('es-MX')})`;
    }

    if (reason) {
      let suggestedPrice = null;
      if (Number.isFinite(precio) && precio > 50000 && precio % 100 === 0) {
        suggestedPrice = Math.round(precio / 100);
      } else if (Number.isFinite(precio) && precio > 10 && precio < 100 && !Number.isInteger(precio)) {
        suggestedPrice = Math.round(precio * 1000);
      } else if (Number.isFinite(precio) && tipo === 'CLO' && precio >= 500 && precio < 1500) {
        suggestedPrice = precio * 10;
      }
      anomalies.push({
        clave: item.clave || '',
        nombre: item.nombre || '',
        linea: item.linea || '',
        tipo: item.tipo || '',
        precio,
        reason,
        suggestedPrice
      });
    }

    // Known source-sheet review flags (preserved verbatim for César's review)
    if (item.clave === 'COM-N-115' && precio === 19180) {
      reviewFlags.push({
        clave: 'COM-N-115',
        nombre: item.nombre,
        precio,
        expectedPrice: 20500,
        reason: 'Hoja oficial registra $19,180 (-$660 debajo de 4 Sillas Jade $19,840; esperado ~$20,500). Revisar con César.'
      });
    }
    if (item.clave === 'COM-N-171' && precio === 21851) {
      reviewFlags.push({
        clave: 'COM-N-171',
        nombre: item.nombre,
        precio,
        expectedPrice: 21850,
        reason: 'Hoja oficial registra $21,851 (posible error de $1 frente a hermano COM-N-180 en $21,850). Revisar con César.'
      });
    }
  }

  if (list.length > 0 && !list.some((p) => p.clave === 'CLO-05LAB-200')) {
    reviewFlags.push({
      clave: 'CLO-05LAB-200',
      nombre: 'LAURA 1/TUB (80*200*60)',
      precio: null,
      expectedPrice: 9000,
      reason: 'SKU presente en hoja oficial de Drive sin precio capturado (hermano CLO-05LAC-200 cuesta $9,000). Revisar con César.'
    });
  }

  return { anomalies, reviewFlags };
}

function isExplicitArtesaniaOrSpecialItem(rawItem, verificationRow) {
  const cat = String(rawItem?.category || verificationRow?.category || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (cat.includes('artesan')) return true;
  const desc = String(rawItem?.description || verificationRow?.description || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return /\b(artesania|artesanias|especial|sobre\s*medida|personalizad[oa]|hechura\s*especial)\b/.test(desc);
}

function evaluateMatrizPriceLock(user, items) {
  const isLockedRole = (user?.role === 'VENDEDORA' || user?.role === 'TRABAJADORA_MATRIZ') && user?.permisos?.autorizarDescuentos !== true;
  if (!isLockedRole) {
    return { locked: false, approvedAuthIds: [], approvedItemIndices: [], verification: null, blockedItems: [] };
  }

  const verification = verifyItemsAgainstPriceList(items);
  const tolerance = verification.tolerance ?? getMatrizPriceTolerance();
  const issues = [];
  verification.results.forEach((r, idx) => {
    const rawItem = Array.isArray(items) ? items[idx] : null;
    if (r.status === 'mismatch' && r.official_item) {
      issues.push({ row: r, idx, reason: 'price_mismatch' });
    } else if (r.status === 'not_found' && !isExplicitArtesaniaOrSpecialItem(rawItem, r)) {
      issues.push({ row: r, idx, reason: 'not_found_furniture' });
    }
  });

  if (!issues.length) {
    return { locked: false, approvedAuthIds: [], approvedItemIndices: [], verification, blockedItems: [] };
  }

  const approvedRows = db.prepare(`SELECT * FROM discount_authorizations WHERE status = 'Aprobado' ORDER BY created_at DESC`).all();
  const usedRowIds = new Set();
  const approvedAuthIds = [];
  const approvedItemIndices = [];
  const blockedItems = [];

  for (const { row: m, idx, reason } of issues) {
    const skuNorm = normalizeSkuCode(m.official_item?.clave || m.sku || '');
    const descNorm = normalizeText(m.description || '');
    const offNameNorm = normalizeText(m.official_item?.nombre || '');

    const matchAuth = approvedRows.find((authRow) => {
      if (usedRowIds.has(authRow.id)) return false;
      const authPrice = Number(authRow.authorized_price);
      if (!Number.isFinite(authPrice) || authPrice <= 0) return false;
      if (Math.abs(authPrice - Number(m.note_price)) > Math.max(0.01, tolerance)) return false;
      const rowSku = normalizeSkuCode(authRow.sku || '');
      const rowDesc = normalizeText(authRow.item_description || '');
      if (rowSku && skuNorm && rowSku === skuNorm) return true;
      if (rowDesc && (rowDesc === descNorm || (offNameNorm && rowDesc === offNameNorm))) return true;
      return false;
    });

    if (matchAuth) {
      usedRowIds.add(matchAuth.id);
      approvedAuthIds.push(matchAuth.id);
      approvedItemIndices.push(idx);
    } else {
      blockedItems.push({ ...m, itemIndex: idx, lockReason: reason });
    }
  }

  return {
    locked: blockedItems.length > 0,
    approvedAuthIds,
    approvedItemIndices,
    verification,
    blockedItems
  };
}

function consumeApprovedDiscountAuthorizations(authIds, transactionId) {
  if (!Array.isArray(authIds) || !authIds.length) return;
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE discount_authorizations
    SET status = 'Usado', used_transaction_id = ?, resolved_at = ?
    WHERE id = ? AND status = 'Aprobado'
  `);
  for (const id of authIds) {
    stmt.run(transactionId || '', nowIso, id);
  }
}

function autoQueueWorkshopReplenishments({ transactionId, noteNumber, saleUnit, items, client, createdBy, createdByRole }) {
  const unit = saleUnit === 'Sucursal' ? 'Sucursal' : (saleUnit === 'Matriz' ? 'Matriz' : null);
  if (!unit || !Array.isArray(items) || !items.length) return [];

  const nowIso = getTlaxcalaTimestampStr();
  const insertedIds = [];
  const ins = db.prepare(`
    INSERT INTO workshop_replenishments (
      id, transaction_id, note_number, sale_unit, sku, item_description, quantity, client,
      workshop_name, source_location, status, priority, needs_replenishment_email,
      email_sent, email_status, created_by, created_by_role, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pendiente', 'Normal', 1, 0, 'pendiente', ?, ?, ?, ?)
  `);

  for (const it of items) {
    const cat = String(it?.category || '').trim().toLowerCase();
    const desc = String(it?.description || '').trim();
    if (!desc) continue;
    if (cat === 'gasto' || cat.includes('artesan')) continue;
    if (!cat && /artesan|jarr|vel|maripos|elefant|cuadro|accesor|decor/i.test(desc) &&
        !/comedor|sala|mesa|buffet|buro|closet|ropero|cabecera|base|librero|tocador|consola|escritorio|banca|silla|vitrina|cantina|comoda/i.test(desc)) {
      continue;
    }

    let sku = String(it.sku || it.clave || '').trim();
    if (!sku) {
      const m = matchOfficialPriceItem(it, ADG_PRICE_LIST);
      if (m.matched && m.item?.clave) sku = m.item.clave;
    }

    const repId = nextEntityId('REP');
    ins.run(
      repId,
      transactionId || '',
      String(noteNumber || '').trim(),
      unit,
      sku,
      desc,
      Math.max(1, Number(it.quantity) || 1),
      String(client || '').trim(),
      'Taller MSF — Muebles San Francisco (Tlaloc, Tlaxcala)',
      'Taller MSF Muebles San Francisco, Tlaloc',
      String(createdBy || '').trim(),
      String(createdByRole || '').trim(),
      nowIso,
      nowIso
    );
    insertedIds.push(repId);
  }
  return insertedIds;
}

const KNOWN_DRIVE_FOLDERS = {
  'ADG BODEGA': [
    { id: '1xCyQEFfZQ1MZwumMXPb1HTGjFq6V0_La', name: 'ADG BODEGA TLALOC (Principal)' },
    { id: '1Kr27rOzjFuMv5SZOmIZgoekkJB6ggiss', name: 'ADG BODEGA ATOTONILCO' },
    { id: '1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W', name: 'ACC. DISPONIBLE BODEGA A.D.G' },
    { id: '1sKf-Oq6TsTrnR0Jf4WlR5u0GdZtQynsS', name: 'ACC.2026BODEGA OCTUBRE' },
    { id: '16j4BLURPHpCaBbJnIu6rTq4pdCZ6RZRs', name: 'JIRAFAS BODEGA 2026' },
    { id: '1dFZDppRKu0OUpUv5SEOxlx7OaboiHU53', name: 'GATOS BODEGA 2026' },
    { id: '1cJ_ddWmKSoIfjxhOTChR9OxmxHPRfthk', name: 'PERROS BODEGA 2026' },
    { id: '1CcwQXoXZ-P2HKXMxcL1g9O8iiCqXlVPO', name: 'FRUTAS BODEGA 2026' },
    { id: '1r3Ki4tEvpUd1kzwUTXqdmS3O7o51tAbr', name: 'CONEJOS BODEGA 2026' },
    { id: '1dgLkay6y1bFecOTqMh5ZnKhoGWB2SuxX', name: 'ELEFANTES BODEGA 2026' },
    { id: '1it0LrmCZ6_TilfF9zKCf-iJSh4VJ27Z6', name: 'OSOS BODEGA 2026' }
  ],
  'ADG MATRIZ': [
    { id: '1MMU666zlzct46NwGY81uf9CAMg-vQqO_', name: 'ADG MATRIZ MAIN (Principal)' },
    { id: '1RStJd64ylxyLgOyk8ChIvutQvEnev7Va', name: 'ACCESORIO MATRIZ' },
    { id: '16xD4JiKdQaeNUZbNKtKVbVlqUYrHq5Gq', name: 'ACC.MATRIZ DISPONIBLE' },
    { id: '13-UGsGHme7n4wFQVyYQSQjN79tC427LV', name: 'ACC DE TIENDA DE MAT' },
    { id: '1sN-8G6_wUdQuormfv-avsP2OKjmJDfS7', name: 'JARRONES FLOREROS Y MACETAS MATRIZ' },
    { id: '1E7iSG2o4c427csvow_vXKTm_6SjOxWrY', name: 'CUADROS MATRIZ' },
    { id: '1QXmv8lI28NIGIRzrs7N2xC74MHrmV8qW', name: 'CUADROS Y ESPEJOS DISPONIBLES' },
    { id: '1JEL8T0Xj7wUlJq0fMDNEreLBM7KTta64', name: 'LAMPARAS MATRIZ' },
    { id: '1ZtcopXs19BI4suvKRn_c0U-VOz6Ed3Mp', name: 'ESPEJOS MATRIZ' },
    { id: '1lc7FT9pmFzcPloIJAqgk1lmdEXI_C_JY', name: 'VELAS MATRIZ' },
    { id: '1HkeRU2ncfpTbMvJN4NMDzpSKsJ5P9VnI', name: 'CANDELABROS MATRIZ' },
    { id: '1FJxxLFxQ-gJmNcWS44d0cNZk--UpP8NJ', name: 'ELEFANTES MATRIZ' },
    { id: '1boIIq84_s7GlZ2HAiyV0lIP4WeKGQGW0', name: 'ANIMALES MATRIZ' },
    { id: '12S02Lrji_p6iZtbYi4rvak98o0LrywIl', name: 'MARIPOSAS MATRIZ' },
    { id: '1EZQmyng0q3BmvkFpnJK9UKTXVsNeHRUN', name: 'FRUTAS MATRIZ' },
    { id: '1GDdqCkq-sEhmFocODzky79cRQL6PfIH0', name: 'PORTA RETRATOS MATRIZ' },
    { id: '1sn5DJ7NtGnqDGRuYHoH44yxwNkgH-LAk', name: 'COJIN MATRIZ' },
    { id: '1EJjoErta5FjSmvpoFPkDa6-JVtegUdgl', name: 'BOTONES MATRIZ' },
    { id: '1sJ7gisv70o7AE9-c5U-wKa9Q6D2T4P1l', name: 'CARACOLES MATRIZ' },
    { id: '1yacuEitg4wb2OD4GwOooobeDHxp-dZ4O', name: 'AFRICANAS MATRIZ' },
    { id: '1eh5lEyND-Pbq-ANN6fXyfd7aRVAJZ__b', name: 'VARIEDAD MATRIZ' },
    { id: '1Ya9CLX1QDZiyzSDG8cXe-di0K06DuKBR', name: 'FOTOS RUSTICOS' },
    { id: '16PdrOJ4A6O85aIeJSYk9RIHl1bm4dnGz', name: 'notas matriz' }
  ],
  'ADG SUCURSAL': [
    { id: '1j1fNhtaON1QL75zGz2mswNpwCjrzvqht', name: 'ADG SUCURSAL MAIN (Principal)' },
    { id: '1dBDVwKusb5VmViQ--yjcLvB6btXpCkab', name: 'ACCESORIO SUCURSAL' },
    { id: '12IS15hmhU6ZobxElVWdxUFJuG9mgQFqF', name: 'SUCURSAL ACCESORIO' },
    { id: '1oD1shEytPVnOIOZjEN4XmiWh1_YeDM2q', name: 'JARRONES FLOREROS Y MACETAS SUCURSAL' },
    { id: '1WdBXcJgRIF0mXLUk8lV-PW-dHqVQUWZr', name: 'CUADROS SUCURSAL' },
    { id: '1I0JfgQZU5U6NQAJTHGjyw3bvWQCmMMyD', name: 'VELAS SUCURSAL' },
    { id: '1yLq4aKDwkJGDvsYy7BML4IQsnyEXUlqH', name: 'CANDELABROS SUCURSAL' },
    { id: '1fOgTSI0iwosa0pbjcMEUy-cJZJLyTZIf', name: 'ELEFANTES SUCURSAL' },
    { id: '1HuozL5MeI0jQDWxsfEJnpxkWsCCLAt0j', name: 'ANIMALES SUCURSAL' },
    { id: '1E7hhBVFWHeEueE4yIQDWjhjFS2wHtmqt', name: 'MARIPOSAS SUCURSAL' },
    { id: '1tCk4OVOS_B5diMmmxFgfSHU_I1ybEuse', name: 'FRUTAS SUCURSAL' },
    { id: '1I_L1j-Z_S2yOINx49kFfOtuMSzSQSXmS', name: 'PORTARETRATO SUCURSAL' },
    { id: '1QGOtKv8O8O11s9DZLxUxuUx_XxDb2kT7', name: 'CARACOLES SUCURSAL' },
    { id: '17JW1odxcLO6KPW3xcuvu-wC9TVBzA6RR', name: 'notas sucursal' }
  ],
  'CATALOGO DE MUEBLES': [
    { id: '1PLXE8mN3dUosIoK9Edc9eIxbsqNYvH-v', name: 'CATALOGO DE MUEBLES (Raíz)' },
    { id: '1vpK_Odue1v1e7oJAmftU0ovXqQr5lA6M', name: 'SALAS' },
    { id: '1r6mQhVBrXNl-b9XKppu7Gecmn5hkFzjF', name: 'COMEDORES' },
    { id: '1zwCmcUA-GpY7fG59T8Wz2R5pcS5UH8pC', name: 'SILLAS' },
    { id: '1zkkkjsFC2AEhlAJaaS8gUuRYrdLXJQOH', name: 'BUFFET' },
    { id: '1sHcJGQn0jkkrsEH65C-BH2LmtflMHKeD', name: 'BUROS' },
    { id: '1atwkeLjoqM2tkpEmDoBpkgmEQWLozaJN', name: 'RECAMARAS' },
    { id: '17roIaERJz8nybuA_V2MDPdhTny2et73F', name: 'TOCADORES' },
    { id: '1uB5MGApgSkluifM1vR27Wz1FdHhxhk5z', name: 'COMODAS' },
    { id: '1xgC0OUIIHpInh0lDsRKeOYrD-gQHMrwW', name: 'CONSOLAS' },
    { id: '15MFM8PBDkTbXYXZVkrxdoslfUkJ2-OZw', name: 'CANTINAS BARRAS' },
    { id: '1vbqOGepKKf0yJMTvQslrtJDITct1SxCa', name: 'CLOSET ROPERO' },
    { id: '13Nu5T_vDkxPnEYV-lQePF-LjpyDho3C2', name: 'LIBREROS' },
    { id: '1qywgfbmUUrAp0KqZ0lT5n6UlpbqhQ936', name: 'MESA DE CEN Y LAY' },
    { id: '1atyuXuUbgo7-V0oy4j9xBkiElI_avrfB', name: 'INTER CEN Y LAT' },
    { id: '1CbF3ZX-hzvULB7fBpcbaZhgmVewCgABG', name: 'ESCRITORIO' },
    { id: '1KzswtDcEo6vSpdh-Hq8lmSfJsXPJIShU', name: 'CHIMENEAS' },
    { id: '1y2VuTAiB7CIkpH2MOQq6nNlA4DlS9ZWE', name: 'BACES' },
    { id: '1ZgxxfMNzRnNg_yosE7qPaqaBzKJhZ5Kh', name: 'BANCOS Y BANCAS' },
    { id: '12ueeqM_B0rpAPSP5g7ytZUgkW3n52qNo', name: 'OTROS' }
  ],
  'MACEYA APP': [
    { id: '1ujUt2Q0i2jnLoLfCQZtCK4pYjZGRlPHz', name: '04_Fotos_y_Logos_Estudio (MACEYA APP)' },
    { id: '1hZD8tEU6Z-lffiJW17bQRxlggZVtp0qg', name: 'MACEYA APP (Carpeta Principal)' },
    { id: '19_DTE6HG_xtKM2P2nOj8II1GbNO8K_J6', name: '02_Listas_de_Precios_y_Catalogos' },
    { id: '1vpHxow8g9Sn-De9R97FoPzR_4aigp1vr', name: '03_Inventarios_Reales' },
    { id: '1djPOgA4HnfiwgHRLHrjsoOZTUVfTbFhJ', name: '01_App_Codigo_y_Respaldo' }
  ],
  'SOLO DRIVE': [
    { id: '1hZD8tEU6Z-lffiJW17bQRxlggZVtp0qg', name: 'MACEYA APP (Carpeta Principal)' },
    { id: '16PdrOJ4A6O85aIeJSYk9RIHl1bm4dnGz', name: 'notas matriz (Drive Principal)' },
    { id: '17JW1odxcLO6KPW3xcuvu-wC9TVBzA6RR', name: 'notas sucursal (Drive Sucursal)' },
    { id: '13dSZPZfK_EiS4-HcCoXfkPyDg9sfwC8r', name: 'ACCESORIO ADG SANTA ANA' },
    { id: '1vMxESyXaidGaS2RUB8ajW6A5LkQNBPxA', name: 'FOTOS SELECIONADAS' },
    { id: '1fcQsVpHXAlGoR1LQGNn_2GEyyUvcpU7W', name: 'ACC. DISPONIBLE BODEGA A.D.G' }
  ]
};

app.get('/api/price-list/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const matches = q ? findBestPriceListMatches(q, 15) : ADG_PRICE_LIST.slice(0, 20);
  res.json({ ok: true, total: ADG_PRICE_LIST.length, matches });
});

app.post('/api/price-list/verify', requireAuth, (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  res.json({ ok: true, verification: verifyItemsAgainstPriceList(items) });
});

app.get('/api/drive/folders', requireAuth, requirePermission('estudioFotografico'), async (req, res) => {
  const liveFolders = [];
  if (googleAuthClient) {
    try {
      const drive = google.drive({ version: 'v3', auth: googleAuthClient });
      const r = await drive.files.list({
        q: "mimeType='application/vnd.google-apps.folder' and trashed=false",
        fields: 'files(id, name)',
        pageSize: 100
      });
      for (const f of (r.data.files || [])) liveFolders.push({ id: f.id, name: f.name });
    } catch (_) {}
  }
  res.json({ ok: true, groups: KNOWN_DRIVE_FOLDERS, sharedWithServiceAccount: liveFolders });
});

app.get('/api/studio/next-sequence', requireAuth, requirePermission('estudioFotografico'), (req, res) => {
  const prefix = String(req.query.prefix || 'ADG').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'ADG';
  const row = db.prepare('SELECT last_number FROM studio_sequences WHERE prefix = ?').get(prefix);
  const nextNum = (row ? row.last_number : 0) + 1;
  const code = `${prefix}-${String(nextNum).padStart(4, '0')}`;
  res.json({ ok: true, prefix, nextNumber: nextNum, code });
});

// Cotización aproximada inteligente con Gemini 3.8 Flash Vision + Lista de Precios ADG 2026
app.post('/api/studio/estimate-price', requireAuth, requirePermission('estudioFotografico'), async (req, res) => {
  try {
    const { imageDataUrl, title, note, destination } = req.body || {};
    const similar = findBestPriceListMatches(`${title || ''} ${note || ''}`, 6);
    const refText = similar.length
      ? similar.map((s) => `- ${s.clave} ${s.nombre} (${s.medidas || 'estándar'}): $${s.precio} MXN`).join('\n')
      : ADG_PRICE_LIST.slice(0, 12).map((s) => `- ${s.clave} ${s.nombre}: $${s.precio} MXN`).join('\n');

    const apiKey = process.env.VISION_API_KEY;
    if (apiKey && imageDataUrl && imageDataUrl.includes('base64,')) {
      try {
        const mimeMatch = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const base64Data = imageDataUrl.split('base64,')[1];
        const prompt = `Eres valuador y catalogador experto de "A.D.G. Muebles & Artesanías" (Apizaco / San Antonio Atotonilco, Tlaxcala, México).
Analiza la foto de este mueble o artesanía y la nota del usuario aplicando las reglas oficiales ADG 2026:
1. PRECIO DE TIENDA: Sugiere únicamente el Precio de Tienda 2026 (precio público al cliente en MXN).
2. REGLA "COMEDOR CON N SILLAS": Si la foto o nota muestra un comedor, identifica mesa + variante (ej. CUBO NORMAL vs CUBO HUECO, ONIX, MELAMINA, CHOCOLATE) + número y modelo de sillas (4, 6 u 8 SILLAS) bajo el formato "COMEDOR [MODELO] CON [N] SILLAS [SILLA]".
3. DISTINCIÓN DE MODELO Y MEDIDAS: Extrae CLAVE oficial si coincide en la lista y desglosa medidas aproximadas en cm (Largo, Alto, Fondo).

Nombre/referencia del usuario: ${title || 'Sin título'}
Nota del artículo: ${note || 'Sin nota'}
Destino: ${destination || 'ADG MATRIZ'}
Referencias reales de LISTA DE PRECIOS ADG 2026 + PRECIOS COMEDORES 2026:
${refText}

Devuelve EXCLUSIVAMENTE un JSON válido (sin markdown):
{
  "detected_name": "NOMBRE COMERCIAL EN MAYÚSCULAS (ej. BUFFET CARLA MELAMINA)",
  "sku_clave": "CLAVE oficial ADG si coincide (ej. COM-10CAR) o vacío",
  "detected_category": "Muebles" | "Comedores" | "Jarrones y Floreros" | "Cuadros" | "Artesanías" | "Iluminación y Accesorios" | "Decoración",
  "dim_largo_cm": 0,
  "dim_alto_cm": 0,
  "dim_fondo_cm": 0,
  "suggested_price": 0,
  "price_min": 0,
  "price_max": 0,
  "reasoning": "explicación breve en español (modelo, variante, material, dimensiones y criterio de Precio de Tienda 2026)"
}`;
        const aiRes = await callGeminiVisionWithFallback(apiKey, [
          { text: prompt },
          { inline_data: { mime_type: mimeType, data: base64Data } }
        ]);
        if (!aiRes.ok) throw new Error(aiRes.error || 'Gemini Studio error');
        const txt = aiRes.text || aiRes.raw?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = aiClient.tryParseJson(txt);
        if (!parsed || typeof parsed !== 'object') throw new Error('Respuesta Studio no contiene JSON válido');
        return res.json({
          ok: true,
          source: 'gemini_vision_ai',
          estimate: parsed,
          similarAdgItems: similar,
          reviewNotice: '⚠️ IMPORTANTE: Este precio es una cotización aproximada sugerida por IA. Revísalo y ajústalo antes de subir la imagen.'
        });
      } catch (aiErr) {
        console.warn('[Cotizador IA] Fallback a lista ADG:', aiErr.message);
      }
    }

    // Fallback inteligente basado en Lista de Precios ADG 2026
    const avgPrice = similar.length
      ? Math.round(similar.reduce((s, x) => s + x.precio, 0) / similar.length)
      : 1450;
    res.json({
      ok: true,
      source: 'adg_price_list_reference',
      estimate: {
        detected_name: title || (similar[0] ? similar[0].nombre : 'Artículo Artesanal ADG'),
        detected_category: similar[0]?.tipo === 'COM' ? 'Comedores' : 'Artesanías',
        suggested_price: avgPrice,
        price_min: Math.round(avgPrice * 0.85),
        price_max: Math.round(avgPrice * 1.15),
        reasoning: similar.length
          ? `Estimado con base en ${similar.length} artículos similares de LISTA DE PRECIOS ADG 2026 (ej. ${similar[0].nombre}: $${similar[0].precio}).`
          : 'Precio base sugerido para pieza artesanal ADG (ajusta según tamaño, material y acabado).'
      },
      similarAdgItems: similar,
      reviewNotice: '⚠️ IMPORTANTE: Revisa y confirma el precio sugerido antes de subir la imagen a Drive.'
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Lista de muebles reales ADG (FOTOS SELECIONADAS / Catálogo) para usar como base en Editar Fotos -> Escena Luxury IA
app.get('/api/studio/reference-furniture', requireAuth, requirePermission('estudioFotografico'), (_req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, sku, title, category, image_url, drive_file_id, drive_folder_name
      FROM catalog_items
      WHERE image_url IS NOT NULL AND image_url != ''
        AND (
          UPPER(COALESCE(drive_folder_name, '')) LIKE '%SELEC%'
          OR UPPER(COALESCE(category, '')) LIKE '%SELECC%'
          OR UPPER(COALESCE(category, '')) IN ('MUEBLES', 'CONSOLAS', 'COMEDORES', 'BUFFETS', 'SALAS', 'RECAMARAS', 'CREDENZAS')
        )
      ORDER BY
        CASE WHEN UPPER(COALESCE(drive_folder_name, '')) LIKE '%SELEC%' THEN 0 ELSE 1 END,
        title ASC
      LIMIT 80
    `).all();
    res.json({ ok: true, count: rows.length, items: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Generar escena fotorrealista de hogar de lujo combinando el artículo + mueble real de FOTOS SELECIONADAS
app.post('/api/studio/generate-luxury-stage', requireAuth, requirePermission('estudioFotografico'), async (req, res) => {
  try {
    const {
      itemImageDataUrl,
      furnitureCatalogId,
      furnitureTitle,
      roomStyle,
      itemTitle,
      scaleHint
    } = req.body || {};

    if (!itemImageDataUrl || !String(itemImageDataUrl).includes('base64,')) {
      return res.status(400).json({ ok: false, error: 'Primero carga o toma la foto del artículo que deseas ambientar.' });
    }
    const apiKey = process.env.VISION_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey || /^TU_API_KEY/i.test(apiKey)) {
      return res.status(500).json({ ok: false, error: 'Falta configurar VISION_API_KEY / GEMINI_API_KEY en Render.' });
    }

    const itemMimeMatch = String(itemImageDataUrl).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    const itemMime = itemMimeMatch ? itemMimeMatch[1] : 'image/jpeg';
    const itemB64 = String(itemImageDataUrl).split('base64,')[1];

    // Load real ADG furniture reference photo if selected
    let furnB64 = null;
    let furnMime = 'image/jpeg';
    let resolvedFurnTitle = String(furnitureTitle || '').trim();
    if (furnitureCatalogId) {
      const furnRow = db.prepare('SELECT id, title, image_url, drive_file_id FROM catalog_items WHERE id = ?').get(String(furnitureCatalogId));
      if (furnRow) {
        resolvedFurnTitle = resolvedFurnTitle || furnRow.title || 'Mueble ADG';
        if (furnRow.drive_file_id) {
          try {
            const auth = await getGoogleAuthClient();
            if (auth) {
              const drive = google.drive({ version: 'v3', auth });
              const dl = await drive.files.get(
                { fileId: furnRow.drive_file_id, alt: 'media', supportsAllDrives: true },
                { responseType: 'arraybuffer' }
              );
              const buf = Buffer.from(dl.data);
              if (buf.length > 0) {
                furnB64 = buf.toString('base64');
                furnMime = dl.headers?.['content-type'] || 'image/jpeg';
              }
            }
          } catch (driveErr) {
            console.warn('[Studio Luxury Stage] Drive furniture fetch warning:', driveErr.message);
          }
        }
        if (!furnB64 && furnRow.image_url && String(furnRow.image_url).startsWith('/')) {
          const cleanRel = String(furnRow.image_url).split('?')[0].replace(/^\/+/, '');
          const diskPath = path.join(__dirname, 'public', cleanRel);
          if (fs.existsSync(diskPath)) {
            const buf = fs.readFileSync(diskPath);
            furnB64 = buf.toString('base64');
            furnMime = /\.png$/i.test(diskPath) ? 'image/png' : /\.webp$/i.test(diskPath) ? 'image/webp' : 'image/jpeg';
          }
        }
      }
    }

    const roomPresets = {
      luxury_living: 'a sun-drenched contemporary luxury Mexican living room with warm architectural lime-plaster walls, polished travertine marble flooring, sheer linen curtains, and subtle warm interior daylight',
      luxury_entryway: 'an upscale modern luxury home foyer and entryway with travertine tile, soft indirect cove lighting, warm oak accents, and minimalist neutral plaster walls',
      luxury_dining: 'an elegant contemporary luxury dining room with warm neutral plaster walls, natural stone flooring, architectural pendant glow, and soft afternoon sunlight',
      luxury_study: 'a refined boutique residential study and lounge with built-in dark walnut millwork, warm architectural lighting, and neutral travertine surfaces',
      luxury_bedroom: 'a serene luxury boutique primary suite with soft textured plaster walls, warm hardwood flooring, and diffused morning sunlight'
    };
    const roomDesc = roomPresets[roomStyle] || roomPresets.luxury_living;

    const scaleDescriptions = {
      small: 'small tabletop accent (~15–22 cm tall), occupying roughly 15–18% of the furniture top surface width with generous empty breathing space around it',
      medium: 'medium tabletop decorative centerpiece (~25–35 cm tall), occupying roughly 20–26% of the furniture top surface width with realistic proportional clearance',
      large: 'large statement decor piece (~40–60 cm tall), grounded naturally at true physical scale relative to the furniture piece',
      full_furniture: 'standalone full-scale piece of furniture positioned naturally on the floor of the luxury interior at true architectural scale'
    };
    const scaleDesc = scaleDescriptions[scaleHint] || scaleDescriptions.medium;

    const parts = [];
    if (furnB64 && scaleHint !== 'full_furniture') {
      parts.push({
        text: `Photorealistic luxury interior catalog staging for A.D.G. Muebles & Artesanías.
Image 1 is the EXACT product/accessory to sell (${itemTitle || 'decorative item'}).
Image 2 is the EXACT real A.D.G. furniture piece (${resolvedFurnTitle || 'ADG console/furniture'}) from our showroom.

CRITICAL RULES:
1. Keep Image 1's exact geometry, finish, color, texture, and silhouette 100% faithful. Completely remove its original white/studio background and any paper price tags or stickers.
2. Keep Image 2's exact real A.D.G. furniture design, wood grain, finish, hardware, and structure intact.
3. Place Image 1 resting naturally on top of Image 2 at STRICT true-to-life physical scale: ${scaleDesc}. Cast crisp, realistic contact shadows and subtle reflections on the furniture surface.
4. Seamlessly place Image 2 (with Image 1 styled on top) inside ${roomDesc}.
5. Clean editorial architectural digest photography, 4:3 horizontal framing, natural depth of field, NO text, NO prices, NO logos, NO watermarks anywhere in the generated image.`
      });
      parts.push({ inline_data: { mime_type: itemMime, data: itemB64 } });
      parts.push({ inline_data: { mime_type: furnMime, data: furnB64 } });
    } else {
      parts.push({
        text: `Photorealistic luxury interior catalog staging for A.D.G. Muebles & Artesanías.
Image 1 is the EXACT product/furniture piece to sell (${itemTitle || 'A.D.G. piece'}).

CRITICAL RULES:
1. Keep Image 1's exact geometry, wood/metal finish, color, texture, and proportions 100% faithful. Completely remove its original background and any paper price tags or stickers.
2. Stage Image 1 naturally inside ${roomDesc} at realistic true-to-life scale (${scaleDesc}), with natural contact shadows and soft warm daylight.
3. Clean editorial architectural digest photography, 4:3 horizontal framing, natural depth of field, NO text, NO prices, NO logos, NO watermarks anywhere in the generated image.`
      });
      parts.push({ inline_data: { mime_type: itemMime, data: itemB64 } });
    }

    const genRes = await aiClient.callGeminiImageEdit({
      apiKey,
      parts,
      timeoutMs: 42000,
      totalTimeoutMs: 65000
    });

    if (!genRes.ok || !genRes.imageBase64) {
      const rawErr = String(genRes.error || '');
      const isQuota = /429|quota|billing/i.test(rawErr);
      return res.status(isQuota ? 402 : 502).json({
        ok: false,
        error: isQuota
          ? 'Tu llave de Gemini en Render está en plan gratuito (límite 0 para generación de imágenes IA). Activa la facturación en Google AI Studio para usar "Escena Luxury IA". El editor de fondo blanco, texto, medidas, precio y subida a Drive siguen funcionando normal.'
          : (rawErr || 'El modelo de imagen IA no devolvió fotografía en este intento. Intenta de nuevo en unos segundos.')
      });
    }

    const outMime = genRes.imageMimeType || 'image/png';
    res.json({
      ok: true,
      imageDataUrl: `data:${outMime};base64,${genRes.imageBase64}`,
      model: genRes.model,
      furnitureTitle: resolvedFurnTitle || 'Ambiente directo sin mueble base',
      roomStyle: roomStyle || 'luxury_living'
    });
  } catch (err) {
    console.error('[Studio Luxury Stage] Error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Subir foto editada del Estudio ADG (Studio Blanco + Showroom Ambientación opcional) a la carpeta Drive seleccionada
app.post('/api/studio/upload', requireAuth, requirePermission('estudioFotografico'), async (req, res) => {
  try {
    const {
      imageDataUrl, showroomDataUrl, articleCode, skuClave, sequencePrefix, sequenceNumber, title, category,
      price, dimensionsText, note, destinationGroup, driveFolderId, driveFolderName, addToCatalog
    } = req.body || {};

    if (!imageDataUrl || !imageDataUrl.includes('base64,')) {
      return res.status(400).json({ ok: false, error: 'Imagen editada inválida.' });
    }
    const safeCode = String(articleCode || `ADG-${Date.now().toString().slice(-4)}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${safeCode}_${String(title || 'articulo').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 35)}.jpg`;
    const localPath = path.join(catalogUploadsDir, fileName);
    const buffer = Buffer.from(imageDataUrl.split('base64,')[1], 'base64');
    fs.writeFileSync(localPath, buffer);
    const localUrl = `/uploads/catalog/${fileName}`;

    let showroomLocalPath = null;
    let showroomFileName = null;
    if (showroomDataUrl && showroomDataUrl.includes('base64,')) {
      showroomFileName = `${safeCode}_Showroom.jpg`;
      showroomLocalPath = path.join(catalogUploadsDir, showroomFileName);
      fs.writeFileSync(showroomLocalPath, Buffer.from(showroomDataUrl.split('base64,')[1], 'base64'));
    }

    // Intentar subir directo a la carpeta elegida en Drive (con fallback a la carpeta compartida de Matriz/Sucursal si la subcarpeta no está compartida aún)
    let driveUrl = localUrl;
    let showroomDriveUrl = '';
    let driveUploaded = false;
    let driveFallbackNote = '';

    if (googleAuthClient) {
      const drive = google.drive({ version: 'v3', auth: googleAuthClient });
      const targetIds = [
        driveFolderId,
        destinationGroup === 'ADG SUCURSAL' ? process.env.GOOGLE_DRIVE_FOLDER_SUCURSAL : process.env.GOOGLE_DRIVE_FOLDER_MATRIZ
      ].filter(Boolean);

      for (let i = 0; i < targetIds.length; i++) {
        try {
          const uploaded = await drive.files.create({
            requestBody: {
              name: fileName,
              parents: [targetIds[i]],
              description: `Código: ${articleCode} | Clave: ${skuClave || ''} | Medidas: ${dimensionsText || ''} | Destino: ${destinationGroup} (${driveFolderName || ''}) | Precio Tienda: $${price || 0} MXN | Nota: ${note || ''}`
            },
            media: { mimeType: 'image/jpeg', body: fs.createReadStream(localPath) },
            fields: 'id, webViewLink'
          });
          driveUrl = uploaded.data.webViewLink || `https://drive.google.com/file/d/${uploaded.data.id}/view`;
          driveUploaded = true;
          if (showroomLocalPath) {
            try {
              const upShow = await drive.files.create({
                requestBody: {
                  name: showroomFileName,
                  parents: [targetIds[i]],
                  description: `Ambientación Showroom | ${articleCode} · ${title || ''} (${dimensionsText || ''}) · $${price || 0} MXN`
                },
                media: { mimeType: 'image/jpeg', body: fs.createReadStream(showroomLocalPath) },
                fields: 'id, webViewLink'
              });
              showroomDriveUrl = upShow.data.webViewLink || `https://drive.google.com/file/d/${upShow.data.id}/view`;
            } catch (_) {}
          }
          if (i > 0) {
            driveFallbackNote = ` (Nota: comparte la carpeta "${driveFolderName}" con ${serviceAccountMeta.clientEmail} para subir directo ahí; se respaldó en tu carpeta principal de Drive)`;
          }
          break;
        } catch (upErr) {
          console.warn(`[Estudio Drive] Intento carpeta ${targetIds[i]}:`, upErr.message);
        }
      }
    }

    // Guardar secuencia usada
    if (sequencePrefix && sequenceNumber) {
      const pref = String(sequencePrefix).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      const num = Number(sequenceNumber) || 1;
      db.prepare(`
        INSERT INTO studio_sequences (prefix, last_number) VALUES (?, ?)
        ON CONFLICT(prefix) DO UPDATE SET last_number = MAX(last_number, excluded.last_number)
      `).run(pref, num);
    }

    // Opcionalmente publicar también directo en Módulo 6 (Catálogos Digitales)
    let catalogId = null;
    if (addToCatalog !== false) {
      catalogId = `CAT-${safeCode}-${Date.now().toString().slice(-3)}`;
      const stockM = destinationGroup === 'ADG MATRIZ' || destinationGroup === 'ADG BODEGA' ? 1 : 0;
      const stockS = destinationGroup === 'ADG SUCURSAL' ? 1 : 0;
      const descParts = [
        dimensionsText ? `Medidas: ${dimensionsText}` : '',
        note || '',
        `Destino: ${destinationGroup} → ${driveFolderName || 'Drive'}`
      ].filter(Boolean).join(' | ');
      db.prepare(`
        INSERT INTO catalog_items (
          id, sku, title, category, description, price, stock_matriz, stock_sucursal,
          image_url, folder_status, created_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Disponible', ?, ?)
      `).run(
        catalogId, (skuClave || safeCode), `${articleCode} · ${title || 'Artículo ADG'}`, category || 'Artesanías',
        descParts,
        Number(price) || 0, stockM, stockS, localUrl, req.user.username, new Date().toISOString()
      );
    }

    recordActivityAndNotify(req.user, {
      unit: destinationGroup || 'Global',
      action: 'estudio.foto.subida',
      entityType: 'studio_photo',
      entityId: safeCode,
      detail: `Foto editada (${articleCode}${skuClave ? ' · ' + skuClave : ''}) "${title || 'Artículo'}" | Medidas: ${dimensionsText || 'N/A'} | Precio Tienda: $${Number(price || 0).toLocaleString('es-MX')} MXN | Destino: ${destinationGroup} → ${driveFolderName || 'Drive'} | Drive Studio: ${driveUrl}${showroomDriveUrl ? ' | Drive Showroom: ' + showroomDriveUrl : ''}${driveFallbackNote}`,
      emailSubject: `[A.D.G. Estudio] ${articleCode} — ${title || 'Foto Editada'} ($${Number(price || 0).toLocaleString('es-MX')})`,
      sendEmail: true
    });

    res.json({
      ok: true,
      articleCode,
      localUrl,
      driveUrl,
      showroomDriveUrl,
      driveUploaded,
      driveFallbackNote,
      catalogId,
      state: buildFrontendState(req.user)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================
// 11. MÓDULO 6: CATÁLOGOS DIGITALES + APARTADOS + ABONOS MÚLTIPLES
// =========================================================
app.post('/api/catalog', requireAuth, requirePermission('editarCatalogoFotos'), uploadCatalog.single('foto'), async (req, res) => {
  try {
    const {
      title, category, description, price,
      stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc,
      pickup_location, sku
    } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ ok: false, error: 'El nombre del artículo es obligatorio.' });
    }
    const parsedPrice = price === undefined || price === '' ? 0 : Number(price);
    const sM = stock_matriz === undefined || stock_matriz === '' ? 0 : Number(stock_matriz);
    const sS = stock_sucursal === undefined || stock_sucursal === '' ? 0 : Number(stock_sucursal);
    const sB = stock_bodega === undefined || stock_bodega === '' ? 0 : Number(stock_bodega);
    const sT = stock_tlaloc === undefined || stock_tlaloc === '' ? 0 : Number(stock_tlaloc);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ ok: false, error: 'El precio debe ser un número válido mayor o igual a 0.' });
    }
    if (![sM, sS, sB, sT].every((n) => Number.isInteger(n) && n >= 0)) {
      return res.status(400).json({ ok: false, error: 'Las existencias deben ser números enteros mayores o iguales a 0.' });
    }

    const id = nextEntityId('CAT');
    const nowTs = getTlaxcalaTimestampStr();
    const cleanTitle = String(title).trim();
    const cleanSku = String(sku || id).trim();
    const cleanCat = String(category || 'Muebles').trim() || 'Muebles';
    const cleanDesc = String(description || '').trim();
    const cleanPickup = String(pickup_location || '').trim();
    let imageUrl = makeCatalogSvgPlaceholder(cleanTitle, `$${parsedPrice.toLocaleString('es-MX')} MXN`, '#00f2fe');
    if (req.file) imageUrl = `/uploads/catalog/${req.file.filename}`;

    db.prepare(`
      INSERT INTO catalog_items (
        id, sku, title, category, description, price,
        stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, pickup_location,
        image_url, folder_status, created_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Disponible', ?, ?)
    `).run(
      id, cleanSku, cleanTitle, cleanCat, cleanDesc, parsedPrice,
      sM, sS, sB, sT, cleanPickup,
      imageUrl, req.user.username, nowTs
    );

    const createdItem = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'catalogo.articulo.agregado',
      entityType: 'catalog_item',
      entityId: id,
      detail: `Se agregó "${cleanTitle}" (${cleanCat}, $${parsedPrice.toLocaleString('es-MX')}) al Catálogo Digital.`,
      sendEmail: true
    });

    res.json({ ok: true, id, item: createdItem, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/catalog/:id', requireAuth, requirePermission('editarCatalogoFotos'), (req, res) => {
  try {
    const { id } = req.params;
    const existing = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ ok: false, error: 'Artículo no encontrado.' });

    const body = req.body || {};

    let nextTitle = existing.title;
    if (body.title !== undefined) {
      nextTitle = String(body.title).trim();
      if (!nextTitle) return res.status(400).json({ ok: false, error: 'El nombre del artículo no puede estar vacío.' });
    }

    const nextSku = body.sku !== undefined ? String(body.sku).trim() : (existing.sku || '');
    const nextCategory = body.category !== undefined ? (String(body.category).trim() || 'Muebles') : (existing.category || 'Muebles');
    const nextDescription = body.description !== undefined ? String(body.description).trim() : (existing.description || '');
    const nextPickup = body.pickup_location !== undefined ? String(body.pickup_location).trim() : (existing.pickup_location || '');

    let nextPrice = Number(existing.price) || 0;
    if (body.price !== undefined) {
      if (body.price === '' || body.price === null) {
        return res.status(400).json({ ok: false, error: 'El precio debe ser un número válido mayor o igual a 0.' });
      }
      const p = Number(body.price);
      if (!Number.isFinite(p) || p < 0) {
        return res.status(400).json({ ok: false, error: 'El precio debe ser un número finito mayor o igual a 0.' });
      }
      nextPrice = p;
    }

    const parseNonNegInt = (val, fallback, fieldLabel) => {
      if (val === undefined) return { ok: true, value: Number(fallback) || 0 };
      if (val === '' || val === null) return { ok: false, error: `${fieldLabel} debe ser un entero >= 0.` };
      const n = Number(val);
      if (!Number.isInteger(n) || n < 0) return { ok: false, error: `${fieldLabel} debe ser un entero >= 0.` };
      return { ok: true, value: n };
    };

    const sM = parseNonNegInt(body.stock_matriz, existing.stock_matriz, 'stock_matriz');
    const sS = parseNonNegInt(body.stock_sucursal, existing.stock_sucursal, 'stock_sucursal');
    const sB = parseNonNegInt(body.stock_bodega, existing.stock_bodega, 'stock_bodega');
    const sT = parseNonNegInt(body.stock_tlaloc, existing.stock_tlaloc, 'stock_tlaloc');
    for (const chk of [sM, sS, sB, sT]) {
      if (!chk.ok) return res.status(400).json({ ok: false, error: chk.error });
    }

    let nextStatus = existing.folder_status || 'Disponible';
    if (body.folder_status !== undefined) {
      const candStatus = String(body.folder_status).trim();
      if (!['Disponible', 'Apartado', 'Vendido'].includes(candStatus)) {
        return res.status(400).json({ ok: false, error: 'Estado de carpeta inválido (usa Disponible, Apartado o Vendido).' });
      }
      nextStatus = candStatus;
    }

    const nowTs = getTlaxcalaTimestampStr();
    const clearLayaway = nextStatus === 'Disponible';

    runTransaction(() => {
      if (clearLayaway) {
        db.prepare(`
          UPDATE catalog_items SET
            title = ?, sku = ?, category = ?, description = ?, price = ?,
            stock_matriz = ?, stock_sucursal = ?, stock_bodega = ?, stock_tlaloc = ?,
            pickup_location = ?, folder_status = ?,
            layaway_note_no = NULL, layaway_client = NULL, layaway_phone = NULL, layaway_deposit = 0,
            layaway_date = NULL, layaway_due_date = NULL, layaway_decoracion = NULL, layaway_receipt_url = NULL,
            updated_at = ?
          WHERE id = ?
        `).run(
          nextTitle, nextSku, nextCategory, nextDescription, nextPrice,
          sM.value, sS.value, sB.value, sT.value,
          nextPickup, nextStatus, nowTs, id
        );
      } else {
        db.prepare(`
          UPDATE catalog_items SET
            title = ?, sku = ?, category = ?, description = ?, price = ?,
            stock_matriz = ?, stock_sucursal = ?, stock_bodega = ?, stock_tlaloc = ?,
            pickup_location = ?, folder_status = ?, updated_at = ?
          WHERE id = ?
        `).run(
          nextTitle, nextSku, nextCategory, nextDescription, nextPrice,
          sM.value, sS.value, sB.value, sT.value,
          nextPickup, nextStatus, nowTs, id
        );
      }

      if (body.syncInventory === true && nextSku) {
        const inv = db.prepare('SELECT sku FROM inventory WHERE UPPER(sku) = UPPER(?)').get(nextSku);
        if (inv) {
          db.prepare(`
            UPDATE inventory SET
              unit_price = ?, stock_matriz = ?, stock_sucursal = ?, stock_bodega = ?, stock_tlaloc = ?
            WHERE sku = ?
          `).run(nextPrice, sM.value, sS.value, sB.value, sT.value, inv.sku);
        }
      }
    });

    const updatedItem = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'catalogo.articulo.editado',
      entityType: 'catalog_item',
      entityId: id,
      detail: `Artículo editado en Catálogo: "${nextTitle}" (${nextSku || id}) · $${nextPrice.toLocaleString('es-MX')} MXN · Estado: ${nextStatus} · M:${sM.value}/S:${sS.value}/B:${sB.value}/T:${sT.value}.`,
      sendEmail: false
    });

    res.json({ ok: true, item: updatedItem, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/catalog/:id/photo', requireAuth, requirePermission('editarCatalogoFotos'), uploadCatalog.single('foto'), (req, res) => {
  const { id } = req.params;
  const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
  if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado.' });
  if (!req.file) return res.status(400).json({ ok: false, error: 'Debes seleccionar una nueva foto.' });

  const newImageUrl = `/uploads/catalog/${req.file.filename}`;
  db.prepare('UPDATE catalog_items SET image_url = ?, updated_at = ? WHERE id = ?').run(newImageUrl, getTlaxcalaTimestampStr(), id);

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'catalogo.foto.reemplazada',
    entityType: 'catalog_item',
    entityId: id,
    detail: `Foto reemplazada en "${item.title}" (${id}) por ${req.user.display_name}.`,
    sendEmail: true
  });

  res.json({ ok: true, image_url: newImageUrl, state: buildFrontendState(req.user) });
});

app.delete('/api/catalog/:id', requireAuth, requirePermission('editarCatalogoFotos'), (req, res) => {
  const { id } = req.params;
  const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
  if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado.' });
  db.prepare('DELETE FROM catalog_items WHERE id = ?').run(id);

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'catalogo.articulo.eliminado',
    entityType: 'catalog_item',
    entityId: id,
    detail: `Artículo ELIMINADO del Catálogo: "${item.title}" (${id}, $${item.price}) por ${req.user.display_name}.`,
    sendEmail: true
  });

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

app.post('/api/catalog/:id/reportar', requireAuth, requirePermission('reportarDesdeCatalogo'), upload.single('nota'), async (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
    if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado en el catálogo.' });

    const body = req.body || {};
    const movementType = body.movement_type === 'Venta' ? 'Venta' : 'Apartado';
    const unit = body.location_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    const client = (body.client || 'Cliente Mostrador').trim();
    const clientPhone = (body.client_phone || '').trim();
    const noteNumber = (body.note_number || `Nota ${Date.now().toString().slice(-4)}`).trim();
    const paymentMethod = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(body.payment_method) ? body.payment_method : 'Efectivo';
    const totalVenta = Number(body.total_venta || item.price) || 0;
    const depositAmount = Number(body.deposit_amount || (movementType === 'Venta' ? totalVenta : 0)) || 0;
    const balanceDue = Math.max(0, totalVenta - depositAmount);
    const todayIso = getTlaxcalaDateStr();
    const nowTs = getTlaxcalaTimestampStr();
    const layawayDate = (body.layaway_date && String(body.layaway_date).trim()) || todayIso;
    const layawayDueDate = (body.layaway_due_date && String(body.layaway_due_date).trim()) || addDaysYmd(layawayDate, 30);
    const deliveryDate = body.delivery_date || '';
    const deliveryAddress = (body.delivery_address || resolveOriginAddress(unit)).trim();
    const decoracionDetalle = (body.decoracion_detalle || item.description || '').trim();
    const isApartado = movementType === 'Apartado';
    const dispatchOrigin = unit === 'Matriz' ? 'Sucursal Matriz' : 'Sucursal Centro';
    const pickupLocation = resolvePickupLocation({
      catalog_item_id: item.id,
      sku: item.sku || '',
      title: item.title,
      pickup_location: body.pickup_location || item.pickup_location || ''
    }, unit);

    // Candado estricto de Precio de Tienda oficial para Vendedora Matriz
    const priceLock = evaluateMatrizPriceLock(req.user, [{
      sku: item.sku || '',
      category: item.category || 'Muebles',
      description: item.title,
      unit_price: totalVenta,
      quantity: 1
    }]);
    if (priceLock.locked) {
      return res.status(400).json({
        ok: false,
        error: 'Precio bloqueado: difiere del Precio de Tienda oficial. Solicita autorización al Dueño.',
        priceLocked: true,
        requiresOwnerAuthorization: true,
        verification: priceLock.verification
      });
    }

    let receiptUrl = body.receipt_image_url || `gdrive://${unit.toLowerCase()}/notas/${noteNumber.replace(/\s+/g, '_')}.jpg`;
    let driveUploaded = false;
    let articleDriveUrl = item.image_url;

    if (req.file) {
      const notaFileName = `${noteNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}_${client.replace(/[^a-zA-Z0-9_-]/g, '_')}_${req.file.originalname}`;
      const upNota = await uploadToGoogleDrive(req.file.path, notaFileName, req.file.mimetype, unit, isApartado);
      receiptUrl = upNota.url;
      driveUploaded = upNota.uploaded;
      if (isApartado) {
        await uploadToGoogleDrive(req.file.path, `NOTA_${notaFileName}`, req.file.mimetype, unit, false);
      }
    }

    if (item.image_url && item.image_url.startsWith('/uploads/')) {
      const localArticlePath = path.join(__dirname, item.image_url.replace(/^\//, ''));
      if (fs.existsSync(localArticlePath)) {
        const upArt = await uploadToGoogleDrive(localArticlePath, `ARTICULO_${noteNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}_${path.basename(localArticlePath)}`, 'image/jpeg', unit, isApartado);
        if (upArt.uploaded) articleDriveUrl = upArt.url;
      }
    }

    const txId = nextEntityId(isApartado ? 'APT' : 'TX');
    const isMueble = !/artesan|jarr|vel|maripos|elefant|cuadro|accesor|decor/i.test(item.category || '');
    const subM = isMueble ? totalVenta : 0;
    const subA = isMueble ? 0 : totalVenta;
    const stockCol = unit === 'Matriz' ? 'stock_matriz' : 'stock_sucursal';
    const eventsToSync = [];

    runTransaction(() => {
      db.prepare(`
        INSERT INTO transactions (
          id, timestamp, receipt_image_url, location_unit, client, movement_type,
          payment_method, subtotal_muebles, subtotal_artesanias, total_venta,
          deposit_amount, note_number, layaway_date, layaway_due_date, decoracion_detalle,
          catalog_item_id, catalog_image_url, requires_delivery, delivery_date, delivery_address,
          origin_location, special_dispatch, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        txId, nowTs, receiptUrl, unit, client, movementType,
        paymentMethod, subM, subA, totalVenta, depositAmount, noteNumber,
        isApartado ? layawayDate : null, isApartado ? layawayDueDate : null, decoracionDetalle,
        item.id, articleDriveUrl, deliveryDate ? 1 : 0, deliveryDate || null, deliveryAddress,
        pickupLocation || dispatchOrigin, 0, req.user.username
      );

      db.prepare(`INSERT INTO transaction_items (transaction_id, category, description, quantity, unit_price) VALUES (?, ?, ?, 1, ?)`)
        .run(txId, isMueble ? 'Muebles' : 'Artesanías', `${item.title}${decoracionDetalle ? ' · ' + decoracionDetalle : ''}`, totalVenta);

      consumeApprovedDiscountAuthorizations(priceLock.approvedAuthIds, txId);

      if (isApartado) {
        db.prepare(`
          UPDATE catalog_items SET
            folder_status = 'Apartado',
            layaway_note_no = ?, layaway_client = ?, layaway_phone = ?, layaway_deposit = ?,
            layaway_date = ?, layaway_due_date = ?, layaway_decoracion = ?, layaway_receipt_url = ?, updated_at = ?
          WHERE id = ?
        `).run(noteNumber, client, clientPhone, depositAmount, layawayDate, layawayDueDate, decoracionDetalle, receiptUrl, nowTs, item.id);

        if (depositAmount > 0) {
          db.prepare(`
            INSERT INTO layaway_payments (catalog_item_id, amount, payment_method, receipt_url, note, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(item.id, depositAmount, paymentMethod, receiptUrl, `Anticipo inicial (${noteNumber})`, req.user.display_name, nowTs);
        }
      } else {
        const newStockM = unit === 'Matriz' ? Math.max(0, (Number(item.stock_matriz) || 0) - 1) : (Number(item.stock_matriz) || 0);
        const newStockS = unit === 'Sucursal' ? Math.max(0, (Number(item.stock_sucursal) || 0) - 1) : (Number(item.stock_sucursal) || 0);
        const stockB = Number(item.stock_bodega) || 0;
        const stockT = Number(item.stock_tlaloc) || 0;
        const totalRemaining = newStockM + newStockS + stockB + stockT;
        const newStatus = totalRemaining <= 0 ? 'Vendido' : 'Disponible';
        db.prepare(`UPDATE catalog_items SET stock_matriz = ?, stock_sucursal = ?, folder_status = ?, updated_at = ? WHERE id = ?`)
          .run(newStockM, newStockS, newStatus, nowTs, item.id);
        if (item.sku) {
          db.prepare(`UPDATE inventory SET ${stockCol} = MAX(0, ${stockCol} - 1) WHERE UPPER(sku) = UPPER(?)`).run(item.sku);
        }
      }

      if (isApartado) {
        const evExpId = nextEntityId('EV-APT');
        const expTitle = `⏰ Se venció el tiempo de ${noteNumber} · ${item.title}${decoracionDetalle ? ' (' + decoracionDetalle + ')' : ''}`;
        const expEv = {
          id: evExpId, unit, type: 'Apartado', date: layawayDueDate, title: expTitle,
          client, address: deliveryAddress, amount: totalVenta, deposit_amount: depositAmount,
          note_number: noteNumber, decoracion_detalle: decoracionDetalle,
          receipt_image_url: receiptUrl, catalog_image_url: articleDriveUrl,
          transaction_id: txId, dispatch_origin: dispatchOrigin, pickup_location: pickupLocation
        };
        db.prepare(`
          INSERT INTO calendar_events (
            id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
            decoracion_detalle, receipt_image_url, catalog_image_url, transaction_id, dispatch_origin,
            pickup_location, client_phone, balance_to_collect
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          expEv.id, expEv.unit, expEv.type, expEv.date, expEv.title, expEv.client, expEv.address,
          expEv.amount, expEv.deposit_amount, expEv.note_number, expEv.decoracion_detalle,
          expEv.receipt_image_url, expEv.catalog_image_url, expEv.transaction_id, expEv.dispatch_origin,
          expEv.pickup_location, clientPhone, 0
        );
        eventsToSync.push(expEv);
      }

      if (deliveryDate || !isApartado) {
        const evId = nextEntityId('EV');
        const evType = deliveryDate ? 'Entrega' : 'Salida';
        const evDate = deliveryDate || todayIso;
        const evTitle = `${evType} (${noteNumber}): ${item.title}${decoracionDetalle ? ' · Decoración: ' + decoracionDetalle : ''}`;
        const delEv = {
          id: evId, unit, type: evType, date: evDate, title: evTitle,
          client, address: deliveryAddress, amount: totalVenta, deposit_amount: depositAmount,
          note_number: noteNumber, decoracion_detalle: decoracionDetalle,
          receipt_image_url: receiptUrl, catalog_image_url: articleDriveUrl,
          transaction_id: txId, dispatch_origin: dispatchOrigin, pickup_location: pickupLocation
        };
        db.prepare(`
          INSERT INTO calendar_events (
            id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
            decoracion_detalle, receipt_image_url, catalog_image_url, transaction_id, dispatch_origin,
            pickup_location, client_phone, checklist_json, balance_to_collect
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          delEv.id, delEv.unit, delEv.type, delEv.date, delEv.title, delEv.client, delEv.address,
          delEv.amount, delEv.deposit_amount, delEv.note_number, delEv.decoracion_detalle,
          delEv.receipt_image_url, delEv.catalog_image_url, delEv.transaction_id, delEv.dispatch_origin,
          delEv.pickup_location, clientPhone, defaultChecklistForTitle(item.title, decoracionDetalle), balanceDue
        );
        eventsToSync.push(delEv);
      }

      autoQueueWorkshopReplenishments({
        transactionId: txId,
        noteNumber,
        saleUnit: unit,
        items: [{
          sku: item.sku || '',
          category: isMueble ? 'Muebles' : 'Artesanías',
          description: item.title,
          quantity: 1
        }],
        client,
        createdBy: req.user.username,
        createdByRole: req.user.role
      });

      db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
        nowTs, unit, isApartado ? 'apartado.agendado' : 'catalogo.venta.agendada',
        `${noteNumber} (${client}) · ${item.title} · Anticipo $${depositAmount} / Total $${totalVenta} -> ${receiptUrl}`
      );
    });

    const gcalResults = [];
    for (const ev of eventsToSync) gcalResults.push({ id: ev.id, ...(await syncEventToGoogleCalendar(ev)) });

    recordActivityAndNotify(req.user, {
      unit,
      action: isApartado ? 'catalogo.apartado.registrado' : 'catalogo.venta.registrada',
      entityType: 'catalog_item',
      entityId: item.id,
      detail: `${movementType.toUpperCase()} (${noteNumber}) | Artículo: "${item.title}" | Cliente: ${client} | Total: $${totalVenta.toLocaleString('es-MX')} | Anticipo: $${depositAmount.toLocaleString('es-MX')} | Saldo: $${balanceDue.toLocaleString('es-MX')} | ${isApartado ? `Apartado ${layawayDate} → Vence ${layawayDueDate}` : ''} | Decoración: ${decoracionDetalle || 'Sin notas'}`,
      emailSubject: `[A.D.G. ${unit}] ${movementType} ${noteNumber} — ${item.title} (${client})`,
      sendEmail: true
    });

    res.json({ ok: true, txId, driveUploaded, gcalResults, movedToApartados: isApartado, layawayDueDate: isApartado ? layawayDueDate : null, pickupLocation, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Registrar Abono adicional en un Apartado
app.post('/api/catalog/:id/abono', requireAuth, requirePermission('reportarDesdeCatalogo'), upload.single('recibo'), async (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
    if (!item || item.folder_status !== 'Apartado') {
      return res.status(404).json({ ok: false, error: 'Artículo apartado no encontrado.' });
    }
    const amount = Number(req.body?.amount) || 0;
    const paymentMethod = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(req.body?.payment_method)
      ? req.body.payment_method
      : 'Efectivo';
    const note = (req.body?.note || '').trim();
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, error: 'El monto del abono debe ser mayor a $0.' });
    }

    let receiptUrl = '';
    if (req.file) {
      const up = await uploadToGoogleDrive(req.file.path, `ABONO_${item.layaway_note_no || id}_${req.file.originalname}`, req.file.mimetype, req.user.unit === 'Sucursal' ? 'Sucursal' : 'Matriz', true);
      receiptUrl = up.url;
    }

    const newDeposit = Number(((Number(item.layaway_deposit) || 0) + amount).toFixed(2));
    const newBalance = Math.max(0, Number(((Number(item.price) || 0) - newDeposit).toFixed(2)));
    const nowTs = getTlaxcalaTimestampStr();

    runTransaction(() => {
      db.prepare(`
        INSERT INTO layaway_payments (catalog_item_id, amount, payment_method, receipt_url, note, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, amount, paymentMethod, receiptUrl, note, req.user.display_name, nowTs);

      db.prepare(`UPDATE catalog_items SET layaway_deposit = ?, updated_at = ? WHERE id = ?`).run(newDeposit, nowTs, id);
      db.prepare(`UPDATE calendar_events SET deposit_amount = ?, balance_to_collect = ? WHERE note_number = ? AND client = ?`)
        .run(newDeposit, newBalance, item.layaway_note_no || '', item.layaway_client || '');
    });

    recordActivityAndNotify(req.user, {
      unit: req.user.unit || 'Global',
      action: 'apartado.abono.registrado',
      entityType: 'catalog_item',
      entityId: id,
      detail: `Abono de $${amount.toLocaleString('es-MX')} (${paymentMethod}) en ${item.layaway_note_no || id} — "${item.title}" (${item.layaway_client}). Acumulado: $${newDeposit.toLocaleString('es-MX')} | Saldo restante: $${newBalance.toLocaleString('es-MX')}. ${note}`,
      emailSubject: `[A.D.G. Abono] +$${amount.toLocaleString('es-MX')} en ${item.layaway_note_no || id} (${item.layaway_client})`,
      sendEmail: true
    });

    res.json({ ok: true, newDeposit, newBalance, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/catalog/:id/liberar', requireAuth, requirePermission('liberarApartado'), (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id);
    if (!item) return res.status(404).json({ ok: false, error: 'Artículo no encontrado.' });

    const nowTs = getTlaxcalaTimestampStr();
    const noteNo = String(item.layaway_note_no || '').trim();
    let cancelledEvents = 0;
    let cancelledReplenishments = 0;

    runTransaction(() => {
      const txIds = db.prepare(`
        SELECT id FROM transactions
        WHERE catalog_item_id = ? AND movement_type = 'Apartado'
      `).all(id).map((r) => r.id);

      db.prepare(`
        UPDATE catalog_items SET
          folder_status = 'Disponible',
          layaway_note_no = NULL, layaway_client = NULL, layaway_phone = NULL, layaway_deposit = 0,
          layaway_date = NULL, layaway_due_date = NULL, layaway_decoracion = NULL, layaway_receipt_url = NULL,
          updated_at = ?
        WHERE id = ?
      `).run(nowTs, id);

      if (txIds.length) {
        const ph = txIds.map(() => '?').join(',');
        const delApt = db.prepare(`DELETE FROM calendar_events WHERE type = 'Apartado' AND delivered = 0 AND transaction_id IN (${ph})`).run(...txIds);
        cancelledEvents += Number(delApt.changes || 0);
        const updEnt = db.prepare(`UPDATE calendar_events SET delivery_status = 'Cancelado' WHERE type = 'Entrega' AND delivered = 0 AND transaction_id IN (${ph})`).run(...txIds);
        cancelledEvents += Number(updEnt.changes || 0);
        const updRep = db.prepare(`UPDATE workshop_replenishments SET status = 'Cancelado', updated_at = ? WHERE status = 'Pendiente' AND transaction_id IN (${ph})`).run(nowTs, ...txIds);
        cancelledReplenishments += Number(updRep.changes || 0);
      }

      if (noteNo) {
        const delAptNote = db.prepare(`DELETE FROM calendar_events WHERE type = 'Apartado' AND delivered = 0 AND note_number = ?`).run(noteNo);
        cancelledEvents += Number(delAptNote.changes || 0);
        const updRepNote = db.prepare(`UPDATE workshop_replenishments SET status = 'Cancelado', updated_at = ? WHERE status = 'Pendiente' AND note_number = ?`).run(nowTs, noteNo);
        cancelledReplenishments += Number(updRepNote.changes || 0);
      }
    });

    recordActivityAndNotify(req.user, {
      unit: 'Global',
      action: 'catalogo.apartado.liberado',
      entityType: 'catalog_item',
      entityId: id,
      detail: `Artículo "${item.title}" (${noteNo || id}) liberado de APARTADOS a Disponible (eventos cancelados: ${cancelledEvents}, reposiciones canceladas: ${cancelledReplenishments}).`,
      sendEmail: true
    });

    res.json({ ok: true, cancelledEvents, cancelledReplenishments, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================
// 12. TRASPASOS ENTRE MATRIZ ↔ SUCURSAL ↔ BODEGA ATOTONILCO
// =========================================================
const TRANSFER_ALLOWED_PERMS = ['verInventarioAmbasTiendas', 'gestionarCaja', 'verModoDueno', 'panelAdministracion', 'copilotoMatriz'];

app.post('/api/transfers', requireAuth, requireAnyPermission(...TRANSFER_ALLOWED_PERMS), (req, res) => {
  const { item_description, sku, quantity, from_location, to_location, assigned_driver, notes } = req.body || {};
  if (!item_description || !from_location || !to_location || from_location === to_location) {
    return res.status(400).json({ ok: false, error: 'Selecciona artículo y ubicaciones de origen y destino distintas.' });
  }
  const id = nextEntityId('TRF');
  const nowTs = getTlaxcalaTimestampStr();
  db.prepare(`
    INSERT INTO transfers (id, sku, item_description, quantity, from_location, to_location, assigned_driver, status, notes, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'Solicitado', ?, ?, ?, ?)
  `).run(id, String(sku || '').trim(), String(item_description).trim(), Math.max(1, Number(quantity) || 1), from_location, to_location, assigned_driver || 'conductor1', (notes || '').trim(), req.user.display_name, nowTs, nowTs);

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: 'traspaso.solicitado',
    entityType: 'transfer',
    entityId: id,
    detail: `Traspaso ${id}: ${quantity || 1}x "${String(item_description).trim()}" de ${from_location} → ${to_location} (Chofer: ${assigned_driver || 'conductor1'}). ${notes || ''}`,
    emailSubject: `[A.D.G. Traspaso ${id}] ${from_location} → ${to_location}`,
    sendEmail: true
  });

  res.json({ ok: true, id, state: buildFrontendState(req.user) });
});

app.put('/api/transfers/:id/status', requireAuth, requireAnyPermission(...TRANSFER_ALLOWED_PERMS), (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};
  if (!['Solicitado', 'En Camino', 'Recibido'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Estado de traspaso inválido.' });
  }
  const trf = db.prepare('SELECT * FROM transfers WHERE id = ?').get(id);
  if (!trf) return res.status(404).json({ ok: false, error: 'Traspaso no encontrado.' });

  const nowTs = getTlaxcalaTimestampStr();
  runTransaction(() => {
    db.prepare('UPDATE transfers SET status = ?, updated_at = ? WHERE id = ?').run(status, nowTs, id);
    if (status === 'Recibido' && trf.status !== 'Recibido') {
      const fromCol = resolveStockColumn(trf.from_location);
      const toCol = resolveStockColumn(trf.to_location);
      const trfSku = String(trf.sku || '').trim();

      let inv = null;
      if (trfSku) inv = db.prepare('SELECT * FROM inventory WHERE UPPER(sku) = UPPER(?)').get(trfSku);
      if (!inv) inv = db.prepare('SELECT * FROM inventory WHERE LOWER(description) = LOWER(?)').get(trf.item_description);
      if (inv) {
        if (fromCol) {
          db.prepare(`UPDATE inventory SET ${fromCol} = MAX(0, ${fromCol} - ?) WHERE sku = ?`).run(trf.quantity, inv.sku);
        }
        if (toCol) {
          db.prepare(`UPDATE inventory SET ${toCol} = ${toCol} + ? WHERE sku = ?`).run(trf.quantity, inv.sku);
        }
      }

      // Sync matching catalog_items row when SKU matches
      const matchSku = trfSku || (inv ? inv.sku : '');
      if (matchSku) {
        const cat = db.prepare('SELECT * FROM catalog_items WHERE UPPER(COALESCE(sku, \'\')) = UPPER(?) LIMIT 1').get(matchSku);
        if (cat) {
          if (fromCol) {
            db.prepare(`UPDATE catalog_items SET ${fromCol} = MAX(0, ${fromCol} - ?), updated_at = ? WHERE id = ?`).run(trf.quantity, nowTs, cat.id);
          }
          if (toCol) {
            db.prepare(`UPDATE catalog_items SET ${toCol} = ${toCol} + ?, updated_at = ? WHERE id = ?`).run(trf.quantity, nowTs, cat.id);
          }
        }
      }
    }
  });

  recordActivityAndNotify(req.user, {
    unit: 'Global',
    action: `traspaso.${status.toLowerCase().replace(/\s+/g, '_')}`,
    entityType: 'transfer',
    entityId: id,
    detail: `Traspaso ${id} (${trf.quantity}x ${trf.item_description}: ${trf.from_location} → ${trf.to_location}) cambió a estado: ${status}.`,
    sendEmail: true
  });

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

// =========================================================
// 13. LOGÍSTICA PRO: ESTADO EN VIVO, CHECKLIST, NOTAS, EVIDENCIA, INCIDENCIA & GASOLINA
// =========================================================
app.put('/api/entregas/:id/logistica', requireAuth, requirePermission('confirmarEntrega'), (req, res) => {
  const { id } = req.params;
  const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
  if (!ev) return res.status(404).json({ ok: false, error: 'Evento no encontrado.' });

  const b = req.body || {};
  const assignedDriver = b.assignedDriver ?? ev.assigned_driver;
  const deliveryStatus = b.deliveryStatus ?? ev.delivery_status;
  const clientPhone = b.clientPhone ?? ev.client_phone;
  const clientConfirmedHome = b.clientConfirmedHome !== undefined ? (b.clientConfirmedHome ? 1 : 0) : ev.client_confirmed_home;
  const checklistJson = Array.isArray(b.checklist) ? JSON.stringify(b.checklist) : ev.checklist_json;
  const balanceCollected = b.balanceCollected !== undefined ? (b.balanceCollected ? 1 : 0) : ev.balance_collected;
  const balancePaymentMethod = b.balancePaymentMethod ?? ev.balance_payment_method;
  const pickupLocation = b.pickup_location ?? b.pickupLocation ?? ev.pickup_location ?? '';

  db.prepare(`
    UPDATE calendar_events SET
      assigned_driver = ?, delivery_status = ?, client_phone = ?,
      client_confirmed_home = ?, checklist_json = ?,
      balance_collected = ?, balance_payment_method = ?, pickup_location = ?
    WHERE id = ?
  `).run(assignedDriver, deliveryStatus, clientPhone, clientConfirmedHome, checklistJson, balanceCollected, balancePaymentMethod, pickupLocation, id);

  if (b.deliveryStatus && b.deliveryStatus !== ev.delivery_status) {
    recordActivityAndNotify(req.user, {
      unit: ev.unit,
      action: 'entrega.estado.actualizado',
      entityType: 'delivery',
      entityId: id,
      detail: `Entrega ${id} (${ev.client}) cambió a "${deliveryStatus}" | Chofer: ${assignedDriver} | Cliente confirmó en casa: ${clientConfirmedHome ? 'Sí' : 'Pendiente'}`,
      sendEmail: ['En Ruta', 'Incidencia / Nadie en Domicilio'].includes(deliveryStatus)
    });
  }

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

app.post('/api/entregas/:id/nota', requireAuth, (req, res) => {
  const { id } = req.params;
  const note = String(req.body?.note || '').trim();
  if (!note) return res.status(400).json({ ok: false, error: 'Escribe un comentario.' });
  const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
  if (!ev) return res.status(404).json({ ok: false, error: 'Pedido no encontrado.' });

  db.prepare(`INSERT INTO order_notes (event_id, username, user_display_name, note, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, req.user.username, req.user.display_name, note, new Date().toISOString());

  recordActivityAndNotify(req.user, {
    unit: ev.unit,
    action: 'pedido.nota_interna',
    entityType: 'delivery',
    entityId: id,
    detail: `Nota interna en ${id} (${ev.client}) por ${req.user.display_name}: "${note}"`,
    sendEmail: false
  });

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

app.post('/api/entregas/:id/evidencia', requireAuth, requirePermission('confirmarEntrega'), upload.single('foto'), async (req, res) => {
  const { id } = req.params;
  const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
  if (!ev) return res.status(404).json({ ok: false, error: 'Entrega no encontrada.' });
  if (!req.file) return res.status(400).json({ ok: false, error: 'Selecciona o toma una foto de evidencia.' });

  const localUrl = `/uploads/${req.file.filename}`;
  await uploadToGoogleDrive(req.file.path, `EVIDENCIA_${id}_${req.file.originalname}`, req.file.mimetype, ev.unit, false);
  db.prepare('UPDATE calendar_events SET delivery_photo_url = ? WHERE id = ?').run(localUrl, id);

  recordActivityAndNotify(req.user, {
    unit: ev.unit,
    action: 'entrega.foto_evidencia',
    entityType: 'delivery',
    entityId: id,
    detail: `${req.user.display_name} subió foto de evidencia del mueble entregado para ${ev.client} (${id}).`,
    sendEmail: false
  });

  res.json({ ok: true, photoUrl: localUrl, state: buildFrontendState(req.user) });
});

app.post('/api/entregas/:id/incidencia', requireAuth, requirePermission('confirmarEntrega'), upload.single('foto'), async (req, res) => {
  const { id } = req.params;
  const ev = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
  if (!ev) return res.status(404).json({ ok: false, error: 'Entrega no encontrada.' });
  const reason = String(req.body?.reason || 'Nadie en el domicilio al llegar').trim();

  let photoUrl = '';
  if (req.file) {
    photoUrl = `/uploads/${req.file.filename}`;
    await uploadToGoogleDrive(req.file.path, `INCIDENCIA_${id}_${req.file.originalname}`, req.file.mimetype, ev.unit, false);
  }

  db.prepare(`UPDATE calendar_events SET delivery_status = 'Incidencia / Nadie en Domicilio', incident_reason = ?, incident_photo_url = ? WHERE id = ?`)
    .run(reason, photoUrl, id);
  db.prepare(`INSERT INTO order_notes (event_id, username, user_display_name, note, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, req.user.username, req.user.display_name, `🚨 INCIDENCIA REPORTADA: ${reason}`, new Date().toISOString());

  recordActivityAndNotify(req.user, {
    unit: ev.unit,
    action: 'entrega.incidencia',
    entityType: 'delivery',
    entityId: id,
    detail: `🚨 INCIDENCIA en entrega ${id} (${ev.client} · ${ev.address}) reportada por ${req.user.display_name}: ${reason}`,
    emailSubject: `[URGENTE INCIDENCIA] Entrega ${id} — ${ev.client}`,
    sendEmail: true
  });

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

// Registro de Gasolina y Kilometraje (Odómetro + Ticket + Cálculo km/L)
app.post(
  '/api/fuel',
  requireAuth,
  requireAnyPermission('copilotoChofer', 'gestionarCaja', 'verModoDueno', 'panelAdministracion'),
  upload.fields([{ name: 'odometer_photo', maxCount: 1 }, { name: 'receipt_photo', maxCount: 1 }]),
  async (req, res) => {
    try {
      const kmStart = Number(req.body?.km_start ?? 0);
      const kmEnd = Number(req.body?.km_end ?? 0);
      const liters = Number(req.body?.liters);
      const cost = Number(req.body?.cost ?? 0);
      const notes = String(req.body?.station_notes || '').trim();
      const vehicle = String(req.body?.vehicle || 'Nissan Pickup Caja Seca').trim();

      if (!Number.isFinite(kmStart) || !Number.isFinite(kmEnd) || kmStart < 0 || kmEnd < 0) {
        return res.status(400).json({ ok: false, error: 'Kilometraje inválido: usa valores numéricos >= 0.' });
      }
      if (kmEnd < kmStart) {
        return res.status(400).json({ ok: false, error: 'El odómetro final (km_end) no puede ser menor al inicial (km_start).' });
      }
      if (!Number.isFinite(liters) || liters <= 0) {
        return res.status(400).json({ ok: false, error: 'Los litros cargados (liters) deben ser mayores a 0.' });
      }
      if (!Number.isFinite(cost) || cost < 0) {
        return res.status(400).json({ ok: false, error: 'El costo de combustible (cost) debe ser >= 0.' });
      }

      const distance = Number((kmEnd - kmStart).toFixed(2));
      const kmPerLiter = distance > 0 ? Number((distance / liters).toFixed(2)) : 0;
      if (distance > 0 && (kmPerLiter > 35 || kmPerLiter < 1)) {
        return res.status(400).json({
          ok: false,
          error: `Rendimiento fuera de rango lógico (${kmPerLiter} km/L para ${distance} km y ${liters} L). Verifica odómetro y litros.`
        });
      }

      let odoUrl = '';
      let recUrl = '';
      const odoFile = req.files?.odometer_photo?.[0];
      const recFile = req.files?.receipt_photo?.[0];
      if (odoFile) {
        odoUrl = `/uploads/${odoFile.filename}`;
        await uploadToGoogleDrive(odoFile.path, `ODOMETRO_${req.user.username}_${odoFile.originalname}`, odoFile.mimetype, 'Matriz', false);
      }
      if (recFile) {
        recUrl = `/uploads/${recFile.filename}`;
        await uploadToGoogleDrive(recFile.path, `GASOLINA_${req.user.username}_${recFile.originalname}`, recFile.mimetype, 'Matriz', false);
      }

      const nowTs = getTlaxcalaTimestampStr();
      db.prepare(`
        INSERT INTO fuel_logs (driver_username, driver_name, vehicle, km_start, km_end, liters, cost, km_per_liter, station_notes, odometer_photo_url, receipt_photo_url, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(req.user.username, req.user.display_name, vehicle, kmStart, kmEnd, liters, cost, kmPerLiter, notes, odoUrl, recUrl, nowTs);

      recordActivityAndNotify(req.user, {
        unit: 'Logística',
        action: 'logistica.gasolina.registrada',
        entityType: 'fuel',
        entityId: req.user.username,
        detail: `Carga de gasolina por ${req.user.display_name} (${vehicle}): ${liters} L · $${cost.toLocaleString('es-MX')} MXN · Odómetro: ${kmStart} → ${kmEnd} km (${distance} km recorridos · Rendimiento: ${kmPerLiter || 'N/A'} km/L). ${notes}`,
        emailSubject: `[A.D.G. Gasolina] $${cost.toLocaleString('es-MX')} (${liters} L · ${kmPerLiter} km/L) — ${req.user.display_name}`,
        sendEmail: true
      });

      res.json({ ok: true, kmPerLiter, state: buildFrontendState(req.user) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// =========================================================
// 14. MOVIMIENTOS OCR, INVENTARIO, CAJA Y ENTREGAS FINALIZAR
// =========================================================
function coerceTransactionItemCategory(rawCat, desc = '') {
  const c = String(rawCat || '').trim();
  if (c === 'Muebles' || c === 'Artesanías') return c;
  if (/artesan|jarr|vel|maripos|elefant|cuadro|accesor|decor/i.test(c)) return 'Artesanías';
  if (/artesan/i.test(String(desc || ''))) return 'Artesanías';
  return 'Muebles';
}

app.post('/api/movimientos', requireAuth, requirePermission('subirNotas'), async (req, res) => {
  try {
    const tx = req.body;
    if (!tx || !Array.isArray(tx.items) || !tx.items.length) {
      return res.status(400).json({ ok: false, error: 'Partidas inválidas' });
    }

    const movementType = String(tx.movement_type || '').trim();
    if (!['Venta', 'Apartado', 'Entrada', 'Salida', 'Gasto'].includes(movementType)) {
      return res.status(400).json({ ok: false, error: 'Tipo de movimiento inválido.' });
    }

    if (movementType === 'Gasto' && !req.user.permisos?.gestionarCaja && !req.user.permisos?.verModoDueno) {
      return res.status(403).json({ ok: false, error: 'Acceso denegado: no tienes permiso para registrar gastos de caja.' });
    }

    const locationUnit = tx.location_unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
    const paymentMethod = ['Efectivo', 'Tarjeta', 'Transferencia'].includes(tx.payment_method) ? tx.payment_method : 'Efectivo';

    // Candado estricto de Precio de Tienda oficial para Vendedora Matriz (NO se puede saltar con price_verified_confirmed)
    let approvedAuthIds = [];
    if (['Venta', 'Apartado'].includes(movementType)) {
      const priceLock = evaluateMatrizPriceLock(req.user, tx.items);
      if (priceLock.locked) {
        return res.status(400).json({
          ok: false,
          error: 'Precio bloqueado: difiere del Precio de Tienda oficial o artículo no reconocido. Solicita autorización al Dueño.',
          priceLocked: true,
          requiresOwnerAuthorization: true,
          blockedItems: priceLock.blockedItems,
          verification: priceLock.verification
        });
      }
      approvedAuthIds = priceLock.approvedAuthIds;
      const approvedIdxSet = new Set(priceLock.approvedItemIndices || []);

      if (tx.price_verified_confirmed !== true) {
        const check = priceLock.verification || verifyItemsAgainstPriceList(tx.items);
        const hasUnapprovedIssues = check.results.some((r, idx) => {
          if (r.status === 'exact') return false;
          if (approvedIdxSet.has(idx)) return false;
          return true;
        });
        if (!check.allExact && hasUnapprovedIssues) {
          return res.status(400).json({
            ok: false,
            requiresConfirmation: true,
            verification: check,
            error: 'Verifica los costos con la LISTA DE PRECIOS ADG antes de agendar en el calendario. Confirma las dudas señaladas.'
          });
        }
      }
    }

    const normalizedItems = tx.items.map((it) => ({
      ...it,
      sku: String(it.sku || it.clave || '').trim(),
      description: String(it.description || '').trim(),
      category: coerceTransactionItemCategory(it.category, it.description),
      quantity: Math.max(1, Number(it.quantity) || 1),
      unit_price: Number(it.unit_price) || 0
    }));

    const txId = tx.id || nextEntityId('TX');
    const subMuebles = Number(normalizedItems.filter((i) => i.category === 'Muebles').reduce((s, i) => s + i.quantity * i.unit_price, 0).toFixed(2));
    const subArtesanias = Number(normalizedItems.filter((i) => i.category === 'Artesanías').reduce((s, i) => s + i.quantity * i.unit_price, 0).toFixed(2));
    const totalVenta = Number((subMuebles + subArtesanias).toFixed(2));

    let depositAmount = totalVenta;
    const rawDeposit = tx.deposit_amount;
    const isExplicitPartial = tx.partial_payment === true || tx.is_partial === true;
    if (movementType === 'Apartado') {
      depositAmount = Math.min(totalVenta, Math.max(0, Number(rawDeposit) || 0));
    } else if (movementType === 'Venta') {
      if (isExplicitPartial) {
        depositAmount = Math.min(totalVenta, Math.max(0, Number(rawDeposit) || 0));
      } else if (rawDeposit === '' || rawDeposit === null || rawDeposit === undefined || !Number.isFinite(Number(rawDeposit)) || Number(rawDeposit) <= 0) {
        depositAmount = totalVenta;
      } else {
        depositAmount = Math.min(totalVenta, Number(rawDeposit));
      }
    }
    const balanceDue = Number(Math.max(0, totalVenta - depositAmount).toFixed(2));
    const noteNumber = (tx.note_number || '').trim();
    const clientPhone = String(tx.client_phone || tx.phone || '').trim();
    const decoracionDetalle = (tx.decoracion_detalle || '').trim();
    const nowTs = getTlaxcalaTimestampStr();
    const txTimestamp = (tx.timestamp && String(tx.timestamp).trim()) || nowTs;

    const explicitOrigin = String(tx.pickup_location || tx.scheduling?.pickup_location || tx.scheduling?.ubicacionOrigen || '').trim();
    const hasSpecialExplicitOrigin = /bodega|atotonilco|tlaloc|msf|san francisco|taller/i.test(explicitOrigin);
    const pickupLocation = hasSpecialExplicitOrigin
      ? normalizePickupLabel(explicitOrigin, locationUnit)
      : resolvePickupLocation(normalizedItems[0], locationUnit);
    const originLoc = explicitOrigin || pickupLocation;

    const eventsToSync = [];

    runTransaction(() => {
      db.prepare(`
        INSERT INTO transactions (
          id, timestamp, receipt_image_url, location_unit, client, movement_type,
          payment_method, subtotal_muebles, subtotal_artesanias, total_venta,
          deposit_amount, note_number, layaway_date, layaway_due_date, decoracion_detalle,
          requires_delivery, delivery_date, delivery_address, origin_location, special_dispatch, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        txId, txTimestamp, tx.receipt_image_url || `gdrive://${locationUnit.toLowerCase()}/notas/${txId}.jpg`,
        locationUnit, tx.client || 'Cliente Mostrador',
        movementType, paymentMethod, subMuebles, subArtesanias, totalVenta,
        depositAmount, noteNumber || null, tx.layaway_date || null, tx.layaway_due_date || null, decoracionDetalle || null,
        tx.scheduling?.requires_delivery ? 1 : 0,
        tx.scheduling?.delivery_date || null,
        tx.scheduling?.delivery_address || null,
        originLoc,
        tx.scheduling?.requiereDespachoEspecial ? 1 : 0,
        req.user.username
      );

      const insItem = db.prepare(`INSERT INTO transaction_items (transaction_id, category, description, quantity, unit_price) VALUES (?, ?, ?, ?, ?)`);
      const stockCol = locationUnit === 'Matriz' ? 'stock_matriz' : 'stock_sucursal';

      for (const it of normalizedItems) {
        insItem.run(txId, it.category, it.description, it.quantity, it.unit_price);

        if (movementType !== 'Gasto' && movementType !== 'Apartado') {
          let existing = null;
          if (it.sku) {
            existing = db.prepare(`SELECT sku FROM inventory WHERE UPPER(sku) = UPPER(?)`).get(it.sku);
          }
          if (!existing && it.description) {
            existing = db.prepare(`SELECT sku FROM inventory WHERE LOWER(description) = LOWER(?)`).get(it.description);
          }
          if (!existing) {
            const totalInv = db.prepare('SELECT COUNT(*) AS c FROM inventory').get().c;
            const newSku = it.sku || ((it.category === 'Muebles' ? 'MUE-' : 'ART-') + String(totalInv + 1).padStart(3, '0') + '-' + Date.now().toString().slice(-3));
            const initM = locationUnit === 'Matriz' && movementType === 'Entrada' ? it.quantity : 0;
            const initS = locationUnit === 'Sucursal' && movementType === 'Entrada' ? it.quantity : 0;
            db.prepare(`
              INSERT INTO inventory (sku, description, category, stock_matriz, stock_sucursal, stock_bodega, stock_tlaloc, unit_price, min_stock)
              VALUES (?, ?, ?, ?, ?, 0, 0, ?, 2)
            `).run(newSku, it.description, it.category, initM, initS, it.unit_price);
          } else {
            const delta = movementType === 'Entrada' ? it.quantity : -it.quantity;
            db.prepare(`UPDATE inventory SET ${stockCol} = MAX(0, ${stockCol} + ?) WHERE sku = ?`).run(delta, existing.sku);
          }
        }
      }

      consumeApprovedDiscountAuthorizations(approvedAuthIds, txId);

      if (['Venta', 'Apartado'].includes(movementType)) {
        autoQueueWorkshopReplenishments({
          transactionId: txId,
          noteNumber,
          saleUnit: locationUnit,
          items: normalizedItems,
          client: tx.client || 'Cliente Mostrador',
          createdBy: req.user.username,
          createdByRole: req.user.role
        });
      }

      const summary = normalizedItems.map((i) => `${i.quantity}x ${i.description}`).join(', ');
      const explicitVol = Number(tx.cargo?.volumenM3 ?? tx.cargo_volume_m3);
      const explicitLen = Number(tx.cargo?.largoM ?? tx.cargo_length_m);
      const explicitHgt = Number(tx.cargo?.altoM ?? tx.cargo_height_m);
      const vol = Number.isFinite(explicitVol) && explicitVol > 0 ? explicitVol : 0;
      const len = Number.isFinite(explicitLen) && explicitLen > 0 ? explicitLen : 0;
      const hgt = Number.isFinite(explicitHgt) && explicitHgt > 0 ? explicitHgt : 0;

      let evType = null;
      let evDate = txTimestamp.slice(0, 10) || getTlaxcalaDateStr();
      let evAddr = resolveOriginAddress(locationUnit);
      if (movementType === 'Entrada') evType = 'Entrada';
      else if (movementType === 'Salida') evType = 'Salida';
      else if (movementType === 'Venta' || movementType === 'Apartado') {
        if (tx.scheduling?.requires_delivery) {
          evType = 'Entrega';
          evDate = tx.scheduling.delivery_date || evDate;
          evAddr = tx.scheduling.delivery_address || 'Dirección por confirmar';
        } else if (movementType === 'Venta') {
          evType = 'Salida';
        }
      }

      if (evType) {
        const evId = nextEntityId('EV');
        const evObj = {
          id: evId, unit: locationUnit, type: evType, date: evDate,
          title: `${evType}${noteNumber ? ' (' + noteNumber + ')' : ''}: ${summary}`,
          client: tx.client || 'Cliente', address: evAddr, amount: totalVenta, deposit_amount: depositAmount,
          note_number: noteNumber, decoracion_detalle: decoracionDetalle, receipt_image_url: tx.receipt_image_url || '',
          dispatch_origin: originLoc, pickup_location: pickupLocation
        };
        db.prepare(`
          INSERT INTO calendar_events (
            id, unit, type, date, title, client, address, amount, deposit_amount, note_number,
            decoracion_detalle, receipt_image_url, transaction_id, dispatch_origin, pickup_location,
            special_dispatch, client_phone, cargo_volume_m3, cargo_length_m, cargo_height_m,
            checklist_json, balance_to_collect
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          evObj.id, evObj.unit, evObj.type, evObj.date, evObj.title, evObj.client, evObj.address,
          evObj.amount, evObj.deposit_amount, evObj.note_number, evObj.decoracion_detalle,
          evObj.receipt_image_url, txId, evObj.dispatch_origin, evObj.pickup_location,
          tx.scheduling?.requiereDespachoEspecial ? 1 : 0, clientPhone,
          vol, len, hgt, defaultChecklistForTitle(summary, decoracionDetalle), balanceDue
        );
        eventsToSync.push(evObj);
        db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
          nowTs, locationUnit, 'ical.sync.created', `${evId} (${evType} ${evDate}) -> ${evObj.receipt_image_url}`
        );
      }
    });

    let gcalSync = { synced: false };
    for (const ev of eventsToSync) {
      const r = await syncEventToGoogleCalendar(ev);
      if (r.synced) gcalSync = r;
    }

    recordActivityAndNotify(req.user, {
      unit: locationUnit,
      action: `movimiento.${movementType.toLowerCase()}`,
      entityType: 'transaction',
      entityId: txId,
      detail: `${movementType} ${noteNumber || txId} | Cliente: ${tx.client || 'Mostrador'} | Total: $${totalVenta.toLocaleString('es-MX')} | Pago: ${paymentMethod}`,
      sendEmail: true
    });

    res.json({ ok: true, id: txId, total_venta: totalVenta, deposit_amount: depositAmount, balance_due: balanceDue, pickup_location: pickupLocation, gcalSync, state: buildFrontendState(req.user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/calendar/config', requireAuth, (_req, res) => {
  res.json({
    ok: true,
    calendarId: UNIFIED_GOOGLE_CALENDAR_ID,
    icsUrl: UNIFIED_GOOGLE_CALENDAR_ICS_URL,
    embedUrl: UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
    writeConfigured: !!serviceAccountMeta.loaded,
    lastSync: lastGoogleCalendarSync
  });
});

async function handleUnifiedCalendarSync(req, res) {
  const { unit } = req.body || {};
  const targetUnit = unit === 'Matriz' || unit === 'Sucursal' ? unit : 'Consolidado';
  const syncResult = await syncAllWithUnifiedGoogleCalendar(unit === 'Matriz' || unit === 'Sucursal' ? unit : null);

  const summaryDetail = syncResult.pull.ok
    ? `Google Calendar unificado sincronizado vía ${syncResult.pull.source || 'ics'} (${syncResult.pull.totalInFeed} en agenda, ${syncResult.pull.imported} importados, ${syncResult.pushed} enviados a GCal)`
    : `Sincronización falló: ${syncResult.pull.error} (${syncResult.pushed} enviados a GCal)`;

  db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
    getTlaxcalaTimestampStr(),
    targetUnit,
    syncResult.pull.ok ? 'gcal.sync.ok' : 'gcal.sync.error',
    summaryDetail
  );
  recordActivityAndNotify(req.user, {
    unit: targetUnit,
    action: 'agenda.webhook.sync',
    entityType: 'calendar',
    entityId: UNIFIED_GOOGLE_CALENDAR_ID,
    detail: summaryDetail,
    sendEmail: false
  });
  res.json({ ok: true, syncResult, state: buildFrontendState(req.user) });
}

app.post('/api/webhooks/sync', requireAuth, requireAnyPermission('gestionarCaja', 'verModoDueno', 'panelAdministracion', 'verCalendarioOperativo'), handleUnifiedCalendarSync);
app.post('/api/calendar/sync-ics', requireAuth, requireAnyPermission('verCalendarioOperativo', 'moduloCaptura', 'gestionarCaja', 'verModoDueno', 'panelAdministracion'), handleUnifiedCalendarSync);

app.post('/api/inventario/ajustar', requireAuth, requirePermission('verInventarioAmbasTiendas'), (req, res) => {
  const { sku, delta, unit, date } = req.body || {};
  const rawUnit = String(unit || 'Matriz').trim();
  const unitMap = {
    Matriz: { targetUnit: 'Matriz', eventUnit: 'Matriz', stockCol: 'stock_matriz', origin: BRANCH_LOCATIONS.Matriz.name },
    Sucursal: { targetUnit: 'Sucursal', eventUnit: 'Sucursal', stockCol: 'stock_sucursal', origin: BRANCH_LOCATIONS.Sucursal.name },
    Bodega: { targetUnit: 'Bodega', eventUnit: 'Matriz', stockCol: 'stock_bodega', origin: BRANCH_LOCATIONS.Bodega.name },
    Tlaloc: { targetUnit: 'Tlaloc', eventUnit: 'Matriz', stockCol: 'stock_tlaloc', origin: BRANCH_LOCATIONS.Tlaloc.name }
  };
  const cfg = unitMap[rawUnit] || unitMap.Matriz;
  const item = db.prepare('SELECT * FROM inventory WHERE sku = ?').get(sku);
  if (!item) return res.status(404).json({ ok: false, error: 'SKU no encontrado' });

  const d = Number(delta) || 0;
  if (d < 0 && Number(item[cfg.stockCol] || 0) <= 0) {
    return res.status(400).json({ ok: false, error: `Sin stock disponible en ${cfg.targetUnit} para ${item.description}.` });
  }

  const effectiveDate = date || getTlaxcalaDateStr();
  runTransaction(() => {
    db.prepare(`UPDATE inventory SET ${cfg.stockCol} = MAX(0, ${cfg.stockCol} + ?) WHERE sku = ?`).run(d, sku);
    const evId = nextEntityId('EV');
    db.prepare(`
      INSERT INTO calendar_events (
        id, unit, type, date, title, client, address, amount, receipt_image_url, transaction_id, dispatch_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      evId, cfg.eventUnit, d > 0 ? 'Entrada' : 'Salida', effectiveDate,
      `${d > 0 ? 'Entrada' : 'Salida'} rápida (${cfg.targetUnit}): ${Math.abs(d)}x ${item.description}`,
      'Ajuste de Inventario', resolveOriginAddress(cfg.origin), item.unit_price,
      `gdrive://${cfg.targetUnit.toLowerCase()}/ajustes/${sku}.jpg`, 'AJUSTE', cfg.origin
    );
  });

  recordActivityAndNotify(req.user, {
    unit: cfg.targetUnit,
    action: 'inventario.ajuste',
    entityType: 'inventory',
    entityId: sku,
    detail: `Ajuste ${d > 0 ? '+' + d : d} en ${cfg.targetUnit}: ${item.description} (${sku})`,
    sendEmail: true
  });

  res.json({ ok: true, state: buildFrontendState(req.user) });
});

app.put('/api/caja/arqueo', requireAuth, requirePermission('gestionarCaja'), (req, res) => {
  const { unit, date, fondo_inicial, efectivo_contado } = req.body || {};
  const targetUnit = unit === 'Sucursal' ? 'Sucursal' : 'Matriz';
  const targetDate = date || getTlaxcalaDateStr();
  const fondo = Math.max(0, Number(fondo_inicial) || 0);
  const contado = (efectivo_contado === '' || efectivo_contado === null || efectivo_contado === undefined) ? null : Number(efectivo_contado);

  db.prepare(`
    INSERT INTO cash_register_days (unit, date, fondo_inicial, efectivo_contado)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(unit, date) DO UPDATE SET
      fondo_inicial = excluded.fondo_inicial,
      efectivo_contado = excluded.efectivo_contado
  `).run(targetUnit, targetDate, fondo, contado);

  res.json({ ok: true });
});

app.post('/api/entregas/:id/finalizar', requireAuth, requirePermission('confirmarEntrega'), async (req, res) => {
  const { id } = req.params;
  const { satisfactionRating, satisfactionComment, clientEmail, signatureDataUrl, marbleClauseAccepted, balanceCollected, balancePaymentMethod } = req.body || {};

  const ev = db.prepare(`SELECT * FROM calendar_events WHERE id = ? AND type = 'Entrega'`).get(id);
  if (!ev) return res.status(404).json({ ok: false, error: 'Entrega no encontrada' });

  if (Number(ev.balance_to_collect) > 0 && !balanceCollected && !ev.balance_collected) {
    return res.status(400).json({
      ok: false,
      error: `Esta entrega tiene un saldo pendiente por cobrar de $${Number(ev.balance_to_collect).toLocaleString('es-MX')}. Confirma el cobro antes de finalizar.`
    });
  }

  const esComedor = /comedor/i.test(ev.title || '');
  if (esComedor && !marbleClauseAccepted) {
    return res.status(400).json({
      ok: false,
      error: 'Alerta obligatoria: el cliente debe leer y aceptar la cláusula de no responsabilidad por daños y mal uso del mármol.'
    });
  }
  if (!signatureDataUrl || !clientEmail) {
    return res.status(400).json({ ok: false, error: 'Se requiere firma digital y correo del cliente.' });
  }
  const sigStr = String(signatureDataUrl).trim();
  if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=\s]+$/i.test(sigStr)) {
    return res.status(400).json({ ok: false, error: 'Formato de firma digital inválido (se requiere data:image/png|jpeg|webp|gif;base64,...).' });
  }

  const deliveredAt = getTlaxcalaTimestampStr().replace('T', ' ');
  const ratingSafe = Math.min(5, Math.max(1, Number(satisfactionRating) || 5));
  const payMethodSafe = balancePaymentMethod || ev.balance_payment_method || '';
  db.prepare(`
    UPDATE calendar_events SET
      delivered = 1, delivery_status = 'Entregado',
      delivered_at = ?, delivered_by = ?, client_email = ?,
      satisfaction_rating = ?, satisfaction_comment = ?,
      marble_clause_accepted = ?, signature_data_url = ?,
      balance_collected = ?, balance_payment_method = ?
    WHERE id = ?
  `).run(
    deliveredAt, req.user.display_name, clientEmail,
    ratingSafe, satisfactionComment || '',
    marbleClauseAccepted ? 1 : 0, sigStr,
    (balanceCollected || ev.balance_collected) ? 1 : 0,
    payMethodSafe,
    id
  );

  const htmlProof = `
    <h2>Comprobante de Entrega — A.D.G. Muebles &amp; Artesanías</h2>
    <p><strong>Cliente:</strong> ${escapeHtml(ev.client)}</p>
    <p><strong>Entregado por:</strong> ${escapeHtml(req.user.display_name)}</p>
    <p><strong>Artículos:</strong> ${escapeHtml(ev.title)}</p>
    ${ev.decoracion_detalle ? `<p><strong>Decoración:</strong> ${escapeHtml(ev.decoracion_detalle)}</p>` : ''}
    ${Number(ev.balance_to_collect) > 0 ? `<p><strong>Saldo cobrado al entregar:</strong> $${Number(ev.balance_to_collect).toLocaleString('es-MX')} (${escapeHtml(payMethodSafe || 'Efectivo')})</p>` : ''}
    <p><strong>Fecha de entrega:</strong> ${escapeHtml(deliveredAt)}</p>
    <p><strong>Satisfacción:</strong> ${ratingSafe}/5 estrellas</p>
    ${esComedor ? `<p style="background:#fef3c7;padding:10px;border:1px solid #f59e0b;"><strong>Cláusula de Mármol Aceptada:</strong> No nos hacemos responsables por daños y mal uso del mármol, ya que se puede manchar fácilmente.</p>` : ''}
    <p><strong>Firma de conformidad:</strong></p>
    <img src="${escapeHtml(sigStr)}" alt="Firma" style="max-width:360px;border:1px solid #ccc;" />
  `;

  const emailStatus = await sendNotificationEmail({
    to: clientEmail,
    cc: REPORT_COPY_EMAIL,
    subject: `Comprobante de Entrega Firmado — ${ev.client} (${ev.id})`,
    html: htmlProof
  });

  db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, ?, ?)`).run(
    getTlaxcalaTimestampStr(), ev.unit, 'delivery.email.dispatched',
    `Formato firmado de ${ev.client} (${ratingSafe}/5 ★) -> ${clientEmail} + copia ${REPORT_COPY_EMAIL} [${emailStatus}]`
  );

  recordActivityAndNotify(req.user, {
    unit: ev.unit,
    action: 'entrega.finalizada',
    entityType: 'delivery',
    entityId: id,
    detail: `Entrega finalizada para ${ev.client} (${ev.title}) · ${ratingSafe}/5 ★ · Saldo cobrado: $${Number(ev.balance_to_collect || 0).toLocaleString('es-MX')} · Correo: ${clientEmail} + copia ${REPORT_COPY_EMAIL} [${emailStatus}]`,
    sendEmail: false
  });

  res.json({ ok: true, id, deliveredAt, emailStatus, state: buildFrontendState(req.user) });
});

app.post('/api/cierre', requireAuth, requirePermission('verReportesFinancieros'), (req, res) => {
  const unit = (req.body && req.body.unit) || 'Consolidado';
  const today = getTlaxcalaDateStr();
  db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, ?, 'cierre.diario.0000', ?)`).run(
    getTlaxcalaTimestampStr(), unit, `Cierre manual ejecutado para ${unit} (${today})`
  );
  recordActivityAndNotify(req.user, {
    unit,
    action: 'caja.cierre_diario',
    entityType: 'report',
    entityId: today,
    detail: `Cierre de jornada 00:00 ejecutado por ${req.user.display_name} para ${unit} (${today}).`,
    sendEmail: true
  });
  res.json({ ok: true, state: buildFrontendState(req.user) });
});

// Registro de crons en zona horaria Tlaxcala (America/Mexico_City) con apagado limpio para pruebas
const scheduledCrons = [];
const agentsBridge = {};

function stopAllCrons() {
  for (const task of scheduledCrons) {
    try { if (task && typeof task.stop === 'function') task.stop(); } catch (_) {}
  }
  scheduledCrons.length = 0;
  if (typeof agentsBridge.stopAllCrons === 'function') {
    try { agentsBridge.stopAllCrons(); } catch (_) {}
  }
  if (typeof cron.getTasks === 'function') {
    try {
      const tasks = cron.getTasks();
      if (tasks && typeof tasks.forEach === 'function') {
        tasks.forEach((task) => {
          try { if (task && typeof task.stop === 'function') task.stop(); } catch (_) {}
        });
      }
    } catch (_) {}
  }
}

if (process.env.DISABLE_CRON !== '1') {
  // Cron 9:00 AM diario (hora Tlaxcala): Alerta automática de apartados próximos a vencer (3 días o vencidos)
  scheduledCrons.push(cron.schedule('0 9 * * *', () => {
    const expiring = getExpiringLayaways();
    if (!expiring.length) return;
    const listHtml = expiring.map((e) => `<li><strong>${escapeHtml(e.layaway_note_no || e.id)}</strong> — ${escapeHtml(e.title)} (${escapeHtml(e.layaway_client)}) · Vence: ${escapeHtml(e.layaway_due_date)} · Saldo: $${e.balance.toLocaleString('es-MX')}</li>`).join('');
    recordActivityAndNotify(null, {
      unit: 'Global',
      action: 'apartados.alerta_vencimiento',
      entityType: 'system',
      entityId: getTlaxcalaDateStr(),
      detail: `Alerta 9:00 AM: ${expiring.length} apartado(s) vencidos o por vencer en los próximos 3 días.`,
      emailSubject: `[A.D.G. ALERTA] ${expiring.length} Apartado(s) por vencer o vencidos`,
      emailHtml: `<h2>Alerta de Apartados por Vencer — A.D.G. Muebles &amp; Artesanías</h2><ul>${listHtml}</ul>`,
      sendEmail: true
    });
  }, { timezone: 'America/Mexico_City' }));

  scheduledCrons.push(cron.schedule('0 0 * * *', () => {
    const today = getTlaxcalaDateStr();
    db.prepare(`INSERT INTO webhook_logs (created_at, unit, event_name, detail) VALUES (?, 'Consolidado', 'cierre.diario.0000', ?)`).run(
      getTlaxcalaTimestampStr(), `Cierre automático ejecutado para jornada ${today}`
    );
  }, { timezone: 'America/Mexico_City' }));

  // Sincronización periódica automática cada 15 minutos con Google Calendar unificado (.ics o API Cuenta de Servicio)
  scheduledCrons.push(cron.schedule('*/15 * * * *', () => {
    syncFromUnifiedGoogleCalendarIcs().catch(() => {});
  }, { timezone: 'America/Mexico_City' }));
}

const sharedDeps = {
  db,
  runTransaction,
  requireAuth,
  requirePermission,
  requireAnyPermission,
  upload,
  recordActivityAndNotify,
  buildFrontendState,
  getPriceList: () => ADG_PRICE_LIST,
  setPriceList: (next) => { ADG_PRICE_LIST = next; },
  matchOfficialPriceItem,
  getMatrizPriceTolerance,
  findBestPriceListMatches,
  verifyItemsAgainstPriceList,
  detectPriceAnomalies,
  getExpiringLayaways,
  resolvePickupLocation,
  escapeHtml,
  aiClient,
  excelExport,
  agentsBridge,
  autoQueueWorkshopReplenishments,
  canUserSeeAction,
  getTlaxcalaDateStr,
  getTlaxcalaTimestampStr,
  BRANCH_LOCATIONS,
  DRIVER_VEHICLE,
  sendNotificationEmail,
  dispatchWebPushForEvent,
  syncEventToGoogleCalendar,
  syncFromUnifiedGoogleCalendarIcs,
  syncAllWithUnifiedGoogleCalendar,
  UNIFIED_GOOGLE_CALENDAR_ID,
  UNIFIED_GOOGLE_CALENDAR_ICS_URL,
  UNIFIED_GOOGLE_CALENDAR_EMBED_URL,
  uploadToGoogleDrive,
  getGoogleAuthClient: () => googleAuthClient,
  REPORT_COPY_EMAIL,
  resolveOriginAddress,
  extraerDatosLogisticosOCR,
  defaultChecklistForTitle
};

Object.assign(app.locals, {
  matchOfficialPriceItem,
  getMatrizPriceTolerance,
  getTlaxcalaDateStr,
  getTlaxcalaTimestampStr,
  getExpiringLayaways,
  resolvePickupLocation,
  escapeHtml
});

// Rutas de Catálogo Público, Checkout de Clientes, Alertas SendGrid y Google Calendar
require('./server_checkout_routes')(app, sharedDeps);

// Rutas v5 Pro: Modo Dueño, Jarvis ADG v2, Agentes 24/7, Asesor IA Público y Perfiles Especializados
require('./server_owner_routes')(app, sharedDeps);
require('./server_agents_engine')(app, sharedDeps);

// Normalize untouched legacy seed tolerance on agente_matriz (50 -> 0 exact Precio de Tienda) without overwriting admin edits
try {
  const matRow = db.prepare("SELECT thresholds_json, created_at, updated_at FROM agent_configs WHERE agent_id = 'agente_matriz'").get();
  if (matRow && matRow.created_at === matRow.updated_at && matRow.thresholds_json) {
    const parsed = JSON.parse(matRow.thresholds_json);
    if (parsed && Number(parsed.priceToleranceMxn) === 50) {
      parsed.priceToleranceMxn = 0;
      db.prepare("UPDATE agent_configs SET thresholds_json = ? WHERE agent_id = 'agente_matriz'").run(JSON.stringify(parsed));
    }
  }
} catch (_) {}

require('./server_public_ai_routes')(app, sharedDeps);

const roleProfilesRoutesPath = path.join(__dirname, 'server_role_profiles_routes.js');
if (fs.existsSync(roleProfilesRoutesPath)) {
  require('./server_role_profiles_routes')(app, sharedDeps);
}

// Pipeline Automático de Orden de Entrega A4 (Foto Nota -> Gemini JSON + Maps + Calendar + PDF Táctil)
const deliveryOrderRoutesPath = path.join(__dirname, 'server_delivery_order_routes.js');
if (fs.existsSync(deliveryOrderRoutesPath)) {
  require('./server_delivery_order_routes')(app, sharedDeps);
}

// Módulo de Auditoría Financiera y Cruce Sucursal (Excel Semanas 45-51 + Correos adgsucursal)
const auditRoutesPath = path.join(__dirname, 'server_audit_routes.js');
if (fs.existsSync(auditRoutesPath)) {
  require('./server_audit_routes')(app, sharedDeps);
}

// Centro diario de Precios de Tienda, Catálogos de Salas (PDF) e Inventarios Bodega/MSF (Solo Admin)
const referenceDocsPath = path.join(__dirname, 'server_reference_docs.js');
if (fs.existsSync(referenceDocsPath)) {
  require('./server_reference_docs')(app, sharedDeps);
}

// Sincronización en vivo Google Drive <-> Catálogo Público (solo carpetas compartidas designadas)
let driveCatalogSync = null;
const driveCatalogSyncPath = path.join(__dirname, 'server_drive_catalog_sync.js');
if (fs.existsSync(driveCatalogSyncPath)) {
  driveCatalogSync = require('./server_drive_catalog_sync')(app, sharedDeps);
  if (driveCatalogSync && typeof driveCatalogSync.syncCatalogFromGoogleDrive === 'function' && process.env.DISABLE_CRON !== '1') {
    scheduledCrons.push(cron.schedule('*/10 * * * *', () => {
      driveCatalogSync.syncCatalogFromGoogleDrive('cron_10m').catch((err) => {
        console.warn('[Drive Catalog Sync Cron]', err.message);
      });
    }, { timezone: 'America/Mexico_City' }));
  }
}

// Friendly JSON error handler for multer file upload validation / size errors
app.use((err, _req, res, next) => {
  if (!err) return next();
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE'
      ? 'El archivo supera el límite máximo permitido de 10 MB.'
      : `Error al subir archivo: ${err.message}`;
    return res.status(400).json({ ok: false, error: msg, code: err.code });
  }
  if (err.code === 'INVALID_FILE_TYPE' || err.status === 400) {
    return res.status(400).json({ ok: false, error: err.message || 'Archivo inválido.', code: err.code || 'BAD_REQUEST' });
  }
  return res.status(err.status || 500).json({ ok: false, error: err.message || 'Error interno del servidor.' });
});

if (process.env.DISABLE_CRON === '1') {
  stopAllCrons();
}

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Servidor A.D.G. Muebles & Artesanías v5 Pro (Modo Dueño + Agentes 24/7 + Perfiles Especializados + Catálogo 3.0 + Orden A4 + CAPTURA) activo en http://localhost:${PORT}`);
    if (process.env.DISABLE_CRON !== '1') {
      setTimeout(() => { syncFromUnifiedGoogleCalendarIcs().catch(() => {}); }, 2500);
      if (driveCatalogSync && typeof driveCatalogSync.syncCatalogFromGoogleDrive === 'function') {
        setTimeout(() => { driveCatalogSync.syncCatalogFromGoogleDrive('boot').catch(() => {}); }, 8000);
      }
    }
  });
}

module.exports = {
  app,
  db,
  stopAllCrons,
  aiClient,
  excelExport,
  agentsBridge,
  canUserSeeAction,
  resolveNotificationUrl,
  recordActivityAndNotify,
  autoQueueWorkshopReplenishments,
  matchOfficialPriceItem,
  getMatrizPriceTolerance,
  findBestPriceListMatches,
  verifyItemsAgainstPriceList,
  evaluateMatrizPriceLock,
  detectPriceAnomalies,
  getPriceList: () => ADG_PRICE_LIST,
  setPriceList: (next) => { ADG_PRICE_LIST = next; },
  getTlaxcalaDateStr,
  getTlaxcalaTimestampStr,
  getExpiringLayaways,
  resolvePickupLocation,
  escapeHtml,
  BRANCH_LOCATIONS,
  DRIVER_VEHICLE,
  requireAuth,
  requirePermission,
  requireAnyPermission,
  parseIcsEvents,
  syncFromUnifiedGoogleCalendarIcs,
  syncAllWithUnifiedGoogleCalendar,
  UNIFIED_GOOGLE_CALENDAR_ID,
  UNIFIED_GOOGLE_CALENDAR_ICS_URL,
  UNIFIED_GOOGLE_CALENDAR_EMBED_URL
};
