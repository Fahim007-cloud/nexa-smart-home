import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { logout } from '../services/authService';
import { haClient } from '../services/homeAssistantService';
import { useAuth } from '../hooks/useAuth';

interface NavigationItem {
  key: string;
  path: string;
  label: string;
}

const navItems: NavigationItem[] = [
  { key: 'overview', path: '/overview', label: 'Overview' },
  { key: 'devices', path: '/devices', label: 'Devices' },
  { key: 'sensors', path: '/sensors', label: 'Sensors' },
  { key: 'automations', path: '/automations', label: 'Automations' },
  { key: 'assistant', path: '/assistant', label: 'AI Assistant' },
  { key: 'activity', path: '/activity', label: 'Activity History' },
  { key: 'settings', path: '/settings', label: 'Settings' },
];

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `transition-colors font-medium whitespace-nowrap ${
    isActive ? 'text-indigo-600' : 'text-gray-600 hover:text-indigo-600'
  }`;

export const Navigation: React.FC = () => {
  const { email } = useAuth();
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
      haClient.disconnectWebSocket();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <nav className="fixed top-0 left-0 right-0 z-50 bg-white/80 backdrop-blur-lg border-b border-gray-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-2">
        <div className="flex items-center justify-between h-11 gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-600 to-purple-600 flex items-center justify-center">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
              </svg>
            </div>
            <h1 className="text-lg font-bold text-gray-900 whitespace-nowrap">NEXA Smart Home</h1>
          </div>
          <div className="hidden md:flex items-center gap-4 lg:gap-6 text-sm lg:text-base">
            {navItems.map((item) => (
              <NavLink key={item.key} to={item.path} className={linkClass}>
                {item.label}
              </NavLink>
            ))}
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
            {email && (
              <span className="hidden lg:inline text-xs text-gray-500 whitespace-nowrap">{email}</span>
            )}
            <button
              type="button"
              onClick={handleLogout}
              disabled={loggingOut}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white/80 px-2.5 py-1.5 text-xs sm:text-sm font-medium text-gray-600 hover:text-indigo-600 hover:border-indigo-200 disabled:opacity-60 transition-colors"
            >
              <LogOut className="w-4 h-4" />
              <span>{loggingOut ? 'Signing out...' : 'Logout'}</span>
            </button>
          </div>
        </div>
        <div className="flex md:hidden items-center gap-5 overflow-x-auto text-sm h-8">
          {navItems.map((item) => (
            <NavLink key={item.key} to={item.path} className={linkClass}>
              {item.label}
            </NavLink>
          ))}
        </div>
      </div>
    </nav>
  );
};
