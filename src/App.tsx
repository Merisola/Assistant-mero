import { ActivityPage } from './components/ActivityPage';
import { Particles } from './components/Particles';
import { PersonaPage } from './components/PersonaPage';
import { RightRail } from './components/RightRail';
import { SettingsPage } from './components/SettingsPage';
import { Sidebar } from './components/Sidebar';
import { TalkPage } from './components/TalkPage';
import { TopBar } from './components/TopBar';
import { WebDomainPrompts } from './components/WebDomains';
import { AppProvider, useUltron } from './state/AppContext';

function Shell() {
  const { settings } = useUltron();
  const bgClass = settings.bg === 'particles' && settings.perf !== 'full' ? 'glow' : settings.bg;
  return (
    <>
      <div className={`bg ${bgClass}`} aria-hidden="true">
        <Particles />
      </div>
      <div className="app">
        <WebDomainPrompts />
        <TopBar />
        <div className="body">
          <Sidebar />
          <div className="mid">
            <TalkPage />
            <PersonaPage />
            <ActivityPage />
            <SettingsPage />
          </div>
          <RightRail />
        </div>
      </div>
    </>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
