#!/bin/sh
# ============================================================================
#  MCBE 存档汉化器 · 一条龙本地部署脚本
#  文件名：start.sh （别名 starssh，内容完全相同，随便执行哪个都行）
#
#  一条龙 = 环境检查 → 自动安装运行时/下载工具 → 补齐文件 → 启动本地服务 → 打印地址
#
#  用法：
#    sh start.sh                    一键全跑（默认 http://127.0.0.1:8080）
#    sh start.sh install           只安装依赖
#    sh start.sh deploy            只补齐/更新工具文件
#    sh start.sh start             启动服务（已运行则直接打印地址）
#    sh start.sh stop              停止服务
#    sh start.sh restart           重启
#    sh start.sh status            查看状态
#    sh start.sh logs              查看日志（tail -f 效果用 logs -f）
#    sh start.sh url               只打印访问地址
#    sh start.sh open              尝试用浏览器打开（Termux / Android）
#    sh start.sh help              完整帮助
#
#  常用参数（可放在命令前后）：
#    --port 8080       端口（默认 8080）
#    --host 127.0.0.1  绑定地址（改 0.0.0.0 可局域网访问）
#    --dir /path       工具目录（默认脚本所在目录）
#    --url <zip地址>   部署时从该地址下载工具包并解压补齐
#    --no-install      跳过依赖安装
#    --foreground      前台运行（Ctrl+C 停止）
#
#  MT 管理器 + Termux 快速开始：
#    1) 用 MT 把本 zip 解压到任意目录
#    2) Termux 执行：cd /storage/emulated/0/<目录>/mcbe-localizer
#    3) sh start.sh
#    4) 用 Chrome/浏览器打开 http://127.0.0.1:8080
#       ↑ 这样走的是正常浏览器（安全上下文），下载/保存不再受 MT 预览拦截
# ============================================================================

set -u
umask 022

PORT=8080
HOST=127.0.0.1
DIR=""
DL_URL=""
NO_INSTALL=0
FOREGROUND=0
CMD=""
LOGS_FOLLOW=0

# ---------- 输出 ----------
if [ -t 1 ]; then
  C_R='\033[31m'; C_G='\033[32m'; C_Y='\033[33m'; C_B='\033[36m'; C_D='\033[2m'; C_0='\033[0m'
else
  C_R=''; C_G=''; C_Y=''; C_B=''; C_D=''; C_0=''
fi
say()  { printf '%s\n' "$*"; }
info() { printf '%s[信息]%s %s\n' "$C_B" "$C_0" "$*"; }
ok()   { printf '%s[完成]%s %s\n' "$C_G" "$C_0" "$*"; }
warn() { printf '%s[提示]%s %s\n' "$C_Y" "$C_0" "$*"; }
die()  { printf '%s[错误]%s %s\n' "$C_R" "$C_0" "$*" >&2; exit 1; }
dim()  { printf '%s%s%s\n' "$C_D" "$*" "$C_0"; }

# ---------- 参数 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --port)       [ $# -ge 2 ] || die "--port 缺参数"; PORT=$2; shift 2 ;;
    --port=*)     PORT=${1#*=}; shift ;;
    --host)       [ $# -ge 2 ] || die "--host 缺参数"; HOST=$2; shift 2 ;;
    --host=*)     HOST=${1#*=}; shift ;;
    --dir)        [ $# -ge 2 ] || die "--dir 缺参数"; DIR=$2; shift 2 ;;
    --dir=*)      DIR=${1#*=}; shift ;;
    --url)        [ $# -ge 2 ] || die "--url 缺参数"; DL_URL=$2; shift 2 ;;
    --url=*)      DL_URL=${1#*=}; shift ;;
    --no-install) NO_INSTALL=1; shift ;;
    --foreground) FOREGROUND=1; shift ;;
    -f)           LOGS_FOLLOW=1; shift ;;
    -h|--help|help) CMD=help; shift ;;
    install|deploy|start|stop|restart|status|logs|url|open|run|all)
      CMD=$1; shift ;;
    *) die "未知参数: $1（用 sh start.sh help 看帮助）" ;;
  esac
done
[ -n "$CMD" ] || CMD=all
case "$PORT" in (*[!0-9]*|'') die "端口必须是数字: $PORT";; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "端口超出范围: $PORT"

# ---------- 目录 ----------
if [ -z "$DIR" ]; then
  DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || die "无法定位脚本目录"
fi
[ -d "$DIR" ] || die "目录不存在: $DIR"
PIDF="$DIR/.mcbe-server.pid"
LOGF="$DIR/.mcbe-server.log"
NODE_SRV="$DIR/.mcbe-node-server.js"

NEED_FILES="index.html css/style.css js/util.js js/nbt.js js/leveldb.js js/world.js js/formats.js js/save.js js/app.js"

# ---------- 环境探测 ----------
RUNTIME=""
PY=""
have() { command -v "$1" >/dev/null 2>&1; }
detect_runtime() {
  RUNTIME=""; PY=""
  if have python3; then PY=python3; RUNTIME=python
  elif have python; then PY=python; RUNTIME=python
  elif have busybox && busybox httpd --help >/dev/null 2>&1; then RUNTIME=busybox
  elif have node; then RUNTIME=node
  fi
}
detect_runtime

is_termux() { [ -n "${PREFIX:-}" ] && [ -d "${PREFIX:-/nonexistent}/bin" ] && have pkg; }
pkg_manager() {
  if is_termux; then say termux
  elif have apt-get; then say apt
  elif have apk; then say apk
  elif have dnf; then say dnf
  elif have yum; then say yum
  elif have brew; then say brew
  else say none
  fi
}

# ---------- 安装依赖（含"下载"运行时） ----------
do_install() {
  info "检查运行时…"
  if [ -n "$RUNTIME" ]; then
    ok "已具备运行时：$RUNTIME${PY:+ ($PY)}，无需安装"
    # 顺手补齐常用小工具，缺哪个装哪个
    :
  fi
  if [ "$NO_INSTALL" -eq 1 ]; then
    [ -n "$RUNTIME" ] || warn "跳过安装，但未找到任何可用运行时"
    return 0
  fi
  PM=$(pkg_manager)
  need_tools=""
  have curl || need_tools="$need_tools curl"
  have unzip || need_tools="$need_tools unzip"
  [ -n "$RUNTIME" ] || { case "$PM" in
      termux|apt|apk|dnf|yum|brew) need_tools="$need_tools python3" ;;
    esac; }
  if [ -z "$need_tools" ]; then ok "依赖齐全"; return 0; fi
  info "需要安装/下载：$need_tools （包管理器：$PM）"
  case "$PM" in
    termux) pkg install -y $need_tools || die "pkg install 失败" ;;
    apt)    apt-get update -qq 2>/dev/null; apt-get install -y $need_tools || die "apt 安装失败" ;;
    apk)    apk add --no-cache $need_tools || die "apk 安装失败" ;;
    dnf)    dnf install -y $need_tools || die "dnf 安装失败" ;;
    yum)    yum install -y $need_tools || die "yum 安装失败" ;;
    brew)   brew install $need_tools || die "brew 安装失败" ;;
    *)      die "未识别的包管理器，请手动安装：$need_tools（或用 --no-install）" ;;
  esac
  detect_runtime
  [ -n "$RUNTIME" ] || die "安装后仍无可用运行时（python3 / busybox httpd / node 任一即可）"
  ok "依赖安装完成：$RUNTIME"
}

# ---------- 部署/补齐文件 ----------
missing_list() {
  m=""
  for f in $NEED_FILES; do [ -f "$DIR/$f" ] || m="$m $f"; done
  say "$m"
}
extract_zip() {
  z=$1
  info "解压工具包：$z"
  mkdir -p "$DIR/.mcbe-extract"
  # 有些系统（含 Termux/沙盒）unzip 设置时间戳会失败并给警告，但文件其实已解出
  if have unzip; then
    unzip -oq "$z" -d "$DIR/.mcbe-extract" 2>/dev/null || warn "unzip 报告了非致命警告，继续核对解压结果"
  fi
  src="$DIR/.mcbe-extract"
  [ -f "$src/index.html" ] || src="$DIR/.mcbe-extract/mcbe-localizer"
  if [ ! -f "$src/index.html" ] && [ -n "$PY" ]; then
    info "改用 python 解压…"
    "$PY" -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$z" "$DIR/.mcbe-extract" 2>/dev/null || true
    src="$DIR/.mcbe-extract"
    [ -f "$src/index.html" ] || src="$DIR/.mcbe-extract/mcbe-localizer"
  fi
  [ -f "$src/index.html" ] || die "解压失败：压缩包里找不到 index.html（$z）"
  for f in $NEED_FILES; do
    [ -f "$src/$f" ] || die "压缩包缺少文件：$f"
    mkdir -p "$DIR/$(dirname "$f")"
    cp -f "$src/$f" "$DIR/$f" || die "复制失败：$f"
  done
  for f in start.sh starssh README.md; do
    [ -f "$src/$f" ] && cp -f "$src/$f" "$DIR/$f" 2>/dev/null || true
  done
  rm -rf "$DIR/.mcbe-extract"
  ok "文件已补齐"
}
do_deploy() {
  m=$(missing_list)
  if [ -z "$m" ]; then ok "工具文件齐全（$(echo "$NEED_FILES" | wc -w) 项）"; return 0; fi
  warn "缺少文件：$m"
  if [ -n "$DL_URL" ]; then
    info "从 --url 下载工具包…"
    tmp="$DIR/.mcbe-download.zip"
    if have curl; then curl -fL --retry 2 -o "$tmp" "$DL_URL" || die "下载失败：$DL_URL"
    elif have wget; then wget -O "$tmp" "$DL_URL" || die "下载失败：$DL_URL"
    else die "缺少 curl/wget，无法下载"; fi
    extract_zip "$tmp"; rm -f "$tmp"; return 0
  fi
  # 找同目录 / 上级目录里的现成 zip
  z=""
  for p in "$DIR/mcbe-localizer.zip" "$(dirname "$DIR")/mcbe-localizer.zip" "$DIR/../mcbe-localizer.zip"; do
    [ -f "$p" ] && { z=$p; break; }
  done
  if [ -n "$z" ]; then extract_zip "$z"; return 0; fi
  die "文件不齐且未找到工具包：请重新解压 mcbe-localizer.zip，或用 --url <zip地址> 指定下载地址"
}

# ---------- 服务进程 ----------
node_server_js() {
  cat > "$NODE_SRV" <<'NODEEOF'
const http=require('http'),fs=require('fs'),path=require('path');
const root=process.argv[2],port=+process.argv[3],host=process.argv[4];
const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.zip':'application/zip','.mcworld':'application/octet-stream','.png':'image/png','.svg':'image/svg+xml'};
http.createServer((req,res)=>{
  let p=decodeURIComponent(req.url.split('?')[0]); if(p==='/')p='/index.html';
  const f=path.join(root,path.normalize(p).replace(/^(\.\.[/\\])+/,''));
  if(!f.startsWith(root)){res.writeHead(403);return res.end('forbidden');}
  fs.readFile(f,(e,d)=>{if(e){res.writeHead(404);return res.end('not found');}
    res.writeHead(200,{'Content-Type':mime[path.extname(f)]||'application/octet-stream','Cache-Control':'no-store'});res.end(d);});
}).listen(port,host,()=>console.log('MCBE localizer on http://'+host+':'+port));
NODEEOF
}
server_cmd() {
  case "$RUNTIME" in
    python)  say "$PY -m http.server $PORT --bind $HOST --directory $DIR" ;;
    busybox) say "busybox httpd -f -p $HOST:$PORT -h $DIR" ;;
    node)    node_server_js; say "node $NODE_SRV $DIR $PORT $HOST" ;;
    *) die "无可用运行时，先执行 sh start.sh install" ;;
  esac
}
is_running() {
  [ -f "$PIDF" ] || return 1
  p=$(cat "$PIDF" 2>/dev/null) || return 1
  case "$p" in (*[!0-9]*|'') return 1;; esac
  kill -0 "$p" 2>/dev/null || return 1
  return 0
}
probe() {
  if have curl; then curl -fsS --max-time 1 "http://$HOST:$PORT/" >/dev/null 2>&1
  elif have wget; then wget -q --timeout=1 -O /dev/null "http://$HOST:$PORT/" >/dev/null 2>&1
  elif [ -n "$PY" ]; then "$PY" -c "import urllib.request,sys;urllib.request.urlopen('http://$HOST:$PORT/',timeout=1)" >/dev/null 2>&1
  else sleep 1; return 0
  fi
}
print_url() {
  say ""
  printf '%s  ➜  %shttp://%s:%s/%s\n' "$C_G" "$C_B" "$HOST" "$PORT" "$C_0"
  say ""
  dim "  MT/Termux：用 Chrome 等浏览器打开上面的地址（不要用 MT 内置预览）"
  dim "  局域网访问：sh start.sh restart --host 0.0.0.0，然后手机/电脑访问 http://<本机IP>:$PORT/"
  dim "  停止服务：sh start.sh stop    日志：sh start.sh logs"
  say ""
}
do_start() {
  detect_runtime; [ -n "$RUNTIME" ] || die "无可用运行时，先执行 sh start.sh install"
  if is_running; then warn "服务已在运行（PID $(cat "$PIDF")）"; print_url; return 0; fi
  rm -f "$PIDF"
  CMD_LINE=$(server_cmd)
  info "启动本地服务：$CMD_LINE"
  if [ "$FOREGROUND" -eq 1 ]; then
    warn "前台运行，Ctrl+C 停止"
    # shellcheck disable=SC2086
    exec $CMD_LINE
  fi
  # shellcheck disable=SC2086
  nohup $CMD_LINE >> "$LOGF" 2>&1 &
  echo $! > "$PIDF"
  i=0
  while [ "$i" -lt 30 ]; do
    if probe; then ok "服务已就绪（PID $(cat "$PIDF")，运行时 $RUNTIME）"; print_url; return 0; fi
    is_running || { die "服务启动失败，日志末尾："; tail -20 "$LOGF" >&2 2>/dev/null; exit 1; }
    i=$((i+1)); sleep 0.2
  done
  warn "服务已拉起但端口探测未通过，请查看日志：sh start.sh logs"
  print_url
}
do_stop() {
  if ! is_running; then rm -f "$PIDF"; ok "服务未运行"; return 0; fi
  p=$(cat "$PIDF")
  kill "$p" 2>/dev/null || true
  i=0
  while [ "$i" -lt 20 ] && kill -0 "$p" 2>/dev/null; do i=$((i+1)); sleep 0.1; done
  kill -0 "$p" 2>/dev/null && { kill -9 "$p" 2>/dev/null || true; }
  rm -f "$PIDF"
  ok "已停止（PID $p）"
}
do_status() {
  if is_running; then
    ok "运行中 · PID $(cat "$PIDF") · $RUNTIME${PY:+ ($PY)}"
    probe && ok "端口可访问：http://$HOST:$PORT/" || warn "进程在，但端口 http://$HOST:$PORT/ 暂不可访问"
  else
    say "未运行"
  fi
  [ -f "$LOGF" ] && dim "日志：$LOGF"
}
do_logs() {
  [ -f "$LOGF" ] || { warn "暂无日志"; return 0; }
  if [ "$LOGS_FOLLOW" -eq 1 ] && have tail; then tail -f "$LOGF"
  else tail -n 60 "$LOGF"; fi
}
do_open() {
  u="http://$HOST:$PORT/"
  if have termux-open-url; then termux-open-url "$u"; ok "已请求打开 $u"
  elif have am; then am start -a android.intent.action.VIEW -d "$u" >/dev/null 2>&1 && ok "已请求打开 $u" || warn "无法自动打开，请手动在浏览器输入 $u"
  else warn "当前环境无法自动打开，请在浏览器访问 $u"; fi
}
do_help() {
  say ""
  say "MCBE 存档汉化器 · 一条龙本地部署"
  say ""
  say "命令："
  say "  (无参数)      一键：检查 → 安装 → 补齐文件 → 启动 → 打印地址"
  say "  install       安装/下载运行时（python3 / busybox / node）与 curl、unzip"
  say "  deploy        检查并补齐工具文件（可用 --url <zip地址> 下载更新）"
  say "  start         启动本地服务      stop     停止"
  say "  restart       重启              status   状态"
  say "  logs          日志（logs -f 持续）   url   打印地址   open  调起浏览器"
  say ""
  say "参数：--port 8080  --host 127.0.0.1  --dir <目录>  --url <zip地址>"
  say "      --no-install  --foreground  （命令与参数顺序不限）"
  say ""
  say "MT 管理器 + Termux："
  say "  1) MT 里解压 zip   2) Termux: cd <解压目录>/mcbe-localizer"
  say "  3) sh start.sh     4) 浏览器打开 http://127.0.0.1:8080"
  say ""
  dim "别名：starssh 与 start.sh 内容相同，执行哪个都行"
  say ""
}

# ---------- 主流程 ----------
case "$CMD" in
  help)     do_help ;;
  install)  do_install ;;
  deploy)   do_deploy ;;
  start|run) do_start ;;
  stop)     do_stop ;;
  restart)  do_stop; do_start ;;
  status)   do_status ;;
  logs)     do_logs ;;
  url)      print_url ;;
  open)     do_open ;;
  all)
    say ""
    say "──────── MCBE 存档汉化器 · 一条龙部署 ────────"
    dim "目录：$DIR"
    do_install
    do_deploy
    do_start
    say "─────────────────────────────────────────────"
    ;;
esac
