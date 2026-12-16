#!/usr/bin/env bash
# VEXPLOR AAS Studio install (Mac) — double-click this file.
# Important: with the .command extension, double-clicking in Finder opens Terminal.
#    (The first time an "unidentified developer" warning may appear — right-click → Open)
set -uo pipefail
cd "$(dirname "$0")"

echo
echo "================================================"
echo "  VEXPLOR AAS Studio 설치"
echo "================================================"
echo

# Important: when double-clicked in Finder, PATH is only /usr/bin:/bin:/usr/sbin:/sbin.
#    The Docker CLI lives in /usr/local/bin etc., so it wrongly stops with "not installed" (measured).
#    This is why it works from Terminal but not on double-click.
for _dir in /usr/local/bin /opt/homebrew/bin "$HOME/.docker/bin" \
            /Applications/Docker.app/Contents/Resources/bin; do
  [ -d "$_dir" ] && case ":$PATH:" in *":$_dir:"*) ;; *) PATH="$PATH:$_dir" ;; esac
done
export PATH

if ! command -v docker >/dev/null 2>&1; then
  echo "[X] Docker Desktop이 설치돼 있지 않습니다."
  echo "    https://www.docker.com/products/docker-desktop 에서 설치한 뒤 다시 실행하십시오."
  echo; read -r -p "엔터를 누르면 닫힙니다."; exit 1
fi

# Important: if Docker is launched straight from the DMG window, the CLI points into /Volumes/... .
#    It works for now, but vanishes entirely once the DMG is ejected or after a reboot — catch it early.
if readlink "$(command -v docker)" 2>/dev/null | grep -q '^/Volumes/'; then
  echo "[X] Docker가 아직 「응용 프로그램」 폴더에 설치되지 않았습니다."
  echo "    지금은 DMG(디스크 이미지) 창에서 돌고 있어서, 재부팅하면 사라집니다."
  echo
  echo "    1) Docker Desktop을 끕니다"
  echo "    2) DMG 창을 열어 Docker 아이콘을 「응용 프로그램」 폴더로 끌어다 놓습니다"
  echo "    3) 응용 프로그램에서 Docker를 켜고, 이 파일을 다시 두 번 클릭합니다"
  echo; read -r -p "엔터를 누르면 닫힙니다."; exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "[X] Docker Desktop이 실행 중이 아닙니다."
  echo "    Docker Desktop을 켜고 고래 아이콘이 멈춘 뒤 다시 실행하십시오."
  echo; read -r -p "엔터를 누르면 닫힙니다."; exit 1
fi
echo "[OK] Docker 확인"

if [ ! -f .env ]; then
  cp .env.example .env
  echo
  echo "[!] 설정 파일 .env 를 만들었습니다."
  echo
  echo "    지금 편집기가 열립니다. 아래 한 줄만 채우고 저장한 뒤,"
  echo "    설치.command 를 다시 실행하십시오."
  echo
  echo "        POSTGRES_PASSWORD=   <- 데이터베이스 비밀번호 (아무 문자열)"
  echo
  echo "    (AAS_TOKEN 은 비워 두면 됩니다 — 설치가 끝나면 화면에서 첫 관리자 계정을 만들고,"
  echo "     그 뒤로는 로그인한 사람만 들어옵니다.)"
  echo
  open -e .env 2>/dev/null || true
  read -r -p "엔터를 누르면 닫힙니다."; exit 0
fi

grep -Eq '^POSTGRES_PASSWORD=.+' .env || {
  echo "[X] .env 의 POSTGRES_PASSWORD 가 비어 있습니다. 채운 뒤 다시 실행하십시오."
  open -e .env 2>/dev/null || true
  read -r -p "엔터를 누르면 닫힙니다."; exit 1
}
# Important (2.15.0): the installer no longer adds AAS_ALLOW_OPEN=1. The server in the container is reachable from the
#    company network, and the first administrator — created in the screen with the setup code below — turns login on.
#    Before 2.15.0 the installer opened it to everyone with no account at all. An existing .env is left as it is.
# The setup code keeps someone else on the network from creating the first administrator first (12 random characters)
if ! grep -Eq '^AAS_SETUP_CODE=.+' .env; then
  SETUP_CODE="$(LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c 12)"
  if grep -Eq '^AAS_SETUP_CODE=' .env; then
    sed -i '' "s|^AAS_SETUP_CODE=.*|AAS_SETUP_CODE=$SETUP_CODE|" .env
  else
    printf '\n# 첫 관리자 설치 코드\nAAS_SETUP_CODE=%s\n' "$SETUP_CODE" >> .env
  fi
fi
SETUP_CODE="$(grep -E '^AAS_SETUP_CODE=' .env | head -1 | cut -d= -f2-)"

if grep -Eq '^AAS_TOKEN=.+' .env; then
  echo "[i] 접속 토큰이 설정돼 있습니다 — 토큰을 가진 사람만 들어옵니다."
elif grep -Eq '^AAS_ALLOW_OPEN=1' .env; then
  echo "[i] 이 .env 에는 AAS_ALLOW_OPEN=1 이 있습니다 — 첫 관리자를 만들기 전까지 사내 누구나 열고 고칠 수 있습니다."
  echo "    설치가 끝나면 화면에서 「첫 관리자 만들기」로 계정을 만드십시오."
else
  echo "[i] 설치가 끝나면 화면에서 「첫 관리자 만들기」로 관리자 계정을 만드십시오."
  echo "    계정을 만들기 전까지는 같은 망의 누구나 들어올 수 있으니 바로 만드십시오."
fi

echo
echo "[..] 프로그램을 불러옵니다. 몇 분 걸립니다. 창을 닫지 마십시오."
gunzip -c images.tar.gz | docker load || {
  echo "[X] 불러오기 실패 — images.tar.gz 가 온전한지 확인하십시오."
  read -r -p "엔터를 누르면 닫힙니다."; exit 1
}

echo
echo "[..] 실행합니다."
docker compose up -d || {
  echo "[X] 실행 실패 — 원인 보기:  docker compose logs app"
  read -r -p "엔터를 누르면 닫힙니다."; exit 1
}

PORT="$(grep -E '^APP_PORT=' .env | cut -d= -f2)"; PORT="${PORT:-8080}"
IP="$(ipconfig getifaddr en0 2>/dev/null || echo '이 맥의 IP')"

echo
echo "================================================"
echo "  설치 완료"
echo "================================================"
echo
echo "  이 맥에서:       http://localhost:${PORT}"
echo "  다른 컴퓨터에서: http://${IP}:${PORT}"
echo
echo "  첫 관리자:       화면의 「첫 관리자 만들기」에서 설치 코드 ${SETUP_CODE} 를 넣으십시오"
echo
echo "  중지:  docker compose down      (자료는 남습니다)"
echo "  실행:  docker compose up -d"
echo "  상태:  docker compose logs -f app"
echo
read -r -p "엔터를 누르면 닫힙니다."
