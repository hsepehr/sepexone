import React from 'react';

export function FuturesLoading() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <span className="h-5 w-5 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
    </div>
  );
}
