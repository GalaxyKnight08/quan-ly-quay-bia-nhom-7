import { neon } from '@neondatabase/serverless';

const EXACT_DB_KEYS = [
  'TEST_DATABASE_URL',
  'DATABASE_URL',
  'POSTGRES_URL',
  'POSTGRES_URL_NON_POOLING',
  'NEON_DATABASE_URL',
  'DATABASE_URL_UNPOOLED',
  'TEST DATABASE URL'
];

function sanitizeDbUrl(raw: string): string {
  return raw
    .trim()
    .replace(/^[A-Za-z0-9_\s-]+=\s*/, '')
    .replace(/^["']|["']$/g, '')
    .trim();
}

export function resolveDbUrl(): string | undefined {
  for (const key of EXACT_DB_KEYS) {
    const raw = process.env[key];
    if (raw && raw.trim()) return sanitizeDbUrl(raw);
  }
  for (const [key, raw] of Object.entries(process.env)) {
    const normalized = key.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if ((normalized === 'TEST_DATABASE_URL' || normalized === 'DATABASE_URL' || normalized === 'POSTGRES_URL') && raw?.trim()) {
      return sanitizeDbUrl(raw);
    }
  }
  return undefined;
}

export function getSql() {
  const connectionString = resolveDbUrl();
  if (!connectionString) {
    const envName = process.env.VERCEL_ENV || process.env.NODE_ENV || 'unknown';
    const foundDbKeys = Object.keys(process.env).filter((k) => /db|database|postgres|neon/i.test(k));
    const keysHint = foundDbKeys.length > 0 ? foundDbKeys.join(', ') : 'không có';
    throw new Error(`Thiếu biến môi trường TEST_DATABASE_URL hoặc DATABASE_URL (env=${envName}, các biến DB hiện có: ${keysHint}).`);
  }
  return neon(connectionString);
}

let schemaReady: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = initSchema().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

async function initSchema() {
  const sql = getSql();

  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL,
      pin TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS areas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS dining_tables (
      id INTEGER PRIMARY KEY,
      area_id TEXT NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 6
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS menu_items (
      id TEXT PRIMARY KEY,
      shortcut TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price INTEGER NOT NULL,
      station TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS tabs (
      id SERIAL PRIMARY KEY,
      table_id INTEGER NOT NULL REFERENCES dining_tables(id),
      bill_no TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OCCUPIED',
      guest_count INTEGER,
      provisional_count INTEGER NOT NULL DEFAULT 0,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ,
      subtotal INTEGER NOT NULL DEFAULT 0,
      discount INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      paid INTEGER NOT NULL DEFAULT 0,
      change_amount INTEGER NOT NULL DEFAULT 0,
      payments_json JSONB NOT NULL DEFAULT '[]'::jsonb
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS order_rounds (
      id SERIAL PRIMARY KEY,
      tab_id INTEGER NOT NULL REFERENCES tabs(id) ON DELETE CASCADE,
      staff_name TEXT NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS order_lines (
      id SERIAL PRIMARY KEY,
      round_id INTEGER NOT NULL REFERENCES order_rounds(id) ON DELETE CASCADE,
      menu_item_id TEXT,
      name TEXT NOT NULL,
      qty INTEGER NOT NULL,
      unit_price INTEGER NOT NULL,
      category TEXT,
      station TEXT,
      line_type TEXT NOT NULL DEFAULT 'ITEM',
      reason TEXT,
      note TEXT
    )
  `;

  const existingUsers = await sql`SELECT COUNT(*)::int AS count FROM users`;
  if ((existingUsers[0]?.count ?? 0) === 0) {
    await sql`
      INSERT INTO users (full_name, email, password, role, pin, active) VALUES
        ('Nguyễn Thị Lan', 'lan@biahoi.vn', '123456', 'COUNTER', NULL, true),
        ('Trần Văn Minh', 'minh@biahoi.vn', '123456', 'COUNTER', NULL, true),
        ('Lê Văn Hùng', 'hung@biahoi.vn', '123456', 'SHIFT_MANAGER', '1234', true),
        ('Phạm Thị Hoa', 'hoa@biahoi.vn', '123456', 'OWNER', '9999', true),
        ('Đỗ Minh Khoa', 'khoa@biahoi.vn', '123456', 'COUNTER', NULL, false)
      ON CONFLICT (email) DO NOTHING
    `;
  }

  const existingAreas = await sql`SELECT COUNT(*)::int AS count FROM areas`;
  if ((existingAreas[0]?.count ?? 0) === 0) {
    await sql`
      INSERT INTO areas (id, name, sort_order) VALUES
        ('inside', 'Trong nhà', 1),
        ('yard', 'Sân vườn', 2),
        ('upstairs', 'Tầng 2', 3)
      ON CONFLICT (id) DO NOTHING
    `;

    const tableConfigs: Array<[string, number, number]> = [
      ['inside', 1, 30],
      ['yard', 31, 30],
      ['upstairs', 61, 20]
    ];
    for (const [areaId, start, count] of tableConfigs) {
      for (let i = 0; i < count; i++) {
        const id = start + i;
        await sql`
          INSERT INTO dining_tables (id, area_id, code, capacity)
          VALUES (${id}, ${areaId}, ${String(id)}, 6)
          ON CONFLICT (id) DO NOTHING
        `;
      }
    }
  }

  const existingMenu = await sql`SELECT COUNT(*)::int AS count FROM menu_items`;
  if ((existingMenu[0]?.count ?? 0) === 0) {
    await sql`
      INSERT INTO menu_items (id, shortcut, name, category, price, station) VALUES
        ('beer-glass', 'b', 'Bia hơi cốc', 'Bia', 15000, 'Đồ uống'),
        ('beer-pitcher', 'bc', 'Bia hơi ca', 'Bia', 42000, 'Đồ uống'),
        ('beer-tower', 'tb', 'Tháp bia 3L', 'Bia', 180000, 'Đồ uống'),
        ('grilled-squid', 'mn', 'Mực nướng', 'Đồ nướng', 135000, 'Bếp nướng'),
        ('grilled-sausage', 'dn', 'Dồi sụn nướng', 'Đồ nướng', 85000, 'Bếp nướng'),
        ('fried-tofu', 'dp', 'Đậu phụ chiên', 'Đồ chiên', 45000, 'Bếp chiên'),
        ('fried-corn', 'nc', 'Ngô chiên bơ', 'Đồ chiên', 55000, 'Bếp chiên'),
        ('peanuts', 'lr', 'Lạc rang', 'Đồ nhắm', 25000, 'Bếp lạnh')
      ON CONFLICT (id) DO NOTHING
    `;
  }
}
