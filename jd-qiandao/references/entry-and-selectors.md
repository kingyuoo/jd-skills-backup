# 入口、选择器与接口（2026-11-20 实测）

全部为真实账户上跑出来的结果，不是截图猜测。标注日期的部分改版后需重测。

## 一、三个入口

| 入口 | URL | 落地形态 | 用途 |
|---|---|---|---|
| 首页京豆抽屉 | `https://www.jd.com/` | 点 `.checkin_entry` → 右侧抽屉（不跳页） | 签到 + 今日任务 |
| 京豆频道 | `https://bean.jd.com/myJingBean/list` | 完整页面 | 余额、收支明细、签到组件 |
| 互动中心 | `https://interact.jd.com/` | 完整页面（我的京东皮肤） | 同一个签到组件 |

`https://bean.jd.com/` 根路径直连返回 **403 Forbidden**，必须用 `myJingBean/list`。
`https://jdbean.jd.com/` 不存在，跳 `error2.aspx`。

未登录时 `bean.jd.com/myJingBean/list` 会 302 到 `passport.jd.com/new/login.aspx?ReturnUrl=http://bean.jd.com/myJingBean/list`（注意是 http）。

## 二、首页签到模块

```html
<div class="checkin_entry checkin_entry--signed" id="checkin_entry">
  <div class="checkin_entry__line">
    <i class="checkin_entry__segment checkin_entry__segment--signed"></i>
    <i class="checkin_entry__segment"></i> ...
  </div>
  <div class="checkin_entry__slot checkin_entry__slot--past">
    <div class="ce-bean ce-bean--today-signed">
      <div class="ce-bean__image">
        <img class="ce-bean__base" src="...">
        <span class="ce-bean__reward ce-bean__reward--digits-2">+28</span>
      </div>
      <span class="ce-bean__label">已签</span>
    </div>
  </div>
  <div class="checkin_entry__slot checkin_entry__slot--today">「明天」</div>
  <div class="checkin_entry__slot checkin_entry__slot--future">「后天」</div>
  <div class="checkin_entry__banner">
    <span class="checkin_entry__banner-text">做任务赚更多京豆</span>
  </div>
</div>
```

要点：

- `checkin_entry--signed` 表示今天已签。元素没有 href，纯 JS 点击。
- 未签时 banner 文案一般是「签到最高领888京豆」，已签后变成「做任务赚更多京豆」——**可以当辅助判断，但不要当唯一依据**。
- 未签时 `.checkin_entry__slot--today` 才对应"今天"；已签后 `--past` 是今天、`--today` 是明天。**槽位语义会随时间前移**，别硬编码"今天在第几个"。

## 三、签到抽屉（点开之后）

容器：`.pc-component-drawer.pc-component-drawer-right.pc-component-drawer-open`
注意：页面上可能同时存在 **2 个** `pc-component-drawer-open`（一个铺满全屏 z-index 1000 的遮罩层、一个是右侧 606px 面板），取任务行时按 `.task-row` 直接找更稳。

```
京豆天天领
  已签天数 1/7
  .sign-in-case / 7 个格子：已签+28 / 明天再来 / 第3天 最高+188 / … / 第7天 最高+888
  .sign-in-panel__action      签到按钮，已签时文案为「已领取」
今日任务
  .task-row                   每条一行
    .task-row__icon
    .task-row__body
      .task-row__name-line
        .task-row__name         任务名（如「浏览场景频道」）
        .task-row__reward       「+2京豆」
        .task-row__name         进度「(1/3)」
      .task-row__desc            「浏览5s得京豆」
    .task-row__side
      button.task-row__btn      「去完成」；完成时加 `task-row__btn--done`，文案「已完成」
```

`taskList` 里 `status` 的含义（实测）：`1` 可用、`2` 已用过。

### 选择器速查

| 目标 | 选择器 |
|---|---|
| 首页签到入口 | `.checkin_entry` / `#checkin_entry` |
| 抽屉容器 | `.pc-component-drawer-open` |
| 签到按钮 | `.sign-in-panel__action` |
| 任务行 | `.task-row` |
| 某行的按钮 | `.task-row:nth-child(n) .task-row__btn`（顺序与接口 `assignmentDetailList` 一致） |
| 京豆频道签到组件 | `#bean-sign-component` |
| 签到组件按钮 | `#bean-sign-component .btn` |
| 签到组件进度节点 | `.node.prev` / `.node.current` / `.node.next`，`.progress .value.w25` |

## 四、风控遮罩（必须处理）

```html
<div class="jd-main-risk-fallback">
  <img width="38" class="jd-main-risk-fallback-icon" src="...">
  <div>...</div>
</div>
```

- `z-index: 2000`，`pointer-events: auto`，铺满视口
- `document.elementFromPoint(按钮中心)` 返回它
- 后果：Playwright `locator.click()` 超时或点了没反应，`page.mouse.click()` 同样无效
- 它不是"按钮坏了"，别再调选择器

**对策**：页面内派发

```js
await page.evaluate(({ s, i }) => {
  const el = [...document.querySelectorAll(s)][i];
  el.scrollIntoView({ block: 'center' });
  el.click();
}, { s: '.task-row .task-row__btn', i: 0 });
```

派发后新标签能正常打开——说明业务处理器是接的，只是被遮罩挡在中间。但**点了不等于计入**，见 `journal.md`。

## 五、接口表

都在 `https://api.m.jd.com/`，`functionId` 在 query，业务参数在 `body`（JSON 字符串）+ `h5st` 签名。

| functionId | 类型 | 关键返回 |
|---|---|---|
| `pc_interact_queryMyAccountInfo` | 读 | `jingDouTotalAmount`、`jingDouDeductAmountText`、`jingDouExpiryReminderText` |
| `pc_interact_querySignDetail` | 读 | `completionFlag`、`signedInDays`、`signCycleDays`、`signInfoPeerDayList[]`（每格的 `signDate/signStatus/rewardInfo.quantity`）、`encryptAssignmentId` |
| `pc_interact_queryInteractiveInfo` | 读 | `assignmentDetailList[]`：`assignmentName`、`assignmentTimesLimit`、`completionCnt`、`completionFlag`、`taskList[]{status,itemId,name,url}`、`rewardsList[]{quantity}` |
| `pc_interact_doInteractiveAssignment` | 写 | `completionCnt`、`assignmentTimesLimit`、`successRewardList[]` |
| `pc_interact_signMarquee` | 读 | 中奖播报 |
| `BEAN_BALANCE` | 读 | `data.balance` |
| `BEAN_EXPIRED_DETAILS` | 读 | 过期提醒 |

`doInteractiveAssignment` 的真实 body（抓包原文）：

```json
{"encryptAssignmentId":"KXAXD8LdwAYRYPiuJgSFGfRgjtz","assignmentType":1,"itemId":"2202201313","actionType":1}
```

`actionType:1` 是"上报一次浏览"。**返回 `completionCnt: null` 且 `successRewardList: []` 就是没计入**，`code:0` 不代表成功。

不要自己构造这些请求：`h5st` 是动态签名，且同一个 `functionId` 的签名参数随页面版本变化。**让页面自己发，我们只旁听响应。**

## 六、签到组件（京豆频道 / 互动中心共用）

```html
<div id="bean-sign-component">
  <div class="header"><div class="title">签到领京豆</div><div class="rule">如何领京豆</div></div>
  <div class="progress">
    <div class="value w25"></div>
    <div class="node prev sign-in"><img class="bean-icon"><div class="text">今天</div></div>
    <div class="node current"><div class="text">明天</div></div>
    <div class="node next"><div class="text">后天</div></div>
  </div>
  <div class="btn"><img class="img" src="..."></div>
</div>
```

- 按钮是**图片**，没有文字，只能靠 `.btn` 定位
- 降级时组件内出现「前方拥堵，稍后再试试吧」+ 一个 `.common-btn` 文字的「刷新」
- 降级特征：`pc_interact_querySignDetail` **完全不发起**（对比正常时必有）

## 七、京豆频道额外结构

- 余额：`.my-card-bean-num`
- 收支明细表头：`详情说明 / 时间 / 京豆变化`
- 签到到账条目名：**「网页端天天签到领京豆」**
- 明细里同时能看到任务到账（如「京豆 +2」「活动奖励京豆 +2」）——**核对时按时间戳对齐**
