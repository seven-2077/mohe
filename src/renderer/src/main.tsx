import './assets/main.css'
// 主题层:终末地工业风(五层灰阶 + 唯一黄强调 + 线条层级 + 质感)。必须排在 main.css 之后(同权重后者胜)。
import './assets/mohe-theme.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
