import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import { AuthGate } from './AuthGate';

import { applyTheme, readTheme } from './lib/theme';

applyTheme(readTheme());
const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 React 挂载点');
createRoot(root).render(<StrictMode><AuthGate/></StrictMode>);
