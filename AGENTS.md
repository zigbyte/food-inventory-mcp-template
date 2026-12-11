# AGENTS.md — Autonomous Installation & Troubleshooting Guide

This document enables any autonomous coding agent to install, deploy, verify, and troubleshoot **Vault MCP** from scratch using the user's Google Cloud Console (`gcloud` CLI) and Google Sheets.

---

## 1. Architecture & Key Invariants

* **Dual-Mode Transport (`index.mjs`):**
  * **Cloud Run HTTP mode** (when `PORT` is set): `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, stateless) on `/mcp`, protected by `Authorization: Bearer <MCP_AUTH_TOKEN>` or MCP OAuth 2.1 tokens (`mcp-oauth.mjs`).
  * **Local `stdio` mode** (when `PORT` is unset): `StdioServerTransport`. Never write non-MCP logs to `stdout` in `stdio` mode.
* **Google Front End `/healthz` Reservation:** On Cloud Run `.run.app` domains, `/healthz` is intercepted by Google Front End and returns a Google `404`. Verify service health via `POST /mcp` (returns `401` with `WWW-Authenticate` without auth, or `200` SSE with auth).
* **Authentication Precedence (`auth-handler.mjs`):**
  1. `GOOGLE_SERVICE_ACCOUNT_JSON` env var (preferred for Cloud Run; never expires).
  2. `~/.local/share/vault/service-account.json` file (falls back to `~/.local/share/food-inventory-mcp/`).
  3. `GOOGLE_REFRESH_TOKEN` env var or `~/.local/share/vault/.tokens.json` (OAuth 2.0 fallback).
* **Google Sheets Schema (`sheets-client.mjs`):**
  * `items` (`A1:M1`): `id | name | category | storage_location | quantity | unit | expires_at | nutrition_notes | added_at | updated_at | status | total_cost | store`
  * `inventory_log` (`A1:G1`): `id | item_id | item_name | action | delta_quantity | timestamp | note`
  * `recipes` (`A1:L1`): `id | name | rating | would_make_again | tags | key_ingredients | nutrition_notes | opinion_notes | times_made | last_made_at | created_at | updated_at`
  * `receipts` (`A1:F1`): `id | date | store | total_paid | category | note`
  * `budgets` (`A1:E1`): `id | period | category | cap_amount | updated_at`
  * `gym_equipment` (`A1:K1`): `id | name | category | location | quantity | weight_or_resistance | increments | attachments_or_notes | status | added_at | updated_at`
  * Keep `status` (`active`, `consumed`, `discarded`) instead of deleting rows to preserve 12+ month retention.
  * `ensureInitialized()` automatically creates missing tabs and appends missing trailing header columns (e.g. `items!L1:M1`) without modifying existing tabs or rows.

---

## 2. Automated End-to-End Setup Procedure (From Scratch)

Follow these steps from the repository root (`vault/`). Each block re-resolves variables so it works even if commands run in separate shells.

### Step 1: Verify Tooling, GCP Project & Billing
```bash
node -v   # Must be >= 22
gcloud auth list
PROJECT_ID=$(gcloud config get-value project 2>/dev/null || true)
echo "Active PROJECT_ID=$PROJECT_ID"
```
* If `PROJECT_ID` is empty or `(unset)`, ask the user which GCP project to use and run `gcloud config set project <PROJECT_ID>`.
* Ensure a **Cloud Billing account** is linked to `$PROJECT_ID` (`gcloud billing projects describe "$PROJECT_ID"`). Without billing linked, `run.googleapis.com` / `cloudbuild.googleapis.com` will fail even at $0 usage.
* Set default region: `gcloud config set run/region us-central1`.

### Step 2: Install Dependencies, Syntax-Check & Enable APIs
```bash
PROJECT_ID=$(gcloud config get-value project)
npm install
node --check index.mjs mcp-oauth.mjs auth-handler.mjs auth-cli.mjs sheets-client.mjs
gcloud services enable sheets.googleapis.com run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com billingbudgets.googleapis.com --project="$PROJECT_ID"
```

### Step 2b: Configure a $5/Month Billing Budget Alert
Check if a budget already exists for the project; if not, create a $5/month alert (using the billing account's default currency) at 50%, 80%, 100% current spend and 100% forecasted spend:
```bash
PROJECT_ID=$(gcloud config get-value project)
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
BILLING_ID=$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingAccountName)' | sed 's|billingAccounts/||')

if [ -n "$BILLING_ID" ]; then
  gcloud billing budgets list --billing-account="$BILLING_ID" --format='value(displayName)' | grep -qi "5" || \
    gcloud billing budgets create \
      --billing-account="$BILLING_ID" \
      --display-name="Food Inventory MCP 5/mo Alert" \
      --budget-amount=5 \
      --filter-projects="projects/$PROJECT_NUMBER" \
      --threshold-rule=percent=0.5 \
      --threshold-rule=percent=0.8 \
      --threshold-rule=percent=1.0 \
      --threshold-rule=percent=1.0,basis=forecasted-spend
fi
```

### Step 3: Provision Service Account
```bash
PROJECT_ID=$(gcloud config get-value project)
DATA_DIR="$HOME/.local/share/food-inventory-mcp"
mkdir -p "$DATA_DIR" && chmod 700 "$DATA_DIR"

SA_EMAIL="food-inventory-sa@${PROJECT_ID}.iam.gserviceaccount.com"
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create food-inventory-sa \
    --display-name="Food Inventory MCP Service Account" \
    --project="$PROJECT_ID"
  sleep 5  # Allow IAM propagation before key creation
fi

if [ ! -f "$DATA_DIR/service-account.json" ]; then
  gcloud iam service-accounts keys create "$DATA_DIR/service-account.json" \
    --iam-account="$SA_EMAIL" \
    --project="$PROJECT_ID"
  chmod 600 "$DATA_DIR/service-account.json"
fi
echo "SA_EMAIL=$SA_EMAIL"
```
*(If `keys create` fails with `iam.disableServiceAccountKeyCreation`, tell the user their GCP org blocks SA keys and fall back to OAuth 2.0 via `npm run auth` + `GOOGLE_REFRESH_TOKEN`.)*

### Step 4: Create & Share the Google Sheet (User Google Sheets Access Required)
The agent cannot access the user's personal Google Drive/Sheets using `gcloud` alone—user-level Google Sheets/Drive access is required:
* **If a Google Sheets/Drive CLI or plugin is connected** (e.g., `gsheets` + `gdrive`):
  ```bash
  gsheets mutate create "Food Inventory (MCP)" --json
  # Extract <SPREADSHEET_ID>, then share ONLY with $SA_EMAIL:
  gdrive mutate share "<SPREADSHEET_ID>" --type user --email "$SA_EMAIL" --role writer --notify=false
  ```
  If the plugin is not signed in, prompt the user to sign in first.
* **Otherwise (no Sheets/Drive plugin):** Guide the user to:
  1. Open [sheets.new](https://sheets.new) and name it **`Food Inventory (MCP)`**.
  2. Click **Share**, paste the resolved `$SA_EMAIL` (`food-inventory-sa@<PROJECT_ID>.iam.gserviceaccount.com`), set role to **Editor**, uncheck notify, and click **Share** *(never make it public)*.
  3. Copy the Spreadsheet ID from the URL (`https://docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`) and provide it to you.
* Test initialization locally:
  ```bash
  GOOGLE_SPREADSHEET_ID="<SPREADSHEET_ID>" node -e "import('./sheets-client.mjs').then(m => m.ensureInitialized()).then(console.log)"
  ```

### Step 5: Deploy to Cloud Run
Generate `MCP_AUTH_TOKEN`, save `$DATA_DIR/.env`, write a temporary `0600` JSON env-vars file in `os.tmpdir()`, deploy with `--quiet`, and delete the temporary file via `trap`:
```bash
export PROJECT_ID=$(gcloud config get-value project)
export DATA_DIR="$HOME/.local/share/food-inventory-mcp"
export GOOGLE_SPREADSHEET_ID="<SPREADSHEET_ID>"
export MCP_AUTH_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")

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
  --project "$PROJECT_ID" \
  --region us-central1 \
  --allow-unauthenticated \
  --quiet \
  --env-vars-file "$ENV_FILE"
```
**Important for later updates:** Never re-run `--env-vars-file` for code-only updates (it replaces all env vars). Use `gcloud run deploy food-inventory-mcp --source . --project "$PROJECT_ID" --region us-central1 --quiet` or `--update-env-vars`.

### Step 6: End-to-End Verification
```bash
PROJECT_ID=$(gcloud config get-value project)
set -a && . "$HOME/.local/share/food-inventory-mcp/.env" && set +a
SERVICE_URL=$(gcloud run services describe food-inventory-mcp --project "$PROJECT_ID" --region us-central1 --format='value(status.url)')
curl --fail-with-body -sS -X POST "${SERVICE_URL}/mcp" \
  -H "Authorization: Bearer ${MCP_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_inventory_summary","arguments":{}}}'
```
Confirm the response contains `event: message` with `total_active_items`.

### Step 7: Guide the User to Connect in Gemini (Browser)
Give the user `${SERVICE_URL}/mcp` and `MCP_AUTH_TOKEN`, and instruct them:
1. Use a **personal Google account** (18+, **Gemini Activity** enabled; Workspace/school accounts often restrict custom MCP apps).
2. Open [gemini.google.com](https://gemini.google.com) $\rightarrow$ **Settings** $\rightarrow$ **Connected Apps** $\rightarrow$ **Add a custom app**.
3. Paste `${SERVICE_URL}/mcp`, leave **Client ID** and **Client secret** blank, **ignore "Copy redirect URI"**, and click **Next**.
4. Enter `MCP_AUTH_TOKEN` in the OAuth approval popup and click **Approve & Connect**.

---

## 3. Troubleshooting Playbook

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `FAILED_PRECONDITION: Billing must be enabled` | No billing account linked to GCP project | Link a billing account in GCP Console (`gcloud billing projects link`). |
| `iam.disableServiceAccountKeyCreation` error | Org policy blocks SA keys | Use a personal GCP project or fall back to OAuth 2.0 (`npm run auth` + `GOOGLE_REFRESH_TOKEN`). |
| `403` on Cloud Run `--allow-unauthenticated` | Org policy `iam.allowedPolicyMemberDomains` blocks `allUsers` | Deploy to a personal GCP project without domain-restricted IAM policies. |
| `403 The caller does not have permission` (Sheets) | Google Sheet not shared with `$SA_EMAIL` | Share the Sheet with `food-inventory-sa@<PROJECT_ID>.iam.gserviceaccount.com` as **Editor**. |
| `404` on `/healthz` | GFE reserves `/healthz` on `.run.app` | Test `POST /mcp` instead. |
| `401 Unauthorized` on `/mcp` | Missing or mismatched `MCP_AUTH_TOKEN` | Verify `Authorization: Bearer <MCP_AUTH_TOKEN>` matches Cloud Run env var. |
| `EPERM` reading local credentials | Files inside `~/Documents` accessed by background process | Store `.env` and `service-account.json` in `~/.local/share/food-inventory-mcp/`. |
