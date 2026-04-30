
import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import pLimit from 'p-limit';
import { Header } from './components/Header';
import { useAuth } from './src/services/AuthContext';
import { FileUpload } from './components/FileUpload';
import { InvoiceTable } from './components/InvoiceTable';
import { ProgressBar } from './components/ProgressBar';
import { extractInvoiceData } from './services/claudeService';
import { processFiles, filterDuplicates, extractFromArchives, type ProcessedFile, type ValidationResult } from './services/fileProcessor';
import { getCachedResult, setCachedResult, getCacheStats, cleanupCache } from './services/cacheService';
import { formatBytes } from './utils/format';
import type { InvoiceData, FlatInvoiceData } from './types';
import { StatusCard } from './components/StatusCard';

const MAX_CONCURRENT = 10;
const BASE_DELAY_MS = 300;
const MAX_DELAY_MS = 30_000;
const CIRCUIT_BREAKER_THRESHOLD = 4;
const CIRCUIT_BREAKER_COOLDOWN_MS = 90_000;
const RETRY_BACKOFF_BASE_MS = 30_000;
const MAX_RETRIES = 5;
const MAX_FINAL_RETRY_ROUNDS = 5;

interface ProcessingStats {
  total: number;
  processed: number;
  cached: number;
  errors: number;
  duplicatesSkipped: number;
  duplicateNames: string[];
  compressionSavings: number;
  extractedFromArchives: number;
  retryRounds: number;
  retriedSuccessfully: number;
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface RetryableError extends Error {
  retryable?: boolean;
  retryAfter?: number;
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

const extractDeliveryNoteFromFilename = (filename: string): string => {
  const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.')) || filename;
  if (nameWithoutExt.includes('-')) {
    const parts = nameWithoutExt.split('-');
    return parts[0].trim();
  }
  const match = nameWithoutExt.match(/[a-zA-Z0-9]+/);
  return match ? match[0] : nameWithoutExt.trim();
};

const NA = 'N/A';

const PHONE_SYNONYMS = [
  'CELULAR',
  'EQUIPO MOVIL',
  'EQUIPO DE COMUNICACION',
  'DISPOSITIVO ELECTRONICO',
  'UNIDAD MOVIL',
  'MOVIL',
] as const;

// Detecta variantes ES/EN: celular(es), teléfono(s), smartphone(s), móvil(es), iphone, mobile, cell phone.
const PHONE_REGEX = /\b(celular(?:es)?|tel[eé]fono(?:s)?|smartphone(?:s)?|m[oó]vil(?:es)?|iphone|cell ?phone|mobile)\b/i;

const isPhoneItem = (item: string | null | undefined): boolean =>
  !!item && PHONE_REGEX.test(item);

// Filas que el modelo a veces genera como "producto" pero son ajustes: deben ir a adjustmentAmount, no como lineItem.
const NON_PRODUCT_REGEX = /\b(diferencia|otros art[ií]culos)\b|\bajuste de\b/i;

const isNonProductItem = (item: string | null | undefined): boolean =>
  !!item && NON_PRODUCT_REGEX.test(item);

const extractInvoiceHeader = (invoice: InvoiceData) => {
  const d = invoice.data;
  return {
    fileName: invoice.fileName,
    deliveryNoteNumber: extractDeliveryNoteFromFilename(invoice.fileName),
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

const flattenInvoiceData = (data: InvoiceData[]): FlatInvoiceData[] => {
  let phoneIdx = 0;
  const nextPhoneName = () => PHONE_SYNONYMS[phoneIdx++ % PHONE_SYNONYMS.length];

  return data.flatMap(invoice => {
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

    const allItems = invoice.data.lineItems ?? [];
    const productItems = allItems.filter(li => !isNonProductItem(li.item));
    const nonProductItems = allItems.filter(li => isNonProductItem(li.item));

    const extraAdj = nonProductItems.reduce((s, li) => s + (li.unitPrice || 0), 0);
    const extraAdjUSD = nonProductItems.reduce((s, li) => s + (li.unitPriceUSD ?? li.unitPrice ?? 0), 0);

    const adjustedHeader = {
      ...header,
      adjustmentAmount: header.adjustmentAmount + extraAdj,
      adjustmentAmountUSD: header.adjustmentAmountUSD + extraAdjUSD,
    };

    const items = productItems.length
      ? productItems
      : [{ item: NA, brand: NA, model: NA, pairs: 'U' as const, quantity: 0, unitPrice: 0, unitPriceUSD: 0 }];

    return items.map(li => {
      const qty = li.quantity || 0;
      const rowTotal = li.unitPrice || 0;
      const rowTotalUSD = li.unitPriceUSD ?? li.unitPrice ?? 0;
      return {
        ...adjustedHeader,
        item: isPhoneItem(li.item) ? nextPhoneName() : li.item,
        brand: li.brand || NA,
        model: li.model || NA,
        pairs: li.pairs || 'U',
        quantity: qty,
        unitPrice: qty > 0 ? rowTotal / qty : rowTotal,
        unitPriceUSD: qty > 0 ? rowTotalUSD / qty : rowTotalUSD,
        fromCache: invoice.fromCache,
      };
    });
  });
};

const App: React.FC = () => {
  const { user, signOut } = useAuth();
  const [invoiceData, setInvoiceData] = useState<InvoiceData[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [stats, setStats] = useState<ProcessingStats | null>(null);
  const [currentFile, setCurrentFile] = useState<string>('');
  const [circuitBreakerActive, setCircuitBreakerActive] = useState(false);

  // Timer state
  const [elapsedTime, setElapsedTime] = useState<number>(0);
  const [startTime, setStartTime] = useState<number | null>(null);
  const timerIntervalRef = useRef<number | null>(null);

  // Cancellation state
  const [isCancelled, setIsCancelled] = useState(false);
  const cancellationRef = useRef(false);
  const circuitBreakerRef = useRef({ until: 0 });

  // Duplicates detail visibility
  const [showDuplicates, setShowDuplicates] = useState(false);

  // Cleanup cache on mount
  useEffect(() => {
    cleanupCache();
  }, []);

  // Timer effect - updates elapsed time every second during processing
  useEffect(() => {
    if (isLoading && startTime) {
      timerIntervalRef.current = window.setInterval(() => {
        setElapsedTime(Date.now() - startTime);
      }, 1000);
    }
    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    };
  }, [isLoading, startTime]);

  // Cancel handler
  const handleCancel = useCallback(() => {
    cancellationRef.current = true;
    setIsCancelled(true);
  }, []);

  // Reset handler - clears all state and allows starting fresh
  const handleReset = useCallback(() => {
    setFiles([]);
    setInvoiceData([]);
    setStats(null);
    setError(null);
    setElapsedTime(0);
    setStartTime(null);
    setIsCancelled(false);
    setIsLoading(false);
    setCurrentFile('');
    cancellationRef.current = false;
  }, []);

  const processWithRetry = async (
    file: File,
    retryCount = 0
  ): Promise<InvoiceData[]> => {
    try {
      const results = await extractInvoiceData(file);

      const allErrors = results.length > 0 && results.every(r => r.status === 'error');
      if (allErrors && isTransientError(new Error(results[0].error || ''))) {
        throw Object.assign(new Error(results[0].error || 'Transient error'), { retryable: true });
      }

      return results;
    } catch (error) {
      if (isTransientError(error) && retryCount < MAX_RETRIES) {
        const retryAfterSec = (error as RetryableError)?.retryAfter;
        const waitMs = typeof retryAfterSec === 'number' && retryAfterSec > 0
          ? retryAfterSec * 1000
          : Math.pow(2, retryCount) * RETRY_BACKOFF_BASE_MS;
        const source = typeof retryAfterSec === 'number' ? 'retry-after' : 'exp-backoff';
        console.warn(`[App] Retry ${retryCount + 1}/${MAX_RETRIES} for ${file.name} — waiting ${Math.round(waitMs / 1000)}s (${source})`);
        await delay(waitMs);
        return processWithRetry(file, retryCount + 1);
      }
      throw error;
    }
  };

  const handleProcessInvoices = useCallback(async () => {
    if (files.length === 0) {
      setError("Selecciona archivos para procesar.");
      return;
    }

    cancellationRef.current = false;
    circuitBreakerRef.current.until = 0;
    setIsCancelled(false);
    setShowDuplicates(false);

    const processingStartTime = Date.now();
    setStartTime(processingStartTime);
    setElapsedTime(0);

    setIsLoading(true);
    setError(null);
    setInvoiceData([]);
    setStats(null);
    setCurrentFile('');
    setCircuitBreakerActive(false);

    const processingStats: ProcessingStats = {
      total: files.length,
      processed: 0,
      cached: 0,
      errors: 0,
      duplicatesSkipped: 0,
      duplicateNames: [],
      compressionSavings: 0,
      extractedFromArchives: 0,
      retryRounds: 0,
      retriedSuccessfully: 0,
    };

    setStats({ ...processingStats });

    try {
      // Phase 0: Extract archives (ZIP → individual files)
      setCurrentFile('Extrayendo archivos comprimidos...');
      const { files: expandedFiles, extractedCount } = await extractFromArchives(
        files,
        (msg) => setCurrentFile(msg),
      );
      processingStats.extractedFromArchives = extractedCount;
      processingStats.total = expandedFiles.length;
      setStats({ ...processingStats });

      // Phase 1: Validate and compress files
      setCurrentFile('Validando y comprimiendo archivos...');
      const { processed, invalid, totalOriginalSize, totalProcessedSize } = await processFiles(expandedFiles);
      processingStats.compressionSavings = totalOriginalSize - totalProcessedSize;

      if (invalid.length > 0) {
        const invalidErrors = invalid.map(v => ({
          fileName: v.file.name,
          deliveryNoteNumber: extractDeliveryNoteFromFilename(v.file.name),
          status: 'error' as const,
          error: v.error || 'Validation failed',
        }));
        setInvoiceData(prev => [...prev, ...invalidErrors]);
        processingStats.errors += invalid.length;
      }

      // Phase 2: Filter duplicates (track names)
      const existingHashes = new Set<string>();
      const { unique, duplicates } = filterDuplicates(processed, existingHashes);
      processingStats.duplicatesSkipped = duplicates.length;
      processingStats.duplicateNames = duplicates.map(d => d.originalFile.name);

      // Shared queue state
      let consecutiveErrors = 0;
      let currentDelay = BASE_DELAY_MS;

      // Track failed items for final retry
      const failedItems = new Map<string, ProcessedFile>();

      const processFile = async (item: ProcessedFile) => {
        if (Date.now() < circuitBreakerRef.current.until) {
          const waitTime = circuitBreakerRef.current.until - Date.now();
          setCircuitBreakerActive(true);
          await delay(waitTime);
          setCircuitBreakerActive(false);
          consecutiveErrors = 0;
          currentDelay = BASE_DELAY_MS;
        }

        setCurrentFile(item.originalFile.name);

        const cachedResult = getCachedResult(item.hash);
        if (cachedResult) {
          const updatedCached = cachedResult.map(r => ({
            ...r,
            fileName: item.originalFile.name,
            fromCache: true,
          }));
          setInvoiceData(prev => [...prev, ...updatedCached]);
          processingStats.cached++;
          processingStats.processed++;
          failedItems.delete(item.originalFile.name);
          setStats({ ...processingStats });
          return;
        }

        try {
          const results = await processWithRetry(item.processedFile);

          const errors = results.filter(r => r.status === 'error');
          setCachedResult(item.hash, item.originalFile.name, results);

          setInvoiceData(prev => [...prev, ...results]);
          processingStats.processed++;

          if (errors.length > 0) {
            processingStats.errors += errors.length;
            failedItems.set(item.originalFile.name, item);
          } else {
            failedItems.delete(item.originalFile.name);
          }

          consecutiveErrors = 0;
          currentDelay = Math.max(BASE_DELAY_MS, currentDelay - 100);
        } catch (err) {
          const errorResult: InvoiceData = {
            fileName: item.originalFile.name,
            deliveryNoteNumber: extractDeliveryNoteFromFilename(item.originalFile.name),
            status: 'error',
            error: err instanceof Error ? err.message : 'Unknown error',
          };
          setInvoiceData(prev => [...prev, errorResult]);
          processingStats.errors++;
          failedItems.set(item.originalFile.name, item);

          consecutiveErrors++;
          const quotaHit = isQuotaError(err);
          currentDelay = Math.min(MAX_DELAY_MS, currentDelay * (quotaHit ? 3 : 1.5));

          if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
            const cooldown = quotaHit ? CIRCUIT_BREAKER_COOLDOWN_MS * 2 : CIRCUIT_BREAKER_COOLDOWN_MS;
            circuitBreakerRef.current.until = Date.now() + cooldown;
          }
        }

        setStats({ ...processingStats });

        if (!cancellationRef.current) {
          await delay(currentDelay);
        }
      };

      // --- Run queue helper (p-limit + allSettled so a single failure doesn't abort the rest) ---
      const runQueue = async (itemsToProcess: ProcessedFile[]) => {
        const limit = pLimit(MAX_CONCURRENT);
        const tasks = itemsToProcess.map(item =>
          limit(async () => {
            if (cancellationRef.current) return;
            await processFile(item);
          })
        );
        await Promise.allSettled(tasks);
      };

      // Phase 3: Main processing
      await runQueue(unique);

      // Phase 4: Final retry rounds — reprocess ALL errored files
      for (let round = 1; round <= MAX_FINAL_RETRY_ROUNDS && failedItems.size > 0 && !cancellationRef.current; round++) {
        console.log(`[App] Retry round ${round}/${MAX_FINAL_RETRY_ROUNDS}: ${failedItems.size} files with errors`);
        setCurrentFile(`Ronda de reintentos ${round}/${MAX_FINAL_RETRY_ROUNDS}: ${failedItems.size} archivo(s) con error...`);

        const itemsToRetry = Array.from(failedItems.values());
        const retryFileNames = new Set(itemsToRetry.map(i => i.originalFile.name));
        const errorCountBefore = failedItems.size;

        // Remove previous error entries from state so processFile can re-add fresh results
        setInvoiceData(prev => prev.filter(d => !(retryFileNames.has(d.fileName) && d.status === 'error')));
        processingStats.errors = Math.max(0, processingStats.errors - itemsToRetry.length);

        // Reset circuit breaker state for fresh round
        consecutiveErrors = 0;
        currentDelay = BASE_DELAY_MS;
        circuitBreakerRef.current.until = 0;

        await delay(5000); // Brief cooldown before retry round

        await runQueue(itemsToRetry);

        const succeeded = errorCountBefore - failedItems.size;
        processingStats.retryRounds = round;
        processingStats.retriedSuccessfully += succeeded;
        setStats({ ...processingStats });
      }

      setStats({ ...processingStats });

      // Final summary
      const totalTimeMs = Date.now() - processingStartTime;
      const minutes = Math.floor(totalTimeMs / 60000);
      const seconds = Math.floor((totalTimeMs % 60000) / 1000);
      const failedFiles = failedItems.size + invalid.length;
      const okFiles = processingStats.total - failedFiles - processingStats.duplicatesSkipped;
      console.log(
        `[App] Resumen: ${okFiles} OK / ${failedFiles} fallidas` +
        ` (caché: ${processingStats.cached}, duplicados: ${processingStats.duplicatesSkipped})` +
        ` — Tiempo total: ${minutes}m ${seconds}s`
      );
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : "Ocurrió un error desconocido durante el procesamiento.");
    } finally {
      setIsLoading(false);
      setCurrentFile('');
      // Use processingStartTime (local var) instead of the startTime state value,
      // which may be stale due to the useCallback dependency snapshot.
      setElapsedTime(Date.now() - processingStartTime);
    }
  }, [files]);

  const flatData = useMemo(() => flattenInvoiceData(invoiceData), [invoiceData]);
  const cacheStats = useMemo(() => getCacheStats(), [isLoading]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-gray-50 to-slate-100 dark:from-slate-950 dark:via-gray-950 dark:to-slate-900 text-gray-800 dark:text-gray-200">
      <Header userEmail={user?.email} onSignOut={signOut} />
      <main className="container mx-auto p-4 md:p-8">
        {/* Main Upload Card */}
        <div className="max-w-4xl mx-auto bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm rounded-2xl shadow-xl border border-gray-100 dark:border-gray-700 p-6 md:p-8">
          <FileUpload files={files} onFilesSelected={setFiles} onProcess={handleProcessInvoices} isLoading={isLoading} />

          {/* Cache Stats - Subtle footer */}
          <div className="mt-6 pt-4 border-t border-gray-100 dark:border-gray-700 text-xs text-gray-400 dark:text-gray-500 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20">
                <path d="M3 12v3c0 1.657 3.134 3 7 3s7-1.343 7-3v-3c0 1.657-3.134 3-7 3s-7-1.343-7-3z" />
                <path d="M3 7v3c0 1.657 3.134 3 7 3s7-1.343 7-3V7c0 1.657-3.134 3-7 3S3 8.657 3 7z" />
                <path d="M17 5c0 1.657-3.134 3-7 3S3 6.657 3 5s3.134-3 7-3 7 1.343 7 3z" />
              </svg>
              <span>Caché: {cacheStats.totalEntries} registros ({cacheStats.cacheSize})</span>
            </div>
          </div>
        </div>

        {/* Error Card */}
        {error && (
          <div className="max-w-4xl mx-auto mt-6">
            <StatusCard type="error" title="Error de Procesamiento" message={error} />
          </div>
        )}

        {/* Loading State with Progress Bar */}
        {isLoading && (
          <div className="max-w-4xl mx-auto mt-6">
            <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm rounded-2xl shadow-xl border border-gray-100 dark:border-gray-700 p-6">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <div className="relative">
                    <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center">
                      <svg className="w-5 h-5 text-white animate-pulse" fill="currentColor" viewBox="0 0 20 20">
                        <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
                      </svg>
                    </div>
                  </div>
                  <div>
                    <h3 className="font-semibold text-gray-900 dark:text-white">Procesando Facturas</h3>
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {circuitBreakerActive
                        ? 'Límite de velocidad detectado. Enfriando por 30 segundos...'
                        : 'La IA está analizando tus documentos'
                      }
                    </p>
                  </div>
                </div>

                {/* Cancel Button */}
                <button
                  onClick={handleCancel}
                  className="px-4 py-2 bg-red-500 hover:bg-red-600 text-white font-semibold rounded-lg shadow-md transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800 flex items-center gap-2"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                  Cancelar
                </button>
              </div>

              <ProgressBar
                current={invoiceData.length}
                total={stats?.total || files.length}
                currentFileName={currentFile}
                status={circuitBreakerActive ? 'error' : 'processing'}
                elapsedTime={elapsedTime}
              />
            </div>
          </div>
        )}

        {/* Completion Stats */}
        {!isLoading && stats && (
          <div className="max-w-4xl mx-auto mt-6">
            <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm rounded-2xl shadow-xl border border-gray-100 dark:border-gray-700 p-6">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  {isCancelled ? (
                    <>
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center">
                        <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="font-semibold text-gray-900 dark:text-white">Procesamiento Cancelado</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                          {stats.processed} procesados • {stats.cached} desde caché • {stats.errors} errores
                        </p>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-green-500 to-emerald-600 flex items-center justify-center">
                        <svg className="w-5 h-5 text-white" fill="currentColor" viewBox="0 0 20 20">
                          <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="font-semibold text-gray-900 dark:text-white">Procesamiento Completado</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                          {stats.processed} procesados • {stats.cached} desde caché • {stats.errors} errores
                          {stats.duplicatesSkipped > 0 && (
                            <> • <button onClick={() => setShowDuplicates(v => !v)} className="underline decoration-dotted hover:text-blue-500 transition-colors">{stats.duplicatesSkipped} duplicados omitidos</button></>
                          )}
                          {stats.extractedFromArchives > 0 && ` • ${stats.extractedFromArchives} extraídos de ZIP`}
                          {stats.retriedSuccessfully > 0 && ` • ${stats.retriedSuccessfully} recuperados en reintentos`}
                          {stats.compressionSavings > 0 && ` • ${formatBytes(stats.compressionSavings)} ahorrados`}
                        </p>
                      </div>
                    </>
                  )}
                </div>

                {/* Reset Button */}
                <button
                  onClick={handleReset}
                  className="px-4 py-2 bg-gray-500 hover:bg-gray-600 text-white font-semibold rounded-lg shadow-md transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-gray-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800 flex items-center gap-2"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  Reiniciar
                </button>
              </div>

              {/* Duplicate Files Detail */}
              {showDuplicates && stats.duplicateNames && stats.duplicateNames.length > 0 && (
                <div className="mt-3 pt-3 border-t border-gray-100 dark:border-gray-700">
                  <div className="flex items-center gap-2 mb-2">
                    <svg className="w-4 h-4 text-amber-500" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M5 4a2 2 0 012-2h6a2 2 0 012 2v14l-5-2.5L5 18V4z" clipRule="evenodd" />
                    </svg>
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      Archivos duplicados omitidos ({stats.duplicateNames.length}):
                    </span>
                  </div>
                  <ul className="max-h-32 overflow-y-auto space-y-1 pl-6">
                    {stats.duplicateNames.map((name, i) => (
                      <li key={i} className="text-xs text-gray-500 dark:text-gray-400 truncate flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 bg-amber-400 rounded-full flex-shrink-0" />
                        {name}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Retry Rounds Info */}
              {stats.retryRounds > 0 && (
                <div className="mt-3 pt-3 border-t border-gray-100 dark:border-gray-700">
                  <p className="text-sm text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                    <svg className="w-4 h-4 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    {stats.retryRounds} ronda{stats.retryRounds > 1 ? 's' : ''} de reintentos • {stats.retriedSuccessfully} archivo{stats.retriedSuccessfully !== 1 ? 's' : ''} recuperado{stats.retriedSuccessfully !== 1 ? 's' : ''}
                    {stats.errors > 0 && ` • ${stats.errors} sin resolver`}
                  </p>
                </div>
              )}

              {/* Elapsed Time Display */}
              {elapsedTime > 0 && (
                <div className="mt-3 pt-3 border-t border-gray-100 dark:border-gray-700">
                  <p className="text-sm text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Tiempo total: {Math.floor(elapsedTime / 1000 / 60).toString().padStart(2, '0')}:{(Math.floor(elapsedTime / 1000) % 60).toString().padStart(2, '0')}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Results Table */}
        {!isLoading && flatData.length > 0 && (
          <div className="mt-8">
            <InvoiceTable data={flatData} />
          </div>
        )}

        {/* Welcome State */}
        {!isLoading && !error && files.length === 0 && flatData.length === 0 && (
          <div className="max-w-4xl mx-auto mt-6">
            <StatusCard
              type="info"
              title="Listo para Comenzar"
              message="Sube tus archivos de facturas (PDF, JPG, DOCX, ZIP, RAR, 7z) y haz clic en 'Procesar Facturas' para comenzar el análisis automático."
            />
          </div>
        )}

      </main>
    </div>
  );
};

export default App;
