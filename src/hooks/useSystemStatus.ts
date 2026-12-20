import { useCallback, useEffect, useState } from 'react';
import { haClient, type SystemStatus } from '../services/homeAssistantService';

export function useSystemStatus(intervalMs = 5000) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);

  const load = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setStatus(null);
      setLoading(false);
      return;
    }
    const next = await haClient.getSystemStatus();
    setStatus(next);
    setLoading(false);
  }, []);

  useEffect(() => {
    let active = true;

    const tick = async () => {
      if (!active) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setStatus(null);
        setLoading(false);
        return;
      }
      const next = await haClient.getSystemStatus();
      if (!active) return;
      setStatus(next);
      setLoading(false);
    };

    const handleOnline = () => {
      void tick();
    };
    const handleOffline = () => {
      if (!active) return;
      setStatus(null);
      setLoading(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    void tick();
    const id = setInterval(() => {
      void tick();
    }, intervalMs);

    return () => {
      active = false;
      clearInterval(id);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [intervalMs]);

  const retry = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setStatus(null);
      return;
    }
    setRetrying(true);
    await haClient.reconnectHa();
    const next = await haClient.getSystemStatus();
    setStatus(next);
    setRetrying(false);
  }, []);

  return { status, loading, retrying, refresh: load, retry };
}
