import { useEffect, useState } from 'react';

export const ROUTES = [
  { path: '/', label: 'Home' },
  { path: '/architecture', label: 'Architecture' },
  { path: '/sensors', label: 'Sensors' },
  { path: '/simulator', label: 'Simulator' },
  { path: '/live', label: 'Live data' },
  { path: '/monitor', label: 'Monitoring' },
  { path: '/database', label: 'Database' },
  { path: '/safety', label: 'Safety' },
  { path: '/agents', label: 'Agents' },
  { path: '/roadmap', label: 'Roadmap' },
] as const;

/** Account pages: routable, but not listed in the public page navigation. */
export const ACCOUNT_ROUTES = ['/login', '/signup', '/customer', '/service'] as const;

export type RoutePath = (typeof ROUTES)[number]['path'] | (typeof ACCOUNT_ROUTES)[number];

const isRoute = (p: string): p is RoutePath => ROUTES.some(r => r.path === p) || (ACCOUNT_ROUTES as readonly string[]).includes(p);

function read(): RoutePath {
  const raw = (window.location.hash.replace(/^#/, '') || '/').split('?')[0];
  return isRoute(raw) ? raw : '/';
}

/** Query string inside the hash, e.g. #/signup?role=service */
export const hashParams = () => new URLSearchParams(window.location.hash.split('?')[1] ?? '');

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
