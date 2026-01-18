
import SparkMD5 from 'spark-md5';

// Constants for file validation
const MAX_FILE_SIZE_MB = 30;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1500;
const MIN_IMAGE_SIZE_BYTES = 10 * 1024; // 10KB - ignore tiny images (icons)

const ALLOWED_MIME_TYPES = [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // docx
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // xlsx
    'application/msword', // doc
    'application/vnd.ms-excel', // xls
];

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
    const isAllowedType = ALLOWED_MIME_TYPES.includes(file.type) ||
        file.name.toLowerCase().endsWith('.pdf') ||
        file.name.toLowerCase().endsWith('.docx') ||
        file.name.toLowerCase().endsWith('.xlsx') ||
        file.name.toLowerCase().endsWith('.doc') ||
        file.name.toLowerCase().endsWith('.xls') ||
        file.name.toLowerCase().endsWith('.jpg') ||
        file.name.toLowerCase().endsWith('.jpeg') ||
        file.name.toLowerCase().endsWith('.png');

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

        img.onload = () => {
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

        img.onerror = () => reject(new Error('Failed to load image for compression'));

        // Create object URL for the image
        img.src = URL.createObjectURL(file);
    });
};

/**
 * Process a file: validate and compress if needed
 */
export const processFile = async (file: File): Promise<ProcessedFile | ValidationResult> => {
    // First validate
    const validation = await validateFile(file);
    if (!validation.valid) {
        return validation;
    }

    const originalSize = file.size;
    let processedFile = file;
    let wasCompressed = false;

    // Compress images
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

    return { processed, invalid, totalOriginalSize, totalProcessedSize };
};
