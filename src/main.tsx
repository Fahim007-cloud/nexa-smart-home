import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initPwaInstallCapture } from './pwa/installPrompt';
import { PwaProvider } from './pwa/PwaProvider';
import './index.css';

initPwaInstallCapture();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <PwaProvider>
      <App />
    </PwaProvider>
  </React.StrictMode>
);
