
import type { InvoiceData } from '../types';
import { extractInvoiceData } from './geminiService';

// Queue configuration - optimized for 150+ invoices
const MAX_CONCURRENT = 1;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15000;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60000;

// Batch processing configuration
const BATCH_SIZE = 50;
const BATCH_DELAY_MS = 5000;

// Backoff configuration for transient errors (503, 429, UNAVAILABLE)
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 120_000; // Up to 2 minutes between retries
const MAX_RETRIES_NON_RETRYABLE = 3; // Give up quickly on real errors (bad file, parse error, etc.)
// No max retries for transient/availability errors — we keep going until success

/**
 * Add random jitter to delay to avoid thundering herd
 */
const addJitter = (ms: number): number => {
    const jitter = ms * 0.2 * (Math.random() * 2 - 1); // ±20%
    return Math.round(ms + jitter);
};

export interface QueueItem {
    id: string;
    file: File;
    hash: string;
    status: 'pending' | 'processing' | 'completed' | 'error';
    result?: InvoiceData[];
    error?: string;
    retries: number;
}

export interface QueueState {
    items: QueueItem[];
    isProcessing: boolean;
    consecutiveErrors: number;
    currentDelay: number;
    circuitBreakerActive: boolean;
    circuitBreakerUntil: number;
}

export type QueueEventType =
    | 'item-start'
    | 'item-complete'
    | 'item-error'
    | 'queue-complete'
    | 'batch-start'
    | 'batch-complete'
    | 'circuit-breaker-activated'
    | 'circuit-breaker-deactivated';

export interface QueueEvent {
    type: QueueEventType;
    item?: QueueItem;
    state: QueueState;
    batchInfo?: { current: number; total: number; size: number };
}

export type QueueEventHandler = (event: QueueEvent) => void;

/**
 * Processing Queue with adaptive rate limiting
 */
export class ProcessingQueue {
    private state: QueueState = {
        items: [],
        isProcessing: false,
        consecutiveErrors: 0,
        currentDelay: BASE_DELAY_MS,
        circuitBreakerActive: false,
        circuitBreakerUntil: 0,
    };

    private activeWorkers = 0;
    private eventHandlers: QueueEventHandler[] = [];

    /**
     * Subscribe to queue events
     */
    onEvent(handler: QueueEventHandler): () => void {
        this.eventHandlers.push(handler);
        return () => {
            this.eventHandlers = this.eventHandlers.filter(h => h !== handler);
        };
    }

    private emit(type: QueueEventType, item?: QueueItem): void {
        const event: QueueEvent = { type, item, state: { ...this.state } };
        this.eventHandlers.forEach(handler => handler(event));
    }

    /**
     * Add files to the processing queue
     */
    addToQueue(files: { file: File; hash: string }[]): void {
        const newItems: QueueItem[] = files.map(({ file, hash }) => ({
            id: `${hash}-${Date.now()}`,
            file,
            hash,
            status: 'pending' as const,
            retries: 0,
        }));

        this.state.items = [...this.state.items, ...newItems];
    }

    /**
     * Get current queue state
     */
    getState(): QueueState {
        return { ...this.state };
    }

    /**
     * Clear the queue
     */
    clear(): void {
        this.state.items = [];
        this.state.isProcessing = false;
        this.state.consecutiveErrors = 0;
        this.state.currentDelay = BASE_DELAY_MS;
    }

    /**
     * Start processing the queue with batch support
     */
    async process(): Promise<InvoiceData[]> {
        if (this.state.isProcessing) {
            return [];
        }

        this.state.isProcessing = true;
        const allResults: InvoiceData[] = [];

        // Get pending items and split into batches
        const pendingItems = this.state.items.filter(i => i.status === 'pending');
        const totalBatches = Math.ceil(pendingItems.length / BATCH_SIZE);

        console.log(`[ProcessingQueue] Starting batch processing: ${pendingItems.length} files in ${totalBatches} batches of ${BATCH_SIZE}`);

        for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
            const batchStart = batchIndex * BATCH_SIZE;
            const batchEnd = Math.min(batchStart + BATCH_SIZE, pendingItems.length);
            const batchItems = pendingItems.slice(batchStart, batchEnd);

            console.log(`[ProcessingQueue] Processing batch ${batchIndex + 1}/${totalBatches} (${batchItems.length} files)`);

            // Emit batch start event
            this.emitBatch('batch-start', { current: batchIndex + 1, total: totalBatches, size: batchItems.length });

            // Process this batch with worker loops
            const workerPromises: Promise<void>[] = [];
            for (let i = 0; i < MAX_CONCURRENT; i++) {
                workerPromises.push(this.workerLoop(allResults, batchItems));
            }

            await Promise.all(workerPromises);

            // Emit batch complete event
            this.emitBatch('batch-complete', { current: batchIndex + 1, total: totalBatches, size: batchItems.length });

            console.log(`[ProcessingQueue] Batch ${batchIndex + 1}/${totalBatches} complete`);

            // Pause between batches (except for the last one)
            if (batchIndex < totalBatches - 1) {
                console.log(`[ProcessingQueue] Waiting ${BATCH_DELAY_MS}ms before next batch...`);
                await this.delay(BATCH_DELAY_MS);
            }
        }

        this.state.isProcessing = false;
        this.emit('queue-complete');

        console.log(`[ProcessingQueue] All batches complete. Processed ${allResults.length} invoices.`);

        return allResults;
    }

    private emitBatch(type: QueueEventType, batchInfo: { current: number; total: number; size: number }): void {
        const event: QueueEvent = { type, state: { ...this.state }, batchInfo };
        this.eventHandlers.forEach(handler => handler(event));
    }

    /**
     * Worker loop that processes items from a batch
     */
    private async workerLoop(results: InvoiceData[], batchItems?: QueueItem[]): Promise<void> {
        while (this.state.isProcessing) {
            // Check circuit breaker
            if (this.state.circuitBreakerActive) {
                if (Date.now() < this.state.circuitBreakerUntil) {
                    await this.delay(1000); // Wait and check again
                    continue;
                } else {
                    this.state.circuitBreakerActive = false;
                    this.state.consecutiveErrors = 0;
                    this.state.currentDelay = BASE_DELAY_MS;
                    this.emit('circuit-breaker-deactivated');
                }
            }

            // Find next pending item from the batch (or all items if no batch specified)
            const searchItems = batchItems || this.state.items;
            const item = searchItems.find(i => i.status === 'pending');
            if (!item) {
                break; // No more items in this batch
            }

            // Mark as processing
            item.status = 'processing';
            this.activeWorkers++;
            this.emit('item-start', item);

            try {
                const result = await this.processWithRetry(item);
                item.status = 'completed';
                item.result = result;
                results.push(...result);

                this.state.consecutiveErrors = 0;
                this.state.currentDelay = Math.max(BASE_DELAY_MS, this.state.currentDelay - 100);

                this.emit('item-complete', item);
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                const transient = this.isTransientError(err as any);

                if (transient) {
                    // Re-queue: don't mark as permanent error — put it back to pending
                    item.status = 'pending';
                    item.error = undefined;
                    console.warn(`[ProcessingQueue] ↩ Re-queued ${item.file.name} (transient error). Will retry after cooldown.`);

                    this.state.consecutiveErrors++;
                    this.state.currentDelay = Math.min(MAX_DELAY_MS, this.state.currentDelay * 2);

                    if (this.state.consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
                        this.state.circuitBreakerActive = true;
                        this.state.circuitBreakerUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
                        console.warn(`[ProcessingQueue] ⚡ Circuit breaker ON — pausing ${CIRCUIT_BREAKER_COOLDOWN_MS / 1000}s`);
                        this.emit('circuit-breaker-activated');
                    }
                } else {
                    item.status = 'error';
                    item.error = err.message;
                    this.state.consecutiveErrors++;
                    this.state.currentDelay = Math.min(MAX_DELAY_MS, this.state.currentDelay * 1.5);
                    this.emit('item-error', item);
                }
            }

            this.activeWorkers--;

            // Adaptive delay between requests with jitter
            await this.delay(addJitter(this.state.currentDelay));
        }
    }

    /**
     * Process a single file with exponential backoff retry.
     * Transient errors (503/429/UNAVAILABLE/high demand) retry indefinitely.
     * Non-retryable errors (bad file, parse error) fail after MAX_RETRIES_NON_RETRYABLE.
     */
    private async processWithRetry(item: QueueItem): Promise<InvoiceData[]> {
        let nonRetryableAttempts = 0;
        let transientAttempts = 0;

        while (true) {
            try {
                const result = await extractInvoiceData(item.file, 0);

                // extractInvoiceData returns error entries instead of throwing for non-retryable issues
                const hasOnlyErrors = result.length > 0 && result.every(r => r.status === 'error');
                if (hasOnlyErrors) {
                    const errMsg = result[0].error || 'Unknown extraction error';
                    const err = new Error(errMsg);
                    (err as any).retryable = false;
                    throw err;
                }

                if (transientAttempts > 0) {
                    console.log(`[ProcessingQueue] ✓ ${item.file.name} succeeded after ${transientAttempts} availability retries`);
                }
                return result;
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                const isTransient = this.isTransientError(err);

                if (isTransient) {
                    transientAttempts++;
                    item.retries = transientAttempts;
                    const baseBackoff = Math.min(BACKOFF_BASE_MS * Math.pow(2, Math.min(transientAttempts - 1, 6)), BACKOFF_MAX_MS);
                    const backoffTime = addJitter(baseBackoff);

                    console.warn(
                        `[ProcessingQueue] ⏳ ${item.file.name} — API unavailable (attempt ${transientAttempts}). ` +
                        `Waiting ${Math.round(backoffTime / 1000)}s before retry...`
                    );
                    await this.delay(backoffTime);
                    continue;
                }

                nonRetryableAttempts++;
                if (nonRetryableAttempts < MAX_RETRIES_NON_RETRYABLE) {
                    const backoffTime = addJitter(BACKOFF_BASE_MS * nonRetryableAttempts);
                    console.warn(`[ProcessingQueue] Retry ${nonRetryableAttempts}/${MAX_RETRIES_NON_RETRYABLE} for ${item.file.name} (non-transient)`);
                    await this.delay(backoffTime);
                    continue;
                }

                throw err;
            }
        }
    }

    /**
     * Determine if an error is transient (API overload / rate limit) vs permanent (bad file).
     */
    private isTransientError(error: Error & { retryable?: boolean; status?: number; code?: number }): boolean {
        if (error.retryable === true) return true;
        if (error.retryable === false) return false;

        const msg = error.message.toLowerCase();
        return (
            error.status === 503 || error.code === 503 || msg.includes('503') ||
            error.status === 429 || error.code === 429 || msg.includes('429') ||
            msg.includes('unavailable') ||
            msg.includes('resource_exhausted') ||
            msg.includes('overloaded') ||
            msg.includes('high demand') ||
            msg.includes('rate limit') ||
            msg.includes('quota')
        );
    }

    /**
     * Delay helper
     */
    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Get processing statistics
     */
    getStats(): {
        total: number;
        pending: number;
        processing: number;
        completed: number;
        errors: number;
    } {
        const items = this.state.items;
        return {
            total: items.length,
            pending: items.filter(i => i.status === 'pending').length,
            processing: items.filter(i => i.status === 'processing').length,
            completed: items.filter(i => i.status === 'completed').length,
            errors: items.filter(i => i.status === 'error').length,
        };
    }
}

// Singleton instance for easy use
export const processingQueue = new ProcessingQueue();
