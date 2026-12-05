import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { holdFirstPaint } from './boot';
import '@fontsource-variable/plus-jakarta-sans';
import './styles/theme.css';
import './styles/global.css';
import './styles/layout.css';
import './styles/components.css';

holdFirstPaint();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
