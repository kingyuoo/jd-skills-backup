# 浏览器能力接入（宿主无浏览器工具时读）

安装本 Skill **不会**自动获得浏览器能力。宿主已经能打开网页、读页面、点击时，直接跳过本文件。否则按下面的标准判断缺口并引导用户接入。

## 一、最低能力标准（任何宿主通用）

缺任何一项，本 Skill 都应如实报告「缺少能力」而不是假装申请完成：

| 能力 | 为什么必需 |
|---|---|
| 打开指定 URL 并等待加载 | 进入价保页 |
| 读取 DOM 或页面快照 / 截图 | 读订单列表、金额、价保周期标识 |
| 点击指定控件 | 进入客户服务、点「申请价保」 |
| 保持登录会话 | 价保页全部内容都在登录态之后 |

**不需要**的能力：注入 Cookie、读浏览器密码库、模拟 App、并发多实例。

## 二、宿主矩阵

| 宿主 | 装 Skill | 浏览器能力 | 状态 |
|---|---|---|---|
| WorkBuddy | `~/.workbuddy/skills/`（Windows：`%USERPROFILE%\.workbuddy\skills\`） | 自带 Playwright Chromium，可用专用配置目录 | ⬜ 待实测 |
| Qoder | 按宿主文档 | 需配置浏览器 MCP（如 browser-use） | ⬜ 待实测 |
| Codex CLI | 标准 `SKILL.md` 格式 | 需手动挂 MCP，见 `examples/codex-config.toml` | ⬜ 待实测 |
| Claude Code | `~/.claude/skills/` | 需挂浏览器 MCP | ⬜ 待实测 |
| 其他支持 SKILL.md 的 Agent | 按各自文档 | 需满足上方能力标准 | ⬜ 欢迎测试 |

> 本 Skill 未做任何真机实测，矩阵全部为 ⬜。填 ✅ 需要至少跑通一次「只读勘探」+ 一次真实申请（见 CONTRIBUTING 的验收流程）。

## 三、两种接法

### 方式 A：扩展模式（复用日常浏览器登录，推荐）

用浏览器扩展把 Agent 接到你**已经在用的**浏览器上，京东登录态天然可用，不必重新登录。

```bash
npx -y @playwright/mcp@latest --extension
```

首次运行会提示安装扩展，装完在浏览器里点连接即可。

### 方式 B：专用配置目录（独立保存京东登录）

给 Agent 一个单独的浏览器 profile，只在里面登录京东。隔离性好，但需要单独登录一次。

```bash
# macOS
npx -y @playwright/mcp@latest --browser chromium \
  --user-data-dir "$HOME/.local/share/jd-jiabao/browser-profile"

# Linux
npx -y @playwright/mcp@latest --browser chromium \
  --user-data-dir "$HOME/.local/share/jd-jiabao/browser-profile"

# Windows（PowerShell）
npx -y @playwright/mcp@latest --browser msedge `
  --user-data-dir "$env:LOCALAPPDATA\jd-jiabao\browser-profile"
```

两种方式只选一种，MCP 条目名不要重复。可参考 `examples/` 下的现成配置。

## 四、登录态由谁负责

- 登录、验证码、滑块、实名认证**永远是用户本人**在浏览器里完成。
- Agent 只使用用户已登录会话中**可见**的页面内容，操作等价于用户手动点击。
- 不索取、不保存、不传输密码与 Cookie。会话留在本机浏览器 profile 里。

## 五、自检话术（让用户跑一次）

> 用 jd-jiabao 只检查浏览器连接和价保页能否打开，**不点任何「申请价保」按钮**；如果跳出登录页，把页面留着我自己登。

期望结果：报告当前 URL、登录态判断、可申请订单数量。若报告的是「无法打开页面」「无法读取内容」「无法点击」，说明能力没接好，回到第三节。
