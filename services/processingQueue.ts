
import type { InvoiceData } from '../types';
import { extractInvoiceData } from './geminiService';

// Queue configuration - optimized for 150+ invoices
const MAX_CONCURRENT = 1; // Reduced to avoid API overload
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15000;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60000; // 60 seconds cooldown

// Batch processing configuration
const BATCH_SIZE = 50;
const BATCH_DELAY_MS = 5000; // 5 second pause between batches

// Backoff configuration - more aggressive for 503 errors
const BACKOFF_BASE_MS = 3000;
const BACKOFF_MAX_MS = 60000; // Up to 60 seconds
const MAX_RETRIES = 5; // More retries for transient errors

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
                // Process the file
                const result = await this.processWithRetry(item);
                item.status = 'completed';
                item.result = result;
                results.push(...result);

                // Success: reduce delay (adaptive)
                this.state.consecutiveErrors = 0;
                this.state.currentDelay = Math.max(BASE_DELAY_MS, this.state.currentDelay - 100);

                this.emit('item-complete', item);
            } catch (error) {
                item.status = 'error';
                item.error = error instanceof Error ? error.message : 'Unknown error';

                // Failure: increase delay and check circuit breaker
                this.state.consecutiveErrors++;
                this.state.currentDelay = Math.min(MAX_DELAY_MS, this.state.currentDelay * 1.5);

                if (this.state.consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
                    this.state.circuitBreakerActive = true;
                    this.state.circuitBreakerUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
                    this.emit('circuit-breaker-activated');
                }

                this.emit('item-error', item);
            }

            this.activeWorkers--;

            // Adaptive delay between requests with jitter
            await this.delay(addJitter(this.state.currentDelay));
        }
    }

    /**
     * Process a single file with exponential backoff retry
     */
    private async processWithRetry(item: QueueItem): Promise<InvoiceData[]> {
        let lastError: Error | null = null;

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                // Use 0 retries here since we handle retries ourselves
                const result = await extractInvoiceData(item.file, 0);
                return result;
            } catch (error) {
                lastError = error instanceof Error ? error : new Error('Unknown error');

                // Check if it's a retryable error (429, 503)
                const errorMessage = lastError.message.toLowerCase();
                const isRetryable =
                    errorMessage.includes('503') ||
                    errorMessage.includes('429') ||
                    errorMessage.includes('overloaded') ||
                    errorMessage.includes('rate limit');

                if (!isRetryable || attempt === MAX_RETRIES) {
                    throw lastError;
                }

                // Exponential backoff with jitter
                const baseBackoff = Math.min(
                    BACKOFF_BASE_MS * Math.pow(2, attempt),
                    BACKOFF_MAX_MS
                );
                const backoffTime = addJitter(baseBackoff);
                item.retries = attempt + 1;

                console.log(`[ProcessingQueue] Retry ${item.retries}/${MAX_RETRIES} for ${item.file.name} - waiting ${backoffTime}ms`);
                await this.delay(backoffTime);
            }
        }

        throw lastError || new Error('Processing failed');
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
