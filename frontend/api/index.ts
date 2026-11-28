import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ensureSchema, getSql } from './_db.js';
import { signToken, verifyToken } from './_auth.js';

function sendError(res: VercelResponse, status: number, code: string, message: string) {
  return res.status(status).json({ error: { code, message } });
}

function getRoutePath(req: VercelRequest): string {
  const qPath = req.query.__path;
  const rawQ = Array.isArray(qPath) ? qPath.join('/') : qPath;
  if (typeof rawQ === 'string' && rawQ.length > 0) {
    return '/' + rawQ.replace(/^\/+/, '').replace(/^api\//, '');
  }
  const urlPath = (req.url || '/').split('?')[0];
  return urlPath.replace(/^\/api/, '') || '/';
}

function parseRequestBody(req: VercelRequest): Record<string, any> {
  if (typeof req.body === 'object' && req.body !== null) {
    return req.body as Record<string, any>;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body) as Record<string, any>;
    } catch {
      return {};
    }
  }
  return {};
}

async function recalcTabTotal(tabId: number) {
  const sql = getSql();
  const rows = await sql`
    SELECT COALESCE(SUM(ol.qty * ol.unit_price), 0)::int AS subtotal
    FROM order_lines ol
    JOIN order_rounds r ON r.id = ol.round_id
    WHERE r.tab_id = ${tabId}
  `;
  const subtotal = Math.max(0, rows[0]?.subtotal ?? 0);
  await sql`UPDATE tabs SET subtotal = ${subtotal}, total = ${subtotal} WHERE id = ${tabId}`;
  return subtotal;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    await ensureSchema();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Lỗi kết nối cơ sở dữ liệu.';
    return sendError(res, 500, 'DB_INIT_ERROR', msg);
  }

  const sql = getSql();
  const method = (req.method || 'GET').toUpperCase();
  const path = getRoutePath(req);
  const body = parseRequestBody(req);

  try {
    // 1. Auth: Login
    if (path === '/auth/login' && method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const rows = await sql`
        SELECT id, full_name, email, password, role, active
        FROM users WHERE LOWER(email) = ${email} LIMIT 1
      `;
      const user = rows[0];
      if (!user || user.password !== password) {
        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.');
      }
      if (!user.active) {
        return sendError(res, 403, 'ACCOUNT_LOCKED', 'Tài khoản đã bị khóa.');
      }
      const tokenUser = {
        id: user.id as number,
        fullName: user.full_name as string,
        email: user.email as string,
        role: user.role as 'COUNTER' | 'SHIFT_MANAGER' | 'OWNER'
      };
      return res.status(200).json({ token: signToken(tokenUser), user: tokenUser });
    }

    // All remaining routes require authentication
    const authUser = verifyToken(req);
    if (!authUser) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Phiên đăng nhập hết hạn hoặc chưa đăng nhập.');
    }

    // 2. Auth: Me
    if (path === '/auth/me' && method === 'GET') {
      return res.status(200).json(authUser);
    }

    // 3. Menu
    if (path === '/menu' && method === 'GET') {
      const items = await sql`
        SELECT id, shortcut, name, category, price, station
        FROM menu_items WHERE active = true ORDER BY name
      `;
      return res.status(200).json(items);
    }

    // 4. Areas with tables
    if (path === '/areas' && method === 'GET') {
      const areas = await sql`SELECT id, name FROM areas ORDER BY sort_order, id`;
      const tables = await sql`SELECT id, area_id, code FROM dining_tables ORDER BY id`;
      const result = areas.map((area) => ({
        id: area.id,
        name: area.name,
        tables: tables
          .filter((t) => t.area_id === area.id)
          .map((t) => ({ id: t.id, code: t.code }))
      }));
      return res.status(200).json(result);
    }

    // 5. Tabs summary
    if (path === '/tabs/summary' && method === 'GET') {
      const tables = await sql`SELECT id, area_id, code FROM dining_tables ORDER BY id`;
      const openTabs = await sql`
        SELECT id, table_id, bill_no, status, guest_count, provisional_count, opened_at, total
        FROM tabs WHERE closed_at IS NULL
      `;
      const openRounds = await sql`
        SELECT r.id, r.tab_id, r.staff_name, r.sent_at
        FROM order_rounds r
        JOIN tabs t ON t.id = r.tab_id
        WHERE t.closed_at IS NULL
        ORDER BY r.sent_at ASC, r.id ASC
      `;
      const openLines = await sql`
        SELECT ol.id, ol.round_id, ol.name, ol.qty, ol.unit_price, ol.category, ol.station, ol.line_type, ol.reason, ol.note
        FROM order_lines ol
        JOIN order_rounds r ON r.id = ol.round_id
        JOIN tabs t ON t.id = r.tab_id
        WHERE t.closed_at IS NULL
        ORDER BY ol.id ASC
      `;

      const tabByTable = new Map(openTabs.map((t) => [t.table_id as number, t]));
      let occupied = 0;
      let openAmount = 0;

      const summaryTables = tables.map((table) => {
        const tab = tabByTable.get(table.id as number);
        if (!tab) {
          return {
            tableId: table.id,
            areaId: table.area_id,
            code: table.code,
            status: 'EMPTY'
          };
        }
        occupied += 1;
        const tabTotal = Number(tab.total || 0);
        openAmount += tabTotal;

        const rounds = openRounds
          .filter((r) => r.tab_id === tab.id)
          .map((r) => ({
            id: String(r.id),
            sentAt: new Date(r.sent_at as string).toISOString(),
            staffName: r.staff_name,
            lines: openLines
              .filter((l) => l.round_id === r.id)
              .map((l) => ({
                id: String(l.id),
                name: l.name,
                quantity: l.qty,
                price: l.unit_price,
                category: l.category ?? undefined,
                station: l.station ?? undefined,
                adjustment: l.line_type !== 'ITEM',
                reason: l.reason ?? undefined,
                note: l.note ?? undefined
              }))
          }));

        return {
          tableId: table.id,
          areaId: table.area_id,
          code: table.code,
          status: tab.status === 'PROVISIONAL_PRINTED' ? 'PROVISIONAL_PRINTED' : 'OCCUPIED',
          tabId: tab.id,
          billNo: tab.bill_no,
          total: tabTotal,
          openedAt: new Date(tab.opened_at as string).toISOString(),
          guestCount: tab.guest_count,
          provisionalCount: tab.provisional_count,
          rounds
        };
      });

      return res.status(200).json({
        occupied,
        totalTables: tables.length,
        openAmount,
        tables: summaryTables
      });
    }

    // 6. Open tab
    if (path === '/tabs' && method === 'POST') {
      const tableId = Number(body.tableId);
      const guestCount = body.guestCount != null ? Number(body.guestCount) : null;
      const existing = await sql`SELECT id FROM tabs WHERE table_id = ${tableId} AND closed_at IS NULL LIMIT 1`;
      if (existing.length > 0) {
        return res.status(200).json({ tabId: existing[0].id });
      }
      const billNo = `HD-${Date.now().toString().slice(-6)}-${tableId}`;
      const inserted = await sql`
        INSERT INTO tabs (table_id, bill_no, status, guest_count)
        VALUES (${tableId}, ${billNo}, 'OCCUPIED', ${guestCount})
        RETURNING id, bill_no
      `;
      return res.status(201).json(inserted[0]);
    }

    // 7. Add round to table
    const roundMatch = path.match(/^\/tabs\/(\d+)\/rounds$/);
    if (roundMatch && method === 'POST') {
      const tableId = Number(roundMatch[1]);
      let tabs = await sql`SELECT id FROM tabs WHERE table_id = ${tableId} AND closed_at IS NULL LIMIT 1`;
      if (tabs.length === 0) {
        const billNo = `HD-${Date.now().toString().slice(-6)}-${tableId}`;
        tabs = await sql`
          INSERT INTO tabs (table_id, bill_no, status) VALUES (${tableId}, ${billNo}, 'OCCUPIED') RETURNING id
        `;
      }
      const tabId = tabs[0].id as number;
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) {
        return sendError(res, 400, 'EMPTY_ROUND', 'Lượt gọi món không được để trống.');
      }

      const roundRows = await sql`
        INSERT INTO order_rounds (tab_id, staff_name)
        VALUES (${tabId}, ${authUser.fullName})
        RETURNING id
      `;
      const roundId = roundRows[0].id as number;

      for (const item of items) {
        const menuId = String(item.menuItemId || '');
        const qty = Number(item.qty || 1);
        const note = item.note ? String(item.note) : null;
        const menuRows = await sql`SELECT id, name, category, price, station FROM menu_items WHERE id = ${menuId} LIMIT 1`;
        const menu = menuRows[0];
        if (!menu) continue;
        await sql`
          INSERT INTO order_lines (round_id, menu_item_id, name, qty, unit_price, category, station, line_type, note)
          VALUES (${roundId}, ${menu.id}, ${menu.name}, ${qty}, ${menu.price}, ${menu.category}, ${menu.station}, 'ITEM', ${note})
        `;
      }

      await recalcTabTotal(tabId);
      return res.status(201).json({ roundId });
    }

    // 8. Mark provisional
    const provMatch = path.match(/^\/tabs\/(\d+)\/provisional$/);
    if (provMatch && method === 'POST') {
      const tableId = Number(provMatch[1]);
      await sql`
        UPDATE tabs
        SET status = 'PROVISIONAL_PRINTED', provisional_count = provisional_count + 1
        WHERE table_id = ${tableId} AND closed_at IS NULL
      `;
      return res.status(204).end();
    }

    // 9. Move or Merge table
    const moveMergeMatch = path.match(/^\/tabs\/(\d+)\/(move|merge)$/);
    if (moveMergeMatch && method === 'POST') {
      const sourceId = Number(moveMergeMatch[1]);
      const action = moveMergeMatch[2];
      const targetId = Number(body.targetTableId);

      const srcTabs = await sql`SELECT id FROM tabs WHERE table_id = ${sourceId} AND closed_at IS NULL LIMIT 1`;
      if (srcTabs.length === 0) return sendError(res, 404, 'TAB_NOT_FOUND', 'Bàn nguồn chưa mở.');
      const srcTabId = srcTabs[0].id as number;

      const tgtTabs = await sql`SELECT id FROM tabs WHERE table_id = ${targetId} AND closed_at IS NULL LIMIT 1`;

      if (action === 'move') {
        if (tgtTabs.length > 0) return sendError(res, 409, 'TARGET_OCCUPIED', 'Bàn đích đang có khách.');
        await sql`UPDATE tabs SET table_id = ${targetId} WHERE id = ${srcTabId}`;
      } else {
        if (tgtTabs.length === 0) {
          await sql`UPDATE tabs SET table_id = ${targetId} WHERE id = ${srcTabId}`;
        } else {
          const tgtTabId = tgtTabs[0].id as number;
          await sql`UPDATE order_rounds SET tab_id = ${tgtTabId} WHERE tab_id = ${srcTabId}`;
          await sql`UPDATE tabs SET status = 'MERGED', closed_at = NOW(), total = 0 WHERE id = ${srcTabId}`;
          await recalcTabTotal(tgtTabId);
        }
      }
      return res.status(204).end();
    }

    // 10. Void / Discount order line
    const adjustMatch = path.match(/^\/order-lines\/(\d+)\/(void|discount)$/);
    if (adjustMatch && method === 'POST') {
      const lineId = Number(adjustMatch[1]);
      const action = adjustMatch[2];
      const lineRows = await sql`
        SELECT ol.id, ol.round_id, ol.name, ol.unit_price, ol.category, ol.station, r.tab_id
        FROM order_lines ol
        JOIN order_rounds r ON r.id = ol.round_id
        WHERE ol.id = ${lineId} LIMIT 1
      `;
      const orig = lineRows[0];
      if (!orig) return sendError(res, 404, 'LINE_NOT_FOUND', 'Không tìm thấy dòng món.');

      if (authUser.role === 'COUNTER') {
        const pin = String(body.approverPin || '');
        const approvers = await sql`
          SELECT id FROM users WHERE pin = ${pin} AND active = true AND role IN ('SHIFT_MANAGER', 'OWNER') LIMIT 1
        `;
        if (approvers.length === 0) {
          return sendError(res, 403, 'INVALID_PIN', 'Mã PIN quản lý không hợp lệ.');
        }
      }

      const reason = String(body.reason || 'OTHER');
      const note = body.note ? String(body.note) : null;

      if (action === 'void') {
        const qty = Math.abs(Number(body.qty || 1));
        await sql`
          INSERT INTO order_lines (round_id, name, qty, unit_price, category, station, line_type, reason, note)
          VALUES (${orig.round_id}, ${`${orig.name} (Hủy)`}, ${-qty}, ${orig.unit_price}, ${orig.category}, ${orig.station}, 'VOID', ${reason}, ${note})
        `;
      } else {
        const discountAmount = Math.abs(Number(body.discountAmount || 0));
        await sql`
          INSERT INTO order_lines (round_id, name, qty, unit_price, category, station, line_type, reason, note)
          VALUES (${orig.round_id}, ${`${orig.name} (Giảm giá)`}, 1, ${-discountAmount}, ${orig.category}, ${orig.station}, 'DISCOUNT', ${reason}, ${note})
        `;
      }

      await recalcTabTotal(orig.tab_id as number);
      return res.status(204).end();
    }

    // 11. Pay table
    const payMatch = path.match(/^\/tabs\/(\d+)\/pay$/);
    if (payMatch && method === 'POST') {
      const tableId = Number(payMatch[1]);
      const tabs = await sql`
        SELECT id, bill_no FROM tabs WHERE table_id = ${tableId} AND closed_at IS NULL LIMIT 1
      `;
      if (tabs.length === 0) return sendError(res, 404, 'TAB_NOT_FOUND', 'Bàn chưa có hóa đơn mở.');
      const tab = tabs[0];

      const lines = await sql`
        SELECT ol.id, ol.name, ol.qty, ol.unit_price, ol.line_type, ol.reason, ol.note
        FROM order_lines ol
        JOIN order_rounds r ON r.id = ol.round_id
        WHERE r.tab_id = ${tab.id}
        ORDER BY ol.id ASC
      `;
      const subtotal = Math.max(0, lines.reduce((sum, l) => sum + Number(l.qty) * Number(l.unit_price), 0));
      const billDiscount = body.billDiscount || {};
      const discountVal = Number(billDiscount.value || 0);
      const discount = billDiscount.type === 'PERCENT'
        ? Math.round((subtotal * discountVal) / 100)
        : Math.min(subtotal, Math.max(0, discountVal));
      const total = Math.max(0, subtotal - discount);
      const payments = Array.isArray(body.payments) ? body.payments : [];
      const paid = payments.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
      const change = Math.max(0, paid - total);
      const paidAt = new Date().toISOString();

      await sql`
        UPDATE tabs
        SET status = 'PAID', closed_at = NOW(), subtotal = ${subtotal}, discount = ${discount},
            total = ${total}, paid = ${paid}, change_amount = ${change}, payments_json = ${JSON.stringify(payments)}::jsonb
        WHERE id = ${tab.id}
      `;

      return res.status(200).json({
        billNo: tab.bill_no,
        subtotal,
        discount,
        total,
        paid,
        change,
        paidAt,
        lines: lines.map((l) => ({
          id: l.id,
          name: l.name,
          qty: l.qty,
          unitPrice: l.unit_price,
          lineType: l.line_type,
          reason: l.reason ?? undefined,
          note: l.note ?? null
        }))
      });
    }

    // 12. Reports
    if (path === '/reports/today' && method === 'GET') {
      const paidRows = await sql`
        SELECT COALESCE(SUM(total), 0)::int AS revenue, COUNT(*)::int AS bills
        FROM tabs WHERE status = 'PAID' AND closed_at::date = CURRENT_DATE
      `;
      const openRows = await sql`
        SELECT COALESCE(SUM(total), 0)::int AS open_amount, COUNT(*)::int AS occupied
        FROM tabs WHERE closed_at IS NULL
      `;
      const tableCountRows = await sql`SELECT COUNT(*)::int AS total FROM dining_tables`;
      return res.status(200).json({
        revenue: paidRows[0]?.revenue ?? 0,
        bills: paidRows[0]?.bills ?? 0,
        openAmount: openRows[0]?.open_amount ?? 0,
        occupiedTables: openRows[0]?.occupied ?? 0,
        totalTables: tableCountRows[0]?.total ?? 0
      });
    }

    if (path === '/reports/keg-loss' && method === 'GET') {
      return res.status(200).json({ threshold: 5, totalLossLiters: 0, totalLossAmount: 0, kegs: [] });
    }

    if (path === '/reports/voids' && method === 'GET') {
      const rows = await sql`
        SELECT ol.id, CONCAT('Bàn ', t.table_id) AS "table", ol.name AS item, ol.qty AS quantity,
               ABS(ol.qty * ol.unit_price)::int AS amount, COALESCE(ol.reason, 'Khác') AS reason
        FROM order_lines ol
        JOIN order_rounds r ON r.id = ol.round_id
        JOIN tabs t ON t.id = r.tab_id
        WHERE ol.line_type IN ('VOID', 'DISCOUNT')
        ORDER BY ol.id DESC LIMIT 50
      `;
      return res.status(200).json(rows);
    }

    if (path === '/reports/top-items' && method === 'GET') {
      const rows = await sql`
        SELECT ROW_NUMBER() OVER (ORDER BY SUM(ol.qty * ol.unit_price) DESC)::int AS id,
               ol.name, SUM(ol.qty)::int AS quantity, SUM(ol.qty * ol.unit_price)::int AS revenue
        FROM order_lines ol
        WHERE ol.line_type = 'ITEM'
        GROUP BY ol.name
        ORDER BY revenue DESC LIMIT 10
      `;
      return res.status(200).json(rows);
    }

    if (path === '/reports/hourly' && method === 'GET') {
      const rows = await sql`
        SELECT EXTRACT(HOUR FROM closed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS hour,
               SUM(total)::int AS revenue
        FROM tabs
        WHERE status = 'PAID' AND closed_at::date = CURRENT_DATE
        GROUP BY 1 ORDER BY 1
      `;
      return res.status(200).json(rows);
    }

    return sendError(res, 404, 'NOT_FOUND', `Không tìm thấy API: ${method} ${path}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Lỗi xử lý máy chủ.';
    return sendError(res, 500, 'INTERNAL_ERROR', message);
  }
}
