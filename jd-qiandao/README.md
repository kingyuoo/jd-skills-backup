# jd-qiandao

京东京豆签到的执行器。给你自己的账户用，每天一次。**只做签到，不做今日浏览任务。**

浏览器由 Chrome 自己启动，脚本只连本地调试端口 —— 这样登录态不会被京东当成"新设备"而每天失效。

## 它做什么

- 查今天签没签、连签第几天、7 天里拿了几档奖励
- 签到（幂等，已签不重复点）
- 互动中心（interact.jd.com）签到
- 遇到「前方拥堵 / 内容太火爆 / 服务器开小差」自动刷新重试
- 核对京豆余额与收支明细

## 它不做什么

- 不代登录（不填密码、不过滑块、不读 Cookie）
- 不刷接口（不自己构造 `api.m.jd.com` 请求，签名由页面自己带）
- 不谎报（计数没涨就写"没涨"）
- 不做多账户

## 为什么不做「今日任务」

同一天、同一账户，实测到互相矛盾的结果：上午 9 次「点开→停留→关窗」跑完，京豆 2374→2378、几个任务计数确实涨了；下午同一条任务反复点，落地页正常、停留 15s，计数一动不动。

更麻烦的是**复核不可靠**：抽屉模块经常复用缓存不重新请求接口，回读拿到的是点击前的旧计数，脚本会把自己已经成功的操作判成失败，再点一遍——等于主动加重风控。

签到不一样：一次点击，接口立刻返回 `completionFlag`，干净可验。所以 1.1.0 起把任务整体移除，`status` 仍会把进度读出来给你看，但不会去点。

## 安装

需要 node 18+ 和一个 playwright。

```bash
# 1. 拷登录态（最小拷贝，只拷 4 个文件）
./scripts/profile.sh

# 2. 验证
node scripts/sign.mjs status
```

如果 playwright 不在本目录：

```bash
PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs node scripts/sign.mjs status
```

## 用法

```bash
./scripts/start-chrome.sh          # 启动专用 Chrome（带调试端口，一次即可）
node scripts/cdp-sign.mjs login    # 第一次：在弹出的窗口里登录京东
node scripts/cdp-sign.mjs all      # 之后每天：签到
```

日常命令：

```bash
node scripts/cdp-sign.mjs status     # 只读：签到状态 / 连签 / 余额
node scripts/cdp-sign.mjs sign       # 签到（幂等）
node scripts/cdp-sign.mjs interact   # 互动中心签到
node scripts/cdp-sign.mjs all        # 首页签到 + 互动中心签到
```

选项：`--port=9222` / `--dry` 只演练 / `--retry=3` 自动刷新次数 / `--via=bean` 走京豆频道组件 / `--wait=10` / `--keep-tab`。

输出是 JSON，过程日志走 stderr：

```bash
node scripts/cdp-sign.mjs all > runs/$(date +%F)/all.json 2> runs/$(date +%F)/all.log
```

## 前置条件

1. 本机装了 Google Chrome
2. 能开本地调试端口（`curl -s http://127.0.0.1:9222/json/version` 有返回）
3. **你自己登录**。Agent 不代填密码、不点验证码、不过滑块。

`start-chrome.sh` 用的是独立 profile（`~/.jd/jd-chrome`），和你日常浏览的 Chrome 互不影响，书签和登录态也不共享。

## 目录

```
SKILL.md                      主文档（Agent 读这个）
references/
  entry-and-selectors.md      入口 URL、抽屉 DOM、选择器、接口表、风控遮罩
  rules-2026.md               7 天连签奖励、京豆有效期
  execution.md                工具级调用链与失败分支
  browser-setup.md            接入方式（CDP 为主，profile 拷贝为备用）
  journal.md                  战例与待验证清单
scripts/
  cdp-sign.mjs                主执行器（连本地调试端口的真 Chrome）
  start-chrome.sh             启动带调试端口的专用 Chrome
  sign.mjs                    备用执行器（自己拉起浏览器，登录态易失效）
  open-browser.mjs            只开一个可见窗口，交给你手动操作
  profile.sh                  最小 profile 拷贝（备用方案用）
```

## License

MIT
