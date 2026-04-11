
import React from 'react';

interface HeaderProps {
  userEmail?: string | null;
  onSignOut?: () => void;
}

export const Header: React.FC<HeaderProps> = ({ userEmail, onSignOut }) => {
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
                  src="/Logo_Sendtinel.png"
                  alt="Sendtinel"
                  className="h-10 w-auto object-contain"
                />
              </div>
            </div>
            <div className="flex flex-col">
              <h1 className="text-xl md:text-2xl font-bold bg-gradient-to-r from-white via-blue-100 to-cyan-200 bg-clip-text text-transparent">
                Numeración Automática
              </h1>
              <p className="text-xs md:text-sm text-slate-400 font-medium tracking-wide">
                Sendtinel
              </p>
            </div>
          </div>

          {/* Right side: tagline + user */}
          <div className="flex items-center gap-3">
            <div className="hidden md:flex items-center gap-1.5 px-3 py-1.5 bg-slate-800/50 rounded-full border border-slate-700/50 text-slate-400">
              <svg className="w-4 h-4 text-cyan-400" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
              </svg>
              <span className="text-sm font-medium">Análisis con IA</span>
            </div>

            {userEmail && onSignOut && (
              <div className="flex items-center gap-2">
                <span className="hidden lg:inline text-xs text-slate-500 truncate max-w-[160px]">{userEmail}</span>
                <button
                  onClick={onSignOut}
                  title="Cerrar sesión"
                  className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700/60 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                  </svg>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
};
