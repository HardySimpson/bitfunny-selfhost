# 自建中继 fork 手册

这个仓库是 OpenBitFun 上游的 fork，只做一件事：把客户端烧入的中继地址换成
运营方自己的 Relay，同时保持与上游可合并。产品身份（名称、包名、数据目录）来自
`products/bitfunny/product.jsonc`，其余没有别的改动。

## 改的是哪三处

| 位置 | 作用 |
|---|---|
| `scripts/relay-selfhost/apply-relay-origin.mjs` | 把 `remote.openbitfun.com` 换成 `--host` 指定的域名，覆盖桌面 Rust、web-ui、mobile-web、KMP、鸿蒙五处常量 |
| `scripts/relay-selfhost/apply-brand.mjs` | 把硬编码文案里的上游产品名换成 fork 名（URL 与产品身份字段不动，避免两套机制写同一字段） |
| `deploy/relay-v1/` | 上游给出的 Relay Compose 模板，服务器上的项目由它派生 |

两个脚本都支持 `--check` 与 `--revert`，注入只发生在构建期，**不要提交注入结果**：
构建结束后先 `--revert` 再 `git status` 确认干净。

身份体系仍指向上游 `auth.openbitfun.com`，因此账号、GitHub 登录、市场登录都不需要
自建 OAuth 应用。只有想彻底自持身份域时才需要同时替换 `IDENTITY_ME_URL` 与
`DEFAULT_ACCOUNT_API_URL`。

## 构建客户端

前置：Node 22 + pnpm 10、**rustc 1.99.1**、bun、`patchelf` + `rpm`（Linux 打包）。
rustc 1.100 会因类型推断改动（rust-lang/rust#148922）让第三方 `screenshots v0.8.10`
编译失败，因此工具链必须钉住。

```bash
PATH="$HOME/.bun/bin:$PATH" NODE_OPTIONS=--max-old-space-size=6144 \
  node scripts/desktop-tauri-build.mjs -- \
    --target x86_64-unknown-linux-gnu \
    --bundles deb,appimage \
    --product-config products/bitfunny/product.jsonc
```

- `NODE_OPTIONS` 不能省：web 前端打包在默认堆大小下会 `Ineffective mark-compacts` 崩溃。
- 每个产品配置有独立的 `CARGO_TARGET_DIR`（`target/.product-cache/<hash>/desktop`）。
  首次全量在 4 核 / 8G 上约 14 小时，其中 `openbitfun-core`、`openbitfun-desktop`
  各自要 2 小时以上，最终二进制再 3~4 小时（fat LTO + `codegen-units=1`）。
- 只要前端重建一次，嵌入资源的 app crate 就会失效，再跑一遍是 1.5 小时起步。
  所以发布前把要打的 bundle 一次列全，不要分批跑。
- **已知问题**：Tauri 的 RPM 打包器在本机会在写出任何文件前挂起（strace 显示线程
  全 idle、无子进程；同一二进制的 deb 与 AppImage 打包均正常）。发版时不提供
  `.rpm`，Fedora/openSUSE 用户用 AppImage。

手机端：上游 1.0.13 起把 Android / iOS / 鸿蒙 原生工程迁到了独立仓库
`openBitFun/OpenBitFun-Mobile` 的 `1.0.0-backup` 分支。在该仓库里把
`remote.openbitfun.com` 替换为运营方域名、改 `strings.xml` 的 `app_name`，
再用 `stamp-mobile-version.mjs --root <mobile 仓库> --platform android|ios --version <版本>`
打版本号；Android 走 `src/apps/mobile/android` 的标准 Gradle 构建，debug keystore
即可分发。iOS 用 `scripts/relay-selfhost/build-ios.sh` 产出未签名 ipa，签名由用户侧完成。

## 部署中继

服务器上是独立的 Compose 项目 `/srv/selfhost-relay`（`compose.yml` +
`compose.pages.yml`），`.env` 关键键：

| 键 | 说明 |
|---|---|
| `RELAY_IMAGE` | 运行的镜像标签；切换版本改这里再 `docker compose up -d` |
| `RELAY_PUBLIC_ORIGIN` / `RELAY_PAGE_PUBLIC_ORIGIN` | 中继与页面公开域名，缺了返回 503 |
| `RELAY_PAGE_PUBLIC_BASE_URL` / `RELAY_PAGE_AUTH_BASE_URL` | 页面内容与登录页的地址 |

- 容器只监听 `127.0.0.1:19702`。Caddy 在 `www.teachoice.net` 上同时反代
  `/relay/*`（1.0.13 起的端点 `/relay?v=1.0.10`）和旧的 `/v/1.0.2/*`；两个前缀
  都先被 `handle_path` 剥掉再交给同一个 Relay 进程，老客户端凭据继续可用。
- 镜像在 GHCR 上是私有的，服务器拉不动：CI 产出 `relay-image-*.tar.gz` 后
  `gunzip -c <tar.gz> | ssh <host> 'docker load'`，再把 `RELAY_IMAGE` 指到加载出来的
  标签。
- `data` / `assets` 目录必须归 UID/GID **10001**，不要复用旧版本目录。
- **控制端 UI 不在镜像里**：`/srv/selfhost-relay/static` 挂到容器的 `/app/static`，
  内容必须是发布包里 `mobile-web-*.tar.gz` 解压出来的同一份 dist。升级客户端版本时
  忘了换它，手机连的还是旧界面（本次就踩到：11-04 的 1.0.8 构建一直在服务）。
  换法：`rsync -a --delete <new dist>/ static/`，再 `chown -R 1001:1001`。

## 发布

```bash
# GitHub
GH_TOKEN="$(cat ~/.config/bitfunny-gh/token)" \
  gh release create <tag> --repo HardySimpson/bitfunny-selfhost \
  --title "..." --notes-file notes.md assets/*

# Gitee（SSH 推送 + REST 建 release/传附件）
GITEE_TOKEN=... scripts/relay-selfhost/publish-to-gitee.sh \
  --project openbitfun-selfhost --tag <tag> --assets assets/*
```

Gitee 的 Release 附件有**单文件 100 MB 上限**，桌面安装包（deb 150 MB、dmg 120 MB+、
exe 117 MB）只能挂 GitHub；Gitee 那侧的 release 说明里要写清楚这点。

自建中继**不影响**开源许可，但 `OpenBitFun` 名称与 logo 是上游品牌资产：对外公开分发
二进制前应换成自己的名字与图标，`apply-brand.mjs` 就是做这件事的。

## 验收

```bash
cargo test -p openbitfun-relay-service            # 126 passed
node scripts/relay-selfhost/accept-relay.mjs \
  --base-url https://www.teachoice.net/relay --expect-pages enabled \
  --page-auth-origin https://www.teachoice.net --page-public-origin https://teachoice.net
node scripts/relay-selfhost/verify-page-preconditions.mjs \
  --base-url https://www.teachoice.net/v/1.0.2 --token-file session.json
```

`verify-page-preconditions.mjs` 需要一次真正登录过的令牌：向
`POST /api/auth/github/start` 取票，把返回的 `authorizationUrl` 交给账号持有人点开
授权，再轮询 `POST /api/auth/github/poll` 换 token（票据 20 分钟内有效）。这一步是
唯一无法自动化的验收项。

登录不可用（例如只是验证镜像）时，可以直接对**发布的镜像**验证 Pages 能力，令牌由
本地库注入，绕开 GitHub：

```bash
docker load -i relay-image-*.tar.gz
docker run -d --name relay-verify -p 127.0.0.1:19800:19702 \
  -e RELAY_PORT=19702 -e RELAY_DB_PATH=/app/data/relay.db -e RELAY_ASSET_DIR=/app/static \
  -e RELAY_PUBLIC_ORIGIN=http://127.0.0.1:19800 -e RELAY_AUTH_ORIGIN=http://127.0.0.1:19800 \
  -e RELAY_PAGE_PUBLIC_ORIGIN=http://127.0.0.1:19801 \
  -e RELAY_PAGE_PUBLIC_BASE_URL=http://127.0.0.1:19801 \
  -e RELAY_PAGE_AUTH_BASE_URL=http://127.0.0.1:19800 \
  -v /tmp/rv/data:/app/data -v /tmp/rv/static:/app/static <image>
```

容器首次启动会建库，然后往 `/tmp/rv/data/relay.db` 插一行设备令牌（令牌必须是 64 位
小写十六进制，否则 `is_valid_auth_token` 直接判无效，表现为 401）：
`users(user_id,username,created_at,updated_at)`、`devices(device_id,user_id,…)`、
`auth_tokens(token,user_id,device_id,token_kind='device',expires_at)`。

断言两条：

```bash
# 能力位：1.0.9 客户端更新已发布页面时要求它为 true
curl -sS -X POST http://127.0.0.1:19800/api/pages/check-files \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"slug":"p","upload_id":"<32 hex>","create":true,"files":[{"path":"index.html","hash":"<64 hex>","size":12}]}'
# → {"freeze_idempotency_supported":true,"metadata_preconditions_supported":true,…}

# 过期前置条件：给出的 generation 与库里不一致时必须 409，而不是静默放过
curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:19800/api/pages/check-files \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"slug":"p","upload_id":"<32 hex>","expected_generation":"<32 hex>","create":false,
       "files":[{"path":"index.html","hash":"<64 hex>","size":12}]}'
# → 409
```

这两条正是 1.0.8 → 1.0.9 修的东西，发版前值得各跑一次。

