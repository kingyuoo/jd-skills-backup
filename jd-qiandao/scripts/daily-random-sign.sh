#!/bin/bash
# 京东京豆每日签到 —— 随机时间执行器（launchd 调用）
#
# launchd 每天 07:30 基准点触发本脚本；脚本内部随机延迟 1800~12600 秒（30 分钟~3.5 小时），
# 实际执行时间随机落在 08:00-11:00，连带浏览任务与互动抽奖在 08:00-12:00 上午时段内完成。
#
# 职责：
#   1. 先随机延迟 30m~3.5h，再由 cdp-sign.mjs 按需自检并自动拉起独立 Chrome（端口默认 9222，可用 JD_CDP_PORT 覆盖 / ~/.jd/jd-chrome）
#   2. 执行全量签到 + 浏览任务 + 互动中心任务与抽奖（--tasks，幂等）
#   3. 结构化结果与过程日志按同一次运行的日期落盘到 /tmp/jd-qiandao/（支持 JD_LOG_DIR 覆盖；目录 700，文件 600）
#   4. 登录态失效时如实记录，不尝试代登录

set -u

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT="${JD_CDP_PORT:-9222}"
LOGDIR="${JD_LOG_DIR:-/tmp/jd-qiandao}"
mkdir -p "$LOGDIR"
chmod 700 "$LOGDIR"

RUN_DATE="$(date +%F)"
LOG="$LOGDIR/launchd-${RUN_DATE}.log"
OUT="$LOGDIR/launchd-all-${RUN_DATE}.json"

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }

# ---- 1. 随机延迟（1800~12600 秒 = 30m~3.5h，07:30 触发后落在 08:00~11:00）----
DELAY="$(node -e 'console.log(1800 + Math.floor(Math.random() * 10801))' 2>/dev/null || echo $(( 1800 + (RANDOM * 32768 + RANDOM) % 10801 )))"
log "随机延迟 ${DELAY}s（约 $(( DELAY / 3600 ))h$(( (DELAY % 3600) / 60 ))m），计划执行 $(date -v+${DELAY}S '+%F %T')"
sleep "$DELAY"
log "延迟结束，开始签到"

# ---- 2. 执行全量签到与任务（cdp-sign.mjs 内置 CDP 端口探测与自动拉起固定 Chrome）----
cd "$DIR" || { log "ERROR 无法进入目录 $DIR"; exit 1; }
node scripts/cdp-sign.mjs all --tasks --port="$PORT" > "$OUT" 2>> "$LOG"
RC=$?
chmod 600 "$LOG" "$OUT" 2>/dev/null || true
log "签到结束，退出码 $RC，结果文件 $OUT"

if [ "$RC" -ge 2 ] && [ "$(uname -s)" = "Darwin" ]; then
  osascript -e "display notification \"启动失败或 CDP 未就绪（退出码 ${RC}），请查看日志\" with title \"京东京豆自动任务（异常）\"" >/dev/null 2>&1 || true
fi

# ---- 3. 结果摘要（供日志快速查阅）----
if [ -f "$OUT" ]; then
  node -e '
    const fs=require("fs");
    const p=process.argv[1];
    try {
      const j=JSON.parse(fs.readFileSync(p,"utf8"));
      const s=j.status||j.before||{};
      const sign=s.sign||{};
      let line=`beans=${s.beans??"?"} signedToday=${sign.signedToday??"?"} signedInDays=${sign.signedInDays??"?"}`;
      if(j.interact) line+=` interact=${JSON.stringify(j.interact.ok??j.interact)}`;
      console.log(line);
    } catch(e) { console.log("结果解析失败："+e.message); }
  ' "$OUT" >> "$LOG" 2>&1
fi

exit $RC
