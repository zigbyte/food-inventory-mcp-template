import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getCredentials, getValidAccessToken } from './auth-handler.mjs';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SPREADSHEET_ID_FILE = path.join(DATA_DIR, '.spreadsheet_id');
const SPREADSHEET_ID_RE = /^[a-zA-Z0-9-_]{10,128}$/;

export const ITEMS_HEADERS = [
  'id',
  'name',
  'category',
  'storage_location',
  'quantity',
  'unit',
  'expires_at',
  'nutrition_notes',
  'added_at',
  'updated_at',
  'status',
  'total_cost',
  'store',
];

export const LOG_HEADERS = [
  'id',
  'item_id',
  'item_name',
  'action',
  'delta_quantity',
  'timestamp',
  'note',
];

export const RECIPES_HEADERS = [
  'id',
  'name',
  'rating',
  'would_make_again',
  'tags',
  'key_ingredients',
  'nutrition_notes',
  'opinion_notes',
  'times_made',
  'last_made_at',
  'created_at',
  'updated_at',
];

export const RECEIPTS_HEADERS = [
  'id',
  'date',
  'store',
  'total_paid',
  'category',
  'note',
];

export const BUDGETS_HEADERS = [
  'id',
  'period',
  'category',
  'cap_amount',
  'updated_at',
];

export const GYM_EQUIPMENT_HEADERS = [
  'id',
  'name',
  'category',
  'location',
  'quantity',
  'weight_or_resistance',
  'increments',
  'attachments_or_notes',
  'status',
  'added_at',
  'updated_at',
];

let initializedSheetId = null;
let initPromise = null;
let writeQueue = Promise.resolve();

export function withWriteLock(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

function validateSpreadsheetId(id) {
  if (!id || id.includes('your-google-sheet-id') || id.includes('<')) {
    return null;
  }
  if (!SPREADSHEET_ID_RE.test(id)) {
    throw new Error('Invalid GOOGLE_SPREADSHEET_ID format.');
  }
  return id;
}

async function sheetsFetch(url, options = {}, attempt = 0) {
  const token = await getValidAccessToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(10_000),
  });

  if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 3) {
    const delayMs = 250 * Math.pow(2, attempt) + Math.floor(Math.random() * 100);
    await new Promise((r) => setTimeout(r, delayMs));
    return sheetsFetch(url, options, attempt + 1);
  }

  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { rawText: text };
  }
  if (!res.ok) {
    if (res.status === 400 || res.status === 404) {
      initializedSheetId = null;
    }
    const msg = parsed?.error?.message || `Google Sheets API HTTP ${res.status}`;
    throw new Error(`Sheets API error (${res.status}): ${msg}`);
  }
  return parsed;
}

export async function getOrCreateSpreadsheetId() {
  const { spreadsheetId } = getCredentials();
  const validated = validateSpreadsheetId(spreadsheetId);
  if (validated) return validated;

  if (process.env.PORT) {
    throw new Error(
      'GOOGLE_SPREADSHEET_ID must be set in Cloud Run environment variables (refusing to create orphaned sheets on ephemeral instances).'
    );
  }

  try {
    if (fs.existsSync(SPREADSHEET_ID_FILE)) {
      const saved = validateSpreadsheetId(fs.readFileSync(SPREADSHEET_ID_FILE, 'utf8').trim());
      if (saved) return saved;
    }
  } catch {
    // ignore
  }

  const created = await sheetsFetch(SHEETS_API, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: 'Vault' },
      sheets: [
        { properties: { title: 'items' } },
        { properties: { title: 'inventory_log' } },
        { properties: { title: 'recipes' } },
        { properties: { title: 'receipts' } },
        { properties: { title: 'budgets' } },
        { properties: { title: 'gym_equipment' } },
      ],
    }),
  });

  const newId = created.spreadsheetId;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(SPREADSHEET_ID_FILE, newId, { mode: 0o600 });
  } catch {
    // non-fatal if filesystem is read-only
  }
  return newId;
}

export async function ensureInitialized() {
  const spreadsheetId = await getOrCreateSpreadsheetId();
  if (initializedSheetId === spreadsheetId) return spreadsheetId;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const encodedId = encodeURIComponent(spreadsheetId);
      const meta = await sheetsFetch(
        `${SHEETS_API}/${encodedId}?fields=sheets.properties.title`
      );
      const existingTitles = new Set(
        (meta.sheets || []).map((s) => s.properties?.title).filter(Boolean)
      );

      const requests = [];
      if (!existingTitles.has('items')) {
        requests.push({ addSheet: { properties: { title: 'items' } } });
      }
      if (!existingTitles.has('inventory_log')) {
        requests.push({ addSheet: { properties: { title: 'inventory_log' } } });
      }
      if (!existingTitles.has('recipes')) {
        requests.push({ addSheet: { properties: { title: 'recipes' } } });
      }
      if (!existingTitles.has('receipts')) {
        requests.push({ addSheet: { properties: { title: 'receipts' } } });
      }
      if (!existingTitles.has('budgets')) {
        requests.push({ addSheet: { properties: { title: 'budgets' } } });
      }
      if (!existingTitles.has('gym_equipment')) {
        requests.push({ addSheet: { properties: { title: 'gym_equipment' } } });
      }
      if (requests.length > 0) {
        await sheetsFetch(`${SHEETS_API}/${encodedId}:batchUpdate`, {
          method: 'POST',
          body: JSON.stringify({ requests }),
        });
      }

      const headerBatch = await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values:batchGet?ranges=items!A1:M1&ranges=inventory_log!A1:G1&ranges=recipes!A1:L1&ranges=receipts!A1:F1&ranges=budgets!A1:E1&ranges=gym_equipment!A1:K1`
      );
      const ranges = headerBatch.valueRanges || [];
      const itemsHeaderRow = ranges[0]?.values?.[0] || [];
      const logHeaderMissing = !ranges[1]?.values || ranges[1].values.length === 0;
      const recipesHeaderMissing = !ranges[2]?.values || ranges[2].values.length === 0;
      const receiptsHeaderMissing = !ranges[3]?.values || ranges[3].values.length === 0;
      const budgetsHeaderMissing = !ranges[4]?.values || ranges[4].values.length === 0;
      const gymHeaderMissing = !ranges[5]?.values || ranges[5].values.length === 0;

      const headerUpdates = [];
      if (itemsHeaderRow.length === 0) {
        headerUpdates.push({ range: 'items!A1:M1', values: [ITEMS_HEADERS] });
      } else if (itemsHeaderRow.length < ITEMS_HEADERS.length) {
        // Safely append only new trailing columns (L:M) without touching existing A1:K1
        headerUpdates.push({
          range: 'items!L1:M1',
          values: [ITEMS_HEADERS.slice(11)],
        });
      }
      if (logHeaderMissing) {
        headerUpdates.push({ range: 'inventory_log!A1:G1', values: [LOG_HEADERS] });
      }
      if (recipesHeaderMissing) {
        headerUpdates.push({ range: 'recipes!A1:L1', values: [RECIPES_HEADERS] });
      }
      if (receiptsHeaderMissing) {
        headerUpdates.push({ range: 'receipts!A1:F1', values: [RECEIPTS_HEADERS] });
      }
      if (budgetsHeaderMissing) {
        headerUpdates.push({ range: 'budgets!A1:E1', values: [BUDGETS_HEADERS] });
      }
      if (gymHeaderMissing) {
        headerUpdates.push({ range: 'gym_equipment!A1:K1', values: [GYM_EQUIPMENT_HEADERS] });
      }
      if (headerUpdates.length > 0) {
        await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
          method: 'POST',
          body: JSON.stringify({
            valueInputOption: 'RAW',
            data: headerUpdates,
          }),
        });
      }

      initializedSheetId = spreadsheetId;
      return spreadsheetId;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

function parseQuantity(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const cleaned = String(raw ?? '0').replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parseOptionalCost(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function rowToItem(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    category: String(row[2] || 'other').trim().toLowerCase(),
    storage_location: String(row[3] || 'pantry').trim().toLowerCase(),
    quantity: parseQuantity(row[4]),
    unit: String(row[5] || 'count').trim(),
    expires_at: row[6] ? String(row[6]).trim() : null,
    nutrition_notes: String(row[7] || ''),
    added_at: String(row[8] || '').trim(),
    updated_at: String(row[9] || '').trim(),
    status: String(row[10] || 'active').trim().toLowerCase(),
    total_cost: parseOptionalCost(row[11]),
    store: String(row[12] || '').trim(),
  };
}

function itemToRow(item) {
  return [
    item.id,
    item.name,
    item.category,
    item.storage_location,
    Number.isFinite(Number(item.quantity)) ? Number(item.quantity) : 0,
    item.unit,
    item.expires_at || '',
    item.nutrition_notes || '',
    item.added_at,
    item.updated_at,
    item.status,
    item.total_cost !== null && item.total_cost !== undefined ? Number(item.total_cost) : '',
    item.store || '',
  ];
}

function logToRow(l) {
  return [
    l.id,
    l.item_id,
    l.item_name,
    l.action,
    Number.isFinite(Number(l.delta_quantity)) ? Number(l.delta_quantity) : 0,
    l.timestamp,
    l.note || '',
  ];
}

export async function getAllItems() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/items!A2:M?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToItem(row, idx + 2)).filter((item) => item.id || item.name);
}

export async function appendItems(items, logEntries) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/items!A:M:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: items.map(itemToRow) }),
      }
    );
    if (logEntries.length > 0) {
      await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values/inventory_log!A:G:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: logEntries.map(logToRow) }),
        }
      );
    }
  });
}

export async function updateItemRow(rowNumber, expectedId, item, logEntry) {
  return batchUpdateItems([{ rowNumber, expectedId, item }], logEntry ? [logEntry] : []);
}

export async function batchUpdateItems(updates, logEntries = []) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);

    // Verify expected row IDs right before writing to prevent TOCTOU drift
    const idRanges = updates
      .map((u) => `ranges=${encodeURIComponent(`items!A${u.rowNumber}:A${u.rowNumber}`)}`)
      .join('&');
    const check = await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchGet?${idRanges}`);
    const valueRanges = check.valueRanges || [];
    for (let i = 0; i < updates.length; i++) {
      const actualId = String(valueRanges[i]?.values?.[0]?.[0] || '').trim();
      if (updates[i].expectedId && actualId !== updates[i].expectedId) {
        throw new Error(
          `Row ${updates[i].rowNumber} shifted or changed (expected ID "${updates[i].expectedId}", found "${actualId}"). Please retry.`
        );
      }
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: updates.map((u) => ({
          range: `items!A${u.rowNumber}:M${u.rowNumber}`,
          values: [itemToRow(u.item)],
        })),
      }),
    });

    if (logEntries.length > 0) {
      await sheetsFetch(
        `${SHEETS_API}/${encodedId}/values/inventory_log!A:G:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          body: JSON.stringify({ values: logEntries.map(logToRow) }),
        }
      );
    }
  });
}

export async function getInventoryLogs() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/inventory_log!A2:G?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows
    .map((r) => ({
      id: String(r[0] || ''),
      item_id: String(r[1] || ''),
      item_name: String(r[2] || ''),
      action: String(r[3] || ''),
      delta_quantity: parseQuantity(r[4]),
      timestamp: String(r[5] || ''),
      note: String(r[6] || ''),
    }))
    .reverse();
}

function parseRating(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
}

function parseWouldMakeAgain(raw) {
  if (raw === true || raw === false) return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === 'yes') return true;
  if (s === 'false' || s === 'no') return false;
  return null;
}

function rowToRecipe(row, rowNumber) {
  const rawTimes = parseInt(String(row[8] ?? ''), 10);
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    rating: parseRating(row[2]),
    would_make_again: parseWouldMakeAgain(row[3]),
    tags: String(row[4] || '').trim(),
    key_ingredients: String(row[5] || '').trim(),
    nutrition_notes: String(row[6] || '').trim(),
    opinion_notes: String(row[7] || '').trim(),
    times_made: Number.isFinite(rawTimes) && rawTimes >= 1 ? rawTimes : 1,
    last_made_at: String(row[9] || '').trim(),
    created_at: String(row[10] || '').trim(),
    updated_at: String(row[11] || '').trim(),
  };
}

function recipeToRow(recipe) {
  return [
    recipe.id,
    recipe.name,
    recipe.rating !== null && recipe.rating !== undefined ? Number(recipe.rating) : '',
    recipe.would_make_again === true ? 'true' : recipe.would_make_again === false ? 'false' : '',
    recipe.tags || '',
    recipe.key_ingredients || '',
    recipe.nutrition_notes || '',
    recipe.opinion_notes || '',
    Number.isFinite(Number(recipe.times_made)) && Number(recipe.times_made) >= 1
      ? Number(recipe.times_made)
      : 1,
    recipe.last_made_at || '',
    recipe.created_at || '',
    recipe.updated_at || '',
  ];
}

export async function getAllRecipes() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/recipes!A2:L?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToRecipe(row, idx + 2)).filter((r) => r.id || r.name);
}

export async function getItemsAndRecipes() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent('items!A2:M')}&ranges=${encodeURIComponent('recipes!A2:L')}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const valueRanges = data.valueRanges || [];
  const itemRows = valueRanges[0]?.values || [];
  const recipeRows = valueRanges[1]?.values || [];
  return {
    items: itemRows.map((row, idx) => rowToItem(row, idx + 2)).filter((item) => item.id || item.name),
    recipes: recipeRows
      .map((row, idx) => rowToRecipe(row, idx + 2))
      .filter((r) => r.id || r.name),
  };
}

export async function appendRecipe(recipe) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/recipes!A:L:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [recipeToRow(recipe)] }),
      }
    );
  });
}

export async function updateRecipeRow(rowNumber, expectedId, recipe) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const check = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent(`recipes!A${rowNumber}:A${rowNumber}`)}`
    );
    const actualId = String(check.valueRanges?.[0]?.values?.[0]?.[0] || '').trim();
    if (expectedId && actualId !== expectedId) {
      throw new Error(
        `Recipe row ${rowNumber} shifted or changed (expected ID "${expectedId}", found "${actualId}"). Please retry.`
      );
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          {
            range: `recipes!A${rowNumber}:L${rowNumber}`,
            values: [recipeToRow(recipe)],
          },
        ],
      }),
    });
  });
}

function rowToReceipt(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    date: String(row[1] || '').trim(),
    store: String(row[2] || '').trim(),
    total_paid: parseOptionalCost(row[3]) ?? 0,
    category: String(row[4] || 'groceries').trim().toLowerCase(),
    note: String(row[5] || '').trim(),
  };
}

function receiptToRow(r) {
  return [
    r.id,
    r.date,
    r.store,
    Number(r.total_paid),
    r.category || 'groceries',
    r.note || '',
  ];
}

function rowToBudget(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    period: String(row[1] || 'monthly').trim().toLowerCase(),
    category: String(row[2] || 'all').trim().toLowerCase(),
    cap_amount: parseOptionalCost(row[3]) ?? 0,
    updated_at: String(row[4] || '').trim(),
  };
}

function budgetToRow(b) {
  return [b.id, b.period, b.category, Number(b.cap_amount), b.updated_at];
}

export async function appendReceipt(receipt) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/receipts!A:F:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [receiptToRow(receipt)] }),
      }
    );
  });
}

export async function getAllBudgets() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/budgets!A2:E?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToBudget(row, idx + 2)).filter((b) => b.id || b.period);
}

export async function upsertBudget(budget) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const data = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/budgets!A2:E?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
    );
    const rows = (data.values || [])
      .map((row, idx) => rowToBudget(row, idx + 2))
      .filter((b) => b.id || b.period);
    const existing = rows.find(
      (b) => b.period === budget.period && b.category === budget.category
    );

    if (existing) {
      const updated = {
        ...existing,
        cap_amount: budget.cap_amount,
        updated_at: budget.updated_at,
      };
      await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: [
            {
              range: `budgets!A${existing.rowNumber}:E${existing.rowNumber}`,
              values: [budgetToRow(updated)],
            },
          ],
        }),
      });
      return { action: 'updated', budget: updated };
    }

    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/budgets!A:E:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: [budgetToRow(budget)] }),
      }
    );
    return { action: 'created', budget };
  });
}

export async function getBudgetDataset() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent('receipts!A2:F')}&ranges=${encodeURIComponent('budgets!A2:E')}&ranges=${encodeURIComponent('items!A2:M')}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const valueRanges = data.valueRanges || [];
  return {
    receipts: (valueRanges[0]?.values || [])
      .map((r, idx) => rowToReceipt(r, idx + 2))
      .filter((r) => r.id || r.store),
    budgets: (valueRanges[1]?.values || [])
      .map((r, idx) => rowToBudget(r, idx + 2))
      .filter((b) => b.id || b.period),
    items: (valueRanges[2]?.values || [])
      .map((r, idx) => rowToItem(r, idx + 2))
      .filter((i) => i.id || i.name),
  };
}

function rowToGymEquipment(row, rowNumber) {
  return {
    rowNumber,
    id: String(row[0] || '').trim(),
    name: String(row[1] || '').trim(),
    category: String(row[2] || 'other').trim().toLowerCase(),
    location: String(row[3] || 'home_gym').trim().toLowerCase(),
    quantity: parseQuantity(row[4]) || 1,
    weight_or_resistance: String(row[5] || '').trim(),
    increments: String(row[6] || '').trim(),
    attachments_or_notes: String(row[7] || '').trim(),
    status: String(row[8] || 'active').trim().toLowerCase(),
    added_at: String(row[9] || '').trim(),
    updated_at: String(row[10] || '').trim(),
  };
}

function gymEquipmentToRow(eq) {
  return [
    eq.id,
    eq.name,
    eq.category,
    eq.location || 'home_gym',
    Number.isFinite(Number(eq.quantity)) && Number(eq.quantity) > 0 ? Number(eq.quantity) : 1,
    eq.weight_or_resistance || '',
    eq.increments || '',
    eq.attachments_or_notes || '',
    eq.status || 'active',
    eq.added_at,
    eq.updated_at,
  ];
}

export async function getAllGymEquipment() {
  const spreadsheetId = await ensureInitialized();
  const encodedId = encodeURIComponent(spreadsheetId);
  const data = await sheetsFetch(
    `${SHEETS_API}/${encodedId}/values/gym_equipment!A2:K?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );
  const rows = data.values || [];
  return rows.map((row, idx) => rowToGymEquipment(row, idx + 2)).filter((e) => e.id || e.name);
}

export async function appendGymEquipment(equipmentList) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values/gym_equipment!A:K:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        body: JSON.stringify({ values: equipmentList.map(gymEquipmentToRow) }),
      }
    );
  });
}

export async function updateGymEquipmentRow(rowNumber, expectedId, eq) {
  return withWriteLock(async () => {
    const spreadsheetId = await ensureInitialized();
    const encodedId = encodeURIComponent(spreadsheetId);
    const check = await sheetsFetch(
      `${SHEETS_API}/${encodedId}/values:batchGet?ranges=${encodeURIComponent(`gym_equipment!A${rowNumber}:A${rowNumber}`)}`
    );
    const actualId = String(check.valueRanges?.[0]?.values?.[0]?.[0] || '').trim();
    if (expectedId && actualId !== expectedId) {
      throw new Error(
        `Gym equipment row ${rowNumber} shifted or changed (expected ID "${expectedId}", found "${actualId}"). Please retry.`
      );
    }

    await sheetsFetch(`${SHEETS_API}/${encodedId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          {
            range: `gym_equipment!A${rowNumber}:K${rowNumber}`,
            values: [gymEquipmentToRow(eq)],
          },
        ],
      }),
    });
  });
}
