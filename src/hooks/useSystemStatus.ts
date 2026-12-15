import { useCallback, useEffect, useState } from 'react';
import { haClient, type SystemStatus } from '../services/homeAssistantService';

export function useSystemStatus(intervalMs = 5000) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);

  const load = useCallback(async () => {
    const next = await haClient.getSystemStatus();
    setStatus(next);
    setLoading(false);
  }, []);

  useEffect(() => {
    let active = true;

    const tick = async () => {
      const next = await haClient.getSystemStatus();
      if (!active) return;
      setStatus(next);
      setLoading(false);
    };

    void tick();
    const id = setInterval(() => {
      void tick();
    }, intervalMs);

    return () => {
      active = false;
      clearInterval(id);
    };
  }, [intervalMs]);

  const retry = useCallback(async () => {
    setRetrying(true);
    await haClient.reconnectHa();
    const next = await haClient.getSystemStatus();
    setStatus(next);
    setRetrying(false);
  }, []);

  return { status, loading, retrying, refresh: load, retry };
}
