# 浏览器能力接入（宿主无浏览器工具时读）

安装本 Skill **不会**自动获得浏览器能力。宿主已经能打开网页、读页面、点击、输入、上传文件时，直接跳过本文件。

## 一、最低能力标准

缺任何一项，本 Skill 都应如实报告「缺少能力」而不是假装提交完成：

| 能力 | 为什么必需 | 缺了会怎样 |
|---|---|---|
| 打开 URL 并等待加载 | 进评价中心 | 什么都做不了 |
| 读取 DOM / 快照 / 截图 | 读订单字段、单件实付 | 算不准豆 |
| 点击控件 | 进编辑页、提交 | 做不了 |
| **输入文本** | 填评价文案 | 做不了 |
| **上传本地文件** | 传实拍图 | **晒图豆 + 双倍资格全部拿不到** |
| 保持登录会话 | 评价中心全在登录态后 | 撞风控 |

> 「上传文件」是评价场景特有的硬要求。没有它，文字豆照拿，但晒图豆（10/20）和评价官双倍（×2）都归零——一半以上的收益没了。必须提前告知用户，不能让用户以为都做完了。

**不需要**：注入 Cookie、读浏览器密码库、模拟 App、并发多实例。

## 二、宿主矩阵

| 宿主 / 方式 | 装 Skill | 浏览器能力 | 读页面正文 | 上传文件 | 状态 |
|---|---|---|---|---|---|
| WorkBuddy（开启「浏览器控制」） | `~/.workbuddy/skills/` | 内置 | ✅ | 支持 | ⬜ 待实测 |
| WorkBuddy（仅用 computer-use） | 同上 | **不合格** | ❌ 只有浏览器外壳 | ❌ | ❌ 已实测不合格 |
| 第三方 Playwright 系 skill | skill 市场安装 | ✅ | ✅ | ✅ | ⬜ 待实测 |
| Qoder | 按宿主文档 | 需配置浏览器 MCP | 取决于 MCP | 取决于 MCP | ⬜ 待实测 |
| Codex CLI | 标准 `SKILL.md` | 需手动挂 MCP | 取决于 MCP | 取决于 MCP | ⬜ 待实测 |
| Claude Code | `~/.claude/skills/` | 需挂浏览器 MCP | 取决于 MCP | 取决于 MCP | ⬜ 待实测 |
| 其他 | 按各自文档 | 需满足第一节标准 | 同上 | 同上 | ⬜ 欢迎测试 |

填 ✅ 需要跑通一次只读勘探 + 一次带图提交。**只有 computer-use 一行是已实测的负面结论**，见第六节。

### 接入路径优先级

1. **首选**：开启宿主的浏览器控制功能（WorkBuddy：设置 → Agent → 浏览器控制）。这是原生能力，登录态、上传文件都最顺。
2. **次选**：装 Playwright 系的浏览器自动化 skill（市场里有 `playwright-browser-use`、`browser-agent` 等）。注意甄别：部分技能主打「登录态复用 / Cookie 注入」——**本 Skill 不采用 Cookie 注入**，只接受「复用浏览器自身的已登录会话（扩展模式或专用 profile）」。
3. **兜底**：能力补齐前只跑纯本地三件套 `beans` / `deadline` / `lint` / `batch`。

## 三、两种接法

### 方式 A：扩展模式（复用日常浏览器登录，推荐）

接到你**已在用**的浏览器，京东登录态天然可用，不必重新登录。

```bash
npx -y @playwright/mcp@latest --extension
```

首次运行会提示装扩展，装完在浏览器里点连接。

### 方式 B：专用配置目录（独立保存京东登录）

```bash
# macOS / Linux
npx -y @playwright/mcp@latest --browser chromium \
  --user-data-dir "$HOME/.local/share/jd-pingjia/browser-profile"

# Windows（PowerShell）
npx -y @playwright/mcp@latest --browser msedge `
  --user-data-dir "$env:LOCALAPPDATA\jd-pingjia\browser-profile"
```

两种方式只选一种，MCP 条目名不要重复。参考 `examples/` 下的现成配置。

### 方式 C：自己写 Playwright 脚本接管已登录 Chrome（2026-11-17 实证，推荐给「不想让出焦点」的场景）

桌面 GUI 自动化必须让窗口在前台才能接收键盘，这不是可绕过的限制。想全程后台跑，就得用程序化方式（CDP），而 CDP 需要「已登录的 profile」。

Chrome **136 起禁止在默认 `user-data-dir` 上开调试端口**，所以不能直接接管正在运行的那个实例。可行做法是**最小拷贝 profile**：

```bash
SRC="$HOME/Library/Application Support/Google/Chrome"
DST=./profile-jd
mkdir -p "$DST/Default"
cp "$SRC/Local State"            "$DST/Local State"
cp "$SRC/Default/Cookies"        "$DST/Default/Cookies"
cp "$SRC/Default/Preferences"    "$DST/Default/Preferences"
cp "$SRC/Default/Secure Preferences" "$DST/Default/Secure Preferences"
```

只拷这 4 个文件（约 1.8M），不拷 1.2G 的整个 profile。

启动时必须满足两个条件，否则登录态一定失效：

```js
chromium.launchPersistentContext(dst, {
  channel: 'chrome',                            // ① 用系统真实 Chrome，Cookie 解密走同一 Keychain 授权
  ignoreDefaultArgs: ['--use-mock-keychain'],   // ② 关键：Playwright 默认注入它，密钥为空 → 继承的 Cookie 全部解密失败并被删除
  headless: true,                               // 可 headless，不需要窗口，不需要焦点
})
```

**踩坑记录（2026-11-17）**：漏掉 ② 时，70 条京东 Cookie 只解出 16 条新写入的，`thor`/`pin` 全部丢失，`home.jd.com` 仍然 302 到登录页。加上后 70 条全部解开，直连账户页。

三个注意点：

- 这是**本地最小拷贝**，不读取、不打印、不外传任何 Cookie 值，只是让同一台机器上的 Chrome 解开自己的库。与「Cookie 注入」是两回事。
- profile 是**快照**，原库里的登录态变化不会同步过来。`thor` 过期（京东长约 1 年）后需要重新拷贝一次。
- `Cookies-journal` 为 0 时说明没有未落盘的 WAL，直接拷主库即可；拷贝时机最好在浏览器空闲时。

配套脚本见仓库外的 `browser.mjs` / `comment.mjs`（驱动层与提交流程分离，前者读、后者写）。

## 四、club.jd.com 的特殊性（必读）

评价中心所在的 `club.jd.com` 有独立风控：**未登录时不会跳登录页，而是直接拦到风控页**

```
https://cfe.m.jd.com/privatedomain/risk_handler/03101900/?evApi=color-mesh_A_SC_pc_comment_root&evtype=3&...
```

处理纪律：

1. 先访问 `https://home.jd.com/` 确认登录态（302 到 passport = 未登录）。
2. 再访问 `https://club.jd.com/mycomments.aspx`。
3. 撞到 `risk_handler` → **停手报告，不要重试**。反复访问会加重风控标记。
4. 登录态恢复后重来一次；仍撞风控则本次不执行，交用户处理。

## 五、登录态由谁负责

- 登录、验证码、滑块、实名**永远是用户本人**在浏览器里完成。
- Agent 只使用已登录会话中可见的页面内容，操作等价于用户手动点击。
- 不索取、不保存、不传输密码与 Cookie。会话留在本机浏览器 profile。

## 六、电脑操控（computer-use）不能替代浏览器控制

实测结论（2026-11-17，macOS + Chrome）：
用桌面 GUI 自动化工具读取已登录的京东订单页（`order.jd.com/center/list.action`），**辅助功能树只暴露浏览器外壳**——地址栏、标签页、书签栏，共 63 个元素，**页面正文一个节点都没有**。截图也不返回给 Agent，只驻留内存给视觉模块。

含义：

- 这种工具**读不到订单列表、商品标题、单件实付**——阶段一和阶段三全部无法完成。
- 只能靠"截图给视觉模型看"来间接判断，无法稳定提取字段，更不能上传本地图片。
- 所以：**主机只有 computer-use 时，应判定为「不具备浏览器能力」**，按本文件第一节的标准如实报告缺少能力，不要假装能跑。

真正的浏览器控制（能读 DOM、能上传文件）才是本 Skill 的运行前提。装不上时，本 Skill 只能做纯本地部分：`beans` 算豆、`deadline` 算时效、`lint` / `batch` 自检——这些不需要浏览器。

## 七、登录是前置条件，不是 Agent 的活

本 Skill 的第 0 步就是登录门禁：**用户必须先在浏览器里登录好，Agent 才开始工作。**

- 登录位置取决于接入方式：扩展模式 = 你日常那个浏览器；专用 profile = Agent 启动的那个独立窗口。**两者登录态不通用**，别在自己日常 Chrome 登录完就来问为什么 Agent 还说未登录。
- 验证码、滑块、扫码一律用户本人操作。Agent 不填密码、不点获取验证码、不读 Cookie。
- 未登录时 Agent 会停下并只做一件事：请你登录。它不会尝试任何提交。

## 八、自检话术（让用户跑一次）

> 用 jd-pingjia 只检查浏览器连接和评价中心能否打开，**不输入、不提交任何评价**；如果跳出登录页或风控页，把页面留着我自己登录。

期望结果：报告当前 URL、登录态判断、待评价订单数量。若报告「无法打开」「无法读取」「无法上传文件」，回到第三节。

## 九、登录态过期怎么处理

长任务中途登录态可能失效，表现为提交后页面无反应或跳回登录页。

1. 先复查 `https://home.jd.com/`，区分「登录过期」和「页面改版」。
2. 确认是过期 → 请用户在同一窗口重新登录。
3. 补登录后从断点续做。**已经提交成功的单不要重提**——记录里有，重复提交既没意义又触发风控。
