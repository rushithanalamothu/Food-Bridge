import { useCallback, useEffect, useRef, useState } from 'react';
import type { Role, EventEnvelope } from '../api/generated/workflow';
import { getOrganization } from '../api/session';
import { connectStream, type Connection } from '../api/stream';

const CONNECTING_GRACE_MS = 1000;
const workspaceCache = new Map<string, unknown>();
const panelCache = new Map<string, unknown>();

export function getCachedPanel<T>(key: string): T | undefined {
  return panelCache.get(key) as T | undefined;
}

export function setCachedPanel<T>(key: string, value: T): void {
  panelCache.set(key, value);
}

export function clearWorkspaceCache(): void {
  workspaceCache.clear();
  panelCache.clear();
}

export function useWorkspace<T>(role: Role, load: () => Promise<T>) {
  const cacheKey = `${role}:${getOrganization() ?? ''}`;
  const initial = workspaceCache.get(cacheKey) as T | undefined;
  const [data, setData] = useState<T | undefined>(initial);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(initial === undefined);
  const [connection, setConnection] = useState<Connection>(initial ? 'live' : 'connecting');
  const [events, setEvents] = useState<EventEnvelope[]>([]);
  const [updated, setUpdated] = useState<Date | undefined>(initial ? new Date() : undefined);
  const [snapshotVersion, setSnapshotVersion] = useState(0);
  const generation = useRef(0);
  const mounted = useRef(false);
  const connectingTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Every workspace switch reopens the event stream, which normally becomes live within a few
  // frames. Delay only that initial "connecting" state so it does not flash on each switch;
  // reconnecting, offline and signed-out states are shown immediately.
  const applyConnection = useCallback((next: Connection) => {
    clearTimeout(connectingTimer.current);
    connectingTimer.current = undefined;
    if (next === 'connecting') {
      connectingTimer.current = setTimeout(() => {
        connectingTimer.current = undefined;
        if (mounted.current) setConnection('connecting');
      }, CONNECTING_GRACE_MS);
      return;
    }
    setConnection(next);
  }, []);
  const refresh = useCallback(async () => {
    const run = ++generation.current;
    try {
      const next = await load();
      if (mounted.current && run === generation.current) {
        workspaceCache.set(`${role}:${getOrganization() ?? ''}`, next);
        setData(next);
        setSnapshotVersion((version) => version + 1);
        setUpdated(new Date());
        setLoadError('');
      }
    } catch (e) {
      if (mounted.current && run === generation.current)
        setLoadError(e instanceof Error ? e.message : 'Could not load this workspace.');
    } finally {
      if (mounted.current && run === generation.current) setLoading(false);
    }
  }, [load, role]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = connectStream(
      role,
      (event) => {
        if (event)
          setEvents((old) =>
            [event, ...old.filter((item) => item.event_id !== event.event_id)].slice(0, 30),
          );
        if (!timer)
          timer = setTimeout(() => {
            timer = undefined;
            void refresh();
          }, 150);
      },
      applyConnection,
    );
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      mounted.current = false;
      generation.current++;
      clearTimeout(timer);
      clearTimeout(connectingTimer.current);
      stop();
      window.removeEventListener('focus', onFocus);
    };
  }, [role, refresh, applyConnection]);
  return {
    events,
    data,
    error,
    loadError,
    setError,
    loading,
    connection,
    updated,
    snapshotVersion,
    refresh,
  };
}
export function useCommand() {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const run = async <T>(identity: string, execute: (key: string) => Promise<T>): Promise<T> => {
    if (pending.current) throw new Error('Wait for the current action to finish.');
    pending.current = true;
    setBusy(true);
    const key = keys.current.get(identity) ?? crypto.randomUUID();
    keys.current.set(identity, key);
    try {
      const result = await execute(key);
      keys.current.delete(identity);
      return result;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}
