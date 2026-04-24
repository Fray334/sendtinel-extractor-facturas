# Code Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Apply 15 correctness, performance, and type-safety improvements identified by code review across cacheService.ts, fileProcessor.ts, claudeService.ts, and App.tsx.

**Architecture:** Each task is self-contained and targets a single file or a tightly coupled pair. Tasks are ordered by priority: critical correctness bugs first, then high-impact fixes, then medium/readability improvements. No new dependencies are introduced.

**Tech Stack:** TypeScript, React 18, Vite, Anthropic SDK, vitest + jsdom for tests.

---

## File Map

| File | Role |
|------|------|
| `services/cacheService.ts` | MD5-hash-based localStorage cache |
| `services/fileProcessor.ts` | File validation, compression, dedup, archive extraction |
| `services/claudeService.ts` | Anthropic API calls, RateLimiter, invoice extraction |
| `App.tsx` | Processing pipeline, queue, circuit breaker, React UI |
| `src/globals.d.ts` | **NEW** — Window type declarations for mammoth and XLSX |
| `utils/format.ts` | **NEW** — Shared `formatBytes` utility |

---

## Task 1 (Critical): Fix `fileToBase64` missing `onerror` — claudeService.ts

**Files:**
- Modify: `services/claudeService.ts:69-74`

A hanging FileReader promise bypasses all retry and circuit breaker logic, permanently occupying a concurrency slot.

- [ ] **Step 1: Apply the fix**

In `services/claudeService.ts`, replace lines 69–74:

```typescript
// BEFORE
const fileToBase64 = (file: File | Blob): Promise<string> =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(',')[1]);
    reader.readAsDataURL(file);
  });

// AFTER
const fileToBase64 = (file: File | Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(',')[1]);
    reader.onerror = () => reject(new Error(`FileReader failed for "${(file as File).name ?? 'blob'}"`));
    reader.readAsDataURL(file);
  });
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```
Expected: no errors related to `fileToBase64`.

- [ ] **Step 3: Commit**

```bash
git add services/claudeService.ts
git commit -m "fix: add onerror to fileToBase64 to prevent hanging promises"
```

---

## Task 2 (Critical): Fix `runQueue` concurrency slot leak — App.tsx

**Files:**
- Modify: `App.tsx:409-431`

`.then()` does not fire on rejection, so a failed `processFile` call silently leaks its concurrency slot. Replace the array with a `Set` and use `.finally()`.

- [ ] **Step 1: Apply the fix**

In `App.tsx`, replace the `runQueue` function (lines 409–431):

```typescript
// BEFORE
const runQueue = async (itemsToProcess: ProcessedFile[]) => {
  const queue = [...itemsToProcess];
  const activePromises: Promise<void>[] = [];

  while ((queue.length > 0 || activePromises.length > 0) && !cancellationRef.current) {
    while (queue.length > 0 && activePromises.length < MAX_CONCURRENT && !cancellationRef.current) {
      const item = queue.shift()!;
      const promise = processFile(item).then(() => {
        const idx = activePromises.indexOf(promise);
        if (idx > -1) activePromises.splice(idx, 1);
      });
      activePromises.push(promise);
    }

    if (activePromises.length > 0) {
      await Promise.race([...activePromises, cancelPromise]);
    }
  }

  if (!cancellationRef.current && activePromises.length > 0) {
    await Promise.all(activePromises);
  }
};

// AFTER
const runQueue = async (itemsToProcess: ProcessedFile[]) => {
  const queue = [...itemsToProcess];
  const activePromises = new Set<Promise<void>>();

  while ((queue.length > 0 || activePromises.size > 0) && !cancellationRef.current) {
    while (queue.length > 0 && activePromises.size < MAX_CONCURRENT && !cancellationRef.current) {
      const item = queue.shift()!;
      const promise = processFile(item).finally(() => {
        activePromises.delete(promise);
      });
      activePromises.add(promise);
    }

    if (activePromises.size > 0) {
      await Promise.race([...activePromises, cancelPromise]);
    }
  }

  if (!cancellationRef.current && activePromises.size > 0) {
    await Promise.all([...activePromises]);
  }
};
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add App.tsx
git commit -m "fix: replace activePromises array with Set in runQueue, use finally to prevent slot leaks"
```

---

## Task 3 (High): Fix expired cache entry not removed from index — cacheService.ts

**Files:**
- Modify: `services/cacheService.ts:88-91`

When `getCachedResult` finds an expired entry, it removes the data key from localStorage but leaves the index entry orphaned. This inflates `getCacheStats` counts and `MAX_CACHE_ENTRIES` enforcement.

- [ ] **Step 1: Apply the fix**

In `services/cacheService.ts`, in `getCachedResult`, after `localStorage.removeItem(cacheKey)` for the expiry case, add `removeCacheIndexEntry(hash)`:

```typescript
// BEFORE (lines 88-91)
if (Date.now() - entry.timestamp > MAX_CACHE_AGE_MS) {
    localStorage.removeItem(cacheKey);
    return null;
}

// AFTER
if (Date.now() - entry.timestamp > MAX_CACHE_AGE_MS) {
    localStorage.removeItem(cacheKey);
    removeCacheIndexEntry(hash);
    return null;
}
```

Note: `removeCacheIndexEntry` is defined at line 114 and is already used in the `hasErrors` branch just below — move the function definition above `getCachedResult` to avoid the forward-reference (TypeScript/JS hoisting does not apply to `const` functions).

- [ ] **Step 2: Move `removeCacheIndexEntry` above `getCachedResult`**

Cut lines 114–118:
```typescript
const removeCacheIndexEntry = (hash: string): void => {
    const index = getCacheIndex();
    index.entries = index.entries.filter(e => e.hash !== hash);
    saveCacheIndex(index);
};
```
And paste them immediately after `saveCacheIndex` (after line 52), before `cleanupCache`.

- [ ] **Step 3: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add services/cacheService.ts
git commit -m "fix: remove stale index entry when cache entry expires in getCachedResult"
```

---

## Task 4 (Low): Fix `isInCache` side effects — cacheService.ts

**Files:**
- Modify: `services/cacheService.ts:170-172`

`isInCache` calls `getCachedResult`, which has side effects (deletes expired/error entries). A predicate named `isInCache` should be read-only.

- [ ] **Step 1: Apply the fix**

Replace `isInCache` (lines 170–172):

```typescript
// BEFORE
export const isInCache = (hash: string): boolean => {
    return getCachedResult(hash) !== null;
};

// AFTER
export const isInCache = (hash: string): boolean => {
    const index = getCacheIndex();
    const entry = index.entries.find(e => e.hash === hash);
    if (!entry) return false;
    return Date.now() - entry.timestamp <= MAX_CACHE_AGE_MS;
};
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add services/cacheService.ts
git commit -m "fix: make isInCache a pure read-only predicate without side effects"
```

---

## Task 5 (High): Fix `validateFile` MIME fallback to use `SUPPORTED_EXTENSIONS` — fileProcessor.ts

**Files:**
- Modify: `services/fileProcessor.ts:107-115`

The manual `endsWith` list omits `webp` and `gif` (already in `SUPPORTED_EXTENSIONS`) and will silently drift when new extensions are added.

- [ ] **Step 1: Apply the fix**

Replace lines 107–115 in `validateFile`:

```typescript
// BEFORE
const isAllowedType = ALLOWED_MIME_TYPES.includes(file.type) ||
    file.name.toLowerCase().endsWith('.pdf') ||
    file.name.toLowerCase().endsWith('.docx') ||
    file.name.toLowerCase().endsWith('.xlsx') ||
    file.name.toLowerCase().endsWith('.doc') ||
    file.name.toLowerCase().endsWith('.xls') ||
    file.name.toLowerCase().endsWith('.jpg') ||
    file.name.toLowerCase().endsWith('.jpeg') ||
    file.name.toLowerCase().endsWith('.png');

// AFTER
const fileExt = file.name.toLowerCase().split('.').pop() ?? '';
const isAllowedType =
    ALLOWED_MIME_TYPES.includes(file.type) ||
    SUPPORTED_EXTENSIONS.includes(fileExt);
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add services/fileProcessor.ts
git commit -m "fix: use SUPPORTED_EXTENSIONS for MIME fallback in validateFile to prevent drift"
```

---

## Task 6 (High): Fix `processFile` return type to use discriminated union — fileProcessor.ts

**Files:**
- Modify: `services/fileProcessor.ts:223-251` (processFile), `services/fileProcessor.ts:426-437` (processFiles caller)

The current duck-type check `'valid' in result && !result.valid` is fragile. A proper discriminated union eliminates the `as` cast and makes TypeScript narrow correctly.

- [ ] **Step 1: Add the discriminated union type**

After the `ProcessedFile` interface (line 66), add:

```typescript
export type ProcessFileResult =
    | { ok: true; file: ProcessedFile }
    | { ok: false; validation: ValidationResult };
```

- [ ] **Step 2: Update `processFile` signature and body**

Replace `processFile` (lines 223–252):

```typescript
// BEFORE
export const processFile = async (file: File): Promise<ProcessedFile | ValidationResult> => {
    const validation = await validateFile(file);
    if (!validation.valid) {
        return validation;
    }

    const originalSize = file.size;
    let processedFile = file;
    let wasCompressed = false;

    if (file.type.startsWith('image/')) {
        try {
            processedFile = await compressImage(file);
            wasCompressed = processedFile.size < originalSize;
        } catch (error) {
            console.warn(`Compression failed for ${file.name}, using original`);
        }
    }

    return {
        originalFile: file,
        processedFile,
        hash: validation.hash!,
        wasCompressed,
        originalSize,
        processedSize: processedFile.size,
    };
};

// AFTER
export const processFile = async (file: File): Promise<ProcessFileResult> => {
    const validation = await validateFile(file);
    if (!validation.valid) {
        return { ok: false, validation };
    }

    const originalSize = file.size;
    let processedFile = file;
    let wasCompressed = false;

    if (file.type.startsWith('image/')) {
        try {
            processedFile = await compressImage(file);
            wasCompressed = processedFile.size < originalSize;
        } catch (error) {
            console.warn(`Compression failed for ${file.name}, using original`);
        }
    }

    return {
        ok: true,
        file: {
            originalFile: file,
            processedFile,
            hash: validation.hash!,
            wasCompressed,
            originalSize,
            processedSize: processedFile.size,
        },
    };
};
```

- [ ] **Step 3: Update `processFiles` caller**

Replace lines 426–437 in `processFiles`:

```typescript
// BEFORE
for (let i = 0; i < files.length; i++) {
    const result = await processFile(files[i]);

    if ('valid' in result && !result.valid) {
        invalid.push(result);
    } else {
        const processedFile = result as ProcessedFile;
        processed.push(processedFile);
        totalOriginalSize += processedFile.originalSize;
        totalProcessedSize += processedFile.processedSize;
    }

    onProgress?.(i + 1, files.length);
}

// AFTER
for (let i = 0; i < files.length; i++) {
    const result = await processFile(files[i]);

    if (!result.ok) {
        invalid.push(result.validation);
    } else {
        processed.push(result.file);
        totalOriginalSize += result.file.originalSize;
        totalProcessedSize += result.file.processedSize;
    }

    onProgress?.(i + 1, files.length);
}
```

- [ ] **Step 4: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```
Expected: no errors. The `as ProcessedFile` cast is gone; TypeScript narrows correctly.

- [ ] **Step 5: Commit**

```bash
git add services/fileProcessor.ts
git commit -m "refactor: replace duck-type discriminant in processFile with proper discriminated union"
```

---

## Task 7 (Medium): Fix `compressImage` lazy canvas allocation — fileProcessor.ts

**Files:**
- Modify: `services/fileProcessor.ts:141-218`

Currently `canvas` and `ctx` are created before checking whether the image needs resizing at all, allocating unnecessary memory for every small image in a large batch.

- [ ] **Step 1: Apply the fix**

Replace `compressImage` (lines 141–218):

```typescript
export const compressImage = (file: File): Promise<File> => {
    return new Promise((resolve, reject) => {
        if (!file.type.startsWith('image/')) {
            resolve(file);
            return;
        }

        const img = new Image();
        const objectUrl = URL.createObjectURL(file);

        img.onload = () => {
            URL.revokeObjectURL(objectUrl);

            let { width, height } = img;

            if (width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION) {
                resolve(file);
                return;
            }

            // Only allocate canvas when we know a resize is needed
            if (width > height) {
                if (width > MAX_IMAGE_DIMENSION) {
                    height = Math.round((height * MAX_IMAGE_DIMENSION) / width);
                    width = MAX_IMAGE_DIMENSION;
                }
            } else {
                if (height > MAX_IMAGE_DIMENSION) {
                    width = Math.round((width * MAX_IMAGE_DIMENSION) / height);
                    height = MAX_IMAGE_DIMENSION;
                }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');

            if (!ctx) {
                reject(new Error('Failed to get canvas context'));
                return;
            }

            ctx.drawImage(img, 0, 0, width, height);

            canvas.toBlob(
                (blob) => {
                    canvas.width = 0;
                    canvas.height = 0;

                    if (blob) {
                        resolve(new File([blob], file.name, {
                            type: file.type,
                            lastModified: file.lastModified,
                        }));
                    } else {
                        reject(new Error('Failed to compress image'));
                    }
                },
                file.type,
                0.85
            );
        };

        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('Failed to load image for compression'));
        };

        img.src = objectUrl;
    });
};
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add services/fileProcessor.ts
git commit -m "perf: allocate canvas lazily in compressImage only when resize is needed"
```

---

## Task 8 (High): Add `globals.d.ts` for `window.mammoth` and `window.XLSX` — claudeService.ts

**Files:**
- Create: `src/globals.d.ts`
- Modify: `services/claudeService.ts:113-167`

Replaces `@ts-ignore` comments with proper type declarations.

- [ ] **Step 1: Create `src/globals.d.ts`**

```typescript
interface MammothResult {
  value: string;
  messages: unknown[];
}

interface MammothLib {
  extractRawText(options: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>;
}

interface XLSXUtils {
  sheet_to_csv(sheet: unknown): string;
}

interface XLSXStatic {
  read(data: ArrayBuffer, opts: { type: string }): {
    SheetNames: string[];
    Sheets: Record<string, unknown>;
  };
  utils: XLSXUtils;
}

interface Window {
  mammoth?: MammothLib;
  XLSX?: XLSXStatic;
}
```

- [ ] **Step 2: Remove `@ts-ignore` comments from `claudeService.ts`**

Replace `extractTextFromDocx` (lines 111–119):

```typescript
// BEFORE
const extractTextFromDocx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  // @ts-ignore
  if (window.mammoth) {
    // @ts-ignore
    const result = await window.mammoth.extractRawText({ arrayBuffer });
    return result.value;
  }
  throw new Error('Mammoth library not loaded for DOCX processing.');
};

// AFTER
const extractTextFromDocx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  if (window.mammoth) {
    const result = await window.mammoth.extractRawText({ arrayBuffer });
    return result.value;
  }
  throw new Error('Mammoth library not loaded for DOCX processing.');
};
```

Replace `extractTextFromXlsx` (lines 151–168):

```typescript
// BEFORE
const extractTextFromXlsx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  // @ts-ignore
  if (window.XLSX) {
    // @ts-ignore
    const workbook = window.XLSX.read(arrayBuffer, { type: 'array' });
    let text = '';
    // @ts-ignore
    workbook.SheetNames.forEach((sheetName: string) => {
      // @ts-ignore
      const sheet = workbook.Sheets[sheetName];
      // @ts-ignore
      text += window.XLSX.utils.sheet_to_csv(sheet) + '\n';
    });
    return text;
  }
  throw new Error('SheetJS library not loaded for XLSX processing.');
};

// AFTER
const extractTextFromXlsx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  if (window.XLSX) {
    const workbook = window.XLSX.read(arrayBuffer, { type: 'array' });
    let text = '';
    workbook.SheetNames.forEach((sheetName: string) => {
      const sheet = workbook.Sheets[sheetName];
      text += window.XLSX!.utils.sheet_to_csv(sheet) + '\n';
    });
    return text;
  }
  throw new Error('SheetJS library not loaded for XLSX processing.');
};
```

- [ ] **Step 3: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```
Expected: no @ts-ignore suppressions needed, no type errors.

- [ ] **Step 4: Commit**

```bash
git add src/globals.d.ts services/claudeService.ts
git commit -m "refactor: add globals.d.ts for window.mammoth and window.XLSX, remove @ts-ignore"
```

---

## Task 9 (Medium): Fix `extractionTool` scattered `as any` casts — claudeService.ts

**Files:**
- Modify: `services/claudeService.ts:212-260`

Replace 7 per-field `as any` casts with a single boundary cast on `input_schema`.

- [ ] **Step 1: Apply the fix**

Replace the `extractionTool` definition (lines 212–260):

```typescript
const extractionTool: Anthropic.Tool = {
  name: 'extract_invoices',
  description: 'Extrae todas las facturas encontradas en el documento',
  input_schema: {
    type: 'object',
    properties: {
      invoices: {
        type: 'array',
        description: 'Lista de facturas en el documento',
        items: {
          type: 'object',
          properties: {
            invoiceNumber: { type: 'string', description: 'Número de factura / Order Number / PO Number' },
            date: { type: 'string', description: 'Fecha en formato dd/MM/yyyy' },
            businessName: { type: ['string', 'null'], description: 'Nombre del negocio/vendedor (del logo o header)' },
            customerName: { type: ['string', 'null'], description: 'Nombre del cliente facturado' },
            client: { type: ['string', 'null'], description: 'Cliente (puede diferir del customerName)' },
            country: { type: ['string', 'null'], description: 'País origen ISO 3166-1 alpha-2' },
            currency: { type: 'string', description: 'Código moneda (USD, EUR, PEN)' },
            total: { type: 'number', description: 'Total en moneda original' },
            totalUSD: { type: 'number', description: 'Total convertido a USD' },
            adjustmentAmount: { type: ['number', 'null'], description: 'Impuestos + envío + descuentos (moneda original). 0 si no hay.' },
            adjustmentAmountUSD: { type: ['number', 'null'], description: 'adjustmentAmount en USD' },
            documentType: { type: 'string', enum: ['Invoice', 'Affidavit'], description: 'Tipo de documento' },
            lineItems: {
              type: 'array',
              description: 'Líneas de ítems (una por grupo)',
              items: {
                type: 'object',
                properties: {
                  item: { type: 'string', description: 'Categoría genérica en español, 1-2 palabras' },
                  brand: { type: ['string', 'null'] },
                  model: { type: ['string', 'null'], description: 'Detalles/diseño del producto' },
                  pairs: { type: 'string', enum: ['U', '2U'], description: '2U para zapatos/guantes, U para ropa' },
                  quantity: { type: 'integer', description: 'Cantidad en este grupo' },
                  unitPrice: { type: 'number', description: 'Valor total de la fila (moneda original)' },
                  unitPriceUSD: { type: 'number', description: 'unitPrice en USD' },
                },
                required: ['item', 'pairs', 'quantity', 'unitPrice', 'unitPriceUSD'],
              },
            },
          },
          required: ['invoiceNumber', 'date', 'currency', 'total', 'totalUSD', 'documentType', 'lineItems'],
        },
      },
    },
    required: ['invoices'],
  } as Anthropic.Tool['input_schema'],
};
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add services/claudeService.ts
git commit -m "refactor: replace per-field as-any casts in extractionTool with single boundary cast"
```

---

## Task 10 (Medium): Fix `RateLimiter.waitForSlot` array allocation — claudeService.ts

**Files:**
- Modify: `services/claudeService.ts:32-46`

Replace the full-array `filter` (creates a new array per call) with a `while`+`shift` loop that discards expired entries from the front in-place.

- [ ] **Step 1: Apply the fix**

Replace lines 32–46 in `waitForSlot`:

```typescript
// BEFORE
async waitForSlot(): Promise<void> {
  const now = Date.now();
  const windowStart = now - 60_000;
  this.timestamps = this.timestamps.filter(t => t > windowStart);

  if (this.timestamps.length >= this.currentMaxRPM) {
    const oldest = this.timestamps[0];
    const waitMs = oldest + 60_000 - now + 100;
    if (waitMs > 0) {
      console.log(`[RateLimiter] Throttling — waiting ${Math.round(waitMs / 1000)}s (${this.currentMaxRPM} RPM)`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  this.timestamps.push(Date.now());
}

// AFTER
async waitForSlot(): Promise<void> {
  const now = Date.now();
  const windowStart = now - 60_000;
  while (this.timestamps.length > 0 && this.timestamps[0] <= windowStart) {
    this.timestamps.shift();
  }

  if (this.timestamps.length >= this.currentMaxRPM) {
    const oldest = this.timestamps[0];
    const waitMs = oldest + 60_000 - now + 100;
    if (waitMs > 0) {
      console.log(`[RateLimiter] Throttling — waiting ${Math.round(waitMs / 1000)}s (${this.currentMaxRPM} RPM)`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  this.timestamps.push(Date.now());
}
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add services/claudeService.ts
git commit -m "perf: replace filter allocation with while+shift in RateLimiter.waitForSlot"
```

---

## Task 11 (Medium): Add typed `RetryableError` interface and `getErrorMessage` helper — App.tsx

**Files:**
- Modify: `App.tsx:42-56`

Replace `(error as any)?.retryable` with a typed interface. Extract `getErrorMessage` to deduplicate the message extraction between `isTransientError` and `isQuotaError`.

- [ ] **Step 1: Apply the fix**

Replace lines 42–56 in `App.tsx`:

```typescript
// BEFORE
const isTransientError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    (error as any)?.retryable === true ||
    msg.includes('503') || msg.includes('429') ||
    msg.includes('UNAVAILABLE') || msg.includes('high demand') ||
    msg.includes('overloaded') || msg.includes('rate limit') ||
    msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota')
  );
};

const isQuotaError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
};

// AFTER
interface RetryableError extends Error {
  retryable?: boolean;
}

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isTransientError = (error: unknown): boolean => {
  if ((error as RetryableError)?.retryable === true) return true;
  const msg = getErrorMessage(error);
  return (
    msg.includes('503') || msg.includes('429') ||
    msg.includes('UNAVAILABLE') || msg.includes('high demand') ||
    msg.includes('overloaded') || msg.includes('rate limit') ||
    msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota')
  );
};

const isQuotaError = (error: unknown): boolean => {
  const msg = getErrorMessage(error);
  return msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
};
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add App.tsx
git commit -m "refactor: add RetryableError interface and getErrorMessage helper, remove as-any in error utils"
```

---

## Task 12 (High): Fix `cacheStats` memo dependency — App.tsx

**Files:**
- Modify: `App.tsx:478`

The memo currently triggers a full O(n) localStorage scan on every invoice result appended during processing. Change the dependency to `isLoading` so it runs only when a processing session starts/ends.

- [ ] **Step 1: Apply the fix**

Replace line 478:

```typescript
// BEFORE
const cacheStats = useMemo(() => getCacheStats(), [invoiceData]);

// AFTER
const cacheStats = useMemo(() => getCacheStats(), [isLoading]);
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add App.tsx
git commit -m "perf: fix cacheStats memo dependency from invoiceData to isLoading to reduce localStorage scans"
```

---

## Task 13 (Medium): Extract `formatBytes` to shared utility — utils/format.ts + App.tsx + cacheService.ts

**Files:**
- Create: `utils/format.ts`
- Modify: `App.tsx:480-484`
- Modify: `services/cacheService.ts:199-207`

`formatBytes` is defined inside the React component (re-created every render) and also duplicated inline in `getCacheStats`. Extract to a shared module.

- [ ] **Step 1: Create `utils/format.ts`**

```typescript
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
```

- [ ] **Step 2: Update `App.tsx`**

Add import at the top:
```typescript
import { formatBytes } from './utils/format';
```

Delete the inline `formatBytes` function (lines 480–484):
```typescript
// DELETE these lines:
const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
```

- [ ] **Step 3: Update `cacheService.ts`**

Add import at the top:
```typescript
import { formatBytes } from '../utils/format';
```

Replace the inline size-formatting block in `getCacheStats` (lines 199–212):

```typescript
// BEFORE
let sizeStr: string;
if (totalSize < 1024) {
    sizeStr = `${totalSize} B`;
} else if (totalSize < 1024 * 1024) {
    sizeStr = `${(totalSize / 1024).toFixed(1)} KB`;
} else {
    sizeStr = `${(totalSize / (1024 * 1024)).toFixed(1)} MB`;
}

return {
    totalEntries: index.entries.length,
    cacheSize: sizeStr,
};

// AFTER
return {
    totalEntries: index.entries.length,
    cacheSize: formatBytes(totalSize),
};
```

- [ ] **Step 4: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add utils/format.ts App.tsx services/cacheService.ts
git commit -m "refactor: extract formatBytes to utils/format.ts, remove duplication in App.tsx and cacheService.ts"
```

---

## Task 14 (Medium): Extract invoice header helper in `flattenInvoiceData` — App.tsx

**Files:**
- Modify: `App.tsx:68-154`

The three branches in `flattenInvoiceData` repeat the same 10 invoice-level field assignments. Extract to `extractInvoiceHeader`.

- [ ] **Step 1: Apply the fix**

Replace `flattenInvoiceData` (lines 68–154):

```typescript
const NA = 'N/A';

const extractInvoiceHeader = (invoice: InvoiceData) => {
  const deliveryNoteNumber = extractDeliveryNoteFromFilename(invoice.fileName);
  const d = invoice.data;
  return {
    fileName: invoice.fileName,
    deliveryNoteNumber,
    documentType: d?.documentType || NA,
    invoiceNumber: d?.invoiceNumber || NA,
    date: d?.date || NA,
    businessName: d?.businessName || NA,
    customerName: d?.customerName || NA,
    client: d?.client || NA,
    country: d?.country || NA,
    currency: d?.currency || NA,
    adjustmentAmount: d?.adjustmentAmount || 0,
    adjustmentAmountUSD: d?.adjustmentAmountUSD ?? d?.adjustmentAmount ?? 0,
    total: d?.total || 0,
    totalUSD: d?.totalUSD ?? d?.total ?? 0,
  };
};

const flattenInvoiceData = (data: InvoiceData[]): FlatInvoiceData[] =>
  data.flatMap(invoice => {
    const header = extractInvoiceHeader(invoice);

    if (invoice.status !== 'success' || !invoice.data) {
      return [{
        ...header,
        documentType: 'Error',
        invoiceNumber: 'Error',
        date: 'Error',
        businessName: 'Error',
        customerName: 'Error',
        client: 'Error',
        country: 'Error',
        currency: 'Error',
        item: `Processing failed: ${invoice.error}`,
        brand: 'Error',
        model: 'Error',
        pairs: 'Error',
        quantity: 0,
        unitPrice: 0,
        unitPriceUSD: 0,
        adjustmentAmount: 0,
        adjustmentAmountUSD: 0,
        total: 0,
        totalUSD: 0,
      }];
    }

    const items = invoice.data.lineItems?.length
      ? invoice.data.lineItems
      : [{ item: NA, brand: NA, model: NA, pairs: 'U' as const, quantity: 0, unitPrice: 0, unitPriceUSD: 0 }];

    return items.map(item => ({
      ...header,
      item: item.item,
      brand: item.brand || NA,
      model: item.model || NA,
      pairs: item.pairs || 'U',
      quantity: item.quantity,
      unitPrice: item.unitPrice || 0,
      unitPriceUSD: item.unitPriceUSD ?? item.unitPrice ?? 0,
      fromCache: invoice.fromCache,
    }));
  });
```

- [ ] **Step 2: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```
Expected: no errors. If `FlatInvoiceData` has required fields not covered by the spread, add them explicitly.

- [ ] **Step 3: Run tests**

```bash
npm test
```
Expected: all tests pass.

- [ ] **Step 4: Commit**

```bash
git add App.tsx
git commit -m "refactor: extract extractInvoiceHeader helper in flattenInvoiceData to remove repeated fields"
```

---

## Task 15 (Medium): Encapsulate circuit breaker in `useRef` — App.tsx

**Files:**
- Modify: `App.tsx:324-394`

The circuit breaker is a closure variable inside `handleProcessInvoices` that is invisible from outside. Move it to a `useRef` so it survives re-renders and is resettable without leaking through closure.

- [ ] **Step 1: Add the ref alongside other refs in the component**

After `const cancellationRef = useRef(false);` (line 173), add:

```typescript
const circuitBreakerRef = useRef({ until: 0 });
```

- [ ] **Step 2: Update `handleProcessInvoices` to use the ref**

Inside `handleProcessInvoices`, remove the local `let circuitBreakerUntil = 0;` declaration (line 327).

Replace every use of `circuitBreakerUntil` with `circuitBreakerRef.current.until`:

```typescript
// In processFile, replace:
if (Date.now() < circuitBreakerUntil) {
  const waitTime = circuitBreakerUntil - Date.now();
// With:
if (Date.now() < circuitBreakerRef.current.until) {
  const waitTime = circuitBreakerRef.current.until - Date.now();

// Replace the assignment:
circuitBreakerUntil = Date.now() + cooldown;
// With:
circuitBreakerRef.current.until = Date.now() + cooldown;
```

In the retry-round reset block (around line 452), replace:
```typescript
circuitBreakerUntil = 0;
// With:
circuitBreakerRef.current.until = 0;
```

Also reset the ref at the start of `handleProcessInvoices` (after `cancellationRef.current = false`):
```typescript
circuitBreakerRef.current.until = 0;
```

- [ ] **Step 3: Verify TypeScript compiles**

```bash
npx tsc --noEmit
```

- [ ] **Step 4: Run tests**

```bash
npm test
```
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add App.tsx
git commit -m "refactor: move circuit breaker state to useRef for visibility and explicit reset"
```

---

## Self-Review

### Spec coverage
- Task 1: fileToBase64 onerror ✓
- Task 2: runQueue Set + finally ✓
- Task 3: getCachedResult removes expired index entry ✓
- Task 4: isInCache no side effects ✓
- Task 5: validateFile MIME fallback uses SUPPORTED_EXTENSIONS ✓
- Task 6: processFile discriminated union ✓
- Task 7: compressImage lazy canvas ✓
- Task 8: globals.d.ts + remove @ts-ignore ✓
- Task 9: extractionTool single as-any cast ✓
- Task 10: RateLimiter while+shift ✓
- Task 11: RetryableError interface + getErrorMessage ✓
- Task 12: cacheStats memo dependency ✓
- Task 13: formatBytes shared utility ✓
- Task 14: extractInvoiceHeader helper ✓
- Task 15: circuit breaker useRef ✓

### Type consistency
- `ProcessFileResult` defined in Task 6, consumed in the same task's `processFiles` update — consistent.
- `RetryableError` defined at module scope in Task 11 — no cross-task references.
- `formatBytes` exported from `utils/format.ts` in Task 13 — import paths consistent with `@` alias not used (relative paths match existing service imports).

### No placeholders found — all steps have complete code.
