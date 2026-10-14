import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type User } from '../lib/api';

interface AuthValue {
  user: User | null;
  loading: boolean;
  callsConfigured: boolean;
  setUser: (u: User | null) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [callsConfigured, setCallsConfigured] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ user: User | null; callsConfigured: boolean }>('/me');
      setUser(r.user);
      setCallsConfigured(r.callsConfigured);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    setUser(null);
    window.location.hash = '#/';
  }, []);

  return <Ctx.Provider value={{ user, loading, callsConfigured, setUser, refresh, logout }}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}

export const dashboardPath = (u: User) => (u.role === 'service' ? '/service' : '/customer');
