import crypto from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { getCredentials } from './auth-handler.mjs';
import { getPublicOrigin, handleOAuthRoutes, verifyMcpBearerToken } from './mcp-oauth.mjs';
import {
  appendGymEquipment,
  appendItems,
  appendReceipt,
  appendRecipe,
  batchUpdateItems,
  getAllGymEquipment,
  getAllItems,
  getAllRecipes,
  getBudgetDataset,
  getInventoryLogs,
  getItemsAndRecipes,
  updateGymEquipmentRow,
  updateItemRow,
  updateRecipeRow,
  upsertBudget,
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
const RECEIPT_CATEGORY_ENUM = z.enum(['groceries', 'dining', 'supplements', 'other']);
const BUDGET_PERIOD_ENUM = z.enum(['weekly', 'monthly']);
const BUDGET_CATEGORY_ENUM = z.enum(['all', 'groceries', 'dining', 'supplements', 'other']);
const GYM_CATEGORY_ENUM = z.enum([
  'free_weights',
  'barbell_plates',
  'rack_bench',
  'cable_machine',
  'cardio',
  'bands_mobility',
  'bodyweight',
  'accessories',
  'other',
]);
const GYM_STATUS_ENUM = z.enum(['active', 'maintenance', 'retired']);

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

const RECIPE_INPUT_SHAPE = {
  rating: z.number().int().min(1).max(5).optional().describe('User rating 1 (hated) to 5 (loved)'),
  would_make_again: z.boolean().optional().describe('Whether the user wants to make this again'),
  tags: z
    .union([z.string().max(300), z.array(z.string().trim().min(1).max(60)).max(20)])
    .optional()
    .describe('Comma-separated tags or array (e.g. ["high-protein", "quick"])'),
  key_ingredients: z
    .union([z.string().max(500), z.array(z.string().trim().min(1).max(100)).max(40)])
    .optional()
    .describe('Comma-separated key ingredients or array'),
  calories: z.number().finite().nonnegative().max(50_000).optional(),
  protein_g: z.number().finite().nonnegative().max(5_000).optional(),
  carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
  fat_g: z.number().finite().nonnegative().max(5_000).optional(),
  nutrition_notes: z.string().max(500).optional(),
  opinion_notes: z.string().max(1000).optional().describe('User opinion, tweaks, or feedback'),
};

function normalizeRecipeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeCommaList(val) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val
      .map((s) => String(s).trim())
      .filter(Boolean)
      .join(', ');
  }
  return String(val).trim();
}

function hasNutritionInput(input) {
  return (
    input.calories !== undefined ||
    input.protein_g !== undefined ||
    input.carbs_g !== undefined ||
    input.fat_g !== undefined ||
    input.nutrition_notes !== undefined
  );
}

async function upsertRecipe(input, { defaultIncrementTimesMade = false, now = new Date().toISOString() } = {}) {
  const all = await getAllRecipes();
  let existing = null;

  if (input.id) {
    existing = all.find((r) => r.id === input.id);
    if (!existing) {
      return { error: `No recipe found with id "${input.id}".` };
    }
  } else {
    const norm = normalizeRecipeName(input.name);
    existing = all.find((r) => normalizeRecipeName(r.name) === norm) || null;
  }

  const tags = normalizeCommaList(input.tags);
  const keyIngredients = normalizeCommaList(input.key_ingredients);
  const nutritionProvided = hasNutritionInput(input);
  const formattedNutrition = nutritionProvided ? formatNutritionNotes(input) : undefined;

  if (existing) {
    const inc = input.increment_times_made ?? defaultIncrementTimesMade;
    const updated = {
      ...existing,
      name: input.name ? input.name.trim() : existing.name,
      rating: input.rating !== undefined ? input.rating : existing.rating,
      would_make_again:
        input.would_make_again !== undefined ? input.would_make_again : existing.would_make_again,
      tags: tags !== undefined ? tags : existing.tags,
      key_ingredients: keyIngredients !== undefined ? keyIngredients : existing.key_ingredients,
      nutrition_notes:
        formattedNutrition !== undefined ? formattedNutrition : existing.nutrition_notes,
      opinion_notes:
        input.opinion_notes !== undefined ? input.opinion_notes.trim() : existing.opinion_notes,
      times_made: existing.times_made + (inc ? 1 : 0),
      last_made_at: inc ? now : existing.last_made_at || now,
      updated_at: now,
    };
    await updateRecipeRow(existing.rowNumber, existing.id, updated);
    return { action: 'updated', recipe: updated };
  }

  const created = {
    id: crypto.randomUUID().slice(0, 12),
    name: input.name.trim(),
    rating: input.rating ?? null,
    would_make_again: input.would_make_again ?? null,
    tags: tags ?? '',
    key_ingredients: keyIngredients ?? '',
    nutrition_notes: formattedNutrition ?? '',
    opinion_notes: input.opinion_notes ? input.opinion_notes.trim() : '',
    times_made: 1,
    last_made_at: now,
    created_at: now,
    updated_at: now,
  };
  await appendRecipe(created);
  return { action: 'created', recipe: created };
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

function createVaultServer() {
  const server = new McpServer({
    name: 'vault',
    version: '0.3.0',
  });

  // 1. add_items
  server.registerTool(
    'add_items',
    {
      description:
        'Batch-add one or more food items or frozen meals to the cloud Google Sheet inventory, optionally logging the trip receipt total.',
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
              total_cost: z
                .number()
                .finite()
                .nonnegative()
                .max(100_000)
                .optional()
                .describe('Optional line-item price paid'),
              store: z.string().trim().max(100).optional().describe('Optional store name'),
            })
          )
          .min(1)
          .max(100),
        trip: z
          .object({
            store: z.string().trim().min(1).max(100),
            total_paid: z.number().finite().positive().max(100_000),
            date: DATE_YYYY_MM_DD.optional(),
            category: RECEIPT_CATEGORY_ENUM.default('groceries'),
            note: z.string().max(300).optional(),
          })
          .optional()
          .describe('Optional receipt-level total to log in the receipts tab for budgeting.'),
      },
    },
    async ({ items, trip }) => {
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
          total_cost: input.total_cost !== undefined ? input.total_cost : null,
          store: input.store || trip?.store || '',
        };
        newRows.push(item);
        logEntries.push({
          id: crypto.randomUUID().slice(0, 12),
          item_id: id,
          item_name: item.name,
          action: 'added',
          delta_quantity: item.quantity,
          timestamp: now,
          note: `Added to ${item.storage_location}${item.store ? ` (${item.store})` : ''}`,
        });
      }

      await appendItems(newRows, logEntries);

      let receiptResult;
      let receiptWarning;
      if (trip) {
        try {
          const receipt = {
            id: crypto.randomUUID().slice(0, 12),
            date: trip.date || now.slice(0, 10),
            store: trip.store,
            total_paid: trip.total_paid,
            category: trip.category,
            note: trip.note || `${newRows.length} items logged`,
          };
          await appendReceipt(receipt);
          receiptResult = receipt;
        } catch (err) {
          receiptWarning = err?.message || String(err);
        }
      }

      return textResult({
        added_count: newRows.length,
        items: newRows,
        ...(receiptResult ? { receipt: receiptResult } : {}),
        ...(receiptWarning ? { receipt_warning: receiptWarning } : {}),
      });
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
          total_cost: z.number().finite().nonnegative().max(100_000).optional(),
          store: z.string().trim().max(100).optional(),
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
      total_cost,
      store,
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
      if (total_cost !== undefined) updated.total_cost = total_cost;
      if (store !== undefined) updated.store = store;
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
        recipe: z
          .object({
            id: z.string().trim().min(1).optional(),
            name: z.string().trim().min(1).max(200),
            ...RECIPE_INPUT_SHAPE,
          })
          .optional()
          .describe(
            'Optional tested recipe to log/increment in the recipes tab after deducting ingredients.'
          ),
        yield_items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: CATEGORY_ENUM.default('frozen_meal'),
              storage_location: LOCATION_ENUM.default('freezer'),
              quantity: z.number().finite().positive().max(100_000).default(1),
              unit: z.string().trim().min(1).max(50).default('portions'),
              expires_at: DATE_YYYY_MM_DD.optional(),
              calories: z.number().finite().nonnegative().max(50_000).optional(),
              protein_g: z.number().finite().nonnegative().max(5_000).optional(),
              carbs_g: z.number().finite().nonnegative().max(5_000).optional(),
              fat_g: z.number().finite().nonnegative().max(5_000).optional(),
              nutrition_notes: z.string().max(500).optional(),
            })
          )
          .max(20)
          .optional()
          .describe(
            'Optional cooked leftovers or meal-prep portions produced by this batch to add back into inventory.'
          ),
      },
    },
    async ({ items, recipe_note, recipe, yield_items }) => {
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
          note: reqItem.note || recipe_note || recipe?.name || 'Recipe batch consumption',
        });
      }

      await batchUpdateItems(updates, logEntries);

      let yieldedRows;
      let yieldWarning;
      if (yield_items && yield_items.length > 0) {
        try {
          const newRows = [];
          const yieldLogs = [];
          for (const y of yield_items) {
            const id = crypto.randomUUID().slice(0, 12);
            const row = {
              id,
              name: y.name,
              category: y.category,
              storage_location: y.storage_location,
              quantity: y.quantity,
              unit: y.unit,
              expires_at: y.expires_at || null,
              nutrition_notes: formatNutritionNotes(y),
              added_at: now,
              updated_at: now,
              status: 'active',
              total_cost: null,
              store: '',
            };
            newRows.push(row);
            yieldLogs.push({
              id: crypto.randomUUID().slice(0, 12),
              item_id: id,
              item_name: row.name,
              action: 'added',
              delta_quantity: row.quantity,
              timestamp: now,
              note: `Yield from ${recipe?.name || recipe_note || 'batch cooking'}`,
            });
          }
          await appendItems(newRows, yieldLogs);
          yieldedRows = newRows;
        } catch (err) {
          yieldWarning = err?.message || String(err);
        }
      }

      let recipeResult;
      let recipeWarning;
      if (recipe) {
        try {
          const res = await upsertRecipe(
            {
              ...recipe,
              key_ingredients:
                recipe.key_ingredients !== undefined
                  ? recipe.key_ingredients
                  : updates.map((u) => u.item.name),
            },
            { defaultIncrementTimesMade: true, now }
          );
          if (res.error) {
            recipeWarning = res.error;
          } else {
            recipeResult = res;
          }
        } catch (err) {
          recipeWarning = err?.message || String(err);
        }
      }

      return textResult({
        consumed_count: updates.length,
        items: updates.map((u) => u.item),
        ...(yieldedRows ? { yielded_items: yieldedRows } : {}),
        ...(yieldWarning ? { yield_warning: yieldWarning } : {}),
        ...(recipeResult ? { recipe: recipeResult } : {}),
        ...(recipeWarning ? { recipe_warning: recipeWarning } : {}),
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
        'Get a compact summary of active inventory by storage location, expired items, items expiring within 7 days, stale undated fridge perishables, frozen meals, recent waste, and disliked recipes to avoid.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {},
    },
    async () => {
      const { items: all, recipes } = await getItemsAndRecipes();
      const active = all.filter((i) => i.status === 'active');
      const nowMs = Date.now();
      const sevenDaysMs = nowMs + 7 * 86_400_000;
      const thirtyDaysAgoMs = nowMs - 30 * 86_400_000;

      const byLocation = { fridge: 0, freezer: 0, pantry: 0 };
      const expiredItems = [];
      const expiringSoon = [];
      const staleUndatedPerishables = [];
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
        } else if (
          item.storage_location === 'fridge' &&
          ['produce', 'protein', 'dairy'].includes(item.category) &&
          item.added_at
        ) {
          const addedMs = new Date(item.added_at).getTime();
          if (!isNaN(addedMs)) {
            const ageDays = Math.floor((nowMs - addedMs) / 86_400_000);
            if (ageDays >= 5) {
              staleUndatedPerishables.push({
                id: item.id,
                name: item.name,
                category: item.category,
                quantity: item.quantity,
                unit: item.unit,
                fridge_days: ageDays,
              });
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

      const discardedLast30d = all.filter((i) => {
        if (i.status !== 'discarded' || !i.updated_at) return false;
        const ms = new Date(i.updated_at).getTime();
        return !isNaN(ms) && ms >= thirtyDaysAgoMs;
      });

      const dislikedRecipes = recipes
        .filter(
          (r) =>
            r.would_make_again === false ||
            (r.would_make_again === null && r.rating !== null && r.rating <= 2)
        )
        .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
        .slice(0, 50)
        .map((r) => ({ name: r.name, rating: r.rating }));

      return textResult({
        total_active_items: active.length,
        by_location: byLocation,
        expired_items: expiredItems.slice(0, 50),
        expiring_within_7_days: expiringSoon.slice(0, 50),
        stale_undated_perishables: staleUndatedPerishables.slice(0, 30),
        freezer_items: frozenMeals.slice(0, 50),
        waste_last_30d: {
          discarded_count: discardedLast30d.length,
          discarded_sample: discardedLast30d.slice(0, 20).map((i) => ({
            name: i.name,
            category: i.category,
            quantity: i.quantity,
            unit: i.unit,
          })),
        },
        total_historical_records: all.length,
        recipes_summary: {
          total_recipes: recipes.length,
          disliked_recipes: dislikedRecipes,
        },
      });
    }
  );

  // 7. log_recipe
  server.registerTool(
    'log_recipe',
    {
      description:
        'Log a tested recipe and the user rating/opinion to the recipes worksheet, or update an existing recipe in place. Check list_recipes first if unsure of exact recipe name.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: z
        .object({
          id: z.string().trim().min(1).optional().describe('Recipe ID (preferred if updating)'),
          name: z.string().trim().min(1).max(200).optional().describe('Recipe name'),
          increment_times_made: z
            .boolean()
            .default(false)
            .describe(
              'Set true only when logging another cook of an existing recipe; defaults to false for rating/opinion edits.'
            ),
          ...RECIPE_INPUT_SHAPE,
        })
        .refine((v) => Boolean(v.id || v.name), {
          message: 'Provide either id or name.',
        }),
    },
    async (input) => {
      const result = await upsertRecipe(input, { defaultIncrementTimesMade: false });
      if (result.error) {
        return textResult(result, true);
      }
      return textResult(result);
    }
  );

  // 8. list_recipes
  server.registerTool(
    'list_recipes',
    {
      description:
        'List or search tested recipes with user ratings, opinions, tags, and nutrition notes. Call before suggesting recipes to find favorites and avoid disliked meals.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Keyword search across name, tags, key_ingredients, and opinion_notes'),
        min_rating: z.number().int().min(1).max(5).optional(),
        max_rating: z.number().int().min(1).max(5).optional(),
        would_make_again: z.boolean().optional(),
        tag: z.string().trim().min(1).max(60).optional(),
        sort_by: z.enum(['last_made_at', 'rating', 'times_made', 'name']).default('last_made_at'),
        limit: z.number().int().positive().max(200).default(25),
      },
    },
    async ({ query, min_rating, max_rating, would_make_again, tag, sort_by, limit }) => {
      const all = await getAllRecipes();
      const q = query ? query.toLowerCase() : null;
      const t = tag ? tag.toLowerCase() : null;

      const filtered = all.filter((r) => {
        if (min_rating !== undefined && (r.rating === null || r.rating < min_rating)) return false;
        if (max_rating !== undefined && (r.rating === null || r.rating > max_rating)) return false;
        if (would_make_again !== undefined && r.would_make_again !== would_make_again) return false;
        if (t) {
          const tagList = (r.tags || '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
          if (!tagList.includes(t)) return false;
        }
        if (q) {
          const hay = `${r.name} ${r.tags} ${r.key_ingredients} ${r.opinion_notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        if (sort_by === 'name') return a.name.localeCompare(b.name);
        if (sort_by === 'times_made') return b.times_made - a.times_made;
        if (sort_by === 'rating') {
          if (a.rating === null && b.rating === null) return 0;
          if (a.rating === null) return 1;
          if (b.rating === null) return -1;
          return b.rating - a.rating;
        }
        return (b.last_made_at || '').localeCompare(a.last_made_at || '');
      });

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        recipes: filtered.slice(0, limit),
      });
    }
  );

  // 9. log_receipt
  server.registerTool(
    'log_receipt',
    {
      description:
        'Log a grocery or food trip receipt total to the receipts tab for low-friction weekly/monthly budget tracking.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        store: z.string().trim().min(1).max(100),
        total_paid: z.number().finite().positive().max(100_000),
        date: DATE_YYYY_MM_DD.optional().describe('Receipt date YYYY-MM-DD (defaults to today)'),
        category: RECEIPT_CATEGORY_ENUM.default('groceries'),
        note: z.string().max(300).optional(),
      },
    },
    async ({ store, total_paid, date, category, note }) => {
      const receipt = {
        id: crypto.randomUUID().slice(0, 12),
        date: date || new Date().toISOString().slice(0, 10),
        store,
        total_paid: Number(total_paid.toFixed(2)),
        category,
        note: note ? note.trim() : '',
      };
      await appendReceipt(receipt);
      return textResult({ logged: true, receipt });
    }
  );

  // 10. set_budget
  server.registerTool(
    'set_budget',
    {
      description:
        'Set or update a weekly or monthly food spending cap in the budgets tab.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        period: BUDGET_PERIOD_ENUM.default('monthly'),
        category: BUDGET_CATEGORY_ENUM.default('all'),
        cap_amount: z.number().finite().positive().max(1_000_000),
      },
    },
    async ({ period, category, cap_amount }) => {
      const now = new Date().toISOString();
      const res = await upsertBudget({
        id: crypto.randomUUID().slice(0, 12),
        period,
        category,
        cap_amount: Number(cap_amount.toFixed(2)),
        updated_at: now,
      });
      return textResult(res);
    }
  );

  // 11. get_budget_report
  server.registerTool(
    'get_budget_report',
    {
      description:
        'Get weekly/monthly spend vs. budget caps from receipts, store spend breakdown, discarded food waste cost with price coverage, and optional store price comparison.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        period: BUDGET_PERIOD_ENUM.default('monthly'),
        store: z.string().trim().min(1).max(100).optional(),
        item_query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional keyword to compare unit prices across stores'),
      },
    },
    async ({ period, store, item_query }) => {
      const { receipts, budgets, items } = await getBudgetDataset();
      const now = new Date();
      let startDateStr;
      let endDateStr;

      if (period === 'weekly') {
        const utcDay = now.getUTCDay();
        const diffToMon = (utcDay + 6) % 7;
        const mon = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMon)
        );
        const sun = new Date(mon.getTime() + 6 * 86_400_000);
        startDateStr = mon.toISOString().slice(0, 10);
        endDateStr = sun.toISOString().slice(0, 10);
      } else {
        const y = now.getUTCFullYear();
        const m = now.getUTCMonth();
        startDateStr = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
        endDateStr = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
      }

      const storeFilter = store ? store.toLowerCase() : null;
      const periodReceipts = receipts.filter((r) => {
        if (!r.date || r.date < startDateStr || r.date > endDateStr) return false;
        if (storeFilter && !r.store.toLowerCase().includes(storeFilter)) return false;
        return true;
      });

      const totalSpent = Number(
        periodReceipts.reduce((sum, r) => sum + (Number(r.total_paid) || 0), 0).toFixed(2)
      );

      const spendByCategory = {};
      const spendByStoreMap = new Map();
      for (const r of periodReceipts) {
        spendByCategory[r.category] = Number(
          ((spendByCategory[r.category] || 0) + (Number(r.total_paid) || 0)).toFixed(2)
        );
        const storeKey = r.store || 'Unknown';
        const prev = spendByStoreMap.get(storeKey) || { store: storeKey, total_paid: 0, trips: 0 };
        prev.total_paid = Number((prev.total_paid + (Number(r.total_paid) || 0)).toFixed(2));
        prev.trips += 1;
        spendByStoreMap.set(storeKey, prev);
      }

      const activeBudgets = budgets.filter((b) => b.period === period);
      const budgetStatus = activeBudgets.map((b) => {
        const spent = b.category === 'all' ? totalSpent : spendByCategory[b.category] || 0;
        const remaining = Number((b.cap_amount - spent).toFixed(2));
        const pctUsed = b.cap_amount > 0 ? Number(((spent / b.cap_amount) * 100).toFixed(1)) : 0;
        return {
          category: b.category,
          cap_amount: b.cap_amount,
          spent,
          remaining,
          pct_used: pctUsed,
          over_budget: spent > b.cap_amount,
        };
      });

      const periodDiscarded = items.filter((i) => {
        if (i.status !== 'discarded' || !i.updated_at) return false;
        const d = i.updated_at.slice(0, 10);
        return d >= startDateStr && d <= endDateStr;
      });
      const pricedDiscarded = periodDiscarded.filter((i) => i.total_cost !== null);
      const wastedCost = Number(
        pricedDiscarded.reduce((sum, i) => sum + (i.total_cost || 0), 0).toFixed(2)
      );

      const pricedItems = items.filter((i) => i.total_cost !== null && i.store);
      const itemQueryLower = item_query ? item_query.toLowerCase() : null;
      const comparisonMap = new Map();
      for (const item of pricedItems) {
        if (itemQueryLower && !item.name.toLowerCase().includes(itemQueryLower)) continue;
        if (storeFilter && !item.store.toLowerCase().includes(storeFilter)) continue;
        const qty = item.quantity > 0 ? item.quantity : 1;
        const unitCost = item.total_cost / qty;
        const key = `${normalizeRecipeName(item.name)}__${item.unit.toLowerCase()}`;
        let entry = comparisonMap.get(key);
        if (!entry) {
          entry = {
            name: item.name,
            unit: item.unit,
            stores: new Map(),
          };
          comparisonMap.set(key, entry);
        }
        const storeName = item.store;
        const sEntry = entry.stores.get(storeName) || {
          store: storeName,
          total_cost_sum: 0,
          unit_cost_sum: 0,
          samples: 0,
          last_cost: item.total_cost,
        };
        sEntry.total_cost_sum += item.total_cost;
        sEntry.unit_cost_sum += unitCost;
        sEntry.samples += 1;
        sEntry.last_cost = item.total_cost;
        entry.stores.set(storeName, sEntry);
      }

      const itemPriceComparison = Array.from(comparisonMap.values())
        .map((entry) => {
          const stores = Array.from(entry.stores.values())
            .map((s) => ({
              store: s.store,
              avg_unit_cost: Number((s.unit_cost_sum / s.samples).toFixed(4)),
              last_cost: Number(s.last_cost.toFixed(2)),
              samples: s.samples,
            }))
            .sort((a, b) => a.avg_unit_cost - b.avg_unit_cost);
          return {
            name: entry.name,
            unit: entry.unit,
            cheapest_store: stores[0]?.store || null,
            stores,
          };
        })
        .slice(0, 30);

      return textResult({
        period,
        window: { start: startDateStr, end: endDateStr },
        receipt_count: periodReceipts.length,
        total_spent: totalSpent,
        spend_by_category: spendByCategory,
        spend_by_store: Array.from(spendByStoreMap.values()).sort(
          (a, b) => b.total_paid - a.total_paid
        ),
        budget_status: budgetStatus,
        waste_summary: {
          discarded_count: periodDiscarded.length,
          priced_discarded_count: pricedDiscarded.length,
          price_coverage_pct:
            periodDiscarded.length > 0
              ? Number(((pricedDiscarded.length / periodDiscarded.length) * 100).toFixed(1))
              : 100,
          estimated_wasted_cost: wastedCost,
        },
        item_pricing_coverage: {
          priced_items: items.filter((i) => i.total_cost !== null).length,
          total_items: items.length,
        },
        item_price_comparison: itemPriceComparison,
      });
    }
  );

  // 12. get_shopping_list
  server.registerTool(
    'get_shopping_list',
    {
      description:
        'Generate a restock and meal-plan shopping list from recently depleted/discarded items and optional planned recipe names without duplicating items already in stock.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        lookback_days: z.number().int().min(1).max(90).default(14),
        recipe_names: z
          .array(z.string().trim().min(1).max(200))
          .max(20)
          .optional()
          .describe('Optional planned recipe names to check key_ingredients against active stock'),
      },
    },
    async ({ lookback_days, recipe_names }) => {
      const { items, recipes } = await getItemsAndRecipes();
      const activeItems = items.filter((i) => i.status === 'active');
      const activeNamesNorm = new Set(activeItems.map((i) => normalizeRecipeName(i.name)));
      const nowMs = Date.now();
      const cutoffMs = nowMs - lookback_days * 86_400_000;

      const depletedMap = new Map();
      for (const item of items) {
        if (item.status === 'active' || !item.updated_at) continue;
        const updatedMs = new Date(item.updated_at).getTime();
        if (isNaN(updatedMs) || updatedMs < cutoffMs) continue;
        const norm = normalizeRecipeName(item.name);
        if (activeNamesNorm.has(norm)) continue;
        if (!depletedMap.has(norm)) {
          depletedMap.set(norm, {
            name: item.name,
            category: item.category,
            last_status: item.status,
            preferred_store: item.store || undefined,
            unit: item.unit,
            depleted_at: item.updated_at.slice(0, 10),
          });
        }
      }

      const recipeGaps = [];
      if (recipe_names && recipe_names.length > 0) {
        for (const reqName of recipe_names) {
          const normReq = normalizeRecipeName(reqName);
          const match =
            recipes.find((r) => normalizeRecipeName(r.name) === normReq) ||
            recipes.find((r) => normalizeRecipeName(r.name).includes(normReq));
          if (!match) {
            recipeGaps.push({ recipe_query: reqName, found: false });
            continue;
          }
          const ingredients = (match.key_ingredients || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const available = [];
          const missing = [];
          for (const ing of ingredients) {
            const ingLow = ing.toLowerCase();
            const inStock = activeItems.some(
              (a) =>
                a.name.toLowerCase().includes(ingLow) || ingLow.includes(a.name.toLowerCase())
            );
            if (inStock) available.push(ing);
            else missing.push(ing);
          }
          recipeGaps.push({
            recipe_name: match.name,
            found: true,
            available_ingredients: available,
            missing_ingredients: missing,
          });
        }
      }

      const sevenDaysMs = nowMs + 7 * 86_400_000;
      const expiringSoon = activeItems
        .filter((i) => {
          if (!i.expires_at) return false;
          const ms = parseExpiryEndOfDayMs(i.expires_at);
          return !isNaN(ms) && ms >= nowMs && ms <= sevenDaysMs;
        })
        .slice(0, 20)
        .map((i) => ({ name: i.name, quantity: i.quantity, unit: i.unit, expires_at: i.expires_at }));

      return textResult({
        lookback_days,
        depleted_recently: Array.from(depletedMap.values()).slice(0, 50),
        recipe_gaps: recipeGaps,
        expiring_soon_to_use_first: expiringSoon,
      });
    }
  );

  // 13. add_gym_equipment
  server.registerTool(
    'add_gym_equipment',
    {
      description:
        'Batch-add gym or home workout equipment to the gym_equipment worksheet so the AI can generate equipment-aware workouts. Use physical unit count for quantity (e.g. 2 for a pair of dumbbells, 1 for a single kettlebell).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              category: GYM_CATEGORY_ENUM.default('other'),
              location: z
                .string()
                .trim()
                .min(1)
                .max(60)
                .default('home_gym')
                .describe('e.g. home_gym, garage, commercial_gym, travel'),
              quantity: z
                .number()
                .int()
                .positive()
                .max(1000)
                .default(1)
                .describe('Physical count of individual units (e.g. 2 for a pair of dumbbells)'),
              weight_or_resistance: z
                .string()
                .trim()
                .max(200)
                .optional()
                .describe('e.g. "5-50 lb per hand", "45 lb bar + 2x45/25/10/5 lb plates"'),
              increments: z
                .string()
                .trim()
                .max(100)
                .optional()
                .describe('e.g. "2.5 lb", "5 lb", "10 lb stack"'),
              attachments_or_notes: z
                .string()
                .trim()
                .max(500)
                .optional()
                .describe('Bench angles (flat/incline/decline), cable pulley ratio (1:1 or 2:1) & attachments, or space/injury notes'),
              status: GYM_STATUS_ENUM.default('active'),
            })
          )
          .min(1)
          .max(50),
      },
    },
    async ({ items }) => {
      const now = new Date().toISOString();
      const newRows = items.map((input) => ({
        id: crypto.randomUUID().slice(0, 12),
        name: input.name,
        category: input.category,
        location: input.location.toLowerCase(),
        quantity: input.quantity,
        weight_or_resistance: input.weight_or_resistance || '',
        increments: input.increments || '',
        attachments_or_notes: input.attachments_or_notes || '',
        status: input.status,
        added_at: now,
        updated_at: now,
      }));
      await appendGymEquipment(newRows);
      return textResult({ added_count: newRows.length, equipment: newRows });
    }
  );

  // 14. update_gym_equipment
  server.registerTool(
    'update_gym_equipment',
    {
      description:
        'Update gym equipment specs, location, quantity, attachments/notes, or status (active | maintenance | retired).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: z
        .object({
          id: z.string().trim().min(1).optional().describe('Equipment ID (preferred if known)'),
          name_query: z.string().trim().min(1).max(200).optional(),
          name: z.string().trim().min(1).max(200).optional(),
          category: GYM_CATEGORY_ENUM.optional(),
          location: z.string().trim().min(1).max(60).optional(),
          quantity: z.number().int().positive().max(1000).optional(),
          weight_or_resistance: z.string().trim().max(200).optional(),
          increments: z.string().trim().max(100).optional(),
          attachments_or_notes: z.string().trim().max(500).optional(),
          status: GYM_STATUS_ENUM.optional(),
        })
        .refine((v) => Boolean(v.id || v.name_query), {
          message: 'Provide either id or name_query.',
        }),
    },
    async ({
      id,
      name_query,
      name,
      category,
      location,
      quantity,
      weight_or_resistance,
      increments,
      attachments_or_notes,
      status,
    }) => {
      const all = await getAllGymEquipment();
      let target = null;
      if (id) {
        target = all.find((e) => e.id === id);
        if (!target) return textResult({ error: `No gym equipment found with id "${id}".` }, true);
      } else {
        const q = name_query.trim().toLowerCase();
        const matches = all.filter((e) => e.name.toLowerCase().includes(q));
        if (matches.length === 0) {
          return textResult({ error: `No gym equipment found matching "${name_query}".` }, true);
        }
        if (matches.length > 1) {
          const exact = matches.filter((m) => m.name.toLowerCase() === q);
          if (exact.length === 1) {
            target = exact[0];
          } else {
            return textResult(
              {
                error: `Multiple gym equipment items match "${name_query}". Specify the exact id.`,
                matches: matches.slice(0, 10).map((m) => ({
                  id: m.id,
                  name: m.name,
                  location: m.location,
                  status: m.status,
                })),
              },
              true
            );
          }
        } else {
          target = matches[0];
        }
      }

      const now = new Date().toISOString();
      const updated = {
        ...target,
        name: name !== undefined ? name : target.name,
        category: category !== undefined ? category : target.category,
        location: location !== undefined ? location.toLowerCase() : target.location,
        quantity: quantity !== undefined ? quantity : target.quantity,
        weight_or_resistance:
          weight_or_resistance !== undefined ? weight_or_resistance : target.weight_or_resistance,
        increments: increments !== undefined ? increments : target.increments,
        attachments_or_notes:
          attachments_or_notes !== undefined ? attachments_or_notes : target.attachments_or_notes,
        status: status !== undefined ? status : target.status,
        updated_at: now,
      };
      await updateGymEquipmentRow(target.rowNumber, target.id, updated);
      return textResult({ updated: true, equipment: updated });
    }
  );

  // 15. list_gym_equipment
  server.registerTool(
    'list_gym_equipment',
    {
      description:
        'List gym equipment for workout generation, optionally filtered by location, category, status, or keyword. Also surfaces maintenance_items so broken gear is excluded.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        location: z.string().trim().min(1).max(60).optional(),
        category: GYM_CATEGORY_ENUM.optional(),
        status: z.enum(['active', 'maintenance', 'retired', 'all']).default('active'),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ location, category, status, query, limit }) => {
      const all = await getAllGymEquipment();
      const locFilter = location ? location.trim().toLowerCase() : null;
      const q = query ? query.trim().toLowerCase() : null;

      const filtered = all.filter((e) => {
        if (status !== 'all' && e.status !== status) return false;
        if (locFilter && e.location !== locFilter) return false;
        if (category && e.category !== category) return false;
        if (q) {
          const hay = `${e.name} ${e.category} ${e.weight_or_resistance} ${e.attachments_or_notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const byLocation = {};
      const byCategory = {};
      for (const e of filtered) {
        byLocation[e.location] = (byLocation[e.location] || 0) + 1;
        byCategory[e.category] = (byCategory[e.category] || 0) + 1;
      }

      const maintenanceItems = all
        .filter((e) => e.status === 'maintenance' && (!locFilter || e.location === locFilter))
        .slice(0, 20)
        .map((e) => ({ id: e.id, name: e.name, notes: e.attachments_or_notes || undefined }));

      return textResult({
        total_matching: filtered.length,
        returned: Math.min(filtered.length, limit),
        by_location: byLocation,
        by_category: byCategory,
        maintenance_items: maintenanceItems,
        equipment: filtered.slice(0, limit),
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
    console.error(`[vault] Invalid PORT="${rawPort}". Must be an integer 1..65535.`);
    process.exit(1);
  }

  const { mcpAuthToken } = getCredentials();
  const allowDevNoAuth = process.env.ALLOW_UNAUTHENTICATED_DEV === '1';
  if (!mcpAuthToken && !allowDevNoAuth) {
    console.error(
      '[vault] Refusing to start HTTP mode without MCP_AUTH_TOKEN (set ALLOW_UNAUTHENTICATED_DEV=1 for local dev).'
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

      const mcpServer = createVaultServer();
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
    console.log(`[vault] HTTP MCP server listening on port ${port} (/mcp)`);
  });
} else {
  const server = createVaultServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
