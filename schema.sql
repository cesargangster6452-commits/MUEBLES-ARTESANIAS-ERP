-- Esquema relacional para A.D.G. Muebles & Artesanías ERP (v3 - Logística Pro)

CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'Global',
  permissions_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inventory (
  sku TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Muebles', 'Artesanías')),
  stock_matriz INTEGER NOT NULL DEFAULT 0,
  stock_sucursal INTEGER NOT NULL DEFAULT 0,
  unit_price REAL NOT NULL DEFAULT 0,
  min_stock INTEGER NOT NULL DEFAULT 2,
  cost_price REAL NOT NULL DEFAULT 0,
  stock_bodega INTEGER NOT NULL DEFAULT 0,
  stock_tlaloc INTEGER NOT NULL DEFAULT 0,
  location_note TEXT DEFAULT '',
  weight_kg REAL DEFAULT 0,
  volume_m3 REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS catalog_items (
  id TEXT PRIMARY KEY,
  sku TEXT,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Muebles',
  description TEXT DEFAULT '',
  price REAL NOT NULL DEFAULT 0,
  stock_matriz INTEGER NOT NULL DEFAULT 1,
  stock_sucursal INTEGER NOT NULL DEFAULT 0,
  stock_bodega INTEGER NOT NULL DEFAULT 0,
  stock_tlaloc INTEGER NOT NULL DEFAULT 0,
  pickup_location TEXT DEFAULT '',
  image_url TEXT NOT NULL,
  folder_status TEXT NOT NULL DEFAULT 'Disponible' CHECK (folder_status IN ('Disponible', 'Apartado', 'Vendido')),
  layaway_note_no TEXT,
  layaway_client TEXT,
  layaway_phone TEXT,
  layaway_deposit REAL DEFAULT 0,
  layaway_date TEXT,
  layaway_due_date TEXT,
  layaway_decoracion TEXT,
  layaway_receipt_url TEXT,
  created_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS layaway_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  catalog_item_id TEXT NOT NULL,
  amount REAL NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'Efectivo',
  receipt_url TEXT DEFAULT '',
  note TEXT DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  receipt_image_url TEXT NOT NULL,
  location_unit TEXT NOT NULL CHECK (location_unit IN ('Matriz', 'Sucursal')),
  client TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('Venta', 'Apartado', 'Entrada', 'Salida', 'Gasto')),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('Efectivo', 'Tarjeta', 'Transferencia')),
  subtotal_muebles REAL NOT NULL DEFAULT 0,
  subtotal_artesanias REAL NOT NULL DEFAULT 0,
  total_venta REAL NOT NULL DEFAULT 0,
  deposit_amount REAL NOT NULL DEFAULT 0,
  note_number TEXT,
  layaway_date TEXT,
  layaway_due_date TEXT,
  decoracion_detalle TEXT,
  catalog_item_id TEXT,
  catalog_image_url TEXT,
  requires_delivery INTEGER NOT NULL DEFAULT 0,
  delivery_date TEXT,
  delivery_address TEXT,
  origin_location TEXT DEFAULT 'Matriz · Av. Juárez esq. 2 de Abril, Apizaco, Tlaxcala',
  special_dispatch INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  cost_total REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS transaction_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Muebles', 'Artesanías')),
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price REAL NOT NULL,
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  unit TEXT NOT NULL CHECK (unit IN ('Matriz', 'Sucursal')),
  type TEXT NOT NULL CHECK (type IN ('Entrega', 'Entrada', 'Salida', 'Apartado')),
  date TEXT NOT NULL,
  title TEXT NOT NULL,
  client TEXT NOT NULL,
  address TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  deposit_amount REAL NOT NULL DEFAULT 0,
  note_number TEXT,
  decoracion_detalle TEXT,
  receipt_image_url TEXT NOT NULL,
  catalog_image_url TEXT,
  transaction_id TEXT,
  dispatch_origin TEXT DEFAULT 'Matriz · Av. Juárez esq. 2 de Abril, Apizaco, Tlaxcala',
  special_dispatch INTEGER NOT NULL DEFAULT 0,
  cargo_volume_m3 REAL DEFAULT 0,
  cargo_length_m REAL DEFAULT 0,
  cargo_height_m REAL DEFAULT 0,
  assigned_driver TEXT DEFAULT 'conductor1',
  delivery_status TEXT DEFAULT 'Pendiente',
  client_phone TEXT DEFAULT '',
  client_confirmed_home INTEGER NOT NULL DEFAULT 0,
  checklist_json TEXT DEFAULT '[]',
  balance_to_collect REAL DEFAULT 0,
  balance_collected INTEGER NOT NULL DEFAULT 0,
  balance_payment_method TEXT DEFAULT '',
  delivery_photo_url TEXT DEFAULT '',
  incident_photo_url TEXT DEFAULT '',
  incident_reason TEXT DEFAULT '',
  delivered INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  delivered_by TEXT,
  client_email TEXT,
  satisfaction_rating INTEGER,
  satisfaction_comment TEXT,
  marble_clause_accepted INTEGER NOT NULL DEFAULT 0,
  signature_data_url TEXT,
  driver_availability_status TEXT DEFAULT 'Pendiente',
  driver_proposed_date TEXT DEFAULT '',
  driver_proposed_time TEXT DEFAULT '',
  driver_proposed_note TEXT DEFAULT '',
  driver_confirmed_at TEXT DEFAULT '',
  driver_confirmed_by TEXT DEFAULT '',
  cargo_weight_kg REAL DEFAULT 0,
  pickup_location TEXT DEFAULT '',
  route_zone TEXT DEFAULT '',
  load_position TEXT DEFAULT '',
  load_priority INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS order_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  username TEXT NOT NULL,
  user_display_name TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  sku TEXT DEFAULT '',
  item_description TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  from_location TEXT NOT NULL,
  to_location TEXT NOT NULL,
  assigned_driver TEXT DEFAULT 'conductor1',
  status TEXT NOT NULL DEFAULT 'Solicitado' CHECK (status IN ('Solicitado', 'En Camino', 'Recibido')),
  notes TEXT DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fuel_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_username TEXT NOT NULL,
  driver_name TEXT NOT NULL,
  vehicle TEXT NOT NULL DEFAULT 'Nissan Pickup Caja Seca',
  km_start REAL NOT NULL DEFAULT 0,
  km_end REAL NOT NULL DEFAULT 0,
  liters REAL NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  km_per_liter REAL NOT NULL DEFAULT 0,
  station_notes TEXT DEFAULT '',
  odometer_photo_url TEXT DEFAULT '',
  receipt_photo_url TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cash_register_days (
  unit TEXT NOT NULL,
  date TEXT NOT NULL,
  fondo_inicial REAL NOT NULL DEFAULT 0,
  efectivo_contado REAL,
  PRIMARY KEY (unit, date)
);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  unit TEXT NOT NULL,
  event_name TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  username TEXT NOT NULL,
  user_display_name TEXT NOT NULL,
  user_role TEXT NOT NULL,
  unit TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  detail TEXT NOT NULL,
  email_status TEXT DEFAULT 'pendiente'
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  subscription_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payables (
  id TEXT PRIMARY KEY,
  supplier TEXT NOT NULL,
  concept TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  due_date TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pendiente' CHECK (status IN ('Pendiente', 'Pagado')),
  paid_at TEXT,
  created_by TEXT DEFAULT 'admin',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  unit TEXT NOT NULL DEFAULT 'Matriz',
  category TEXT NOT NULL DEFAULT 'Operativo',
  description TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT 'Efectivo',
  created_by TEXT DEFAULT 'admin',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_sequences (
  prefix TEXT PRIMARY KEY,
  last_number INTEGER NOT NULL DEFAULT 0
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

CREATE TABLE IF NOT EXISTS delivery_orders (
  id TEXT PRIMARY KEY,
  folio TEXT NOT NULL,
  store_id TEXT NOT NULL DEFAULT 'MATRIZ',
  order_date TEXT DEFAULT '',
  delivery_date TEXT DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT 'Por confirmar',
  order_json TEXT NOT NULL,
  location_json TEXT NOT NULL,
  calendar_json TEXT NOT NULL,
  audit_valid INTEGER NOT NULL DEFAULT 1,
  discrepancy_alert TEXT DEFAULT '',
  erp_event_id TEXT DEFAULT '',
  client_signature TEXT DEFAULT '',
  driver_signature TEXT DEFAULT '',
  created_by TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

