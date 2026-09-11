import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // src/**:主进程与渲染层的 TS 单测;scripts/**:发布脚本等 .mjs 的纯函数单测
    //(M4 Task 4 的 release.mjs 是纯 JS(不经 tsc),但其中的产物收集/校验/命令计划必须可测)
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs']
  }
})
