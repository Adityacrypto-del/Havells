import type { ReactNode } from 'react';
import Hero from './components/Hero';
import Navbar from './components/Navbar';
import Overview from './components/Overview';
import NextPage from './components/NextPage';
import ArchitectureFlow from './components/ArchitectureFlow';
import ReferenceModels from './components/ReferenceModels';
import SensorGrid from './components/SensorGrid';
import Simulator from './components/Simulator';
import ReflexTable from './components/ReflexTable';
import FaultGrid from './components/FaultGrid';
import ModelStack from './components/ModelStack';
import AgentGrid from './components/AgentGrid';
import SeverityStairs from './components/SeverityStairs';
import LatencyBars from './components/LatencyBars';
import Pipeline from './components/Pipeline';
import Roadmap from './components/Roadmap';
import Footer from './components/Footer';
import { Section, SectionHeader } from './components/ui';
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
      <Hero />
      <Overview />
    </>
  ),
  '/architecture': () => (
    <>
      <ArchitectureFlow />
      <ReferenceModels />
    </>
  ),
  '/sensors': () => <SensorGrid />,
  '/simulator': () => <Simulator />,
  '/live': () => <LivePage />,
  '/monitor': () => <MonitorPage />,
  '/database': () => <DatabasePage />,
  '/safety': () => (
    <>
      <ReflexTable />
      <FaultGrid />
      <SeverityStairs />
      <LatencyBars />
    </>
  ),
  '/agents': () => (
    <Section id="agents" tone="dark" labelledBy="models-title">
      <SectionHeader
        id="models-title"
        eyebrow="Models & agents"
        title={<>The right tool<br />at each stage</>}
        intro="Rules where it must be certain, small models at the edge, larger models in the cloud, and an LLM only for wording."
      />
      <ModelStack />
      <AgentGrid />
    </Section>
  ),
  '/roadmap': () => (
    <>
      <Pipeline />
      <Roadmap />
    </>
  ),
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
      {route !== '/' && isPublicPage(route) && <NextPage route={route} />}
      <Footer showHeadline={route === '/'} />
    </>
  );
}
