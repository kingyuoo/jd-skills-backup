# 浏览器接入与登录态

本 Skill 只需要一件事：**一个已登录京东的浏览器上下文**。不注入 Cookie、不读密码库、不模拟 App。

## 一、四种接入方式

| 方式 | 登录态来源 | 适合 | 结论 |
|---|---|---|---|
| **A Chrome 自启 + CDP 附着**（默认，推荐） | 专用 profile，用户在里面登录一次 | 长期每天跑 | **用这个** |
| B 最小拷贝 profile | 日常 Chrome 的 Cookie 库 | 临时跑一次 | 登录态是快照，且易被判新设备 |
| C Playwright 自己拉起浏览器 | 弹窗里现登 | 本机调试 | **不推荐**，登录每天失效，见第一节 |
| D 桌面 GUI 自动化 | 无 | — | 不可用，见第五节 |

## 二、方式 A：Chrome 自己启动，只连调试端口（本 Skill 默认）

```bash
./scripts/start-chrome.sh                 # open -na "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir=~/.jd/jd-chrome
node scripts/cdp-sign.mjs login           # 第一次：在这个窗口里登录
node scripts/cdp-sign.mjs all             # 之后每天
```

要点：

- **必须用独立 user-data-dir**。Chrome 136+ 不允许在默认 profile 上开调试端口（会把参数忽略掉）。
- 登录动作必须发生在**这个** user-data-dir 里。京东按设备维度记登录，换 profile 就等于换设备。
- 脚本跑在自建的标签页里，结束后只关自己的标签，**不关浏览器**，也不动用户正在看的页面。
- 端口连不上时的判断顺序：① Chrome 是不是已经开着（参数被旧实例吞掉，需 ⌘Q 完全退出）② 公司策略/安全软件禁用调试端口 ③ 换端口 `PORT=9333`。

## 三、方式 B：最小拷贝 profile（备用）

Chrome 136 起禁止在默认 `user-data-dir` 上开调试端口，所以不能直接接管正在运行的那个实例。可行做法是拷 4 个文件：

```bash
./scripts/profile.sh              # 默认目标 ~/.jd/qiandao-profile
SRC="自定义源" ./scripts/profile.sh
```

等价手工命令：

```bash
SRC="$HOME/Library/Application Support/Google/Chrome"
DST="$HOME/.jd/qiandao-profile"
mkdir -p "$DST/Default"
cp "$SRC/Local State"              "$DST/Local State"
cp "$SRC/Default/Cookies"          "$DST/Default/Cookies"
cp "$SRC/Default/Preferences"      "$DST/Default/Preferences"
cp "$SRC/Default/Secure Preferences" "$DST/Default/Secure Preferences"
```

约 1.8MB，不拷整个 1.2G 的 profile。

启动时必须满足两个条件，否则登录态一定失效：

```js
chromium.launchPersistentContext(dst, {
  channel: 'chrome',                            // ① 用系统真实 Chrome，解密走同一 Keychain 授权
  ignoreDefaultArgs: ['--use-mock-keychain'],   // ② 关键
  headless: true,                               // 可无头，不抢焦点
})
```

**踩坑记录（2026-11-17）**：漏掉 ② 时，70 条京东 Cookie 只解出 16 条新写入的，`thor` / `pin` 全部丢失，`home.jd.com` 仍 302 到登录页。加上后 70 条全部解开。

三个注意点：

- 这是**本地最小拷贝**：不读取、不打印、不外传任何 Cookie 值，只是让同一台机器的 Chrome 解开自己的库。与"Cookie 注入"是两回事。
- profile 是**快照**：日常浏览器里的登录变化不会同步过来。`thor` 过期（京东约 1 年）或用户改过密码后需要重新拷。
- 拷贝时机选浏览器空闲时；`Cookies-journal` 为 0 说明没有未落盘的 WAL，直接拷主库即可。

## 四、方式 C：独立 profile（在弹窗里现登）

```bash
node scripts/sign.mjs --headful --profile=~/.jd/qiandao-profile
```

第一次跑会弹出窗口，让用户**在那个窗口里**登录一次京东。之后 `--headful` 可以去掉。

常见误判：用户说"我明明登录着"，但那是他自己的 Chrome，和这个 profile 不通用。此时要说清"我用的是另一个浏览器窗口，登录态不通用"。

## 五、方式 D：Playwright 扩展模式

装 `playwright-browser-use` 类插件，复用日常浏览器。注意甄别：有些技能主打"登录态复用 / Cookie 注入"，**本 Skill 不采用 Cookie 注入**。

## 六、为什么不再用「Playwright 自己拉起浏览器」（1.2.0 起）

旧版就是这么干的：`launchPersistentContext(profile, {channel:'chrome'})`。技术上完全能跑通，签到也成功，但**登录态活不过第二天**。

原因：

- 每次 `user-data-dir` 是新的副本 → 指纹（Canvas/WebGL/字体）、扩展列表、缓存、localStorage 全部变化
- 京东看到「一台从没见过的设备 + 正确的 Cookie」→ 判定异地/异设备 → 直接注销会话
- 加 `--disable-blink-features=AutomationControlled` 没用，因为问题不在 `navigator.webdriver`，在设备身份不一致

判断标准只有一句：**登录发生在哪个 user-data-dir，京东就把那台当你的设备。** 所以要么固定一个 profile 长期用（方式 A），要么每天重新登录（方式 C 的实际后果）。

## 七、为什么不用桌面 GUI 自动化（computer-use）

实测（2026-11-17，macOS + Chrome）：对已登录的京东页面，辅助功能树**只暴露浏览器外壳**——地址栏、标签页、书签栏共 63 个节点，**页面正文一个都没有**；截图也不返回给 Agent。

签到模块的按钮是图片（`#bean-sign-component .btn > img`）或纯 JS 元素（`.checkin_entry`），**没有可读文字**给 GUI 自动化定位。这条路不可用。

补充：就算能截图定位，**坐标点击会被 `.jd-main-risk-fallback` 遮罩吃掉**（见 `entry-and-selectors.md` 第四节），而 GUI 自动化无法做"页面内派发"。

## 八、登录检查

| 信号 | 判定 |
|---|---|
| `home.jd.com` 302 → `passport.jd.com/new/login.aspx` | 未登录 |
| `home.jd.com/index.html` 且出现昵称 | 已登录 |
| `bean.jd.com/myJingBean/list` 302 → `passport.jd.com` | 未登录 |
| `www.jd.com` 右上角显示 `Fakeri_` 之类昵称 | 已登录 |
| `node scripts/cdp-sign.mjs status` 返回 `sign.signedToday` | 已登录且接口通 |
| 同上但报 `NOT_LOGGED_IN` | 未登录，跑 `cdp-sign.mjs login` |

**每次运行开始必查一次**，结果先报给用户再动手。

## 九、隐私边界

- 不索取、不保存、不传输密码与 Cookie
- 会话留在本机 profile
- 验证码、滑块、扫码一律用户本人操作
- Agent 只做"检查登录态"和"未登录就停下来等"
