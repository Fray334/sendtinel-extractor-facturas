
import React, { useState, useCallback, useEffect } from 'react';
import { Header } from './components/Header';
import { FileUpload } from './components/FileUpload';
import { InvoiceTable } from './components/InvoiceTable';
import { ProgressBar } from './components/ProgressBar';
import { extractInvoiceData } from './services/geminiService';
import { processFiles, filterDuplicates, type ProcessedFile, type ValidationResult } from './services/fileProcessor';
import { getCachedResult, setCachedResult, getCacheStats, cleanupCache } from './services/cacheService';
import type { InvoiceData, FlatInvoiceData } from './types';
import { StatusCard } from './components/StatusCard';

// Queue configuration
const MAX_CONCURRENT = 2;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10000;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 30000;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 16000;
const MAX_RETRIES = 3;

interface ProcessingStats {
  total: number;
  processed: number;
  cached: number;
  errors: number;
  duplicatesSkipped: number;
  compressionSavings: number;
}

const App: React.FC = () => {
  const [invoiceData, setInvoiceData] = useState<InvoiceData[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [stats, setStats] = useState<ProcessingStats | null>(null);
  const [currentFile, setCurrentFile] = useState<string>('');
  const [circuitBreakerActive, setCircuitBreakerActive] = useState(false);

  // Cleanup cache on mount
  useEffect(() => {
    cleanupCache();
  }, []);

  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  const processWithRetry = async (
    file: File,
    retryCount = 0
  ): Promise<InvoiceData[]> => {
    try {
      return await extractInvoiceData(file, 0);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message.toLowerCase() : '';
      const isRetryable =
        errorMessage.includes('503') ||
        errorMessage.includes('429') ||
        errorMessage.includes('overloaded') ||
        errorMessage.includes('rate limit');

      if (isRetryable && retryCount < MAX_RETRIES) {
        const backoffTime = Math.min(
          BACKOFF_BASE_MS * Math.pow(2, retryCount),
          BACKOFF_MAX_MS
        );
        await delay(backoffTime);
        return processWithRetry(file, retryCount + 1);
      }
      throw error;
    }
  };

  const handleProcessInvoices = useCallback(async () => {
    if (files.length === 0) {
      setError("Please select files to process.");
      return;
    }

    setIsLoading(true);
    setError(null);
    setInvoiceData([]);  // Clear previous results
    setStats(null);      // Clear previous stats
    setCurrentFile('');  // Clear current file name
    setCircuitBreakerActive(false);

    const processingStats: ProcessingStats = {
      total: files.length,
      processed: 0,
      cached: 0,
      errors: 0,
      duplicatesSkipped: 0,
      compressionSavings: 0,
    };

    // Set initial stats immediately so progress bar shows correct total
    setStats({ ...processingStats });

    try {
      // Phase 1: Validate and compress files
      setCurrentFile('Validating and compressing files...');
      const { processed, invalid, totalOriginalSize, totalProcessedSize } = await processFiles(files);

      processingStats.compressionSavings = totalOriginalSize - totalProcessedSize;

      // Report invalid files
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

      // Filter duplicates
      const existingHashes = new Set<string>();
      const { unique, duplicates } = filterDuplicates(processed, existingHashes);
      processingStats.duplicatesSkipped = duplicates.length;

      // Phase 2 & 3: Process with queue and caching
      let consecutiveErrors = 0;
      let currentDelay = BASE_DELAY_MS;
      let circuitBreakerUntil = 0;

      // Process files with concurrency control
      const queue = [...unique];
      const activePromises: Promise<void>[] = [];

      const processFile = async (item: ProcessedFile) => {
        // Check circuit breaker
        if (Date.now() < circuitBreakerUntil) {
          const waitTime = circuitBreakerUntil - Date.now();
          setCircuitBreakerActive(true);
          await delay(waitTime);
          setCircuitBreakerActive(false);
          consecutiveErrors = 0;
          currentDelay = BASE_DELAY_MS;
        }

        setCurrentFile(item.originalFile.name);

        // Check cache first
        const cachedResult = getCachedResult(item.hash);
        if (cachedResult) {
          // Update filenames in cached results
          const updatedCached = cachedResult.map(r => ({
            ...r,
            fileName: item.originalFile.name,
            fromCache: true,
          }));
          setInvoiceData(prev => [...prev, ...updatedCached]);
          processingStats.cached++;
          processingStats.processed++;
          return;
        }

        try {
          const results = await processWithRetry(item.processedFile);

          // Cache the results
          setCachedResult(item.hash, item.originalFile.name, results);

          setInvoiceData(prev => [...prev, ...results]);
          processingStats.processed++;

          // Success: reduce delay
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

          // Failure: increase delay and check circuit breaker
          consecutiveErrors++;
          currentDelay = Math.min(MAX_DELAY_MS, currentDelay * 1.5);

          if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
            circuitBreakerUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
          }
        }

        // Adaptive delay
        await delay(currentDelay);
      };

      // Process with limited concurrency
      while (queue.length > 0 || activePromises.length > 0) {
        // Start new tasks up to MAX_CONCURRENT
        while (queue.length > 0 && activePromises.length < MAX_CONCURRENT) {
          const item = queue.shift()!;
          const promise = processFile(item).then(() => {
            const index = activePromises.indexOf(promise);
            if (index > -1) activePromises.splice(index, 1);
          });
          activePromises.push(promise);
        }

        // Wait for at least one to complete
        if (activePromises.length > 0) {
          await Promise.race(activePromises);
        }
      }

      setStats(processingStats);
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : "An unknown error occurred during processing.");
    } finally {
      setIsLoading(false);
      setCurrentFile('');
    }
  }, [files]);

  const extractDeliveryNoteFromFilename = (filename: string): string => {
    const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.')) || filename;

    if (nameWithoutExt.includes('-')) {
      const parts = nameWithoutExt.split('-');
      return parts[0].trim();
    }

    const match = nameWithoutExt.match(/[a-zA-Z0-9]+/);
    return match ? match[0] : nameWithoutExt.trim();
  };

  const flattenInvoiceData = (data: InvoiceData[]): FlatInvoiceData[] => {
    const flatData: FlatInvoiceData[] = [];
    data.forEach(invoice => {
      const deliveryNoteFromFilename = extractDeliveryNoteFromFilename(invoice.fileName);

      if (invoice.status === 'success' && invoice.data) {
        if (invoice.data.lineItems && invoice.data.lineItems.length > 0) {
          invoice.data.lineItems.forEach(item => {
            flatData.push({
              fileName: invoice.fileName,
              deliveryNoteNumber: deliveryNoteFromFilename,
              documentType: invoice.data?.documentType || 'N/A',
              invoiceNumber: invoice.data?.invoiceNumber || 'N/A',
              date: invoice.data?.date || 'N/A',
              businessName: invoice.data?.businessName || 'N/A',
              customerName: invoice.data?.customerName || 'N/A',
              client: invoice.data?.client || 'N/A',
              country: invoice.data?.country || 'N/A',
              currency: invoice.data?.currency || 'N/A',
              item: item.item,
              brand: item.brand || 'N/A',
              model: item.model || 'N/A',
              pairs: item.pairs || 'U',
              quantity: item.quantity,
              unitPrice: item.unitPrice || 0,
              unitPriceUSD: item.unitPriceUSD || item.unitPrice || 0,
              adjustmentAmount: invoice.data?.adjustmentAmount || 0,
              adjustmentAmountUSD: invoice.data?.adjustmentAmountUSD || invoice.data?.adjustmentAmount || 0,
              total: invoice.data?.total || 0,
              totalUSD: invoice.data?.totalUSD || invoice.data?.total || 0,
              fromCache: invoice.fromCache,
            });
          });
        } else {
          flatData.push({
            fileName: invoice.fileName,
            deliveryNoteNumber: deliveryNoteFromFilename,
            documentType: invoice.data?.documentType || 'N/A',
            invoiceNumber: invoice.data?.invoiceNumber || 'N/A',
            date: invoice.data?.date || 'N/A',
            businessName: invoice.data?.businessName || 'N/A',
            customerName: invoice.data?.customerName || 'N/A',
            client: invoice.data?.client || 'N/A',
            country: invoice.data?.country || 'N/A',
            currency: invoice.data?.currency || 'N/A',
            item: 'N/A',
            brand: 'N/A',
            model: 'N/A',
            pairs: 'N/A',
            quantity: 0,
            unitPrice: 0,
            unitPriceUSD: 0,
            adjustmentAmount: invoice.data?.adjustmentAmount || 0,
            adjustmentAmountUSD: invoice.data?.adjustmentAmountUSD || invoice.data?.adjustmentAmount || 0,
            total: invoice.data?.total || 0,
            totalUSD: invoice.data?.totalUSD || invoice.data?.total || 0,
            fromCache: invoice.fromCache,
          });
        }
      } else {
        flatData.push({
          fileName: invoice.fileName,
          deliveryNoteNumber: deliveryNoteFromFilename,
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
        });
      }
    });
    return flatData;
  };

  const flatData = flattenInvoiceData(invoiceData);
  const cacheStats = getCacheStats();

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-gray-50 to-slate-100 dark:from-slate-950 dark:via-gray-950 dark:to-slate-900 text-gray-800 dark:text-gray-200">
      <Header />
      <main className="container mx-auto p-4 md:p-8">
        {/* Main Upload Card */}
        <div className="max-w-4xl mx-auto bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm rounded-2xl shadow-xl border border-gray-100 dark:border-gray-700 p-6 md:p-8">
          <FileUpload onFilesSelected={setFiles} onProcess={handleProcessInvoices} isLoading={isLoading} />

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
              <div className="flex items-center gap-3 mb-4">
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

              <ProgressBar
                current={invoiceData.length}
                total={stats?.total || files.length}
                currentFileName={currentFile}
                status={circuitBreakerActive ? 'error' : 'processing'}
              />
            </div>
          </div>
        )}

        {/* Completion Stats */}
        {!isLoading && stats && (
          <div className="max-w-4xl mx-auto mt-6">
            <StatusCard
              type="success"
              title="Procesamiento Completado"
              message={`${stats.processed} procesados • ${stats.cached} desde caché • ${stats.errors} errores • ${stats.duplicatesSkipped} duplicados omitidos${stats.compressionSavings > 0 ? ` • ${formatBytes(stats.compressionSavings)} ahorrados` : ''}`}
            />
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
              message="Sube tus archivos de facturas (PDF, JPG, DOCX, XLSX) y haz clic en 'Procesar Facturas' para comenzar el análisis automático."
            />
          </div>
        )}

      </main>
    </div>
  );
};

export default App;
