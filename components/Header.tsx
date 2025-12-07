
import React from 'react';

export const Header: React.FC = () => {
  return (
    <header className="bg-gradient-to-r from-slate-900 via-slate-800 to-slate-900 shadow-xl border-b border-slate-700/50">
      <div className="container mx-auto px-4 py-4 md:px-8">
        <div className="flex items-center justify-between">
          {/* Logo and Brand */}
          <div className="flex items-center gap-4">
            <div className="relative group">
              <div className="absolute -inset-1 bg-gradient-to-r from-blue-600 to-cyan-500 rounded-xl blur opacity-25 group-hover:opacity-50 transition-opacity duration-300" />
              <div className="relative bg-white rounded-lg p-1.5 shadow-lg">
                <img
                  src="/Logo_Zoom_Logistics.jpg"
                  alt="Zoom Logistics"
                  className="h-10 w-auto object-contain"
                />
              </div>
            </div>
            <div className="flex flex-col">
              <h1 className="text-xl md:text-2xl font-bold bg-gradient-to-r from-white via-blue-100 to-cyan-200 bg-clip-text text-transparent">
                Numeración Automática
              </h1>
              <p className="text-xs md:text-sm text-slate-400 font-medium tracking-wide">
                Zoom Logistics
              </p>
            </div>
          </div>

          {/* Tagline */}
          <div className="hidden md:flex items-center gap-2 text-slate-400">
            <div className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800/50 rounded-full border border-slate-700/50">
              <svg className="w-4 h-4 text-cyan-400" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
              </svg>
              <span className="text-sm font-medium">Análisis con IA</span>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
};
