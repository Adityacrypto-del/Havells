import type { ReactNode } from 'react';
import MixerReveal from './components/hero/MixerReveal';
import Navbar from './components/Navbar';
import Overview from './components/Overview';
import NextPage from './components/NextPage';
import Simulator from './components/Simulator';
import Footer from './components/Footer';
import OpsPage from './components/ops/OpsPage';
import OrchestrationPage from './components/ops/OrchestrationPage';
import AuthPage from './components/AuthPage';
import LivePage from './components/LivePage';
import MonitorPage from './components/MonitorPage';
import DatabasePage from './components/DatabasePage';
import CustomerDashboard from './components/CustomerDashboard';
import ServiceDashboard from './components/ServiceDashboard';
import { ROUTES, useRoute, type RoutePath } from './hooks/useRoute';

const PAGES: Record<RoutePath, () => ReactNode> = {
  '/': () => (
    <>
      <MixerReveal />
      <Overview />
    </>
  ),
  '/ops': () => <OpsPage />,
  '/agents': () => <OrchestrationPage />,
  '/simulator': () => <Simulator />,
  '/live': () => <LivePage />,
  '/monitor': () => <MonitorPage />,
  '/database': () => <DatabasePage />,
  '/login': () => <AuthPage mode="login" />,
  '/signup': () => <AuthPage mode="signup" />,
  '/customer': () => <CustomerDashboard />,
  '/service': () => <ServiceDashboard />,
};

const isPublicPage = (r: RoutePath) => ROUTES.some(p => p.path === r);

export default function App() {
  const route = useRoute();
  return (
    <>
      <a
        href="#main"
        onClick={e => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded focus:bg-white focus:px-3 focus:py-2 focus:text-black"
      >
        Skip to content
      </a>
      <Navbar route={route} />
      <main id="main" tabIndex={-1} key={route} className="outline-none">
        {PAGES[route]()}
      </main>
      {route !== '/' && route !== '/ops' && route !== '/agents' && isPublicPage(route) && <NextPage route={route} />}
      <Footer showHeadline={route === '/'} />
    </>
  );
}
