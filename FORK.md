# 本地修复版说明（DSH 0.2.2）

上游 `dsh-traffic-light@0.1.5` 是按 DSH `0.1.0-rc.5` 的 API 写的。当前 Desktop 运行的是
`0.2.2-rc.5`，插件的 peerDependencies 不满足运行版本，DSH 的兼容性门禁会直接拒绝安装；即便
强制豁免，代码里也已经用到了 0.2 中改名或删除的接口。

本目录是适配 DSH `0.2.2-rc.5` 的本地修复版（版本号 `0.2.0`），行为与原插件一致。

## 修改内容

### 依赖与版本

- `peerDependencies` / `devDependencies` 全部改为 `0.2.2-rc.5`，`@deepseek-ai/cordis` 为 `4.1.0`，
  `@deepseek-ai/schemastery` 为 `^3.19.0`，通过 DSH 的版本兼容检查。

### Host 侧 API

| 原实现（0.1） | 现实现（0.2.2） |
| --- | --- |
| `ctx.sessionPersistence.listSnapshots()` | `ctx.sessionPersistence.list()`（返回 header + revision 快照） |
| `ctx.sessionPersistence.inspect(id)` → `{ meta, events }` | `ctx.sessionPersistence.open(id, 'read')` → `handle.read()` → `handle.close()` |
| `settings.get('locale')` | `settings.describe()` 中按 `ns === 'locale'` 取 `value` |
| `settings/updated` 事件 | `settings/document-updated` 事件 |
| `session.events` | `session.snapshotEvents()`（见 `src/index.ts` 中 `sessionLog()` 的说明） |

持久化适配的类型定义集中在 `src/session-persistence.ts`，只声明插件真正使用的两个方法，
便于后续 DSH 再改名时只有一处需要改。

### Web 侧注入方式

DSH 0.2 的桌面端（`dsh-app://app`）**不会执行 `webServer.tapIndex` 的原始 HTML 变换**：它从 host 的
`webserver/index-inject` 表里取结构化注入行，经 IPC 交给前端在启动时执行。因此插件改用结构化行
（`link` + `script-src`），同一张表同时覆盖浏览器 `dsh web` 与桌面应用。桌面壳转发同源请求时页面
来源是 `dsh-app://app`，同源校验已显式放行该来源。

### Web 侧菜单

`web/public/workspace-switch.js` 不再按「分组标题 + 行下标」猜测 Session：

- 优先读取 DSH 0.2.2 在 Session 行上的 `data-row-key="session:<id>"`，因此置顶、排序、筛选后
  仍然能对上正确的 Session；
- 菜单项沿用官方菜单按钮克隆的方式，但会先清掉克隆来的快捷键、勾选标记和 aria 元数据，
  避免红绿灯项显示成「重命名 ⌘R」；
- 增加渲染签名，避免 MutationObserver 与重绘互相触发形成空转循环；
- 搜索框同时兼容中英文 placeholder。

## 构建

```sh
pnpm install
node scripts/clean.mjs
pnpm exec tsc -p tsconfig.host.json
pnpm exec vite build
pnpm exec tsc -p tsconfig.desktop.json
node scripts/copy-desktop-assets.mjs
```

或者 `pnpm run check`（typecheck + 单测 + 构建；需要先 `pnpm install`）。

## 安装到本机 profile

DSH 的插件安装器对本地目录使用 `file:` 依赖，会把当前目录**复制**进 profile，所以**每次重新
构建后都需要重新安装一次**：

```sh
dsh plugin add file:/absolute/path/to/dsh-traffic-light
```

也可以在 DSH 页面「插件」面板安装该目录，或让 agent 通过 `plugin_manager` 的 `install_bundle`
指定 `file:/absolute/path`。

安装后重启 `dsh web` / Desktop，即可在 Session 右侧三点菜单里看到「开启红绿灯」。

## 已知限制

- 侧边栏菜单仍是通过注入脚本 + DOM 匹配实现的（依赖 `_sessionRow` / `_projectRow` 类名、
  `data-row-key` 和 `role="menu"`）。DSH 若重构侧边栏 DOM，菜单可能失效；官方 0.2 已提供
  `session.menu.item` 插槽，彻底的做法是改成 Client 插件，而不是继续读 DOM。
- 桌面悬浮窗使用独立的 Electron 运行时（约 300MB），首次启用时会下载，之后缓存在
  `node_modules/electron/dist`。
- 只验证了 Host 状态、状态文件、悬浮窗渲染和菜单注入的 DOM 行为；真实浏览器里的菜单项外观
  仍需人工确认。

## 注意

- profile 里的依赖是绝对路径 `file:/Users/pyf/projects/projects/DshPlugins/test/dsh-traffic-light`，
  移动本目录后需要重新安装。
- `pnpm-workspace.yaml` 只用于允许 esbuild 的构建脚本（pnpm 11 默认拦截），已被仓库 `.gitignore`
  忽略，不会进入版本库。
