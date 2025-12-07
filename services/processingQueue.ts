
import type { InvoiceData } from '../types';
import { extractInvoiceData } from './geminiService';

// Queue configuration
const MAX_CONCURRENT = 2;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10000;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 30000;

// Backoff configuration
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 16000;
const MAX_RETRIES = 3;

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
    | 'circuit-breaker-activated'
    | 'circuit-breaker-deactivated';

export interface QueueEvent {
    type: QueueEventType;
    item?: QueueItem;
    state: QueueState;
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
     * Start processing the queue
     */
    async process(): Promise<InvoiceData[]> {
        if (this.state.isProcessing) {
            return [];
        }

        this.state.isProcessing = true;
        const allResults: InvoiceData[] = [];

        // Start worker loops
        const workerPromises: Promise<void>[] = [];
        for (let i = 0; i < MAX_CONCURRENT; i++) {
            workerPromises.push(this.workerLoop(allResults));
        }

        await Promise.all(workerPromises);

        this.state.isProcessing = false;
        this.emit('queue-complete');

        return allResults;
    }

    /**
     * Worker loop that processes items from the queue
     */
    private async workerLoop(results: InvoiceData[]): Promise<void> {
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

            // Find next pending item
            const item = this.state.items.find(i => i.status === 'pending');
            if (!item) {
                break; // No more items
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

            // Adaptive delay between requests
            await this.delay(this.state.currentDelay);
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

                // Exponential backoff
                const backoffTime = Math.min(
                    BACKOFF_BASE_MS * Math.pow(2, attempt),
                    BACKOFF_MAX_MS
                );
                item.retries = attempt + 1;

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
