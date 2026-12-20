import { createContext, useContext } from 'react';

export interface PwaContextValue {
  online: boolean;
  updateReady: boolean;
  applyUpdate: () => void;
}

export const PwaContext = createContext<PwaContextValue | null>(null);

export function usePwa(): PwaContextValue {
  const context = useContext(PwaContext);
  if (!context) throw new Error('usePwa must be used within PwaProvider');
  return context;
}
