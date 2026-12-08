import './assets/main.css'
// 宣墨编辑部美学: 松烟墨(暗色) + 素笺纸(浅色) 双主题设计系统，统一替代旧工业风覆盖层。
import './assets/mohe-editorial.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
