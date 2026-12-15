import { useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import { Navigation } from './components/Navigation';
import { Dashboard } from './pages/Dashboard';
import { Devices } from './pages/Devices';
import { Sensors } from './pages/Sensors';
import { Automations } from './pages/Automations';
import { AutomationBuilder } from './pages/AutomationBuilder';
import { ActivityHistory } from './pages/ActivityHistory';
import { Assistant } from './pages/Assistant';
import { Settings } from './pages/Settings';
import { Login } from './pages/Login';
import { useAuth } from './hooks/useAuth';
import { haClient } from './services/homeAssistantService';

function App() {
  const { authenticated } = useAuth();

  useEffect(() => {
    if (authenticated) haClient.connectWebSocket();
    else haClient.disconnectWebSocket();
  }, [authenticated]);

  if (!authenticated) {
    return (
      <Router>
        <Routes>
          <Route path="*" element={<Login />} />
        </Routes>
      </Router>
    );
  }

  return (
    <Router>
      <Navigation />

      <div>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="overview" element={<Dashboard />} />
          <Route path="devices" element={<Devices />} />
          <Route path="sensors" element={<Sensors />} />
          <Route path="automations" element={<Automations />} />
          <Route path="automations/new" element={<AutomationBuilder />} />
          <Route path="automations/:id/edit" element={<AutomationBuilder />} />
          <Route path="activity" element={<ActivityHistory />} />
          <Route path="assistant" element={<Assistant />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Dashboard />} />
        </Routes>
      </div>
    </Router>
  );
}

export default App;
