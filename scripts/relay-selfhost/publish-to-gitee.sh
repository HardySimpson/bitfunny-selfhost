#!/usr/bin/env bash
# Mirrors this fork to Gitee.
#
# Pushing needs no token: this machine's SSH key is already authorised on
# Gitee. Only two steps are token-gated, because Gitee exposes them solely
# through its REST API:
#   * creating the project when it does not exist yet (or create it in the web
#     UI — an empty project with no README is enough)
#   * creating the release and uploading its assets
#
# Create a token at https://gitee.com/profile/personal_access_tokens with the
# `projects` scope and export it as GITEE_TOKEN. Without a token the script
# still pushes the branch and the tag, and prints the two things left to do.
#
# Usage:
#   scripts/relay-selfhost/publish-to-gitee.sh --dry-run
#   GITEE_TOKEN=... scripts/relay-selfhost/publish-to-gitee.sh \
#       --tag bitfunny-v1.0.9 --assets /tmp/rel109/assets/*
set -euo pipefail

API="${GITEE_API:-https://gitee.com/api/v5}"
PROJECT="${GITEE_PROJECT:-bitfunny-selfhost}"
VISIBILITY="${GITEE_VISIBILITY:-private}"
TAG=""
DRY_RUN=0
ASSETS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --assets) shift; while [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; do ASSETS+=("$1"); shift; done ;;
    --project) PROJECT="$2"; shift 2 ;;
    --public) VISIBILITY="public"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

fail() { echo "error: $*" >&2; exit 1; }

echo "== 解析 Gitee 账号 =="
# `ssh -T` prints "Hi <name>(@<login>)! ..." for an authorised key.
BANNER="$(ssh -o StrictHostKeyChecking=no -o BatchMode=yes -T git@gitee.com 2>&1 || true)"
OWNER="$(printf '%s' "$BANNER" | grep -oE '\(@[A-Za-z0-9_.-]+\)' | tr -d '()@')"
[ -n "$OWNER" ] || fail "本机 SSH 密钥未在 Gitee 授权：$BANNER"
echo "账号: $OWNER"

SSH_URL="git@gitee.com:${OWNER}/${PROJECT}.git"
WEB_URL="https://gitee.com/${OWNER}/${PROJECT}"

echo "== 项目是否存在 =="
EXISTS=0
if git ls-remote "$SSH_URL" >/dev/null 2>&1; then
  EXISTS=1
  echo "已存在: $WEB_URL"
else
  echo "不存在: $WEB_URL"
fi

if [ "$EXISTS" = "0" ] && [ -n "${GITEE_TOKEN:-}" ]; then
  echo "== 通过 API 创建项目 =="
  curl -fsS -X POST "$API/user/repos?access_token=$GITEE_TOKEN" \
    -H 'Content-Type: application/json' \
    -d "$(node -e '
        console.log(JSON.stringify({
          name: process.argv[1],
          path: process.argv[1],
          private: process.argv[2] === "private",
          has_issues: true,
          has_wiki: false,
          auto_init: false,
          description: "OpenBitFun fork that dials a self-hosted Relay endpoint",
        }));' "$PROJECT" "$VISIBILITY")" >/dev/null
  echo "已创建"
  EXISTS=1
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "== dry run: 将执行 =="
  echo "  git push $SSH_URL HEAD:refs/heads/$(git rev-parse --abbrev-ref HEAD)"
  [ -n "$TAG" ] && echo "  git push $SSH_URL refs/tags/$TAG"
  [ ${#ASSETS[@]} -gt 0 ] && printf '  上传附件: %s\n' "${ASSETS[@]}"
  [ "$EXISTS" = "0" ] && echo "  （仓库尚不存在：需要 GITEE_TOKEN 或先在网页建空仓库）"
  exit 0
fi

[ "$EXISTS" = "1" ] || fail "仓库不存在。二选一：设置 GITEE_TOKEN 让脚本建仓，或在 $WEB_URL 手动建一个空仓库（不要初始化 README）后重跑。"

echo "== 推送分支与标签 =="
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
git remote remove gitee 2>/dev/null || true
git remote add gitee "$SSH_URL"
git push gitee "HEAD:refs/heads/$BRANCH" --force
if [ -n "$TAG" ]; then
  git push gitee "refs/tags/$TAG" --force
fi

if [ -z "${GITEE_TOKEN:-}" ]; then
  echo
  echo "已推送代码: $WEB_URL/tree/$BRANCH"
  echo "Release 附件需要 GITEE_TOKEN 才能上传（Gitee 的 release 接口只认令牌）。"
  echo "拿到令牌后重跑同一条命令即可补传附件。"
  exit 0
fi

if [ ${#ASSETS[@]} -eq 0 ]; then
  echo
  echo "代码已推送（未传附件，故未创建 release）。"
  echo "补传附件：GITEE_TOKEN=... $0 --tag $TAG --assets <文件...>"
  exit 0
fi

[ -n "$TAG" ] || fail "上传附件需要 --tag"
echo "== 发布 Release =="
BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT
gh release view "$TAG" --json body -q .body > "$BODY_FILE" 2>/dev/null \
  || printf 'Fork release %s: clients built against the self-hosted Relay.\n' "$TAG" > "$BODY_FILE"

PAYLOAD="$(node -e '
  console.log(JSON.stringify({
    tag_name: process.argv[1],
    name: process.argv[1],
    body: require("fs").readFileSync(process.argv[2], "utf8"),
    target_commitish: process.argv[3],
    prerelease: false,
  }));' "$TAG" "$BODY_FILE" "$BRANCH")"

RESPONSE="$(curl -fsS -X POST "$API/repos/${OWNER}/${PROJECT}/releases?access_token=$GITEE_TOKEN" \
  -H 'Content-Type: application/json' -d "$PAYLOAD" \
  || curl -fsS -X PATCH "$API/repos/${OWNER}/${PROJECT}/releases/tags/${TAG}?access_token=$GITEE_TOKEN" \
       -H 'Content-Type: application/json' -d "$PAYLOAD")"
RELEASE_ID="$(printf '%s' "$RESPONSE" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).id')"
echo "release id: $RELEASE_ID"

for asset in "${ASSETS[@]:-}"; do
  [ -n "$asset" ] || continue
  [ -f "$asset" ] || fail "附件不存在: $asset"
  echo "上传 $(basename "$asset")"
  curl -fsS -X POST "$API/repos/${OWNER}/${PROJECT}/releases/${RELEASE_ID}/attach_files?access_token=$GITEE_TOKEN" \
    -F "file=@$asset" >/dev/null
done

echo "完成: $WEB_URL/releases/tag/$TAG"
