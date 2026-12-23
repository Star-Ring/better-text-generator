# 更好的文本生成器（Better Text Generator）

跨端 CodexHost 统一 Host 扩展（`manifestVersion: 2`），同时支持 **Codex Desktop** 与 **CH Web**。

无需启动完整的编程智能体，即可通过配置自定义 API（OpenAI 兼容 / Anthropic / Gemini，含本机服务如 `http://localhost:11434/v1`）或直接复用 **CodexHost 当前模型**，快速完成日常开发中的轻量短文本生成：

- **会话标题与其他生成的文本**：结合自定义「会话标题生成说明」生成标题并一键重命名 CodexHost 会话；内置事件驱动自动标题（首轮/子智能体门禁、改名成功再落盘）与只读来源徽标（紫色 `✦` AI 生成 / 琥珀色 `✎` 人工锁定）。
- **无叠盖双端侧栏交互**：同时支持 Codex Desktop 与 CH Web；顶层缩进行走左侧留白槽，置顶/平铺/子会话行迁至行尾操作区，彻底不遮挡智能体图标。
- **提交信息、Pull Request 与分支名称**：只读检查本机 Git 仓库（`status` / `diff --cached` / `diff` / `log`），按风格一键生成提交信息、结构化 PR 描述与分支命名建议。
- **语音转写文本整理**：去除口头禅、补全标点与技术术语；默认跟随文本生成模型，也可单独指定轻量模型。
- **实时流式响应**：支持「显示已完成的段落（每个段落或代码块完成后立即显示）」「逐字流式显示」与「完成后一次性显示」三种模式。

## 架构概览

| 入口 | 文件 | 作用 |
| --- | --- | --- |
| `page` | `page/index.mjs` + `page/style.css` | 跨端独立管理页（提供方管理、两步配置向导、全局文本生成设置、实时生成工作台） |
| `widget` | `widget/index.mjs` + `widget/style.css` | 跨端主窗口右下角悬浮快捷挂件（仅交互区域开启 `pointer-events: auto`，支持 `Alt+Shift+G` / `⌥⇧G`） |
| `web` | `web/index.mjs` + `web/style.css` | Web 宿主只读会话上下文同步、侧栏无叠盖按键/来源徽标、会话菜单与 Git 提交框注入 |
| `desktop` | `desktop/index.js` + `desktop/style.css` | Codex Desktop 侧栏无叠盖按键/来源徽标与会话菜单注入（零独占槽位冲突） |
| `backend` | `backend/index.mjs` + `backend/auto-title.mjs` | 共享 Host 单实例 Node 后端（`0600` 凭据存储与 Origin 变更解绑、SSE 完整性流式调用、事件驱动自动标题、Git 只读检查、CodexHost 通道桥接） |
| `shared` | `shared/*.mjs` | 跨入口共享纯 ESM 契约、流式分段缓冲器、双语文案与轮询客户端 |

## 安装与启用

### 方式一：通过 GitHub 仓库直接导入并自动拉取更新（推荐）

1. 打开 CodexHost 插件中心：
   - **Codex Desktop**：点击左下角 **「设置 → 插件」** → **「导入插件」** → 选择 **GitHub**。
   - **CH Web**：点击左侧导航 **「插件」** → **「导入插件」** → 选择 **GitHub**。
2. 填入仓库地址：`https://github.com/Star-Ring/better-text-generator`（或 `Star-Ring/better-text-generator`）并导入启用。
3. 后续本仓库发布新版本 GitHub Release 后，在插件中心点击 **「更新」** 即可自动拉取最新 `.zip` 资产。

### 方式二：通过 `.zip` 发行包导入

1. 从 [GitHub Releases](https://github.com/Star-Ring/better-text-generator/releases) 下载 `better-text-generator-1.1.0.zip`（`manifest.json` 位于压缩包根目录）。
2. 在 Desktop「设置 → 插件」或 Web「插件」工作区点击 **「导入插件」**，选择该 `.zip` 文件导入并启用。
3. 打开独立管理页：
   - **Codex Desktop**：在「设置」左侧 **「插件页面」** 分组或插件卡片点击 **「打开页面」**。
   - **CH Web**：在左侧 **「插件」** 工作区顶部的**切页栏**中直接切换到 **「更好的文本生成器」** 独立页面。

### 方式三：通过本机目录导入与一键热更新（开发调试）

```bash
# 构建干净的 ./dist 目录（自动过滤 .git / .DS_Store）并自动热更新到当前运行的 CodexHost
node scripts/install-local.mjs
```

如需在界面中手动导入，可在 Desktop「设置 → 插件」或 Web「插件」工作区点击 **「导入插件 → 本地目录」**，填入本项目构建生成的 `./dist` 目录绝对路径（避免原版 CodexHost 扫描 `.git` 报错）。

## 本地测试与重新打包

```bash
# 运行单元与集成测试（零外部依赖）
node --test tests/extension.test.mjs

# 本地构建 ./dist 并热安装到运行中的 CodexHost
node scripts/install-local.mjs

# 校验资产上限并打包为 ../better-text-generator-<version>.zip
node scripts/package.mjs
```

## 发布 GitHub Release（供社区与市场安装）

1. 更新 `manifest.json` 中的 `version` 并执行 `node scripts/package.mjs` 生成最新 `.zip` 资产。
2. 推送代码并创建对应 Tag：
   ```bash
   git tag -a v1.0 -m "Release v1.0"
   git push origin v1.0
   ```
3. 使用 GitHub CLI 发布附带 `.zip` 资产与更新说明的正式 Release：
   ```bash
   gh release create v1.0 \
     ../better-text-generator-1.0.zip \
     --title "v1.0 - Better Text Generator" \
     --notes "## 更新说明\n- 支持自定义 OpenAI 兼容 / Anthropic API 与 CodexHost 当前模型\n- 提供两步式提供方连接与用途向导\n- 支持会话标题、Commit/PR/分支名、语音转写整理与段落流式响应"
   ```
4. 发布后，用户即可在 CodexHost「插件」中心直接粘贴该 GitHub 仓库链接导入，插件中心会自动拉取最新正式 Release 的 `.zip` 资产。

## 隐私与凭据安全

- 所有自定义 API 密钥仅持久化在 `$CODEXHOST_DATA_DIR/host-extension-data/better-text-generator/provider-credentials.json`（POSIX `0600` 权限），修改已有提供方端点 Origin 时默认自动解绑旧密钥，绝不写入 `settings.json`，也不向前端下发明文密钥。
- Git 仓库检查仅调用只读 `git` 子命令（`rev-parse` / `status` / `diff` / `log`），绝不自动修改或提交代码。
