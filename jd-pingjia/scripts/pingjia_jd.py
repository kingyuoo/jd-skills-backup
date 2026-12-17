#!/usr/bin/env python3
"""京东评价：京豆估算 / 时效倒计时 / 文案防折叠自检。

把 references/pingjia-rules-2026.md 里的三类规则变成可执行检查：
  1. 京豆奖励规则（按单件商品实付算，不是订单金额）
  2. 评价时效（首评 60 日 / 服务评 90 日 / 追评 180 天）
  3. 折叠与审核红线（重复率、相似度、相关性、广告词）

规则来源：京东帮助中心
  《评价晒单规则是什么？》 https://help.jd.com/user/issue/41-51.html
  《京豆如何获得》       https://help.jd.com/user/issue/167-4224.html
  （2026-11-17 快照）

子命令：
    beans     按单件实付估算可得京豆
    deadline  评价时效倒计时
    lint      拟稿自检（折叠风险 / 审核风险 / 豆门槛）
    plan      批量生成时的差异化写作方案分配（防批内撞车）
    batch     批内两两相似度矩阵（防多条评价互相像）

示例：
    python3 pingjia_jd.py beans --price 59
    python3 pingjia_jd.py beans --price 159 --self --order-total 350
    python3 pingjia_jd.py beans --price 15
    python3 pingjia_jd.py beans --price 120 --doubled --egg
    python3 pingjia_jd.py deadline --done 2026-10-20
    python3 pingjia_jd.py lint --text "到货很快，包装完整..." --history 历史评价.txt --category 洗发水
    python3 pingjia_jd.py plan --count 8 --seed 20261117
    python3 pingjia_jd.py batch --dir drafts/
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
from datetime import datetime, timedelta
from difflib import SequenceMatcher
from itertools import combinations

# ---------------------------------------------------------------------------
# 常量：官方门槛
# ---------------------------------------------------------------------------

MIN_UNIT_PRICE = 20          # 单件实付 <20 元不发豆
TIER_HIGH = 100              # ≥100 元走 20 豆档
TEXT_MIN_CHARS = 10          # 文字豆字数门槛
QUALITY_CHARS_NEW = 60       # 新评价官体系优质门槛（60 字 + 2 图 / 1 视频）
QUALITY_CHARS_OLD = 100      # 老评价官体系优质门槛
EGG_CHARS = 50               # 彩蛋评价字数门槛
EGG_MINUTES = 10             # 彩蛋评价限时

FIRST_DAYS = 60              # 首次评价晒单
SERVICE_DAYS = 90            # 商品服务评价
APPEND_DAYS = 180            # 追加评价
DELETE_DAYS = 30             # 发布后可删除
HIDE_DAYS = 180              # 发布后可隐藏

SIMILARITY_LIMIT = 0.80      # 拷贝超过 80% 触发折叠
REPEAT_MIN_LEN = 4           # 判定「重复内容」的最小子串长度
REPEAT_MIN_TIMES = 3         # 出现 3 次以上
REPEAT_RATIO_LIMIT = 0.30    # 且重复部分占总字数 30% 以上

# 与商品 / 服务 / 物流相关的信号词。官方折叠规则第 5 条：
# 「用户评价内容不包含受评商品、服务、物流相关的相关评价」即折叠。
#
# 分两档：多字词是强信号（出现一个就够）；单字动词是弱信号（「用了」「吃了」
# 在任何句子里都可能出现），必须凑够若干个才算相关，否则「今天吃了火锅心情
# 很好」这种段子会被误判为合格——而它正是官方折叠规则里给出的反例。
RELEVANCE_STRONG = [
    "商品", "货物", "型号", "规格", "颜色", "尺寸", "尺码", "材质", "面料",
    "包装", "物流", "快递", "配送", "发货", "到货", "签收", "送货", "京东配送",
    "客服", "售后", "服务", "发票", "安装", "配件", "赠品",
    "描述", "实物", "一致", "详情页", "正品", "真伪", "批次", "保质期", "生产日期",
    "效果", "手感", "口感", "气味", "味道", "重量", "容量", "功率", "屏幕",
    "电池", "续航", "速度", "声音", "噪音", "性价比", "回购",
]

RELEVANCE_WEAK = ["用", "穿", "吃", "喝", "装", "戴", "闻", "摸"]

# 广告 / 引流 / 联系方式：既不给豆，还可能触发违规处理
AD_PATTERNS = [
    (r"https?://", "含网址链接（官方禁止，提交会被拦截）"),
    (r"www\.", "含网址链接（官方禁止，提交会被拦截）"),
    (r"加\s*[Vv微]\s*[信♥信]?", "含加微信引流"),
    (r"微信\s*[:：]?\s*[A-Za-z0-9_-]{5,}", "含微信号"),
    (r"[Qq]{2}\s*[:：]?\s*\d{5,}", "含 QQ 号"),
    (r"扫码|扫一扫|二维码", "含扫码引流"),
    (r"1[3-9]\d{9}", "含手机号"),
    (r"0\d{2,3}-?\d{7,8}", "含座机号"),
    (r"返利|返现网|优惠券群|内部券|代购|转卖|兼职|招聘", "含广告 / 引流关键词"),
]

# 纯凑字数 / 无意义模式
NOISE_PATTERNS = [
    (r"^[\s\W_]+$", "全部是符号或空白"),
    (r"(.)\1{5,}", "单字重复 6 次以上，疑似凑字数"),
    (r"^[a-zA-Z]{1,3}$", "过短且无意义"),
]


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def effective_len(text: str) -> int:
    """按官方口径算「字数」：剔除空白与标点后的字符数。"""
    return len(re.findall(r"[\u4e00-\u9fff0-9A-Za-z]", text))


def has_link(text: str) -> bool:
    return bool(re.search(r"https?://|www\.", text))


def repeated_fragments(text: str) -> list[tuple[str, int]]:
    """找出重复 3 次以上的子串（用于「重复内容」折叠判定）。"""
    hits: list[tuple[str, int]] = []
    # 按标点切句，再在句内滑动取长度为 4-6 的片段
    chunks = re.split(r"[，。！？、,.!?；;：:\s]+", text)
    for chunk in chunks:
        if len(chunk) < REPEAT_MIN_LEN:
            continue
        n = len(chunk)
        for size in range(REPEAT_MIN_LEN, min(7, n + 1)):
            for i in range(n - size + 1):
                frag = chunk[i : i + size]
                if text.count(frag) >= REPEAT_MIN_TIMES:
                    if not any(frag in h[0] and frag != h[0] for h in hits):
                        hits.append((frag, text.count(frag)))
    # 去掉被更长片段包含的短片段
    hits.sort(key=lambda x: -len(x[0]))
    kept: list[tuple[str, int]] = []
    for frag, cnt in hits:
        if not any(frag in k[0] for k in kept):
            kept.append((frag, cnt))
    return kept


# ---------------------------------------------------------------------------
# beans：京豆估算
# ---------------------------------------------------------------------------

def calc_beans(
    price: float,
    *,
    self_operated: bool = False,
    order_total: float | None = None,
    doubled: bool = False,
    egg: bool = False,
    intl: bool = False,
    gift: bool = False,
    virtual: bool = False,
    book: bool = False,
) -> dict:
    """按单件商品实付估算京豆。三类豆可叠加：文字豆 + 晒图豆 + 物流豆。"""
    notes: list[str] = []

    eligible = True
    if intl:
        notes.append("京东国际商品：文字豆与晒图豆均不发放")
        eligible = False
    if gift:
        notes.append("赠品：文字豆与晒图豆均不发放")
        eligible = False
    if virtual:
        notes.append("虚拟商品 / 京东到家：文字豆与晒图豆均不发放")
        eligible = False

    if price < MIN_UNIT_PRICE:
        notes.append(
            f"单件实付 {price:g} 元 < {MIN_UNIT_PRICE} 元：不满足送豆门槛。"
            "注意门槛按【单件】算——订单 30 元含 A 商品 5 件实付 25 元时，"
            "A 单件实付 5 元，不达标。"
        )
        eligible = False

    text_beans = 0
    photo_beans = 0
    if eligible:
        tier = 20 if price >= TIER_HIGH else 10
        text_beans = tier
        photo_beans = tier
        if book:
            photo_beans = 0
            notes.append("自营普通图书：晒图豆不发（文字豆仍可拿）")
        if doubled:
            text_beans *= 2
            photo_beans *= 2
            notes.append("已按双倍计算（新用户首评 或 评价官优质评价）")

    logistics_beans = 0
    if self_operated:
        if order_total is None:
            notes.append("自营订单未提供 --order-total，物流服务豆无法判断（门槛：京东配送订单金额 ≥200 元）")
        elif order_total >= 200:
            logistics_beans = 10
        else:
            notes.append(f"订单金额 {order_total:g} 元 < 200 元：物流服务豆不发放")

    egg_beans = 0
    if egg:
        if eligible:
            egg_beans = 20
            notes.append("彩蛋评价额外 20 豆：需进入编辑页后 10 分钟内完成 50 字 + 图/视频")
        else:
            notes.append("彩蛋评价需先满足基础送豆条件，本单不满足")

    total = text_beans + photo_beans + logistics_beans + egg_beans

    return {
        "unit_price": price,
        "text_beans": text_beans,
        "photo_beans": photo_beans,
        "logistics_beans": logistics_beans,
        "egg_beans": egg_beans,
        "total": total,
        "notes": notes,
    }


def render_beans(r: dict) -> str:
    def row(label: str, value: str) -> str:
        # CJK 按 2 列宽对齐，避免中英文混排错位
        width = sum(2 if "\u4e00" <= ch <= "\u9fff" else 1 for ch in label)
        return f"  {label}{' ' * (14 - width)}{value}"

    lines = [
        f"单件实付        {r['unit_price']:g} 元",
        "",
        row("文字评价豆", f"+{r['text_beans']}"),
        row("晒图/视频豆", f"+{r['photo_beans']}"),
        row("物流服务豆", f"+{r['logistics_beans']}"),
        row("彩蛋评价豆", f"+{r['egg_beans']}"),
        "  " + "─" * 18,
        row("合计", f"{r['total']} 京豆"),
    ]
    if r["notes"]:
        lines.append("")
        lines.append("说明")
        for n in r["notes"]:
            lines.append(f"  · {n}")
    if r["total"] == 0:
        lines.append("")
        lines.append("结论：这一单写评价拿不到豆。若只为豆，可跳过；若只是想留个记录，随意。")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# deadline：时效倒计时
# ---------------------------------------------------------------------------

def calc_deadline(done: datetime, now: datetime) -> dict:
    first = done + timedelta(days=FIRST_DAYS)
    service = done + timedelta(days=SERVICE_DAYS)
    append = done + timedelta(days=APPEND_DAYS)

    def state(target: datetime) -> tuple[str, float]:
        left = (target - now).total_seconds() / 86400
        if left <= 0:
            return "已过期", left
        if left <= 3:
            return "即将过期", left
        return "有效", left

    s1, d1 = state(first)
    s2, d2 = state(service)
    s3, d3 = state(append)
    return {
        "first_deadline": first,
        "first_state": s1,
        "first_days_left": round(d1, 1),
        "service_deadline": service,
        "service_state": s2,
        "service_days_left": round(d2, 1),
        "append_deadline": append,
        "append_state": s3,
        "append_days_left": round(d3, 1),
    }


def render_deadline(r: dict) -> str:
    lines = [
        f"首次评价晒单  {r['first_deadline']:%Y-%m-%d}    {r['first_state']}  剩余 {r['first_days_left']:.1f} 天",
        f"商品服务评价  {r['service_deadline']:%Y-%m-%d}    {r['service_state']}  剩余 {r['service_days_left']:.1f} 天",
        f"追加评价      {r['append_deadline']:%Y-%m-%d}    {r['append_state']}  剩余 {r['append_days_left']:.1f} 天",
        "",
    ]
    if r["first_state"] == "已过期":
        lines.append("首评入口已关闭，不再有京豆机会；追评也不参与京豆奖励。")
    elif r["first_state"] == "即将过期":
        lines.append("首评窗口只剩不到 3 天，优先处理这一单。")
    else:
        lines.append("首评窗口充裕，但注意：订单完成 3 天后系统会自动记一条默认评价计入评价总数，")
        lines.append("你仍可在 60 日内发首评拿豆——默认评价不会占掉你的送豆资格。")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# lint：文案自检
# ---------------------------------------------------------------------------

def lint(text: str, history: list[str], category: str | None = None) -> dict:
    chars = effective_len(text)
    issues: list[dict] = []
    warnings: list[dict] = []

    def issue(level: str, tag: str, msg: str) -> None:
        (issues if level == "error" else warnings).append({"tag": tag, "msg": msg})

    # 1. 硬性拦截
    if not text.strip():
        issue("error", "empty", "评价内容为空")
    if has_link(text):
        issue("error", "link", "含链接地址，官方明确「评价内容不得包含链接地址，否则不能提交」")
    for pattern, msg in AD_PATTERNS:
        if re.search(pattern, text, re.I):
            issue("error", "ad", msg)
    for pattern, msg in NOISE_PATTERNS:
        if re.search(pattern, text):
            issue("error", "noise", msg)

    # 2. 字数门槛
    if chars < TEXT_MIN_CHARS:
        issue("error", "too_short", f"字数 {chars} < {TEXT_MIN_CHARS}，拿不到文字豆（且易被判无参考价值）")
    elif chars < QUALITY_CHARS_NEW:
        issue(
            "warn", "quality",
            f"字数 {chars}，未达新评价官优质门槛 {QUALITY_CHARS_NEW} 字（优质门槛："
            f"{QUALITY_CHARS_NEW} 字 + 2 图 / 1 视频，可享双倍豆）",
        )
    if chars < EGG_CHARS:
        warnings.append({"tag": "egg", "msg": f"字数 {chars}，不足彩蛋评价门槛 {EGG_CHARS} 字；若该单有彩蛋资格会拿不到那 20 豆"})

    # 3. 重复内容（折叠规则第 1 条）
    for frag, cnt in repeated_fragments(text):
        covered = frag * cnt
        ratio = len(covered) / max(chars, 1)
        if ratio > REPEAT_RATIO_LIMIT:
            issue(
                "error", "repeat",
                f"片段「{frag}」重复 {cnt} 次，约占全文 {ratio:.0%}，超过官方 30% 红线——会被折叠且扣豆",
            )
        else:
            warnings.append({"tag": "repeat", "msg": f"片段「{frag}」重复 {cnt} 次，注意别再多重复"})

    # 4. 与历史评价的相似度（折叠规则第 2 条：拷贝超 80%）
    worst = ("", 0.0)
    for old in history:
        if not old.strip():
            continue
        r = SequenceMatcher(None, text, old).ratio()
        if r > worst[1]:
            worst = (old, r)
    if worst[1] >= SIMILARITY_LIMIT:
        issue(
            "error", "similar",
            f"与历史评价相似度 {worst[1]:.0%} ≥ 80%，命中「拷贝自己或他人评价超过 80%」折叠规则",
        )
    elif worst[1] >= 0.6:
        warnings.append({"tag": "similar", "msg": f"与历史评价相似度 {worst[1]:.0%}，偏高，建议改写得更具体"})

    # 5. 相关性（折叠规则第 5 条）
    strong = [m for m in RELEVANCE_STRONG if m in text]
    weak = [m for m in RELEVANCE_WEAK if m in text]
    if category and category in text:
        strong.append(category)
    hit = strong + weak
    # 强信号命中一个即可；只命中单字弱信号的，需凑够 3 个不同词才算与商品相关
    if not strong and len(weak) < 3:
        issue(
            "error", "irrelevant",
            "未出现任何商品/服务/物流相关表述，命中「评价内容不包含受评商品、服务、物流相关」折叠规则"
            + (f"（仅命中弱信号：{'、'.join(weak)}）" if weak else ""),
        )

    # 6. 标点异常
    punct = len(re.findall(r"[，。！？、,.!?；;：:~…—\-]", text))
    if chars and punct / chars > 0.5:
        warnings.append({"tag": "punct", "msg": "标点占比偏高，官方将「标点符号过多」列为无效评价特征"})

    risk = "low"
    if issues:
        risk = "high"
    elif len(warnings) >= 3:
        risk = "medium"

    return {
        "chars": chars,
        "raw_len": len(text),
        "risk": risk,
        "errors": issues,
        "warnings": warnings,
        "relevance_hits": hit,
        "max_similarity": round(worst[1], 3),
    }


def render_lint(r: dict) -> str:
    risk_cn = {"low": "低", "medium": "中", "high": "高"}
    lines = [
        f"字数（去标点）  {r['chars']}",
        f"折叠风险        {risk_cn[r['risk']]}",
    ]
    if r["relevance_hits"]:
        lines.append(f"相关性命中      {'、'.join(r['relevance_hits'][:8])}")
    if r["max_similarity"]:
        lines.append(f"历史最高相似度  {r['max_similarity']:.0%}")
    if r["errors"]:
        lines.append("")
        lines.append("必须修（会被拦截 / 折叠 / 审核不通过）")
        for e in r["errors"]:
            lines.append(f"  ✗ [{e['tag']}] {e['msg']}")
    if r["warnings"]:
        lines.append("")
        lines.append("建议改")
        for w in r["warnings"]:
            lines.append(f"  ! [{w['tag']}] {w['msg']}")
    if not r["errors"] and not r["warnings"]:
        lines.append("")
        lines.append("通过。仍请人工确认内容与你的真实体验一致——审核不通过后无法再次评价。")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# plan：批量生成时的差异化方案分配
#
# 批量自动生成评价最大的风险不是单条质量，而是几条之间互相像。
# 折叠判的是「重复」和「拷贝」，不管是跟别人像还是跟自己像。
# 所以生成前先分配互不相同的写作方案，让模型每单走不同的路。
# ---------------------------------------------------------------------------

ANGLES = [
    ("物流时效", "从下单到到货的时间、快递员、是否提前送达说开"),
    ("包装开箱", "外箱与内包装是否完好、有无防震、开箱第一眼"),
    ("规格核对", "型号/颜色/尺寸/容量与详情页是否一致、有无漏发错发"),
    ("外观做工", "材质手感、接缝走线、重量、表面处理"),
    ("配件细节", "配件是否齐全、说明书、赠品、接口/卡扣这类小结构"),
    ("使用场景", "买来做什么用、放在哪、和什么东西搭配"),
    ("预期落差", "原本以为会怎样、实际拿到是什么样，落差在哪"),
    ("瑕疵优先", "先讲一个具体的小问题，再说整体结论"),
    ("横向对照", "和之前用过的同类或旧物对比，差在哪、好在哪"),
    ("值不值", "这个价位买到这样的东西，钱花在了哪些地方"),
]

SKELETONS = [
    ("时间线", "下单 → 到货 → 开箱 → 看细节 → 结论"),
    ("三段式", "先说优点 → 再说不足 → 最后一句总结"),
    ("单点深挖", "只讲一个细节，把它讲透，其他一笔带过"),
    ("逐条对照", "按规格参数一条条对照实物"),
    ("场景代入", "把商品放进具体使用场景里描述"),
    ("对比式", "始终和某个参照物作比较展开"),
]

LENGTH_TIERS = [
    ("短", 60, 90),
    ("中", 100, 150),
    ("长", 160, 220),
]


def build_plan(count: int, seed: int) -> list[dict]:
    """生成 count 条互不重复的写作方案。

    同一批内角度轮转、骨架不重样，长度档也交替——三条都撞车的话，
    模型再怎么努力也会写出相似的句子。
    """
    rng = random.Random(seed)
    angles = ANGLES[:]
    rng.shuffle(angles)

    plan: list[dict] = []
    used: set[tuple[str, str]] = set()
    for i in range(count):
        angle_name, angle_desc = angles[i % len(angles)]
        free = [s for s in SKELETONS if (angle_name, s[0]) not in used]
        if not free:
            free = SKELETONS[:]
        skel_name, skel_desc = rng.choice(free)
        used.add((angle_name, skel_name))

        tier_name, lo, hi = LENGTH_TIERS[i % len(LENGTH_TIERS)]
        plan.append(
            {
                "index": i + 1,
                "angle": angle_name,
                "angle_hint": angle_desc,
                "skeleton": skel_name,
                "skeleton_hint": skel_desc,
                "length_tier": tier_name,
                "target_chars": f"{lo}-{hi}",
            }
        )
    return plan


def render_plan(plan: list[dict]) -> str:
    lines = [
        "批量写作方案（每条走不同角度 + 不同骨架 + 不同长度，避免批内互像）",
        "",
    ]
    for p in plan:
        lines.append(f"[{p['index']}] 角度：{p['angle']}（{p['angle_hint']}）")
        lines.append(f"    骨架：{p['skeleton']}——{p['skeleton_hint']}")
        lines.append(f"    长度：{p['length_tier']}，目标 {p['target_chars']} 字")
        lines.append("")
    lines.append("每条都要单独读该商品详情页后再写，不要一次写完再改写复制。")
    return "\n".join(lines).rstrip()


# ---------------------------------------------------------------------------
# batch：批内两两相似度矩阵
# ---------------------------------------------------------------------------

def batch_similarity(texts: dict[str, str], warn: float = 0.60, block: float = 0.80) -> dict:
    names = list(texts.keys())
    pairs: list[dict] = []
    for a, b in combinations(names, 2):
        r = SequenceMatcher(None, texts[a], texts[b]).ratio()
        level = "block" if r >= block else ("warn" if r >= warn else "ok")
        pairs.append({"a": a, "b": b, "ratio": round(r, 3), "level": level})
    pairs.sort(key=lambda x: -x["ratio"])
    return {
        "count": len(names),
        "warn_threshold": warn,
        "block_threshold": block,
        "pairs": pairs,
        "has_block": any(p["level"] == "block" for p in pairs),
        "has_warn": any(p["level"] == "warn" for p in pairs),
    }


def render_batch(r: dict) -> str:
    lines = [
        f"批内 {r['count']} 条，两两比对 {len(r['pairs'])} 对",
        f"警示阈值 {r['warn_threshold']:.0%}，拦截阈值 {r['block_threshold']:.0%}",
        "",
        "最像的几对：",
    ]
    for p in r["pairs"][:8]:
        mark = {"block": "✗ 必须重写", "warn": "! 建议改写", "ok": "·"}[p["level"]]
        lines.append(f"  {mark}  {p['a']} ↔ {p['b']}   {p['ratio']:.0%}")
    if not r["has_block"] and not r["has_warn"]:
        lines.append("")
        lines.append("批内差异化合格。")
    elif r["has_block"]:
        lines.append("")
        lines.append("存在 ≥80% 的近似对，按折叠规则会被判「拷贝」，必须重写后再提交。")
    else:
        lines.append("")
        lines.append("没有硬拦截，但有几对偏近，建议改写角度或句式。")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(
        description="京东评价：京豆估算 / 时效倒计时 / 文案防折叠自检",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    b = sub.add_parser("beans", help="按单件实付估算京豆")
    b.add_argument("--price", type=float, required=True, help="单件商品实付金额（元）")
    b.add_argument("--self", dest="self_operated", action="store_true", help="自营 + 京东配送订单")
    b.add_argument("--order-total", type=float, help="订单总金额（判断物流服务豆，门槛 ≥200）")
    b.add_argument("--doubled", action="store_true", help="双倍豆（新用户首评 或 评价官优质评价）")
    b.add_argument("--egg", action="store_true", help="有彩蛋评价资格（额外 20 豆）")
    b.add_argument("--intl", action="store_true", help="京东国际商品")
    b.add_argument("--gift", action="store_true", help="赠品")
    b.add_argument("--virtual", action="store_true", help="虚拟商品 / 京东到家")
    b.add_argument("--book", action="store_true", help="自营普通图书（晒图豆不发）")
    b.add_argument("--json", action="store_true", help="输出 JSON")

    d = sub.add_parser("deadline", help="评价时效倒计时")
    d.add_argument("--done", required=True, help="订单完成日期 YYYY-MM-DD")
    d.add_argument("--now", help="当前时间 YYYY-MM-DDTHH:MM（测试用）")
    d.add_argument("--json", action="store_true", help="输出 JSON")

    l = sub.add_parser("lint", help="拟稿自检")
    l.add_argument("--text", required=True, help="拟提交的评价文案")
    l.add_argument("--history", help="历史评价文本文件（一行一条），用于相似度检测")
    l.add_argument("--category", help="商品品类关键词，如 洗发水、耳机，用于相关性提示")
    l.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub.add_parser("plan", help="批量生成时的差异化写作方案")
    p.add_argument("--count", type=int, required=True, help="本批要写几条")
    p.add_argument("--seed", type=int, default=0, help="随机种子，同一种子出同一套方案（默认 0）")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    ba = sub.add_parser("batch", help="批内两两相似度矩阵")
    ba.add_argument("--dir", help="草稿目录，每个文件一条评价")
    ba.add_argument("--files", nargs="+", help="草稿文件列表")
    ba.add_argument("--warn", type=float, default=0.60, help="警示阈值（默认 0.60）")
    ba.add_argument("--block", type=float, default=0.80, help="拦截阈值（默认 0.80）")
    ba.add_argument("--json", action="store_true", help="输出 JSON")

    args = parser.parse_args()

    if args.cmd == "beans":
        r = calc_beans(
            args.price,
            self_operated=args.self_operated,
            order_total=args.order_total,
            doubled=args.doubled,
            egg=args.egg,
            intl=args.intl,
            gift=args.gift,
            virtual=args.virtual,
            book=args.book,
        )
        print(json.dumps(r, ensure_ascii=False, indent=2) if args.json else render_beans(r))
        return 0

    if args.cmd == "deadline":
        now = datetime.fromisoformat(args.now) if args.now else datetime.now()
        r = calc_deadline(datetime.fromisoformat(args.done), now)
        if args.json:
            out = {k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in r.items()}
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(render_deadline(r))
        return 0 if r["first_state"] != "已过期" else 2

    if args.cmd == "lint":
        history: list[str] = []
        if args.history:
            try:
                with open(args.history, encoding="utf-8") as fh:
                    history = [ln.strip() for ln in fh if ln.strip()]
            except OSError as exc:
                print(f"错误：读不到历史评价文件：{exc}", file=sys.stderr)
                return 1
        r = lint(args.text, history, args.category)
        print(json.dumps(r, ensure_ascii=False, indent=2) if args.json else render_lint(r))
        return 1 if r["errors"] else 0

    if args.cmd == "plan":
        if args.count <= 0:
            print("错误：--count 需大于 0", file=sys.stderr)
            return 1
        plan = build_plan(args.count, args.seed)
        print(json.dumps(plan, ensure_ascii=False, indent=2) if args.json else render_plan(plan))
        return 0

    if args.cmd == "batch":
        paths: list[str] = []
        if args.dir:
            if not os.path.isdir(args.dir):
                print(f"错误：目录不存在 {args.dir}", file=sys.stderr)
                return 1
            paths = [
                os.path.join(args.dir, f)
                for f in sorted(os.listdir(args.dir))
                if f.endswith((".txt", ".md"))
            ]
        if args.files:
            paths.extend(args.files)
        if len(paths) < 2:
            print("错误：至少需要 2 份草稿才能比对", file=sys.stderr)
            return 1

        texts: dict[str, str] = {}
        for path in paths:
            try:
                with open(path, encoding="utf-8") as fh:
                    texts[os.path.basename(path)] = fh.read().strip()
            except OSError as exc:
                print(f"错误：读不到 {path}：{exc}", file=sys.stderr)
                return 1

        r = batch_similarity(texts, warn=args.warn, block=args.block)
        print(json.dumps(r, ensure_ascii=False, indent=2) if args.json else render_batch(r))
        return 1 if r["has_block"] else 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
