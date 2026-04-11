
import type { InvoiceData } from '../types';

const CACHE_KEY_PREFIX = 'invoice_cache_';
const CACHE_INDEX_KEY = 'invoice_cache_index';
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_CACHE_ENTRIES = 500;

interface CacheEntry {
    hash: string;
    fileName: string;
    data: InvoiceData[];
    timestamp: number;
}

interface CacheIndex {
    entries: { hash: string; timestamp: number }[];
}

/**
 * Get the cache index
 */
const getCacheIndex = (): CacheIndex => {
    try {
        const indexStr = localStorage.getItem(CACHE_INDEX_KEY);
        if (indexStr) {
            return JSON.parse(indexStr);
        }
    } catch (error) {
        console.warn('Failed to read cache index:', error);
    }
    return { entries: [] };
};

/**
 * Save the cache index
 */
const saveCacheIndex = (index: CacheIndex): void => {
    try {
        localStorage.setItem(CACHE_INDEX_KEY, JSON.stringify(index));
    } catch (error) {
        console.warn('Failed to save cache index:', error);
    }
};

/**
 * Clean up old cache entries
 */
export const cleanupCache = (): void => {
    const now = Date.now();
    const index = getCacheIndex();

    // Remove expired entries
    const validEntries = index.entries.filter(entry => {
        const isExpired = now - entry.timestamp > MAX_CACHE_AGE_MS;
        if (isExpired) {
            localStorage.removeItem(CACHE_KEY_PREFIX + entry.hash);
        }
        return !isExpired;
    });

    // If still over limit, remove oldest entries
    if (validEntries.length > MAX_CACHE_ENTRIES) {
        validEntries.sort((a, b) => b.timestamp - a.timestamp);
        const toRemove = validEntries.splice(MAX_CACHE_ENTRIES);
        toRemove.forEach(entry => {
            localStorage.removeItem(CACHE_KEY_PREFIX + entry.hash);
        });
    }

    saveCacheIndex({ entries: validEntries });
};

/**
 * Get cached result for a file hash.
 * Returns null (cache miss) if any cached entry has errors, so the file gets reprocessed.
 */
export const getCachedResult = (hash: string): InvoiceData[] | null => {
    try {
        const cacheKey = CACHE_KEY_PREFIX + hash;
        const cached = localStorage.getItem(cacheKey);

        if (cached) {
            const entry: CacheEntry = JSON.parse(cached);

            if (Date.now() - entry.timestamp > MAX_CACHE_AGE_MS) {
                localStorage.removeItem(cacheKey);
                return null;
            }

            const hasErrors = entry.data.some(item => item.status === 'error');
            if (hasErrors) {
                console.log(`[Cache] Discarding cached data for "${entry.fileName}" — contains errors, will reprocess.`);
                localStorage.removeItem(cacheKey);
                removeCacheIndexEntry(hash);
                return null;
            }

            return entry.data.map(item => ({
                ...item,
                fromCache: true,
            }));
        }
    } catch (error) {
        console.warn('Failed to read from cache:', error);
    }

    return null;
};

/**
 * Remove a single entry from the cache index (internal helper)
 */
const removeCacheIndexEntry = (hash: string): void => {
    const index = getCacheIndex();
    index.entries = index.entries.filter(e => e.hash !== hash);
    saveCacheIndex(index);
};

/**
 * Remove a cached result by hash
 */
export const removeCachedResult = (hash: string): void => {
    localStorage.removeItem(CACHE_KEY_PREFIX + hash);
    removeCacheIndexEntry(hash);
};

/**
 * Store result in cache. Only caches if ALL entries are successful.
 */
export const setCachedResult = (
    hash: string,
    fileName: string,
    data: InvoiceData[]
): void => {
    const hasErrors = data.some(item => item.status === 'error');
    if (hasErrors) {
        console.log(`[Cache] Skipping cache for "${fileName}" — results contain errors.`);
        return;
    }

    try {
        const cacheKey = CACHE_KEY_PREFIX + hash;
        const entry: CacheEntry = {
            hash,
            fileName,
            data,
            timestamp: Date.now(),
        };

        localStorage.setItem(cacheKey, JSON.stringify(entry));

        // Update index
        const index = getCacheIndex();
        const existingIndex = index.entries.findIndex(e => e.hash === hash);

        if (existingIndex >= 0) {
            index.entries[existingIndex].timestamp = entry.timestamp;
        } else {
            index.entries.push({ hash, timestamp: entry.timestamp });
        }

        saveCacheIndex(index);

        // Trigger cleanup if needed
        if (index.entries.length > MAX_CACHE_ENTRIES * 1.1) {
            cleanupCache();
        }
    } catch (error) {
        // localStorage might be full
        console.warn('Failed to cache result:', error);
        cleanupCache(); // Try to free up space
    }
};

/**
 * Check if a hash exists in cache
 */
export const isInCache = (hash: string): boolean => {
    return getCachedResult(hash) !== null;
};

/**
 * Clear all cached results
 */
export const clearCache = (): void => {
    const index = getCacheIndex();

    index.entries.forEach(entry => {
        localStorage.removeItem(CACHE_KEY_PREFIX + entry.hash);
    });

    localStorage.removeItem(CACHE_INDEX_KEY);
};

/**
 * Get cache statistics
 */
export const getCacheStats = (): {
    totalEntries: number;
    cacheSize: string;
} => {
    const index = getCacheIndex();
    let totalSize = 0;

    index.entries.forEach(entry => {
        const item = localStorage.getItem(CACHE_KEY_PREFIX + entry.hash);
        if (item) {
            totalSize += item.length * 2; // UTF-16 = 2 bytes per char
        }
    });

    // Format size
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
};
