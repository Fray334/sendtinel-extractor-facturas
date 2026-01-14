
import React from 'react';

interface ProgressBarProps {
    current: number;
    total: number;
    currentFileName?: string;
    status?: 'processing' | 'validating' | 'compressing' | 'cached' | 'error' | 'complete';
    elapsedTime?: number;
}

const statusLabels: Record<string, string> = {
    processing: 'Procesando',
    validating: 'Validando archivos',
    compressing: 'Comprimiendo imágenes',
    cached: 'Recuperado de caché',
    error: 'Error',
    complete: 'Completado',
};

const statusColors: Record<string, string> = {
    processing: 'from-blue-500 to-indigo-600',
    validating: 'from-amber-400 to-orange-500',
    compressing: 'from-purple-500 to-pink-500',
    cached: 'from-emerald-400 to-teal-500',
    error: 'from-red-500 to-rose-600',
    complete: 'from-green-500 to-emerald-600',
};

// Format elapsed time in MM:SS format
const formatTime = (ms: number): string => {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
};

export const ProgressBar: React.FC<ProgressBarProps> = ({
    current,
    total,
    currentFileName,
    status = 'processing',
    elapsedTime = 0,
}) => {
    // Cap percentage at 100% to prevent overflow
    const rawPercentage = total > 0 ? Math.round((current / total) * 100) : 0;
    const percentage = Math.min(rawPercentage, 100);
    const gradientClass = statusColors[status] || statusColors.processing;

    return (
        <div className="w-full space-y-3">
            {/* Status Header */}
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                    {status === 'processing' && (
                        <div className="relative">
                            <div className="w-3 h-3 bg-blue-500 rounded-full animate-ping absolute" />
                            <div className="w-3 h-3 bg-blue-500 rounded-full relative" />
                        </div>
                    )}
                    {status === 'complete' && (
                        <svg className="w-5 h-5 text-green-500" fill="currentColor" viewBox="0 0 20 20">
                            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                        </svg>
                    )}
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                        {statusLabels[status]}
                    </span>
                </div>
                <div className="flex items-center gap-4">
                    {/* Timer Display */}
                    {elapsedTime > 0 && (
                        <div className="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-300">
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                            </svg>
                            <span className="font-mono font-semibold">{formatTime(elapsedTime)}</span>
                        </div>
                    )}
                    <span className="text-sm font-semibold text-gray-900 dark:text-white">
                        {current} / {total} archivos
                    </span>
                </div>
            </div>

            {/* Progress Bar */}
            <div className="relative">
                <div className="h-3 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden shadow-inner">
                    <div
                        className={`h-full bg-gradient-to-r ${gradientClass} rounded-full transition-all duration-500 ease-out relative`}
                        style={{ width: `${percentage}%` }}
                    >
                        {/* Shimmer effect */}
                        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/20 to-transparent animate-shimmer" />
                    </div>
                </div>

                {/* Percentage badge */}
                <div
                    className="absolute -top-1 transform -translate-x-1/2 transition-all duration-500"
                    style={{ left: `${Math.max(percentage, 5)}%` }}
                >
                    <div className={`px-2 py-0.5 bg-gradient-to-r ${gradientClass} rounded-full text-xs font-bold text-white shadow-lg`}>
                        {percentage}%
                    </div>
                </div>
            </div>

            {/* Current File */}
            {currentFileName && status === 'processing' && (
                <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                    <svg className="w-4 h-4 animate-pulse" fill="currentColor" viewBox="0 0 20 20">
                        <path fillRule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z" clipRule="evenodd" />
                    </svg>
                    <span className="truncate max-w-md">{currentFileName}</span>
                </div>
            )}

            {/* Custom CSS for shimmer animation */}
            <style>{`
        @keyframes shimmer {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(100%); }
        }
        .animate-shimmer {
          animation: shimmer 2s infinite;
        }
      `}</style>
        </div>
    );
};
