import { useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import { Navigation } from './components/Navigation';
import { Dashboard } from './pages/Dashboard';
import { Devices } from './pages/Devices';
import { Sensors } from './pages/Sensors';
import { BatteryMonitor } from './pages/BatteryMonitor';
import { Automations } from './pages/Automations';
import { AutomationBuilder } from './pages/AutomationBuilder';
import { ActivityHistory } from './pages/ActivityHistory';
import { Assistant } from './pages/Assistant';
import { Settings } from './pages/Settings';
import { Login } from './pages/Login';
import { useAuth } from './hooks/useAuth';
import { getAuthToken } from './services/authService';
import { haClient } from './services/homeAssistantService';

function App() {
  const { authenticated } = useAuth();

  useEffect(() => {
    if (authenticated) haClient.connectWebSocket();
    else haClient.disconnectWebSocket();
  }, [authenticated]);

  useEffect(() => {
    const handleTokenChanged = () => {
      if (!getAuthToken()) return;
      haClient.disconnectWebSocket();
      haClient.connectWebSocket();
    };
    window.addEventListener('nexa:auth-token-changed', handleTokenChanged);
    return () => window.removeEventListener('nexa:auth-token-changed', handleTokenChanged);
  }, []);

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
      <Navigation>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="overview" element={<Dashboard />} />
          <Route path="devices" element={<Devices />} />
          <Route path="sensors" element={<Sensors />} />
          <Route path="batteries" element={<BatteryMonitor />} />
          <Route path="automations" element={<Automations />} />
          <Route path="automations/new" element={<AutomationBuilder />} />
          <Route path="automations/:id/edit" element={<AutomationBuilder />} />
          <Route path="activity" element={<ActivityHistory />} />
          <Route path="assistant" element={<Assistant />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Dashboard />} />
        </Routes>
      </Navigation>
    </Router>
  );
}

export default App;
