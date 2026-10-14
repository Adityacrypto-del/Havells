import { useEffect, useState } from 'react';

export const ROUTES = [
  { path: '/', label: 'Home' },
  { path: '/architecture', label: 'Architecture' },
  { path: '/sensors', label: 'Sensors' },
  { path: '/simulator', label: 'Simulator' },
  { path: '/safety', label: 'Safety' },
  { path: '/agents', label: 'Agents' },
  { path: '/roadmap', label: 'Roadmap' },
] as const;

export type RoutePath = (typeof ROUTES)[number]['path'];

const isRoute = (p: string): p is RoutePath => ROUTES.some(r => r.path === p);

function read(): RoutePath {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  return isRoute(raw) ? raw : '/';
}

/** Minimal hash router: #/sensors → '/sensors'. Unknown hashes fall back to home. */
export function useRoute(): RoutePath {
  const [route, setRoute] = useState<RoutePath>(read);
  useEffect(() => {
    const onChange = () => {
      setRoute(read());
      window.scrollTo({ top: 0, behavior: 'auto' });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export const href = (path: RoutePath) => `#${path}`;
