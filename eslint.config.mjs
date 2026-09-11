import { defineConfig } from 'eslint/config'
import tseslint from '@electron-toolkit/eslint-config-ts'
import eslintConfigPrettier from '@electron-toolkit/eslint-config-prettier'
import eslintPluginReact from 'eslint-plugin-react'
import eslintPluginReactHooks from 'eslint-plugin-react-hooks'
import eslintPluginReactRefresh from 'eslint-plugin-react-refresh'

export default defineConfig(
  {
    ignores: [
      '**/node_modules',
      '**/dist',
      '**/out',
      // 开发期过程目录(SDD 任务报告 / 一次性探针脚本 / 冒烟原型)已在 .gitignore 里,
      // → 它不该参与门禁。不 ignore 的代价很具体:
      // 那些一次性 `.mjs` 探针不标 TS 返回类型,一口气贡献 242 条
      // `@typescript-eslint/explicit-function-return-type`(外加 prettier 噪声),把 `pnpm lint`
      // 的真实信号淹掉 —— 门禁一旦"永远是红的",就没人再看它了。
      // 入库的等价物是 scripts/(见 package.json 的 smoke:packaged),那才是要守的代码。
      '.superpowers/**',
      // `scripts/smoke-packaged.mjs` 的**运行沙盒**(bare 远端 / EPUB 解包目录 / 日志 / JSON 摘要):
      // 每次跑 `pnpm smoke:packaged` 都重新生成,已在 .gitignore / .prettierignore 里,同样不该进门禁。
      'scripts/.smoke-packaged/**',
      // `scripts/smoke-headless.mjs` 的**默认日志目录**(每次跑 `pnpm smoke` 写入,同上):
      'scripts/.smoke-headless/**'
    ]
  },
  tseslint.configs.recommended,
  {
    // scripts/ 下是**纯 JS**(Node 直接 `node scripts/x.mjs`,不经 tsc/打包),
    // 故 TS 专属的"必须标注返回类型"不适用(该规则在 .mjs 上无法满足:不能写 TS 注解)。
    files: ['scripts/**/*.mjs'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off'
    }
  },
  eslintPluginReact.configs.flat.recommended,
  eslintPluginReact.configs.flat['jsx-runtime'],
  {
    settings: {
      react: {
        version: 'detect'
      }
    }
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': eslintPluginReactHooks,
      'react-refresh': eslintPluginReactRefresh
    },
    rules: {
      ...eslintPluginReactHooks.configs.recommended.rules,
      ...eslintPluginReactRefresh.configs.vite.rules
    }
  },
  eslintConfigPrettier
)
