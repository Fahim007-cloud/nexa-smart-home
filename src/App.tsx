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

function App() {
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
        </Routes>
      </div>
    </Router>
  );
}

export default App;