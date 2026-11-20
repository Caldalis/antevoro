import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './appearance.ts';
import { finishBoot } from './brand.tsx';
import { App } from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);

// 后台迟迟不答话也不能一直停在启动画面：到点就让开，页面上会说明连不上
setTimeout(finishBoot, 4000);
