#!/usr/bin/env python3
"""按 SKU 抓商品评价页的买家晒图，供评价时上传。

为什么必须走浏览器：`club.jd.com/comment/productPageComments.action`
直连（curl）返回 444 The Request Forbidden，需要真实登录态与浏览器指纹。
本脚本因此调用同目录的 browser.mjs（或 BROWSER_MJS 指定的驱动）取 URL，
再下载图片本体——图片走 360buyimg CDN，不需要登录。

用法：
    python3 grab_shots.py --sku 100227192713 --out ./img --count 2
    python3 grab_shots.py --sku 100227192713 --out ./img --count 2 --json

退出码：
    0 成功拿到所需张数
    1 拿到的张数不足（会如实打印实际数量）
    2 环境或参数问题

⚠️ 用法边界（必读）
    这些图片是其他买家的实拍。京东「无效晒图」条款把「非本人拍摄」「网图」
    列为无效，引用他人图片存在被判无效的风险——而无效意味着该订单**永久
    失去评价资格**。上传前必须让用户知情并选择，不能默认替用户决定。
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request

UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
)
HERE = os.path.dirname(os.path.abspath(__file__))


def find_driver() -> str:
    """定位 browser.mjs。

    优先取**带 node_modules 的那份**——skill 目录里的副本没有依赖，
    直接用会报 ERR_MODULE_NOT_FOUND: Cannot find package 'playwright'。
    """
    env = os.environ.get("BROWSER_MJS")
    if env and os.path.exists(env):
        return env
    cands = [
        os.path.join(HERE, "..", "..", ".tools", "browser", "browser.mjs"),
        os.path.join(HERE, "browser.mjs"),
    ]
    for cand in cands:
        cand = os.path.abspath(cand)
        if not os.path.exists(cand):
            continue
        # 同目录或上级有 node_modules/playwright 才算可用
        base = os.path.dirname(cand)
        for up in (base, os.path.dirname(base), os.path.dirname(os.path.dirname(base))):
            if os.path.isdir(os.path.join(up, "node_modules", "playwright")):
                return cand
    return ""


def fetch_urls(sku: str, count: int) -> list:
    driver = find_driver()
    if not driver:
        print("找不到 browser.mjs，请设置 BROWSER_MJS 环境变量", file=sys.stderr)
        sys.exit(2)
    env = dict(os.environ)
    env.setdefault("BROWSER_PROFILE", "profile-jd")
    env.setdefault("BROWSER_CHANNEL", "chrome")
    env.setdefault("BROWSER_HEADLESS", "1")
    proc = subprocess.run(
        ["node", driver, "shots", sku, str(count)],
        capture_output=True, text=True, env=env, timeout=180,
    )
    try:
        data = json.loads(proc.stdout)
    except Exception:
        print("驱动输出无法解析：", (proc.stdout or proc.stderr)[:400], file=sys.stderr)
        sys.exit(2)
    if not data.get("ok"):
        print("取图失败：", data.get("error") or data.get("url"), file=sys.stderr)
        sys.exit(2)
    return data.get("images") or []


def fetch_baidu(keyword: str, count: int) -> list:
    """百度图片搜索取候选图。返回 [(url, 来源站点, w, h)]。

    注意：这是「网图」，不是实拍，也不是本商品的可信图。仅作候选，
    必须人工看过再用——脚本无法判断图里拍的是不是这个型号。
    """
    import urllib.parse

    q = urllib.parse.quote(keyword)
    api = (
        "https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&ct=201326592"
        f"&is=&fp=result&word={q}&pn=0&rn=60&gsm=1e"
    )
    req = urllib.request.Request(
        api, headers={"User-Agent": UA, "Referer": "https://image.baidu.com/"}
    )
    with urllib.request.urlopen(req, timeout=25) as r:
        raw = r.read().decode("utf-8", "replace")
    data = json.loads(raw)
    items = [i for i in (data.get("data") or []) if i]

    # 过滤：太小的是横幅/图标；bilibili/微博等站点多为视频截图与带水印图
    bad_hosts = ("bilibili", "weibo", "zhihu", "douyin", "xiaohongshu", "baidu.com")
    cands = []
    for i in items:
        w, h = int(i.get("width") or 0), int(i.get("height") or 0)
        if w < 500 or h < 400:
            continue
        host = (i.get("fromURLHost") or "").lower()
        if any(b in host for b in bad_hosts):
            continue
        url = i.get("middleURL") or i.get("thumbURL") or i.get("replaceUrl", [{}])[0].get("ObjURL")
        if not url:
            continue
        cands.append({"url": url, "host": host, "w": w, "h": h})

    # 京东来源优先——最可能就是这个商品本体
    cands.sort(key=lambda c: (0 if "jd.com" in c["host"] else 1, -c["w"] * c["h"]))
    return cands[: max(count * 3, count)]


def download_urls(cands: list, out_dir: str, tag: str, want: int) -> list:
    os.makedirs(out_dir, exist_ok=True)
    saved = []
    for i, c in enumerate(cands, 1):
        url = c["url"] if isinstance(c, dict) else c
        dst = os.path.join(out_dir, f"{tag}-{len(saved) + 1}.jpg")
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": "https://image.baidu.com/"})
        try:
            with urllib.request.urlopen(req, timeout=25) as r, open(dst, "wb") as f:
                f.write(r.read())
            size = os.path.getsize(dst)
            if size < 15000:
                os.remove(dst)
                continue
            saved.append(dst)
        except Exception as e:
            print(f"  候选 {i} 下载失败：{str(e)[:100]}", file=sys.stderr)
        if len(saved) >= want:
            break
    return saved


def to_original(url: str) -> str:
    """把京东评价图地址换成 imgzone 原始路径（绕过裁剪与水印）。

    同一个文件在京东 CDN 上有两条路：
        /n0/s800x800_jfs/t1/...   → 被裁成正方形并加工的版本（带水印）
        /imgzone/jfs/t1/...       → 原始文件，比例和像素都没动
    实测同一张图：imgzone 810×1440 / 93KB，n0 800×800 / 25KB。
    """
    m = re.match(r"^(https://[^/]+)/n\d+/(?:s\d+x\d+_)?(jfs/.+)$", url)
    return f"{m.group(1)}/imgzone/{m.group(2)}" if m else url


def shrink(path: str, max_edge: int) -> None:
    """本地等比缩小，长边不超过 max_edge。

    原始晒图常见 3072×4096 / 2.5MB，直接传京东可能超限或很慢；
    在本地缩是等比重采样，不裁剪、不加水印，商品主体完整。
    macOS 用内置 sips，其他平台装 Pillow 才处理，都没有就原样传。
    """
    try:
        subprocess.run(
            ["sips", "-Z", str(max_edge), path, "--out", path],
            check=True, capture_output=True, timeout=60,
        )
        return
    except Exception:
        pass
    try:
        from PIL import Image  # noqa
        im = Image.open(path)
        im.thumbnail((max_edge, max_edge))
        im.convert("RGB").save(path, "JPEG", quality=88)
    except Exception:
        pass


def download(urls: list, out_dir: str, sku: str, max_edge: int = 1200) -> list:
    os.makedirs(out_dir, exist_ok=True)
    saved = []
    for i, u in enumerate(urls, 1):
        dst = os.path.join(out_dir, f"{sku}-{i}.jpg")
        ok = False
        # 先取 imgzone 原图，失败再退回 CDN 加工版（能看但有裁剪/水印）
        for cand in dict.fromkeys([to_original(u), u]):
            req = urllib.request.Request(
                cand, headers={"User-Agent": UA, "Referer": f"https://item.jd.com/{sku}.html"}
            )
            try:
                with urllib.request.urlopen(req, timeout=25) as r, open(dst, "wb") as f:
                    f.write(r.read())
                if os.path.getsize(dst) >= 15000:
                    ok = True
                    break
            except Exception as e:
                print(f"  第 {i} 张取 {cand[:60]} 失败：{str(e)[:80]}", file=sys.stderr)
        if not ok:
            if os.path.exists(dst):
                os.remove(dst)
            print(f"  第 {i} 张两张路都没拿到，跳过", file=sys.stderr)
            continue
        if max_edge:
            shrink(dst, max_edge)
        saved.append(dst)
    return saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sku", help="商品编号（--source jd 时必填）")
    ap.add_argument("--out", required=True, help="下载目录")
    ap.add_argument("--count", type=int, default=2, help="需要几张（默认 2）")
    ap.add_argument("--source", choices=["jd", "baidu"], default="jd",
                    help="jd=商品评价页买家晒图（真实实物照）；baidu=百度图片（网图）")
    ap.add_argument("--kw", help="百度搜索关键词（--source baidu 时必填，建议用完整商品标题）")
    ap.add_argument("--max-edge", type=int, default=1200,
                    help="下载后等比缩小到长边不超过该值（0=不缩，默认 1200）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args()

    if args.source == "jd":
        if not args.sku:
            ap.error("--source jd 需要 --sku")
        urls = fetch_urls(args.sku, args.count)
        files = download(urls, args.out, args.sku, args.max_edge)
        tag = args.sku
    else:
        if not args.kw:
            ap.error("--source baidu 需要 --kw")
        cands = fetch_baidu(args.kw, args.count)
        files = download_urls(cands, args.out, "baidu", args.count)
        tag = "baidu"

    if args.json:
        print(json.dumps(
            {"source": args.source, "tag": tag, "want": args.count,
             "got": len(files), "files": files},
            ensure_ascii=False, indent=2))
    else:
        print(f"[{args.source}] 需要 {args.count} 张，已落盘 {len(files)} 张")
        for f in files:
            print("  ", f)
        if args.source == "baidu":
            print("⚠️ 这些是百度搜到的网图：可能是别的型号、带水印或带其他商家 logo。")
            print("   脚本无法判断图里拍的是不是本商品，必须人工看过再上传。")
        if len(files) < args.count:
            print(f"⚠️ 只拿到 {len(files)} 张，不足 {args.count} 张——不要用重复图凑数。")
    sys.exit(0 if len(files) >= args.count else 1)


if __name__ == "__main__":
    main()
