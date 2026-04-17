
import SparkMD5 from 'spark-md5';
import JSZip from 'jszip';
import { Archive } from 'libarchive.js';

Archive.init({ workerUrl: '/libarchive-worker.js' });

// Constants for file validation
const MAX_FILE_SIZE_MB = 30;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1500;
const MIN_IMAGE_SIZE_BYTES = 10 * 1024;

const ALLOWED_MIME_TYPES = [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/msword',
    'application/vnd.ms-excel',
];

const SUPPORTED_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'docx', 'xlsx', 'doc', 'xls'];

const ARCHIVE_EXTENSIONS = ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2'];
const ARCHIVE_MIME_TYPES = [
    'application/zip', 'application/x-zip-compressed',
    'application/x-rar-compressed', 'application/vnd.rar',
    'application/x-7z-compressed',
    'application/x-compressed', 'application/x-compress',
    'application/gzip', 'application/x-gzip',
    'application/x-tar',
    'application/x-bzip2',
];

const EXT_TO_MIME: Record<string, string> = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    doc: 'application/msword',
    xls: 'application/vnd.ms-excel',
};

export interface ValidationResult {
    valid: boolean;
    error?: string;
    file: File;
    hash?: string;
}

export interface ProcessedFile {
    originalFile: File;
    processedFile: File;
    hash: string;
    wasCompressed: boolean;
    originalSize: number;
    processedSize: number;
}

export type ProcessFileResult =
    | { ok: true; file: ProcessedFile }
    | { ok: false; validation: ValidationResult };

/**
 * Calculate MD5 hash of a file for duplicate detection
 */
export const calculateFileHash = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            const spark = new SparkMD5.ArrayBuffer();
            spark.append(e.target?.result as ArrayBuffer);
            resolve(spark.end());
        };
        reader.onerror = () => reject(new Error('Failed to read file for hashing'));
        reader.readAsArrayBuffer(file);
    });
};

/**
 * Validate a single file before processing
 */
export const validateFile = async (file: File): Promise<ValidationResult> => {
    // Check file size
    if (file.size > MAX_FILE_SIZE_BYTES) {
        return {
            valid: false,
            error: `File exceeds maximum size of ${MAX_FILE_SIZE_MB}MB`,
            file,
        };
    }

    // Check file size minimum (empty files)
    if (file.size === 0) {
        return {
            valid: false,
            error: 'File is empty',
            file,
        };
    }

    // Check MIME type
    const fileExt = file.name.toLowerCase().split('.').pop() ?? '';
    const isAllowedType =
        ALLOWED_MIME_TYPES.includes(file.type) ||
        SUPPORTED_EXTENSIONS.includes(fileExt);

    if (!isAllowedType) {
        return {
            valid: false,
            error: `Unsupported file type: ${file.type || 'unknown'}`,
            file,
        };
    }

    // Calculate hash for duplicate detection
    try {
        const hash = await calculateFileHash(file);
        return { valid: true, file, hash };
    } catch (error) {
        return {
            valid: false,
            error: 'Failed to process file',
            file,
        };
    }
};

/**
 * Compress an image file by resizing if dimensions exceed MAX_IMAGE_DIMENSION
 */
export const compressImage = (file: File): Promise<File> => {
    return new Promise((resolve, reject) => {
        // Only process image files
        if (!file.type.startsWith('image/')) {
            resolve(file);
            return;
        }

        const img = new Image();
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');

        // Create object URL — must be revoked in every exit path to avoid leaks
        const objectUrl = URL.createObjectURL(file);

        img.onload = () => {
            URL.revokeObjectURL(objectUrl);

            let { width, height } = img;

            // Check if resizing is needed
            if (width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION) {
                resolve(file); // No compression needed
                return;
            }

            // Calculate new dimensions maintaining aspect ratio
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

            canvas.width = width;
            canvas.height = height;

            if (!ctx) {
                reject(new Error('Failed to get canvas context'));
                return;
            }

            ctx.drawImage(img, 0, 0, width, height);

            canvas.toBlob(
                (blob) => {
                    // Release canvas backing store
                    canvas.width = 0;
                    canvas.height = 0;

                    if (blob) {
                        const compressedFile = new File([blob], file.name, {
                            type: file.type,
                            lastModified: file.lastModified,
                        });
                        resolve(compressedFile);
                    } else {
                        reject(new Error('Failed to compress image'));
                    }
                },
                file.type,
                0.85 // Quality for JPEG
            );
        };

        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('Failed to load image for compression'));
        };

        img.src = objectUrl;
    });
};

/**
 * Process a file: validate and compress if needed
 */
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

/**
 * Filter out duplicate files based on hash
 */
export const filterDuplicates = (
    files: ProcessedFile[],
    existingHashes: Set<string>
): { unique: ProcessedFile[]; duplicates: ProcessedFile[] } => {
    const unique: ProcessedFile[] = [];
    const duplicates: ProcessedFile[] = [];
    const seenHashes = new Set<string>(existingHashes);

    for (const file of files) {
        if (seenHashes.has(file.hash)) {
            duplicates.push(file);
        } else {
            seenHashes.add(file.hash);
            unique.push(file);
        }
    }

    return { unique, duplicates };
};

/**
 * Check if an extracted DOCX image is relevant (not a tiny icon)
 */
export const isRelevantImage = (size: number): boolean => {
    return size >= MIN_IMAGE_SIZE_BYTES;
};

const isArchiveFile = (file: File): boolean => {
    const ext = file.name.toLowerCase().split('.').pop() || '';
    return ARCHIVE_EXTENSIONS.includes(ext) || ARCHIVE_MIME_TYPES.includes(file.type);
};

const isZipFile = (file: File): boolean => {
    const ext = file.name.toLowerCase().split('.').pop();
    return ext === 'zip' || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
};

/**
 * Flatten nested objects from libarchive.js into a list of { path, file } entries.
 */
const flattenArchiveOutput = (obj: any, prefix = ''): { path: string; file: File }[] => {
    const entries: { path: string; file: File }[] = [];
    for (const key of Object.keys(obj)) {
        const value = obj[key];
        const fullPath = prefix ? `${prefix}/${key}` : key;
        if (value instanceof File) {
            entries.push({ path: fullPath, file: value });
        } else if (value && typeof value === 'object') {
            entries.push(...flattenArchiveOutput(value, fullPath));
        }
    }
    return entries;
};

/**
 * Extract files from a ZIP archive using JSZip (fast, reliable for ZIP).
 */
const extractZipContents = async (zipFile: File): Promise<File[]> => {
    const zip = await JSZip.loadAsync(await zipFile.arrayBuffer());
    const files: File[] = [];

    for (const [path, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        if (path.startsWith('__MACOSX') || path.split('/').some(p => p.startsWith('.'))) continue;

        const ext = path.toLowerCase().split('.').pop();
        if (!ext || !SUPPORTED_EXTENSIONS.includes(ext)) continue;

        // Process one entry at a time so the blob is eligible for GC before
        // the next iteration — avoids holding the entire ZIP contents in memory.
        const blob = await entry.async('blob');
        const fileName = path.split('/').pop() || path;
        files.push(new File([blob], fileName, {
            type: EXT_TO_MIME[ext] || 'application/octet-stream',
        }));
        // Let the blob be collected before moving to the next entry
        // (no explicit ref to drop; the local `blob` goes out of scope here)
    }

    return files;
};

/**
 * Extract files from a RAR/7z/other archive using libarchive.js (WASM-based).
 */
const extractWithLibarchive = async (archiveFile: File): Promise<File[]> => {
    const archive = await Archive.open(archiveFile);
    const extracted = await archive.extractFiles();
    const flatEntries = flattenArchiveOutput(extracted);
    const files: File[] = [];

    for (const { path, file } of flatEntries) {
        if (path.startsWith('__MACOSX') || path.split('/').some(p => p.startsWith('.'))) continue;

        const ext = file.name.toLowerCase().split('.').pop();
        if (!ext || !SUPPORTED_EXTENSIONS.includes(ext)) continue;

        // libarchive.js returns Files with type 'application/octet-stream'; fix the MIME
        const correctedFile = new File([file], file.name, {
            type: EXT_TO_MIME[ext] || file.type,
            lastModified: file.lastModified,
        });
        files.push(correctedFile);
    }

    return files;
};

/**
 * Extract supported files from archives (ZIP, RAR, 7z, etc.).
 * Non-archive files pass through unchanged.
 */
export const extractFromArchives = async (
    files: File[],
    onProgress?: (message: string) => void,
): Promise<{ files: File[]; extractedCount: number; archiveNames: string[] }> => {
    const result: File[] = [];
    let extractedCount = 0;
    const archiveNames: string[] = [];

    for (const file of files) {
        if (!isArchiveFile(file)) {
            result.push(file);
            continue;
        }

        archiveNames.push(file.name);
        onProgress?.(`Descomprimiendo ${file.name}...`);

        try {
            const extracted = isZipFile(file)
                ? await extractZipContents(file)
                : await extractWithLibarchive(file);

            if (extracted.length === 0) {
                console.warn(`[FileProcessor] Archive ${file.name} contained no supported files`);
            }

            result.push(...extracted);
            extractedCount += extracted.length;
            console.log(`[FileProcessor] Extracted ${extracted.length} files from ${file.name}`);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[FileProcessor] Failed to extract ${file.name}:`, err);
            onProgress?.(`Error al descomprimir ${file.name}: ${msg}`);
        }
    }

    return { files: result, extractedCount, archiveNames };
};

/**
 * Batch process multiple files with validation and compression
 */
export const processFiles = async (
    files: File[],
    onProgress?: (processed: number, total: number) => void
): Promise<{
    processed: ProcessedFile[];
    invalid: ValidationResult[];
    totalOriginalSize: number;
    totalProcessedSize: number;
}> => {
    const processed: ProcessedFile[] = [];
    const invalid: ValidationResult[] = [];
    let totalOriginalSize = 0;
    let totalProcessedSize = 0;

    for (let i = 0; i < files.length; i++) {
        const result = await processFile(files[i]);

        if (result.ok === false) {
            invalid.push(result.validation);
        } else {
            processed.push(result.file);
            totalOriginalSize += result.file.originalSize;
            totalProcessedSize += result.file.processedSize;
        }

        onProgress?.(i + 1, files.length);
    }

    return { processed, invalid, totalOriginalSize, totalProcessedSize };
};
