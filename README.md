# 京东自动化 Skill 备份

本仓库备份三个京东自动化 Agent Skill(源码 + 文档),原始压缩包见 [Releases](../../releases) 页面。

## 目录

| 目录 | 说明 |
|------|------|
| `jd-qiandao/` | 京东签到 Skill:首页签到 / 免费任务 / 抽奖,CDP 直连真实 Chrome,含风控遮罩与假阳性判据 |
| `jd-jiabao/` | 京东"加宝/宝藏"任务 Skill:截止时间计算与任务规则参考 |
| `jd-pingjia/` | 京东评价 Skill(v1.2.4):评价晒单,浏览器抓取评价接口 + 百度图片取候选图 + 本地缩图 |

## 来源

由 WorkBuddy 会话分享的 zip 导入:

- `jd-qiandao.zip`
- `jd-jiabao.zip`
- `jd-pingjia-v1.2.4.zip`

## 安全审查

导入前对三个包做了静态审查(未执行任何代码):

- 网络目标仅为京东官方域名(`*.jd.com`)、百度图片(`image.baidu.com`,仅抓评价晒图候选)与本地 CDP 调试端口(`127.0.0.1:9222`);无第三方外联、无 webhook/ngrok/回传服务器。
- 无硬编码凭据 / Cookie / Token;各 `SECURITY.md` 明确声明不索取、不读取、不外传凭据,登录与验证码由用户本人在浏览器完成。
- 无 `eval` / `exec` / 远程下载执行 / shell 注入;子进程调用仅用于拉起本地 Chrome、发系统通知(macOS `osascript`)与本地缩图(`sips`),参数固定。
- 无可执行文件、无二次打包;全部为 Markdown 文档与 `.mjs` / `.py` / `.sh` 脚本文档。

> 导入时已剔除 `jd-jiabao` 内嵌的 `.git` 提交历史与 `__MACOSX` / `.DS_Store` 等 macOS 垃圾文件;原始未改动压缩包保留在 Releases 中以便校验。
