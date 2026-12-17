#!/usr/bin/env bash
# 从日常 Chrome 做最小 profile 拷贝，供 sign.mjs 复用登录态。
#
#   ./profile.sh                  # 拷到 ~/.jd/qiandao-profile
#   SRC=/path/to/Chrome ./profile.sh
#   DST=/path/to/profile ./profile.sh
#
# 只拷 4 个文件（约 1.8MB）：Local State / Cookies / Preferences / Secure Preferences
# 不读、不打印、不外传任何 Cookie 值。

set -euo pipefail

SRC="${SRC:-$HOME/Library/Application Support/Google/Chrome}"
DST="${DST:-$HOME/.jd/qiandao-profile}"

if [ ! -d "$SRC" ]; then
  echo "找不到 Chrome 配置目录：$SRC" >&2
  exit 1
fi
if [ ! -f "$SRC/Default/Cookies" ]; then
  echo "找不到 Cookie 库：$SRC/Default/Cookies（是不是用了别的 profile？如 Profile 1）" >&2
  exit 1
fi

mkdir -p "$DST/Default"
chmod 700 "$DST" "$DST/Default"

# 注意：Default/Cookies 包含日常 Chrome 中全部站点的 Cookie，建议优先使用 start-chrome.sh 独立 profile。
# Chrome 运行中也能拷，只是可能拿到略旧的快照；想拿最新状态就等浏览器空闲
cp "$SRC/Local State"                "$DST/Local State"
cp "$SRC/Default/Cookies"            "$DST/Default/Cookies"
cp "$SRC/Default/Preferences"        "$DST/Default/Preferences"
[ -f "$SRC/Default/Secure Preferences" ] && cp "$SRC/Default/Secure Preferences" "$DST/Default/Secure Preferences"
chmod 600 "$DST/Local State" "$DST/Default/Cookies" "$DST/Default/Preferences"
[ -f "$DST/Default/Secure Preferences" ] && chmod 600 "$DST/Default/Secure Preferences"

size=$(du -sh "$DST" | cut -f1)
echo "已拷贝到：${DST}（${size}）"
echo
echo "下一步验证登录态："
echo "  node scripts/sign.mjs status --profile=\"${DST}\""
echo
echo "注意：profile 是快照，日常浏览器的登录变化不会同步过来。thor 过期后重新跑本脚本。"
