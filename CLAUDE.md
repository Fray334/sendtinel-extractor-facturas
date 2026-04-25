# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install        # Install deps + copies libarchive WASM files to public/
npm run dev        # Dev server at http://localhost:3000
npm run build      # Production build
npm run preview    # Preview production build
npm test           # Run tests once (vitest run)
npm run test:watch # Watch mode
```

Run a single test file:
```bash
npx vitest run src/components/LoginPage.test.tsx
```

## Environment Variables

Copy to `.env.local`:
```
VITE_ANTHROPIC_API_KEY=...
VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=...
VITE_FIREBASE_PROJECT_ID=...
VITE_FIREBASE_STORAGE_BUCKET=...
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...
```

## Architecture

**Entry point**: `index.tsx` → `App.tsx`

**Key services** (`services/`):
- `claudeService.ts` — Calls the Anthropic API (`claude-haiku-4-5`) with tool use to extract invoice data from PDF/image/DOCX/XLSX files. Contains a `RateLimiter` class that dynamically adjusts RPM to stay under limits, and an `extractionTool` schema that defines the structured output format.
- `fileProcessor.ts` — Validates, compresses (images), and deduplicates files. Extracts ZIP archives with JSZip; handles RAR/7z via libarchive.js (WASM). The `postinstall` script copies libarchive WASM files to `public/`.
- `cacheService.ts` — MD5-hash-based localStorage cache to avoid re-processing identical files.
- `processingQueue.ts` — (currently unused by App.tsx; queue logic lives inline in App.tsx)

**Auth** (`src/services/`):
- `firebase.ts` — Firebase initialization; exports `auth`.
- `AuthContext.tsx` — React context wrapping Firebase auth; provides `user` and `signOut`.

**Processing pipeline in `App.tsx`**:
1. Extract archives (ZIP/RAR/7z) → individual files
2. Validate + compress files (`fileProcessor.ts`)
3. Filter duplicates by MD5 hash
4. Concurrent queue via `p-limit` (MAX_CONCURRENT=10) calls `claudeService.extractInvoiceData`; uses `Promise.allSettled` so one failure never aborts the batch
5. Circuit breaker trips after 4 consecutive errors (90s cooldown, 180s on quota errors)
6. Up to 5 final retry rounds for any remaining errors
7. Results flattened per line-item into `FlatInvoiceData[]` for the table (see "Output transformations" below)

**Rate limiting**: Two-layer system — `RateLimiter` in `claudeService.ts` tracks RPM within a sliding 60-second window; `App.tsx` adds inter-file delays and a circuit breaker on top.

**Invoice extraction**: `claudeService.ts` uses forced tool use (`tool_choice: { type: 'tool', name: 'extract_invoices' }`). The system prompt is in Spanish and defines rules for quantity counting, multi-page documents, price distribution, item grouping with sum verification (Σ `unitPrice` + `adjustmentAmount` = `total`), `businessName` extraction (with explicit anti-patterns: third-party seller, customer, bank/PayPal/Stripe, courier, product brand vs. store), and `documentType` classification (Invoice vs. Affidavit).

**Output transformations** (`flattenInvoiceData` in `App.tsx`): pure-code post-processing applied only to the flat rows shown in the table / exported to Excel. Raw `InvoiceData` and the localStorage cache are NOT touched.
- **Per-unit price**: model returns `unitPrice` as ROW TOTAL (per the system prompt). The flattener divides by `quantity` so the table column actually shows price-per-unit and `unitPrice × quantity = row total`. Same for `unitPriceUSD`. Guards against division by zero.
- **Phone-item synonym rotation**: items matching `PHONE_REGEX` (celular/teléfono/smartphone/móvil/iphone/mobile/cell phone, ES+EN) are rewritten by cycling through `PHONE_SYNONYMS` (`CELULAR` → `EQUIPO MOVIL` → `EQUIPO DE COMUNICACION` → `DISPOSITIVO ELECTRONICO` → `UNIDAD MOVIL` → `MOVIL`) so identical phone rows don't repeat the same label.

**Excel export** (`components/InvoiceTable.tsx`): a single `EXPORT_COLUMNS` array (header → `FlatInvoiceData` key) drives both the rendered `<th>` row and the `XLSX.utils.aoa_to_sheet` export, locking the Excel column order to the table column order. Don't add a column to one without the other.

**File path aliases**: `@` resolves to the project root (configured in `vite.config.ts`).

**Tests**: vitest + jsdom + Testing Library. Test env vars are hardcoded in `vitest.config.ts`. Setup file at `src/test/setup.ts`.

## Bulk Invoice Processing Architecture

Handles batches of 500–600 invoices with guaranteed delivery
and no data loss, targeting 7–15 min total processing time.
Replaces the inline queue in App.tsx (MAX_CONCURRENT=3) for bulk loads.

**Problem it solves**: Without concurrency control, sending all invoices
simultaneously to Claude Haiku triggers 429 (rate limit) errors.

**New file**: `services/bulkProcessor.ts`
**Dependencies**: `p-limit` (semaphore), `better-sqlite3` (persistent queue)
**DB file**: `facturas.db` created at project root on first run

---

### 1. Persistent Queue (SQLite)

Table `cola` schema:
```sql
CREATE TABLE IF NOT EXISTS cola (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  archivo   TEXT NOT NULL,
  estado    TEXT DEFAULT 'pendiente',  -- pendiente|procesando|exitoso|fallido
  intentos  INTEGER DEFAULT 0,
  resultado TEXT,
  creado_en TEXT DEFAULT (datetime('now'))
)
```

On startup, automatically resumes records in `pendiente` or `procesando`
state — guarantees no invoice is lost on crash or restart.

---

### 2. Concurrency Semaphore

```typescript
const semaforo = pLimit(10); // max 10 parallel workers
```

Never sends more than 10 simultaneous requests to Claude Haiku.
Stays within the existing RateLimiter in `claudeService.ts` —
bulkProcessor works ON TOP of it, never bypassing it.
Calculated throughput: 10 workers × (60s / ~6s per invoice) = ~100 invoices/min.

---

### 3. Exponential Backoff + Retry

Triggered on Anthropic rate limit errors
(`error.status === 429` or `error.message` contains `rate_limit_error`):
- Use API-provided `retry-after` header if present
- Otherwise: `Math.pow(2, attempt) * 30` seconds
- Retry sequence: 30s → 60s → 120s → 240s → 480s
- Max 5 attempts per invoice
- After 5 failures → mark as `fallido` in DB (DLQ) + trigger notification hook

Non-rate-limit errors go directly to DLQ without retry.

Extract retryDelay helper:
```typescript
function extraerRetryDelay(error: any): number | null {
  // Anthropic returns retry-after in seconds on rate limit errors
  const retryAfter = error?.headers?.['retry-after'] ?? error?.retryAfter;
  return retryAfter ? parseInt(retryAfter) : null;
}
```

---

### 4. Main Orchestrator

Entry point: `procesarTodas(archivos: string[])`

Flow:
1. Insert all files into `cola` table
2. Query all `pendiente` + `procesando` records
3. Map each to a semaphore-wrapped `procesarConRetry()` call
4. Run via `Promise.allSettled()` — one failure never blocks others
5. On complete: log summary + total elapsed time

Expected log output:

---

### Constraints

- Do NOT modify `claudeService.ts` extraction logic — `bulkProcessor.ts`
  calls `extractInvoiceData()` as-is, never modifies it
- Do NOT bypass the existing `RateLimiter` class in `claudeService.ts` —
  both rate limiters work together as a two-layer system
- Do NOT modify current single-file flow in `App.tsx` — bulk processor
  is an additive layer activated only for batch loads
- `facturas.db` must be created at project root, add to `.gitignore`
- DLQ notification hook in `notificarDLQ()` — implement as console.error
  minimum, extensible to email/Slack webhook

---

### Guarantees

| Scenario | Behavior |
|---|---|
| Normal run | 500 invoices in ~7–15 min |
| Sporadic rate limit | Auto-wait + retry, no intervention needed |
| Process crash mid-run | On restart, resumes from `pendiente`/`procesando` |
| 5 retries exhausted | Moved to DLQ, logged, never silently lost |
| Next day 600 invoices | Same system, same estimated time |

