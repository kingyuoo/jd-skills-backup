# jd-jiabao · 京东价保巡检 Skill

让任意具备浏览器能力的 AI Agent，在**你自己的京东账号**里清点价保窗口内的订单、判断哪些值得申请、发起价保并核对返还去向。

价保是电商平台里少数**不需要抢、不需要运气、纯粹是"你应得的钱但有保质期"**的权益。它的问题从来不是难，而是会忘。

## 为什么这个 Skill 值得存在

「一键价保」按钮京东自己就有。本 Skill 不跟它抢活，补的是它不管的三件事：

**一、窗口会过期，而且不同品类期限不同**

自营家电 30 天，多数品类 7 天，生鲜 48 小时，海鲜卡券 90 天；第三方订单还从**下单时间**起算而不是签收时间。混在一起就是一笔糊涂账。本 Skill 用 `scripts/jiabao_deadline.py` 把品类规则算成具体到期时刻和巡检日历。

**二、降价不一定能保**

秒杀、抢购、百亿补贴、月黑风高、直播间专享价、支付立减、国补/消费券、以旧换新、限时补贴、限量券……这些带来的降价**一分都不保**。盲申请的结果是拿不到钱，还白占当天额度。

**三、每天有申请次数上限**

官方规则原文：「针对同一用户每天申请价格保护次数和价格保护赔付金额设置上限」。所以「把历史订单全刷一遍」是错的——额度是稀缺资源，要先预判再申请。

## 3 分钟上手

1. **装**：把本目录整体拷进你 AI 工具的 skills 目录（见 [references/browser-setup.md](references/browser-setup.md) 的宿主矩阵），重启或刷新会话。
2. **浏览器**：工具有浏览器能力 → 跳过；没有 → 对 Agent 说「帮我配置浏览器」，它会按 [references/browser-setup.md](references/browser-setup.md) 引导。
3. **跑**：对 Agent 说

   > 用 jd-jiabao 帮我看看哪些订单还能价保

首次会走「只看不点」勘探：进价保页、报告可申请订单、**不点任何申请按钮**。登录交给你自己，申请前会逐笔向你确认。

## 单独用计算器

不接 Agent 也能用，先把窗口账算清楚：

```bash
# 自营家电，11-10 签收（30 天窗口）
python3 scripts/jiabao_deadline.py --ship 2026-11-10 --category 家电

# 第三方数码，11-10 20:15 下单（从下单起算 7 天）
python3 scripts/jiabao_deadline.py --order 2026-11-10T20:15 --category 数码 --third

# 生鲜，48 小时
python3 scripts/jiabao_deadline.py --ship 2026-11-15 --category 生鲜

# 还没签收：按今天保守估算
python3 scripts/jiabao_deadline.py --not-received --category 手机

# 商品页写「15天价保」但品类表没有
python3 scripts/jiabao_deadline.py --ship 2026-11-10 --days 15

# 查品类周期表
python3 scripts/jiabao_deadline.py --list
```

输出到期时刻、剩余时间、风险等级（有效/临近/紧急/今日到期/已过期）和巡检日历。无第三方依赖，Python 3.9+ 即可。

## 目录结构

```
SKILL.md                      技能主指令（Agent 读这个）
README.md                     仓库门面
SECURITY.md                   凭据边界与风险披露
CONTRIBUTING.md               贡献指南（实测优先 + 脱敏红线）
CHANGELOG.md                  规则演进时间线
LICENSE                       MIT
references/
  jiabao-rules-2026.md        官方规则全量快照（周期表/计算式/红档场景/额度上限/返还去向）
  entry-and-selectors.md      价保页入口、已探测结果、勘探 SOP、选择器待填表
  browser-setup.md            宿主浏览器接入 + 兼容性矩阵
  journal.md                  巡检日志、待验证清单、战例格式
examples/                     Playwright MCP 配置示例（profile / extension / Codex TOML）
scripts/
  jiabao_deadline.py          价保窗口到期计算器
```

## 成熟度（请如实预期）

**v1.0.0 未经真机实测。** 这一点写在最前面：

- ✅ **规则层扎实**：周期表、计算式、红档场景、额度上限、返还去向全部来自京东帮助中心 2026-11-17 快照，原文见 `references/jiabao-rules-2026.md`。
- ✅ **计算器已验证**：各类窗口、第三方起算、未签收保守估算、边界错误处理均已单测通过。
- ⬜ **页面层待实测**：价保页真实 URL 与选择器尚为空。`references/entry-and-selectors.md` 保留了一张待填表，并把「pianyi/jiabao/pricesecurity 三个猜测域名全部 404」这条负面结论也记了下来，避免后来者重复踩坑。
- ⬜ **宿主兼容性待实测**：矩阵全是 ⬜。

第一次跑通后请按 `references/journal.md` 的格式补战例。**没有战例的规则就是猜的**，这是本项目的态度。

## 与 jidonghongbao 的关系

两者互补，不重叠：

| | jidonghongbao | jd-jiabao |
|---|---|---|
| 场景 | 大促抢红包/神券 | 已购订单退差价 |
| 时序 | 分秒必争，踩点刷新 | 无时间压力，分轮巡检 |
| 主要风险 | 错过整点窗口 | 错过价保到期日、浪费每日额度 |
| 收益性质 | 额外所得 | 本来就该退给你的钱 |

## 免责

- 自动化操作京东页面可能触及平台用户协议，**风险由使用者自担**。详见 [SECURITY.md](SECURITY.md)。
- 价保规则第 13 条明确将「利用机器等方式作弊、刷取或套取补差」列为可不予价保的行为。**本 Skill 的定位是帮本人核对自己的合法权益，不是套利工具**——只做本人账号、本人已下单商品，不做批量刷单。
- 是否可保、可退多少由京东判定，本 Skill 不承诺任何收益。
- 规则随平台政策变化，`references/` 需按当年官方帮助中心更新。

## License

[MIT](LICENSE)
