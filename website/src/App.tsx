import { useRef } from 'react';
import Hero from './components/Hero';
import Navbar from './components/Navbar';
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
import { useScrollProgress } from './hooks/useScrollProgress';

export default function App() {
  const heroRef = useRef<HTMLDivElement>(null);
  const scroll = useScrollProgress(heroRef);

  return (
    <div id="top">
      <a href="#architecture" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded focus:bg-white focus:px-3 focus:py-2 focus:text-black">
        Skip to content
      </a>
      <Navbar visible={scroll.progress >= 0.999} />
      <Hero wrapperRef={heroRef} scroll={scroll} />
      <main>
        <ArchitectureFlow />
        <ReferenceModels />
        <SensorGrid />
        <Simulator />
        <ReflexTable />
        <FaultGrid />
        <Section id="agents" tone="dark" labelledBy="models-title">
          <SectionHeader
            id="models-title"
            eyebrow="07 · Models & agents"
            title={<>The right tool<br />at each stage</>}
            intro="Rules where it must be certain, small models at the edge, larger models in the cloud, and an LLM only for wording."
          />
          <ModelStack />
          <AgentGrid />
        </Section>
        <SeverityStairs />
        <LatencyBars />
        <Pipeline />
        <Roadmap />
      </main>
      <Footer />
    </div>
  );
}
