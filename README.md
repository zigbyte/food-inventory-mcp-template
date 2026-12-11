# Vault MCP

A **$0-cost**, cloud-hosted **Model Context Protocol (MCP)** server that stores your food inventory, recipes, grocery budgets, and **gym equipment inventory** in a private **Google Sheet** and runs on **Google Cloud Run** (with local `stdio` support as well).

Designed so an AI assistant can track what ingredients and frozen meals you have (with 12+ month history), suggest recipes aligned with your health and fitness goals, **and generate workouts tailored to your exact gym equipment**.

---

## How It Works

* **Cloud Database (Google Sheets):** Stores data in six tabs of a private Google Sheet via the **Google Sheets API v4**:
  * `items` (`id`, `name`, `category`, `storage_location`, `quantity`, `unit`, `expires_at`, `nutrition_notes`, `added_at`, `updated_at`, `status`, `total_cost`, `store`)
  * `inventory_log` (`id`, `item_id`, `item_name`, `action`, `delta_quantity`, `timestamp`, `note`) — append-only 12+ month audit trail.
  * `recipes` (`id`, `name`, `rating`, `would_make_again`, `tags`, `key_ingredients`, `nutrition_notes`, `opinion_notes`, `times_made`, `last_made_at`, `created_at`, `updated_at`) — tested recipes with user ratings and opinions (upserted in place).
  * `receipts` (`id`, `date`, `store`, `total_paid`, `category`, `note`) — low-friction trip-level grocery/food spend log.
  * `budgets` (`id`, `period`, `category`, `cap_amount`, `updated_at`) — weekly/monthly spending caps.
  * `gym_equipment` (`id`, `name`, `category`, `location`, `quantity`, `weight_or_resistance`, `increments`, `attachments_or_notes`, `status`, `added_at`, `updated_at`) — home/commercial gym equipment inventory for workout generation.
* **Authentication (Service Account + MCP OAuth 2.1):**
  * **Cloud Run $\rightarrow$ Google Sheets:** A Google Cloud **Service Account** (`GOOGLE_SERVICE_ACCOUNT_JSON`) signs short-lived RS256 JWTs using Node's built-in `node:crypto`—no browser login and **no 7-day OAuth Testing expiration**.
  * **Gemini / Remote Clients $\rightarrow$ Cloud Run:** Built-in **MCP OAuth 2.1** (`RFC 9728`, `RFC 8414`, `RFC 7591` Dynamic Client Registration + PKCE) gated by your `MCP_AUTH_TOKEN` passcode.
* **Dual-Mode MCP Server (`index.mjs`):**
  * **HTTP Mode (Cloud Run, when `PORT` is set):** Runs stateless `StreamableHTTPServerTransport` at `/mcp`.
  * **Local `stdio` Mode (when `PORT` is unset):** Runs `StdioServerTransport` for desktop MCP clients.

### Available MCP Tools
1. `add_items` — Batch-add groceries or frozen meals (with optional structured macros, `total_cost`, `store`, and optional trip-level `trip` receipt).
2. `list_inventory` — Filter by `fridge`/`freezer`/`pantry`, `category`, `expiring_within_days`, `frozen_older_than_days`, `sort_by`, and `limit` (defaults to `status: "active"`, `limit: 100`).
3. `consume_or_update_item` — Subtract `consume_quantity`, set `new_quantity`, move `storage_location`, edit `expires_at` (`YYYY-MM-DD` or `""` to clear) / `nutrition_notes` / `total_cost` / `store`, or mark `consumed`/`discarded`.
4. `consume_batch` — Atomically consume multiple ingredients in one batch when cooking a recipe, optionally passing `yield_items` (cooked leftovers/freezer portions) and `recipe` (to log/increment in `recipes`).
5. `search_inventory` — Keyword search across active items; pass `include_history: true` to include consumed/discarded items and 12+ month logs.
6. `get_inventory_summary` — Compact snapshot of counts by location, expired items, items expiring within 7 days, stale undated fridge perishables (`>= 5` days), frozen meals, 30-day waste count, and `recipes_summary.disliked_recipes`.
7. `log_recipe` — Log a tested recipe and the user's rating (`1–5`), `would_make_again`, tags, key ingredients, nutrition notes, and `opinion_notes` (upserts by `id` or normalized `name`).
8. `list_recipes` — Filter and sort tested recipes by keyword, `min_rating`, `max_rating`, `would_make_again`, or `tag`.
9. `log_receipt` — Log a grocery or food trip receipt (`store`, `total_paid`, `date`, `category`, `note`).
10. `set_budget` — Set or update a `weekly` or `monthly` spending cap (`all`, `groceries`, `dining`, `supplements`, `other`).
11. `get_budget_report` — Weekly/monthly spend vs. budget caps, spend by store, discarded waste cost with price-coverage `%`, and optional store unit-price comparison.
12. `get_shopping_list` — Generate a restock and meal-plan shopping list from recently depleted/discarded items (`lookback_days`) and optional planned `recipe_names`.
13. `add_gym_equipment` — Batch-add gym or home workout equipment (weights, increments, bench angles, cable attachments, location).
14. `update_gym_equipment` — Update equipment specs, location, or `status` (`active` | `maintenance` | `retired`).
15. `list_gym_equipment` — Filter gym equipment by `location`, `category`, `status`, or keyword (also surfaces `maintenance_items` so broken gear is excluded).

### What You Can Do (Sample Prompts)

Once connected in Gemini (or any MCP client), you can talk to your kitchen & grocery ERP naturally:

* **Log a grocery haul + receipt total in one shot:**
  > *"I just shopped at Costco and spent $128.40 total. Add 1.5 kg chicken breast ($16.99) to the freezer, 1.36 kg Greek yogurt (expires 2026-12-22) to the fridge, and 2 bags rolled oats to the pantry."*
  *(Calls `add_items` with `trip` to log both the items and the receipt total.)*
* **Triage expiring food & get dinner ideas (skipping recipes you hated):**
  > *"What's expiring soon or sitting in the fridge too long? Suggest a high-protein dinner using what I have, and don't suggest anything I rated poorly."*
  *(Calls `get_inventory_summary` + `list_recipes`.)*
* **Cook a batch meal & save freezer leftovers:**
  > *"I cooked Turkey Chili using 1 kg ground turkey and 1 can red beans, and froze 4 portions. Log the recipe too."*
  *(Calls `consume_batch` with `yield_items` and `recipe` in one flow.)*
* **Rate & remember recipes you've tested:**
  > *"Give the Turkey Chili 5/5, mark would make again, and note: 'Great meal prep, add extra smoked paprika next time.'"*
  *(Calls `log_recipe` to update the existing `recipes` row in place.)*
* **Generate a smart shopping list:**
  > *"What should I buy this week based on what I ran out of recently, plus whatever I'm missing to make Salmon Bowls?"*
  *(Calls `get_shopping_list`.)*
* **Track budgets, food waste & cheapest stores:**
  > *"Set my monthly grocery budget to $450."* / *"How much have I spent this month, how much food did I waste, and where is chicken breast cheapest?"*
  *(Calls `set_budget` / `get_budget_report`.)*
* **Log gym gear & generate equipment-aware workouts:**
  > *"Add my adjustable dumbbells (quantity 2, 5–50 lb per hand, 2.5 lb increments) and adjustable bench (flat/incline/decline) to `home_gym`."* / *"Build a 45-minute upper-body hypertrophy workout using only my active home gym equipment."*
  *(Calls `add_gym_equipment` / `list_gym_equipment`.)*

---

## Installation & Cloud Run Deployment (From Scratch)

### Prerequisites
* [Node.js 22+](https://nodejs.org/)
* [Google Cloud CLI (`gcloud`)](https://cloud.google.com/sdk/docs/install) logged into the Google account that owns your GCP project:
  ```bash
  gcloud auth list
  gcloud config set project <YOUR_GCP_PROJECT_ID>
  gcloud config set run/region us-central1
  ```
* **GCP Billing Linked:** Cloud Run and Cloud Build require a **Cloud Billing account** linked to your project (usage stays **$0/month** within the Always-Free tier; note that Artifact Registry / Cloud Build staging buckets may retain old container images if you redeploy frequently).
* **IAM Permissions:** Your user needs `Service Usage Admin`, `Service Account Admin`, `Service Account Key Admin`, `Service Account User`, `Cloud Run Admin`, `Cloud Build Editor`, and `Artifact Registry Admin`. *(Note: Work/school orgs sometimes block Service Account key creation via `iam.disableServiceAccountKeyCreation` or public Cloud Run URLs via `iam.allowedPolicyMemberDomains`—use a personal GCP project if possible.)*

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/<YOUR_USERNAME>/food-inventory-mcp-template.git
cd food-inventory-mcp-template
npm install
```

### 2. Enable Google Cloud APIs & Set a $5 Budget Alert
```bash
gcloud services enable sheets.googleapis.com run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com billingbudgets.googleapis.com
```

Create a **$5/month budget alert** (in your billing account's currency) scoped to this project so GCP emails you at 50%, 80%, and 100% spend:
```bash
PROJECT_ID=$(gcloud config get-value project)
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
BILLING_ID=$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingAccountName)' | sed 's|billingAccounts/||')

gcloud billing budgets create \
  --billing-account="$BILLING_ID" \
  --display-name="Food Inventory MCP 5/mo Alert" \
  --budget-amount=5 \
  --filter-projects="projects/$PROJECT_NUMBER" \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=0.8 \
  --threshold-rule=percent=1.0 \
  --threshold-rule=percent=1.0,basis=forecasted-spend
```

### 3. Create a Service Account & Key
```bash
DATA_DIR="$HOME/.local/share/food-inventory-mcp"
mkdir -p "$DATA_DIR" && chmod 700 "$DATA_DIR"

PROJECT_ID=$(gcloud config get-value project)
SA_EMAIL="food-inventory-sa@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts describe "$SA_EMAIL" >/dev/null 2>&1 || \
  gcloud iam service-accounts create food-inventory-sa \
    --display-name="Food Inventory MCP Service Account"

if [ ! -f "$DATA_DIR/service-account.json" ]; then
  gcloud iam service-accounts keys create "$DATA_DIR/service-account.json" \
    --iam-account="$SA_EMAIL"
  chmod 600 "$DATA_DIR/service-account.json"
fi
echo "Service Account Email: $SA_EMAIL"
```

### 4. Create & Share Your Google Sheet
1. Create a blank Google Sheet at [sheets.new](https://sheets.new) named **`Food Inventory (MCP)`**.
2. Copy its **Spreadsheet ID** from the URL (`https://docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`).
3. Click **Share**, paste the `Service Account Email` printed above, set role to **Editor**, uncheck notify, and click **Share** *(do not share publicly)*.

### 5. Deploy to Google Cloud Run
This generates a random `MCP_AUTH_TOKEN`, saves a copy in `~/.local/share/food-inventory-mcp/.env` for your reference, and deploys with `--quiet` (which auto-creates the Artifact Registry repo on first deploy):

```bash
export DATA_DIR="$HOME/.local/share/food-inventory-mcp"
export MCP_AUTH_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
export GOOGLE_SPREADSHEET_ID="<YOUR_SPREADSHEET_ID>"

cat <<EOF > "$DATA_DIR/.env"
GOOGLE_SPREADSHEET_ID=$GOOGLE_SPREADSHEET_ID
MCP_AUTH_TOKEN=$MCP_AUTH_TOKEN
EOF
chmod 600 "$DATA_DIR/.env"

ENV_FILE=$(node -e "
const fs = require('fs'), os = require('os'), path = require('path');
const f = path.join(os.tmpdir(), 'food-mcp-env-' + process.pid + '.json');
const sa = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'service-account.json'), 'utf8'));
fs.writeFileSync(f, JSON.stringify({
  GOOGLE_SPREADSHEET_ID: process.env.GOOGLE_SPREADSHEET_ID,
  GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(sa),
  MCP_AUTH_TOKEN: process.env.MCP_AUTH_TOKEN
}), { mode: 0o600 });
console.log(f);
")
trap 'rm -f "$ENV_FILE"' EXIT

gcloud run deploy food-inventory-mcp \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --quiet \
  --env-vars-file "$ENV_FILE"

echo "Saved MCP_AUTH_TOKEN to $DATA_DIR/.env"
```

### 6. Verify Your Deployment
Fetch your exact Cloud Run URL (already includes `https://`—do not prepend `https://` a second time):
```bash
SERVICE_URL=$(gcloud run services describe food-inventory-mcp --region us-central1 --format='value(status.url)')
echo "MCP Endpoint: ${SERVICE_URL}/mcp"

curl --fail-with-body -sS -X POST "${SERVICE_URL}/mcp" \
  -H "Authorization: Bearer ${MCP_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_inventory_summary","arguments":{}}}'
```

---

### 7. Connect in Gemini (Browser Version)
The server includes full **MCP OAuth 2.1** support (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token` with PKCE) so it connects directly in [gemini.google.com](https://gemini.google.com):

1. Open [gemini.google.com](https://gemini.google.com) on a **personal Google account** (18+, **Gemini Activity** enabled; Workspace/school accounts often restrict custom MCP apps).
2. Click **Settings** (bottom of the left sidebar) $\rightarrow$ **Connected Apps** $\rightarrow$ **Add a custom app**.
3. In **MCP Server URL**, paste your full endpoint URL:
   ```text
   https://<YOUR_CLOUD_RUN_HOST>/mcp
   ```
4. Leave **Client ID** and **Client secret** blank, and **ignore the "Copy redirect URI" button** (Dynamic Client Registration handles it automatically). Click **Next**.
5. When the authorization popup opens, enter your **`MCP_AUTH_TOKEN`** passcode (from `~/.local/share/food-inventory-mcp/.env`) and click **Approve & Connect**.

For **Gemini CLI** (or other header-based clients):
```bash
gemini mcp add --transport http \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>" \
  food-inventory "https://<YOUR_CLOUD_RUN_HOST>/mcp"
```

---

## Managing Data & Redeploying

* **Manual Google Sheet Edits:** You can view and edit your `items` tab directly in Google Sheets, but **keep column A (`id`) intact** on every row, keep `status` as `active`/`consumed`/`discarded`, and format `expires_at` as `YYYY-MM-DD`.
* **Code-Only Redeploy (Preserves Env Vars):** Never re-run `--env-vars-file` unless replacing all variables—for code updates, run:
  ```bash
  gcloud run deploy food-inventory-mcp --source . --region us-central1 --quiet
  ```
* **Update a Single Env Var:**
  ```bash
  gcloud run services update food-inventory-mcp --region us-central1 --update-env-vars KEY=VALUE
  ```
* **Recover `MCP_AUTH_TOKEN` from Cloud Run:**
  ```bash
  gcloud run services describe food-inventory-mcp --region us-central1 --format='yaml(spec.template.spec.containers[0].env)'
  ```
* **Optional Local OAuth Fallback (`npm run auth`):** If you prefer OAuth 2.0 over a Service Account locally, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `~/.local/share/food-inventory-mcp/.env`, add `http://localhost:3002/auth/callback` to your OAuth Client ID, and run `npm run auth`.
