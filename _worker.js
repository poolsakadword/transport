// _worker.js - Cloudflare Pages Advanced Mode Worker
// Handles all API endpoints (/api/*) with Cloudflare D1 database and serves static assets via env.ASSETS

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ==================== API ROUTING ====================
    if (url.pathname.startsWith("/api/")) {
      const db = env.DB;
      const corsHeaders = { 
        "Content-Type": "application/json;charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization"
      };

      // Handle CORS preflight OPTIONS request
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      // Helper to respond with JSON
      const json = (data, status = 200) => 
        new Response(JSON.stringify(data), { status, headers: corsHeaders });

      // Helper to ensure database migrations
      const ensureSchema = async () => {
        if (!db) return;
        try {
          await db.prepare(`
            CREATE TABLE IF NOT EXISTS routes_data (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              day TEXT NOT NULL,
              route_name TEXT NOT NULL,
              sheet_name TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              customer_name TEXT NOT NULL,
              remark TEXT,
              customer_code TEXT NOT NULL,
              boxes INTEGER,
              amount REAL,
              map_url TEXT,
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await db.prepare("CREATE INDEX IF NOT EXISTS idx_day_route ON routes_data (day, route_name)").run();
          await db.prepare("CREATE INDEX IF NOT EXISTS idx_customer_code ON routes_data (customer_code)").run();
          await db.prepare("CREATE INDEX IF NOT EXISTS idx_customer_name ON routes_data (customer_name)").run();

          // Auto-migration for existing tables
          try { await db.prepare("ALTER TABLE routes_data ADD COLUMN boxes INTEGER").run(); } catch (_) {}
          try { await db.prepare("ALTER TABLE routes_data ADD COLUMN amount REAL").run(); } catch (_) {}
          try { await db.prepare("ALTER TABLE routes_data ADD COLUMN map_url TEXT").run(); } catch (_) {}

          // Auto-migration: Ensure all customer codes have 'PC' prefix if missing
          try {
            await db.prepare(`
              UPDATE routes_data 
              SET customer_code = 'PC' || TRIM(customer_code), updated_at = CURRENT_TIMESTAMP
              WHERE customer_code NOT LIKE 'PC%' AND customer_code IS NOT NULL AND TRIM(customer_code) != ''
            `).run();
          } catch (_) {}

          // Config table for storing custom days and routes
          await db.prepare(`
            CREATE TABLE IF NOT EXISTS app_config (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
        } catch (_) {}
      };

      // 1. GET /api/stats
            // Migration Endpoint: POST /api/migration/prefix-pc
      if (url.pathname === "/api/migration/prefix-pc" && request.method === "POST") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        try {
          await ensureSchema();
          const res = await db.prepare(`
            UPDATE routes_data 
            SET customer_code = 'PC' || TRIM(customer_code), updated_at = CURRENT_TIMESTAMP
            WHERE customer_code NOT LIKE 'PC%' AND customer_code IS NOT NULL AND TRIM(customer_code) != ''
          `).run();
          const stats = await db.prepare(`
            SELECT COUNT(*) as total, 
                   SUM(CASE WHEN customer_code LIKE 'PC%' THEN 1 ELSE 0 END) as pc_count,
                   SUM(CASE WHEN customer_code NOT LIKE 'PC%' THEN 1 ELSE 0 END) as non_pc_count
            FROM routes_data
          `).first();
          return json({ success: true, message: "PC prefix migration completed successfully", stats, changes: res.meta ? res.meta.changes : undefined });
        } catch (err) {
          return json({ success: false, error: err.message || String(err) }, 500);
        }
      }

      if (url.pathname === "/api/stats" && request.method === "GET") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        try {
          await ensureSchema();
          const totalCount = await db.prepare("SELECT COUNT(*) as total FROM routes_data").first();
          const transferCount = await db.prepare("SELECT COUNT(*) as transfers FROM routes_data WHERE remark LIKE '%โอน%'").first();
          const total = totalCount ? totalCount.total : 0;
          const transfers = transferCount ? transferCount.transfers : 0;
          const cash = total - transfers;

          const routesBreakdown = await db.prepare(`
            SELECT day, route_name, COUNT(*) as count 
            FROM routes_data 
            GROUP BY day, route_name 
            ORDER BY 
              CASE day 
                WHEN 'จันทร์' THEN 1 
                WHEN 'อังคาร' THEN 2 
                WHEN 'พุธ' THEN 3 
                WHEN 'พฤหัสบดี' THEN 4 
                WHEN 'ศุกร์' THEN 5 
                WHEN 'เสาร์' THEN 6 
                ELSE 7 
              END, route_name ASC
          `).all();

          return json({
            success: true,
            data: {
              total,
              transfers,
              cash,
              routes: routesBreakdown.results || []
            }
          });
        } catch (err) {
          return json({ success: false, error: err.message || String(err) }, 500);
        }
      }

      // 2. GET & POST & PUT /api/config (Store dynamic Days and Routes)
      if (url.pathname === "/api/config") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        await ensureSchema();

        if (request.method === "GET") {
          try {
            const row = await db.prepare("SELECT value FROM app_config WHERE key = 'days_and_routes'").first();
            if (row && row.value) {
              return json({ success: true, data: JSON.parse(row.value) });
            }
            return json({ success: true, data: null });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }

        if (request.method === "POST" || request.method === "PUT") {
          try {
            const body = await request.json();
            const valueStr = JSON.stringify(body);
            await db.prepare(`
              INSERT INTO app_config (key, value, updated_at) 
              VALUES ('days_and_routes', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
            `).bind(valueStr).run();
            return json({ success: true, message: "Config saved successfully" });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }
      }

      // 3. POST /api/init (Seed database)
      if (url.pathname === "/api/init" && request.method === "POST") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        try {
          await ensureSchema();
          const body = await request.json().catch(() => ({}));
          const items = body.items || [];
          const force = body.force === true;

          if (items.length > 0) {
            if (force) {
              await db.prepare("DELETE FROM routes_data").run();
            }
            const chunkSize = 50;
            for (let i = 0; i < items.length; i += chunkSize) {
              const chunk = items.slice(i, i + chunkSize);
              const stmts = chunk.map(item => 
                db.prepare(`
                  INSERT INTO routes_data (id, day, route_name, sheet_name, sequence, customer_name, remark, customer_code, boxes, amount, map_url)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).bind(
                  item.id,
                  item.day,
                  item.route_name,
                  item.sheet_name,
                  item.sequence,
                  item.customer_name,
                  item.remark || "",
                  item.customer_code,
                  item.boxes !== undefined && item.boxes !== null ? Number(item.boxes) : null,
                  item.amount !== undefined && item.amount !== null ? parseFloat(item.amount) : null,
                  item.map_url && String(item.map_url).trim() !== "" ? String(item.map_url).trim() : null
                )
              );
              await db.batch(stmts);
            }
            return json({ success: true, message: `Seeded ${items.length} items to D1`, count: items.length });
          }
          return json({ success: true, message: "Schema initialized." });
        } catch (err) {
          return json({ success: false, error: err.message || String(err) }, 500);
        }
      }

      // 4. POST /api/items/reorder
      if (url.pathname === "/api/items/reorder" && request.method === "POST") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        try {
          const body = await request.json();
          const items = body.items || [];
          const chunkSize = 50;
          for (let i = 0; i < items.length; i += chunkSize) {
            const chunk = items.slice(i, i + chunkSize);
            const stmts = chunk.map(item => 
              db.prepare("UPDATE routes_data SET sequence = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                .bind(item.sequence, item.id)
            );
            await db.batch(stmts);
          }
          return json({ success: true, message: `Updated sequence for ${items.length} items.` });
        } catch (err) {
          return json({ success: false, error: err.message || String(err) }, 500);
        }
      }

      // 5. POST /api/items/batch-delete
      if (url.pathname === "/api/items/batch-delete" && request.method === "POST") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        try {
          const body = await request.json();
          const ids = body.ids || [];
          if (!Array.isArray(ids) || ids.length === 0) {
            return json({ success: false, error: "No IDs provided" }, 400);
          }
          const chunkSize = 50;
          for (let i = 0; i < ids.length; i += chunkSize) {
            const chunk = ids.slice(i, i + chunkSize);
            const stmts = chunk.map(id => 
              db.prepare("DELETE FROM routes_data WHERE id = ?").bind(id)
            );
            await db.batch(stmts);
          }
          return json({ success: true, message: `Deleted ${ids.length} items.`, count: ids.length });
        } catch (err) {
          return json({ success: false, error: err.message || String(err) }, 500);
        }
      }

      // 6. /api/days (PUT: Rename day, DELETE: Delete all items in day)
      if (url.pathname === "/api/days") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        
        if (request.method === "PUT") {
          try {
            const body = await request.json();
            const { old_day, new_day } = body;
            if (!old_day || !new_day) {
              return json({ success: false, error: "old_day and new_day are required" }, 400);
            }
            await db.prepare(`
              UPDATE routes_data 
              SET day = ?, 
                  sheet_name = REPLACE(sheet_name, ?, ?), 
                  updated_at = CURRENT_TIMESTAMP 
              WHERE day = ?
            `).bind(new_day, old_day, new_day, old_day).run();
            return json({ success: true, message: `Renamed day '${old_day}' to '${new_day}'` });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }

        if (request.method === "DELETE") {
          try {
            const day = url.searchParams.get("day");
            if (!day) return json({ success: false, error: "day parameter required" }, 400);
            await db.prepare("DELETE FROM routes_data WHERE day = ?").bind(day).run();
            return json({ success: true, message: `Deleted all items for day '${day}'` });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }
      }

      // 7. /api/routes (PUT: Rename route, DELETE: Delete all items in route)
      if (url.pathname === "/api/routes") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);

        if (request.method === "PUT") {
          try {
            const body = await request.json();
            const { day, old_route, new_route } = body;
            if (!day || !old_route || !new_route) {
              return json({ success: false, error: "day, old_route, and new_route are required" }, 400);
            }
            await db.prepare(`
              UPDATE routes_data 
              SET route_name = ?, 
                  updated_at = CURRENT_TIMESTAMP 
              WHERE day = ? AND route_name = ?
            `).bind(new_route, day, old_route).run();
            return json({ success: true, message: `Renamed route in '${day}' from '${old_route}' to '${new_route}'` });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }

        if (request.method === "DELETE") {
          try {
            const day = url.searchParams.get("day");
            const route_name = url.searchParams.get("route_name");
            if (!day || !route_name) {
              return json({ success: false, error: "day and route_name parameters required" }, 400);
            }
            await db.prepare("DELETE FROM routes_data WHERE day = ? AND route_name = ?").bind(day, route_name).run();
            return json({ success: true, message: `Deleted all items for route '${route_name}' in '${day}'` });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }
      }

      // 8. GET /api/items & POST /api/items
      if (url.pathname === "/api/items") {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);

        if (request.method === "GET") {
          try {
            await ensureSchema();
            const day = url.searchParams.get("day");
            const route_name = url.searchParams.get("route_name");
            const search = url.searchParams.get("search");
            const sort_by = url.searchParams.get("sort_by") || "sequence";
            const sort_dir = url.searchParams.get("sort_dir") || "ASC";

            let q = "SELECT * FROM routes_data WHERE 1=1";
            const params = [];

            if (day && day !== "all") {
              q += " AND day = ?";
              params.push(day);
            }
            if (route_name && route_name !== "all") {
              q += " AND route_name = ?";
              params.push(route_name);
            }
            if (search && search.trim() !== "") {
              const s = `%${search.trim()}%`;
              q += " AND (customer_name LIKE ? OR customer_code LIKE ? OR remark LIKE ?)";
              params.push(s, s, s);
            }

            const validSortCols = ["sequence", "customer_name", "customer_code", "remark", "boxes", "amount", "id"];
            const sortCol = validSortCols.includes(sort_by) ? sort_by : "sequence";
            const sortDirection = sort_dir.toUpperCase() === "DESC" ? "DESC" : "ASC";
            q += ` ORDER BY day ASC, route_name ASC, ${sortCol} ${sortDirection}`;

            const { results } = await db.prepare(q).bind(...params).all();
            return json({ success: true, data: results, count: results.length });
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }

        if (request.method === "POST") {
          try {
            await ensureSchema();
            const body = await request.json();
            const { day, route_name, customer_name, remark, sequence, boxes, amount, map_url } = body;
            let customer_code = body.customer_code;
            if (!day || !route_name || !customer_name || !customer_code) {
              return json({ success: false, error: "Missing required fields" }, 400);
            }
            customer_code = String(customer_code).trim();
            if (!customer_code.toUpperCase().startsWith('PC')) {
              customer_code = 'PC' + customer_code;
            }

            let finalSeq = sequence;
            if (finalSeq === undefined || finalSeq === null || isNaN(finalSeq)) {
              const maxSeqResult = await db.prepare(
                "SELECT MAX(sequence) as max_seq FROM routes_data WHERE day = ? AND route_name = ?"
              ).bind(day, route_name).first();
              finalSeq = (maxSeqResult && maxSeqResult.max_seq ? maxSeqResult.max_seq : 0) + 1;
            }

            const sheet_name = body.sheet_name || `${day}${route_name.replace("สาย ", "").replace("สำรอง", "สำรอง")}`;
            const boxCount = boxes !== undefined && boxes !== null && boxes !== "" ? Number(boxes) : null;
            const amountVal = amount !== undefined && amount !== null && amount !== "" ? parseFloat(amount) : null;
            const mapUrlVal = map_url !== undefined && map_url !== null && String(map_url).trim() !== "" ? String(map_url).trim() : null;

            const insertResult = await db.prepare(`
              INSERT INTO routes_data (day, route_name, sheet_name, sequence, customer_name, remark, customer_code, boxes, amount, map_url, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).bind(
              day,
              route_name,
              sheet_name,
              finalSeq,
              customer_name.trim(),
              remark ? remark.trim() : "",
              String(customer_code).trim(),
              boxCount,
              amountVal,
              mapUrlVal
            ).run();

            return json({
              success: true,
              data: {
                id: insertResult.meta.last_row_id,
                day,
                route_name,
                sheet_name,
                sequence: finalSeq,
                customer_name,
                remark: remark || "",
                customer_code,
                boxes: boxCount,
                amount: amountVal,
                map_url: mapUrlVal
              }
            }, 201);
          } catch (err) {
            return json({ success: false, error: err.message || String(err) }, 500);
          }
        }
      }

      // 9. /api/items/:id (GET, PUT, DELETE)
      const itemMatch = url.pathname.match(/^\/api\/items\/(\d+)$/);
      if (itemMatch) {
        if (!db) return json({ success: false, error: "D1 database binding 'DB' not found." }, 500);
        const id = itemMatch[1];
        await ensureSchema();

        if (request.method === "GET") {
          const item = await db.prepare("SELECT * FROM routes_data WHERE id = ?").bind(id).first();
          if (!item) return json({ success: false, error: "Item not found" }, 404);
          return json({ success: true, data: item });
        }

        if (request.method === "PUT") {
          const body = await request.json();
          const { day, route_name, customer_name, customer_code, remark, sequence, boxes, amount, map_url } = body;
          const existing = await db.prepare("SELECT * FROM routes_data WHERE id = ?").bind(id).first();
          if (!existing) return json({ success: false, error: "Item not found" }, 404);

          const updatedDay = day || existing.day;
          const updatedRoute = route_name || existing.route_name;
          const updatedName = customer_name !== undefined ? customer_name.trim() : existing.customer_name;
          let updatedCode = customer_code !== undefined ? String(customer_code).trim() : existing.customer_code;
          if (updatedCode && !updatedCode.toUpperCase().startsWith('PC')) {
            updatedCode = 'PC' + updatedCode;
          }
          const updatedRemark = remark !== undefined ? remark.trim() : existing.remark;
          const updatedSeq = sequence !== undefined ? Number(sequence) : existing.sequence;
          const updatedSheet = body.sheet_name || existing.sheet_name;
          const updatedBoxes = boxes !== undefined ? (boxes !== null && boxes !== "" ? Number(boxes) : null) : existing.boxes;
          const updatedAmount = amount !== undefined ? (amount !== null && amount !== "" ? parseFloat(amount) : null) : existing.amount;
          const updatedMapUrl = map_url !== undefined ? (map_url !== null && String(map_url).trim() !== "" ? String(map_url).trim() : null) : existing.map_url;

          await db.prepare(`
            UPDATE routes_data 
            SET day = ?, route_name = ?, sheet_name = ?, sequence = ?, customer_name = ?, remark = ?, customer_code = ?, boxes = ?, amount = ?, map_url = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).bind(updatedDay, updatedRoute, updatedSheet, updatedSeq, updatedName, updatedRemark, updatedCode, updatedBoxes, updatedAmount, updatedMapUrl, id).run();

          return json({
            success: true,
            data: {
              id: Number(id),
              day: updatedDay,
              route_name: updatedRoute,
              sheet_name: updatedSheet,
              sequence: updatedSeq,
              customer_name: updatedName,
              remark: updatedRemark,
              customer_code: updatedCode,
              boxes: updatedBoxes,
              amount: updatedAmount,
              map_url: updatedMapUrl
            }
          });
        }

        if (request.method === "DELETE") {
          const existing = await db.prepare("SELECT * FROM routes_data WHERE id = ?").bind(id).first();
          if (!existing) return json({ success: false, error: "Item not found" }, 404);
          await db.prepare("DELETE FROM routes_data WHERE id = ?").bind(id).run();
          return json({ success: true, message: "Item deleted", id: Number(id) });
        }
      }

      return json({ success: false, error: "Not Found" }, 404);
    }

    // ==================== STATIC ASSETS FALLBACK ====================
    return env.ASSETS.fetch(request);
  }
};
