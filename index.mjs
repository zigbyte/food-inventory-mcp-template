import crypto from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { getCredentials } from './auth-handler.mjs';
import { getPublicOrigin, handleOAuthRoutes, verifyMcpBearerToken } from './mcp-oauth.mjs';
import {
  appendItems,
  batchUpdateItems,
  getAllItems,
  getInventoryLogs,
  updateItemRow,
} from './sheets-client.mjs';

const CATEGORY_ENUM = z.enum([
  'protein',
  'produce',
  'dairy',
  'grain',
  'frozen_meal',
  'snack',
  'condiment',
  'other',
]);

const LOCATION_ENUM = z.enum(['fridge', 'freezer', 'pantry']);
const STATUS_ENUM = z.enum(['active', 'consumed', 'discarded']);

const DATE_YYYY_MM_DD = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format')
  .refine((val) => {
    const [y, m, d] = val.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, 'Invalid calendar date');

function textResult(obj, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

function parseExpiryEndOfDayMs(dateStr) {
  if (!dateStr) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  }
  return new Date(dateStr).getTime();
}

function formatNutritionNotes(input) {
  const parts = [];
  if (input.calories !== undefined) parts.push(`${input.calories} kcal`);
  if (input.protein_g !== undefined) parts.push(`${input.protein_g}g protein`);
  if (input.carbs_g !== undefined) parts.push(`${input.carbs_g}g carbs`);
  if (input.fat_g !== undefined) parts.push(`${input.fat_g}g fat`);
  const macroStr = parts.join(', ');
  if (macroStr && input.nutrition_notes) return `${macroStr} | ${input.nutrition_notes.trim()}`;
  return macroStr || (input.nutrition_notes ? input.nutrition_notes.trim() : '');
}

function resolveTargetItem(all, { id, name_query, includeInactive = false }) {
  if (id) {
    const match = all.find((item) => item.id === id && (includeInactive || item.status === 'active'));
    return match ? { target: match } : { error: `No active item found with id "${id}".` };
  }
  const q = name_query.trim().toLowerCase();
  const matches = all.filter(
    (item) =>
      (includeInactive || item.status === 'active') && item.name.toLowerCase().includes(q)
  );
  if (matches.length === 0) {
    return { error: `No active item found matching "${name_query}".` };
  }
  if (matches.length > 1) {
    const exact = matches.filter((m) => m.name.toLowerCase() === q);
    if (exact.length === 1) return { target: exact[0] };
    return {
      error: `Multiple active items match "${name_query}". Specify the exact id.`,
      matches: matches.slice(0, 10).map((m) => ({
        id: m.id,
        name: m.name,
        storage_location: m.storage_location,
        quantity: m.quantity,
        unit: m.unit,
      })),
    };
  }
  return { target: matches[0] };
}

function createFoodInventoryServer() {
  const server = new McpServer({
    name: 'food-inventory-mcp',
    version: '0.2.0',
  });

  // 1. add_items
  server.registerTool(
    'add_items',
    {
      description:
        'Batch-add one or more food items or frozen meals to the cloud Google Sheet inventory.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: CATEGORY_ENUM.default('other'),
              storage_location: LOCATION_ENUM.default('pantry'),
              quantity: z.number().finite().positive().max(100_000).default(1),
              unit: z.string().trim().min(1).max(50).default('count'),
              expires_at: DATE_YYYY_MM_DD.optional().describe('ISO date YYYY-MM-DD (optional)'),
              calories: z.number().finite().nonnegative().max(50_000).optional(),
              protein_g: z.number().finite().nonnegative().max(5_000).optional(),
              carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
              fat_g: z.number().finite().nonnegative().max(5_000).optional(),
              nutrition_notes: z.string().max(500).optional(),
            })
          )
          .min(1)
          .max(100),
      },
    },
    async ({ items }) => {
      const now = new Date().toISOString();
      const newRows = [];
      const logEntries = [];

      for (const input of items) {
        const id = crypto.randomUUID().slice(0, 12);
        const item = {
          id,
          name: input.name,
          category: input.category,
          storage_location: input.storage_location,
          quantity: input.quantity,
          unit: input.unit,
          expires_at: input.expires_at || null,
          nutrition_notes: formatNutritionNotes(input),
          added_at: now,
          updated_at: now,
          status: 'active',
        };
        newRows.push(item);
        logEntries.push({
          id: crypto.randomUUID().slice(0, 12),
          item_id: id,
          item_name: item.name,
          action: 'added',
          delta_quantity: item.quantity,
          timestamp: now,
          note: `Added to ${item.storage_location}`,
        });
      }

      await appendItems(newRows, logEntries);
      return textResult({ added_count: newRows.length, items: newRows });
    }
  );

  // 2. list_inventory
  server.registerTool(
    'list_inventory',
    {
      description:
        'List food inventory items with optional filters for location, category, expiration window, frozen age, sorting, and limit.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        storage_location: LOCATION_ENUM.optional(),
        category: CATEGORY_ENUM.optional(),
        status: STATUS_ENUM.default('active'),
        expiring_within_days: z.number().int().nonnegative().max(3650).optional(),
        frozen_older_than_days: z.number().int().nonnegative().max(3650).optional(),
        sort_by: z.enum(['expires_at', 'added_at', 'name']).default('expires_at'),
        limit: z.number().int().positive().max(500).default(100),
      },
    },
    async ({
      storage_location,
      category,
      status,
      expiring_within_days,
      frozen_older_than_days,
      sort_by,
      limit,
    }) => {
      const all = await getAllItems();
      const nowMs = Date.now();

      const filtered = all.filter((item) => {
        if (status && item.status !== status) return false;
        if (storage_location && item.storage_location !== storage_location) return false;
        if (category && item.category !== category) return false;

        if (expiring_within_days !== undefined) {
          if (!item.expires_at) return false;
          const expMs = parseExpiryEndOfDayMs(item.expires_at);
          if (isNaN(expMs)) return false;
          const cutoffMs = nowMs + expiring_within_days * 86_400_000;
          if (expMs > cutoffMs) return false;
        }

        if (frozen_older_than_days !== undefined) {
          if (item.storage_location !== 'freezer' || !item.added_at) return false;
          const addedMs = new Date(item.added_at).getTime();
          if (isNaN(addedMs)) return false;
          const ageDays = (nowMs - addedMs) / 86_400_000;
          if (ageDays < frozen_older_than_days) return false;
        }

        return true;
      });

      filtered.sort((a, b) => {
        if (sort_by === 'name') return a.name.localeCompare(b.name);
        if (sort_by === 'added_at') return (a.added_at || '').localeCompare(b.added_at || '');
        if (!a.expires_at && !b.expires_at) return 0;
        if (!a.expires_at) return 1;
        if (!b.expires_at) return -1;
        return a.expires_at.localeCompare(b.expires_at);
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        items: filtered.slice(0, limit),
      });
    }
  );

  // 3. consume_or_update_item
  server.registerTool(
    'consume_or_update_item',
    {
      description:
        'Consume (subtract) quantity, update details, move between fridge/freezer/pantry, or mark an active item consumed/discarded.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: z
        .object({
          id: z.string().trim().min(1).optional().describe('Item ID (preferred if known)'),
          name_query: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe('Case-insensitive name match if ID is not provided'),
          consume_quantity: z.number().finite().positive().max(100_000).optional(),
          new_quantity: z.number().finite().nonnegative().max(100_000).optional(),
          storage_location: LOCATION_ENUM.optional(),
          expires_at: z.union([DATE_YYYY_MM_DD, z.literal('')]).optional(),
          nutrition_notes: z.string().max(500).optional(),
          status: STATUS_ENUM.optional(),
          note: z.string().max(300).optional(),
        })
        .refine((v) => Boolean(v.id || v.name_query), {
          message: 'Provide either id or name_query.',
        })
        .refine((v) => !(v.consume_quantity !== undefined && v.new_quantity !== undefined), {
          message: 'Provide either consume_quantity or new_quantity, not both.',
        }),
    },
    async ({
      id,
      name_query,
      consume_quantity,
      new_quantity,
      storage_location,
      expires_at,
      nutrition_notes,
      status,
      note,
    }) => {
      const all = await getAllItems();
      const resolved = resolveTargetItem(all, { id, name_query });
      if (resolved.error) {
        return textResult(resolved, true);
      }

      const target = resolved.target;
      const now = new Date().toISOString();
      let delta = 0;
      const actions = [];
      const updated = { ...target, updated_at: now };

      if (consume_quantity !== undefined) {
        const nextQty = Math.max(0, Number((target.quantity - consume_quantity).toFixed(3)));
        delta = Number((nextQty - target.quantity).toFixed(3));
        updated.quantity = nextQty;
        actions.push('consumed');
        if (nextQty === 0 && !status) {
          updated.status = 'consumed';
        }
      } else if (new_quantity !== undefined) {
        delta = Number((new_quantity - target.quantity).toFixed(3));
        updated.quantity = new_quantity;
        actions.push('updated');
        if (new_quantity === 0 && !status) {
          updated.status = 'consumed';
        }
      }

      if (storage_location && storage_location !== target.storage_location) {
        updated.storage_location = storage_location;
        actions.push('moved');
      }
      if (expires_at !== undefined) {
        updated.expires_at = expires_at === '' ? null : expires_at;
      }
      if (nutrition_notes !== undefined) updated.nutrition_notes = nutrition_notes.trim();
      if (status) {
        updated.status = status;
        if (status === 'discarded') actions.push('discarded');
      }

      const action = actions[0] || 'updated';
      const logEntry = {
        id: crypto.randomUUID().slice(0, 12),
        item_id: updated.id,
        item_name: updated.name,
        action,
        delta_quantity: delta,
        timestamp: now,
        note: note || `${actions.join('+') || 'updated'}${storage_location ? ` -> ${storage_location}` : ''}`,
      };

      await updateItemRow(target.rowNumber, target.id, updated, logEntry);
      return textResult({ updated: true, item: updated, log: logEntry });
    }
  );

  // 4. consume_batch (multi-ingredient recipe consumption)
  server.registerTool(
    'consume_batch',
    {
      description:
        'Consume multiple ingredients in a single atomic batch when cooking a recipe.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z
              .object({
                id: z.string().trim().min(1).optional(),
                name_query: z.string().trim().min(1).max(200).optional(),
                consume_quantity: z.number().finite().positive().max(100_000),
                note: z.string().max(300).optional(),
              })
              .refine((v) => Boolean(v.id || v.name_query), {
                message: 'Each item requires id or name_query.',
              })
          )
          .min(1)
          .max(50),
        recipe_note: z.string().max(300).optional(),
      },
    },
    async ({ items, recipe_note }) => {
      const all = await getAllItems();
      const now = new Date().toISOString();
      const updates = [];
      const logEntries = [];
      const seenRowIds = new Set();

      for (const reqItem of items) {
        const resolved = resolveTargetItem(all, reqItem);
        if (resolved.error) {
          return textResult({ error: resolved.error, matches: resolved.matches }, true);
        }
        const target = resolved.target;
        if (seenRowIds.has(target.id)) {
          return textResult(
            { error: `Duplicate target item "${target.name}" (${target.id}) in batch.` },
            true
          );
        }
        seenRowIds.add(target.id);

        const nextQty = Math.max(0, Number((target.quantity - reqItem.consume_quantity).toFixed(3)));
        const delta = Number((nextQty - target.quantity).toFixed(3));
        const updated = {
          ...target,
          quantity: nextQty,
          updated_at: now,
          status: nextQty === 0 ? 'consumed' : target.status,
        };

        updates.push({ rowNumber: target.rowNumber, expectedId: target.id, item: updated });
        logEntries.push({
          id: crypto.randomUUID().slice(0, 12),
          item_id: updated.id,
          item_name: updated.name,
          action: 'consumed',
          delta_quantity: delta,
          timestamp: now,
          note: reqItem.note || recipe_note || 'Recipe batch consumption',
        });
      }

      await batchUpdateItems(updates, logEntries);
      return textResult({
        consumed_count: updates.length,
        items: updates.map((u) => u.item),
      });
    }
  );

  // 5. search_inventory
  server.registerTool(
    'search_inventory',
    {
      description:
        'Search food inventory by keyword across item names, categories, and nutrition notes, optionally including full 12+ month history.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        query: z.string().trim().min(1).max(200),
        include_history: z.boolean().default(false),
        limit: z.number().int().positive().max(500).default(50),
      },
    },
    async ({ query, include_history, limit }) => {
      const q = query.toLowerCase();
      const all = await getAllItems();
      const matches = all.filter((item) => {
        if (!include_history && item.status !== 'active') return false;
        return (
          item.name.toLowerCase().includes(q) ||
          item.category.toLowerCase().includes(q) ||
          (item.nutrition_notes || '').toLowerCase().includes(q)
        );
      });

      const recent_logs = include_history
        ? (await getInventoryLogs())
            .filter(
              (l) =>
                l.item_name.toLowerCase().includes(q) ||
                (l.note || '').toLowerCase().includes(q)
            )
            .slice(0, limit)
        : undefined;

      return textResult({
        count: matches.length,
        items: matches.slice(0, limit),
        recent_logs,
      });
    }
  );

  // 6. get_inventory_summary
  server.registerTool(
    'get_inventory_summary',
    {
      description:
        'Get a compact summary of active inventory by storage location, expired items, items expiring within 7 days, and frozen meals.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {},
    },
    async () => {
      const all = await getAllItems();
      const active = all.filter((i) => i.status === 'active');
      const nowMs = Date.now();
      const sevenDaysMs = nowMs + 7 * 86_400_000;

      const byLocation = { fridge: 0, freezer: 0, pantry: 0 };
      const expiredItems = [];
      const expiringSoon = [];
      const frozenMeals = [];

      for (const item of active) {
        if (byLocation[item.storage_location] !== undefined) {
          byLocation[item.storage_location] += 1;
        }
        if (item.expires_at) {
          const expMs = parseExpiryEndOfDayMs(item.expires_at);
          if (!isNaN(expMs)) {
            const entry = {
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              unit: item.unit,
              storage_location: item.storage_location,
              expires_at: item.expires_at,
            };
            if (expMs < nowMs) {
              expiredItems.push(entry);
            } else if (expMs <= sevenDaysMs) {
              expiringSoon.push(entry);
            }
          }
        }
        if (item.storage_location === 'freezer' || item.category === 'frozen_meal') {
          const addedMs = item.added_at ? new Date(item.added_at).getTime() : NaN;
          const ageDays = !isNaN(addedMs) ? Math.floor((nowMs - addedMs) / 86_400_000) : null;
          frozenMeals.push({
            id: item.id,
            name: item.name,
            quantity: item.quantity,
            unit: item.unit,
            storage_location: item.storage_location,
            frozen_days: ageDays,
            nutrition_notes: item.nutrition_notes || undefined,
          });
        }
      }

      return textResult({
        total_active_items: active.length,
        by_location: byLocation,
        expired_items: expiredItems,
        expiring_within_7_days: expiringSoon,
        freezer_items: frozenMeals,
        total_historical_records: all.length,
      });
    }
  );

  return server;
}

function timingSafeBearerMatch(authHeader, expectedToken) {
  const expected = `Bearer ${expectedToken}`;
  const a = crypto.createHash('sha256').update(authHeader || '').digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const rawPort = process.env.PORT;
if (rawPort !== undefined && rawPort !== '') {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[food-inventory-mcp] Invalid PORT="${rawPort}". Must be an integer 1..65535.`);
    process.exit(1);
  }

  const { mcpAuthToken } = getCredentials();
  const allowDevNoAuth = process.env.ALLOW_UNAUTHENTICATED_DEV === '1';
  if (!mcpAuthToken && !allowDevNoAuth) {
    console.error(
      '[food-inventory-mcp] Refusing to start HTTP mode without MCP_AUTH_TOKEN (set ALLOW_UNAUTHENTICATED_DEV=1 for local dev).'
    );
    process.exit(1);
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (mcpAuthToken && (await handleOAuthRoutes(req, res, url, { mcpAuthToken, fallbackPort: port }))) {
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }

      if (mcpAuthToken && !verifyMcpBearerToken(req.headers.authorization, mcpAuthToken)) {
        const origin = getPublicOrigin(req, port);
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json',
          Allow: 'POST',
        });
        res.end(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp.' }));
        return;
      }

      const mcpServer = createFoodInventoryServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (err instanceof TypeError && String(err.message).includes('Invalid URL')) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bad Request: Invalid URL' }));
        }
        return;
      }
      console.error('[mcp-http] Error handling request:', err?.message || err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
      }
    }
  });

  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 10_000;
  httpServer.on('error', (err) => {
    console.error('[mcp-http] Server error:', err?.message || err);
    process.exit(1);
  });

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`[food-inventory-mcp] HTTP MCP server listening on port ${port} (/mcp)`);
  });
} else {
  const server = createFoodInventoryServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
