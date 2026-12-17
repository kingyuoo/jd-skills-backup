#!/usr/bin/env python3
"""京东价保窗口到期计算器。

把 references/jiabao-rules-2026.md 里的「品类 → 价保周期」规则变成可执行计算，
输出某个订单的价保到期时刻、剩余时间、风险等级和巡检日历。

规则来源：京东帮助中心《什么是价格保护服务？》
         https://help.jd.com/user/issue/291-4537.html （2026-11-17 快照）

用法：
    # 自营、已签收，家电（30 天窗口）
    python3 jiabao_deadline.py --ship 2026-11-10 --category 家电

    # 第三方/厂商配送，从下单时间起算
    python3 jiabao_deadline.py --order 2026-11-10T20:15 --category 数码 --third

    # 生鲜（48 小时窗口）
    python3 jiabao_deadline.py --ship 2026-11-15 --category 生鲜

    # 未签收：保守按「今天」当签收日估，宁可早算不可晚算
    python3 jiabao_deadline.py --not-received --category 家电

    # 直接指定周期（页面价保标识写了 15 天但品类表里没有时）
    python3 jiabao_deadline.py --ship 2026-11-10 --days 15

    # 打印品类周期表
    python3 jiabao_deadline.py --list

    # 机器可读
    python3 jiabao_deadline.py --ship 2026-11-10 --category 手机 --json

退出码：0 正常；1 参数错误；2 窗口已过期。
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, asdict
from datetime import datetime, timedelta

# ---------------------------------------------------------------------------
# 品类 → 价保周期（小时）
#
# 自营订单（不含厂商配送）：从「签收第二天 00:00:00」起算
# 第三方商家 / 厂商配送订单：从「下单时间」起算
#
# 官方原文列出的天数为 7 / 15 / 30 / 90 / 180 / 365 天；
# 第三方对应小时数为 168 / 360 / 720 / 2160 / 4320 / 8760。
# 生鲜、粽子、月饼为 48 小时。
# ---------------------------------------------------------------------------

DAYS_30 = [
    "家用电器", "家电",
]

DAYS_7 = [
    "家电配件", "食品饮料", "电脑", "办公", "母婴", "手机通讯", "手机", "家庭清洁",
    "纸品", "数码", "个人护理", "美妆护肤", "美妆", "医药保健", "厨具", "酒类",
    "家装建材", "汽车用品", "运动户外", "家纺", "服饰内衣", "服饰", "玩具乐器",
    "家居日用", "箱包皮具", "家具", "钟表", "鞋靴", "宠物生活", "礼品", "图书",
    "珠宝首饰", "文娱", "工业品",
]

HOURS_48 = ["生鲜", "粽子", "月饼"]

HOURS_90 = ["生鲜海鲜卡券", "海鲜卡券"]


@dataclass
class Window:
    category: str
    hours: int
    anchor: str          # 计算基准："签收次日00:00" / "下单时间"
    deadline: datetime
    days_left: float
    level: str
    advice: str
    patrol_dates: list[str]

    def human_hours(self) -> str:
        # 48 小时写成「2 天」会让人误以为还有两天，短窗口一律按小时表述
        if self.hours % 24 == 0 and self.hours >= 72:
            return f"{self.hours // 24} 天"
        return f"{self.hours} 小时"


def resolve_category(raw: str) -> int | None:
    """把用户输入的品类名映射到周期小时数；匹配不上返回 None。"""
    key = raw.strip().replace(" ", "").replace("（", "(").replace("）", ")")

    # 精确优先，避免「家电配件」被「家电」抢先匹配成 30 天
    for table, hours in (
        (HOURS_90, 2160),
        (HOURS_48, 48),
        (DAYS_30, 720),
        (DAYS_7, 168),
    ):
        for name in table:
            if key == name:
                return hours

    # 再做子串匹配，长名优先
    candidates: list[tuple[int, int]] = []
    for table, hours in ((HOURS_90, 2160), (HOURS_48, 48), (DAYS_30, 720), (DAYS_7, 168)):
        for name in table:
            if name in key or key in name:
                candidates.append((len(name), hours))
    if candidates:
        candidates.sort(reverse=True)
        return candidates[0][1]
    return None


def classify(days_left: float) -> tuple[str, str]:
    if days_left <= 0:
        return "EXPIRED", "窗口已关闭，不要再发起申请"
    if days_left <= 1:
        return "CRITICAL", "今天之内必须处理，错过即永久失去本次机会"
    if days_left <= 3:
        return "URGENT", "3 天内到期，建议本轮巡检就申请"
    if days_left <= 7:
        return "SOON", "本周内到期，纳入本轮巡检"
    return "ACTIVE", "窗口充裕，按巡检日历分轮跟进即可"


def patrol_calendar(start: datetime, deadline: datetime, now: datetime) -> list[str]:
    """生成巡检日期：周频巡检 + 到期前 7·3·1 天 + 到期日。

    大促期间同一商品会多轮降价、每轮都能单独退差，所以巡检本身就是这个
    Skill 的主要价值，不是可选项。长窗口只放「T+n 天」会在中段留下两三周
    盲区，因此改为按周铺满全程，再叠加临期提醒。
    """
    marks: list[datetime] = []

    # 周频：从进场日（或签收起算日）起每 7 天一次，铺到临期提醒区之前
    cursor = max(start, datetime.combine(now.date(), datetime.min.time()))
    tail_start = deadline - timedelta(days=7)
    while cursor < tail_start:
        marks.append(cursor)
        cursor += timedelta(days=7)

    # 临期：到期前 7 / 3 / 1 天 + 到期当天
    for offset in (7, 3, 1, 0):
        marks.append(deadline - timedelta(days=offset))

    seen: set[str] = set()
    out: list[str] = []
    for moment in sorted(marks):
        day = moment.date()
        if day < now.date() or day > deadline.date():
            continue
        key = day.isoformat()
        if key in seen:
            continue
        seen.add(key)
        out.append(key)
    return out


def build_window(
    *,
    category: str,
    hours: int,
    ship: datetime | None,
    order: datetime | None,
    third_party: bool,
    now: datetime,
) -> Window:
    if third_party:
        if order is None:
            raise ValueError("第三方/厂商配送订单必须提供下单时间 --order")
        start = order
        anchor = "下单时间"
    else:
        if ship is None:
            raise ValueError("自营订单必须提供签收日 --ship（或使用 --not-received）")
        # 「从签收第二天 00:00:00 开始计算」
        start = datetime.combine(ship.date() + timedelta(days=1), datetime.min.time())
        anchor = "签收次日 00:00"

    deadline = start + timedelta(hours=hours)
    delta = deadline - now
    days_left = delta.total_seconds() / 86400
    level, advice = classify(days_left)

    return Window(
        category=category,
        hours=hours,
        anchor=anchor,
        deadline=deadline,
        days_left=round(days_left, 2),
        level=level,
        advice=advice,
        patrol_dates=patrol_calendar(start, deadline, now),
    )


def render(window: Window) -> str:
    level_cn = {
        "EXPIRED": "已过期",
        "CRITICAL": "今日到期",
        "URGENT": "紧急",
        "SOON": "临近",
        "ACTIVE": "有效",
    }
    if window.days_left > 0:
        remain = f"{window.days_left:.1f} 天"
        if window.days_left < 1:
            remain += f"（{int(window.days_left * 24)} 小时）"
    else:
        remain = "已过期"

    lines = [
        f"品类        {window.category}",
        f"价保周期    {window.human_hours()}",
        f"起算基准    {window.anchor}",
        f"到期时刻    {window.deadline:%Y-%m-%d %H:%M}（此后不可申请）",
        f"剩余        {remain}",
        f"状态        {level_cn.get(window.level, window.level)}",
        f"建议        {window.advice}",
        "",
        "巡检日历（大促期间同一商品会多轮降价，每轮可单独退差）",
    ]
    if window.patrol_dates:
        for day in window.patrol_dates:
            lines.append(f"  · {day}")
    else:
        lines.append("  （无剩余巡检日）")
    return "\n".join(lines)


CATEGORY_TABLE = """京东价保周期表（2026-11-17 官方快照）

自营订单（不含厂商配送）：签收前 或 签收后 N 天，从签收第二天 00:00:00 起算
第三方/厂商配送：下单后 N 小时，从提交订单时间起算

  30 天    家用电器（不含家电配件）
   7 天    家电配件、食品饮料（不含粽子月饼）、电脑/办公、母婴、手机通讯（不含办号卡）、
           家庭清洁/纸品、数码、个人护理、美妆护肤、医药保健、厨具、酒类、家装建材、
           汽车用品、运动户外、家纺、服饰内衣、玩具乐器、家居日用、箱包皮具、家具、
           钟表、鞋靴、宠物生活、礼品、图书、珠宝首饰（不含黄金/投资金银）、文娱、工业品
  48 小时   生鲜、粽子、月饼
  90 天    生鲜海鲜卡券

注意：
  · 上述为品类默认值；商品页「价保标识」写了 15/30/90/180/365 天或「价保618/双11」时，
    以商品页标识为准，用 --days 覆盖。
  · 以申请价保页面实际显示为准（官方原文：「具体以申请价格保护页面显示为准」）。
  · 换货订单价保时效以原订单为准，不因换货重新计算。
"""


def main() -> int:
    parser = argparse.ArgumentParser(
        description="京东价保窗口到期计算器",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=CATEGORY_TABLE,
    )
    parser.add_argument("--ship", help="签收日期，格式 YYYY-MM-DD")
    parser.add_argument("--order", help="下单时间，格式 YYYY-MM-DDTHH:MM（第三方必填）")
    parser.add_argument("--category", default="未指定", help="品类名，如 家电 / 手机 / 生鲜")
    parser.add_argument("--third", action="store_true", help="第三方商家或厂商配送订单")
    parser.add_argument("--days", type=int, help="直接指定周期天数，覆盖品类表")
    parser.add_argument("--hours", type=int, help="直接指定周期小时数，覆盖品类表")
    parser.add_argument(
        "--not-received",
        action="store_true",
        help="尚未签收：以今天作为签收日保守估算（宁可早算不可晚算）",
    )
    parser.add_argument("--now", help="用于测试的当前时间，格式 YYYY-MM-DDTHH:MM")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--list", action="store_true", help="打印品类周期表")
    args = parser.parse_args()

    if args.list:
        print(CATEGORY_TABLE)
        return 0

    now = datetime.fromisoformat(args.now) if args.now else datetime.now()

    # 解析周期
    if args.hours:
        hours = args.hours
    elif args.days:
        hours = args.days * 24
    else:
        resolved = resolve_category(args.category)
        if resolved is None:
            print(
                f"错误：无法从品类「{args.category}」推断价保周期。\n"
                f"请改用 --days 指定（看商品页价保标识），或用 --list 查看品类表。",
                file=sys.stderr,
            )
            return 1
        hours = resolved

    # 解析基准时间
    ship = datetime.fromisoformat(args.ship) if args.ship else None
    order = datetime.fromisoformat(args.order) if args.order else None

    if args.not_received:
        if args.third and order is None:
            print("错误：--not-received 对第三方订单无效，请给 --order", file=sys.stderr)
            return 1
        if not args.third:
            ship = now
            print(
                "提示：未签收，按今天（%s）作为签收日保守估算；"
                "实际签收后应重算。" % now.date().isoformat(),
                file=sys.stderr,
            )

    try:
        window = build_window(
            category=args.category,
            hours=hours,
            ship=ship,
            order=order,
            third_party=args.third,
            now=now,
        )
    except ValueError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1

    if args.json:
        payload = asdict(window)
        payload["deadline"] = window.deadline.isoformat()
        payload["hours_human"] = window.human_hours()
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(render(window))

    return 2 if window.level == "EXPIRED" else 0


if __name__ == "__main__":
    raise SystemExit(main())
