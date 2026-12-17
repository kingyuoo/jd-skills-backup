#!/usr/bin/env bash
# 让 Chrome「自己」启动并开一个本地调试端口，供 cdp-sign.mjs 连上去操作。
#
# 为什么不用 Playwright 拉起浏览器：
#   Playwright 每次都用 profile 副本 + 自动化开关，京东看到的是「一台新设备」，
#   会话往往第二天就被注销。这里用独立的 user-data-dir 由系统正常启动 Chrome，
#   指纹与本地存储稳定，登录一次能长期有效。
#
# 用法：
#   ./scripts/start-chrome.sh                  # 默认端口 9222，profile ~/.jd/jd-chrome
#   PORT=9333 ./scripts/start-chrome.sh        # 换端口
#   PROFILE=~/jd-profile ./scripts/start-chrome.sh
#
# 注意：这个窗口与你日常浏览的 Chrome 是两个独立实例（不同 user-data-dir），
#       互不影响，书签和登录态也不共享。

set -uo pipefail

PORT="${PORT:-${JD_CDP_PORT:-9222}}"
PROFILE="${PROFILE:-${JD_CHROME_PROFILE:-$HOME/.jd/jd-chrome}}"

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  echo "非法端口号：${PORT}（仅允许 1024-65535 整数）" >&2
  exit 2
fi

ENDPOINT="http://127.0.0.1:${PORT}/json/version"

ready() {
  curl -s --max-time 2 "$ENDPOINT" >/dev/null 2>&1
}

if ready; then
  echo "已就绪：CDP ${PORT}（无需重复启动）"
  exit 0
fi

mkdir -p "$PROFILE"
chmod 700 "$PROFILE"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "本脚本按 macOS 写。其它系统请手动启动：" >&2
  echo "  google-chrome --remote-debugging-port=${PORT} --user-data-dir=${PROFILE}" >&2
  exit 1
fi

echo "启动 Chrome：端口 ${PORT}，profile ${PROFILE}"
open -na "Google Chrome" --args \
  --remote-debugging-port="${PORT}" \
  --user-data-dir="${PROFILE}" \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=Translate,MediaRouter \
  about:blank

for i in $(seq 1 30); do
  if ready; then
    echo "端口已就绪：${ENDPOINT}"
    echo "下一步（只需第一次）：node scripts/cdp-sign.mjs login"
    exit 0
  fi
  sleep 1
done

cat >&2 <<EOF
✗ 30 秒内没等到调试端口。

常见原因与处理：
1. **Chrome 已经在运行**（日常那个窗口），新参数被旧实例吞掉了。
   → 完全退出 Chrome（⌘Q，不是关窗口），再跑一次本脚本。
2. 公司策略/安全软件禁止开调试端口。
   → 换端口重试：PORT=9333 ./scripts/start-chrome.sh
3. 想确认到底起没起：
   → curl -s ${ENDPOINT}
EOF
exit 1
