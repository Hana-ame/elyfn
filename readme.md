# elyfn — 轻量级自托管 JS/TS 函数引擎（v2.4.2）

**elyfn** 面向「**开发者独占上传与管理权限、调用方仅通过受控接口执行**」的自托管 FaaS 场景，提供读写权限分离、双池并发与内存保护、同步与后台异步任务、4 级降级 TypeScript 编译、内置可视化开发控制台（`/manage`）以及串行化原子热更新，支持 **Docker**、**Linux / macOS / Windows** 与 **Android Termux** 部署。

## 核心特性

* **读写权限严格分离**：`ELYFN_ADMIN_KEY` 保护上传、删除、列表与源码下载；`ELYFN_EXEC_KEY` 独立控制 `/catalog`、`/jobs` 与 `POST` 函数调用（留空则允许公开调用，`ADMIN_KEY` 同时具备执行权限）。
* **双池并发与 Worker 隔离**：公网执行（`ELYFN_MAX_CONCURRENCY`，默认 `8`）与管理员上传测试（`ELYFN_MAX_TEST_CONCURRENCY`，默认 `2`）使用独立并发池，避免公网打满饿死部署操作；每个 Worker 受 V8 老生代内存上限（默认 `64MB`）、超时强杀（`504`）与请求体大小限制（`413`）保护，并默认剥离宿主敏感环境变量（通过 `ELYFN_WORKER_ENV_ALLOW` 白名单按需放行，Windows 下大小写无关匹配）。
* **同步执行与后台异步任务**：常规 `POST /:folder/:fn` 同步返回 JSON；携带 `?async=1` 或 `X-Elyfn-Async: 1` 立即返回 `202` 与 `jobId`，通过 `GET /jobs/:id` 轮询执行状态与结果。
* **串行化原子热更新**：按函数名加锁防止并发写/删竞态；先写入同目录临时文件并在隔离测试池跑通 `testCases`（`util.isDeepStrictEqual`），失败自动回滚不污染线上版本；支持 `SIGTERM` / `SIGINT` 优雅停机并清理临时文件。
* **4 级 TypeScript 编译降级链**：依次尝试 `esbuild (npm)` → 系统 `esbuild` CLI（兼容 Termux pkg 与 Windows `.cmd`）→ `esbuild-wasm` → Node.js 内置 `stripTypeScriptTypes`（第 4 级仅擦除类型，需使用 `module.exports`）。
* **内置开发者控制台（`/manage`）**：零构建单页 HTML 外壳（零密钥内嵌，浏览器端输入 `ELYFN_ADMIN_KEY`），内置 `agy` / `pi` / `gh` 等跨平台启动模板，支持在线编辑、测试、部署与删除。

## API 端点一览

目录名与函数/文件名仅允许 `[a-zA-Z0-9_-]+`，源码文件扩展名支持 `.js` / `.ts`。

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/` | 无 | 引擎存活与状态 JSON |
| `GET` | `/catalog` | `ELYFN_EXEC_KEY`（未配置则公开） | 已部署可调用函数的只读目录（不含源码） |
| `GET` | `/jobs`、`GET /jobs/:id` | `ELYFN_EXEC_KEY`（未配置则公开） | 列出最近异步任务或轮询单个任务状态与结果 |
| `POST` | `/:folder/:fn`（可带或不带 `.js`/`.ts`） | `ELYFN_EXEC_KEY`（未配置则公开） | 执行导出函数 `main(payload)`；加 `?async=1` 或 `X-Elyfn-Async: 1` 走异步任务 |
| `GET` | `/manage`、`/manage/` | 无（仅 HTML 外壳） | 可视化开发控制台 |
| `GET` | `/manage/list` | `ELYFN_ADMIN_KEY` | 列出所有目录与已部署 `.js` 模块 |
| `PUT` | `/:folder/:file.{js,ts}` | `ELYFN_ADMIN_KEY` | 上传 multipart `file`、编译并校验 `testCases` 后原子上线 |
| `GET` | `/:folder/:file.{js,ts}` | `ELYFN_ADMIN_KEY` | 下载已存储的函数源码 |
| `DELETE` | `/manage/:folder/:fn` | `ELYFN_ADMIN_KEY` | 原子删除编译产物与源码并即时下线 |

## 部署方式

### 方式一：Docker 部署（推荐）

```bash
cp .env.example .env
# 编辑 .env，设置强随机 ELYFN_ADMIN_KEY
docker compose up -d --build
```

* 默认使用命名卷 `elyfn_functions` 挂载 `/app/functions`（UID 1000 / `node`），开启非 root 运行、只读根文件系统、禁用 Linux Capabilities、512MB 内存 / 1 CPU 限制，仅绑定 `127.0.0.1:3000:3000` 供反代转发。
* 如改用宿主机目录挂载，请先执行 `mkdir -p functions && chown 1000:1000 functions`。

### 方式二：常规宿主机部署（Linux / macOS / Windows，Node.js ≥ 18）

```bash
cp .env.example .env
# 编辑 .env，设置 ELYFN_ADMIN_KEY
npm install --omit=dev
npm start
```

Linux 后台常驻可直接使用 [`deploy/elyfn.service`](deploy/elyfn.service)：

```bash
sudo mkdir -p /opt/elyfn/functions && sudo chown -R www-data:www-data /opt/elyfn/functions
sudo cp deploy/elyfn.service /etc/systemd/system/elyfn.service
sudo systemctl daemon-reload && sudo systemctl enable --now elyfn
```

### 方式三：Android Termux 部署

```bash
pkg update && pkg upgrade
pkg install nodejs-lts esbuild tmux

cp .env.example .env
# 建议调低并发与单 Worker 内存，防止 Android 后台查杀：
# ELYFN_ADMIN_KEY=your-strong-secret
# ELYFN_MAX_CONCURRENCY=2
# ELYFN_MAX_WORKER_MEM_MB=32

npm install --omit=dev
termux-wake-lock
tmux new -s elyfn
npm start
```

## 使用示例

```bash
# 1. 上传函数（JS / TS，需 ADMIN_KEY）
curl -X PUT \
  -H "Authorization: Bearer $ELYFN_ADMIN_KEY" \
  -F "file=@examples/square.js" \
  http://127.0.0.1:3000/math/square.js

curl -X PUT \
  -H "Authorization: Bearer $ELYFN_ADMIN_KEY" \
  -F "file=@examples/greet.ts" \
  http://127.0.0.1:3000/demo/greet.ts

# 2. 查看只读函数目录与同步调用
curl http://127.0.0.1:3000/catalog
curl -X POST -H "Content-Type: application/json" -d '{"x": 5}' http://127.0.0.1:3000/math/square

# 3. 后台异步执行与轮询结果
curl -X POST -H "Content-Type: application/json" -d '{"x": 5}' "http://127.0.0.1:3000/math/square?async=1"
curl http://127.0.0.1:3000/jobs/<jobId>

# 4. 管理列表、源码下载与删除（需 ADMIN_KEY）
curl -H "Authorization: Bearer $ELYFN_ADMIN_KEY" http://127.0.0.1:3000/manage/list
curl -H "Authorization: Bearer $ELYFN_ADMIN_KEY" -O http://127.0.0.1:3000/demo/greet.ts
curl -X DELETE -H "Authorization: Bearer $ELYFN_ADMIN_KEY" http://127.0.0.1:3000/manage/demo/greet
```

## 环境变量配置（`.env`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ELYFN_ADDR` | 空 | 合并监听地址（`ip:port` 或 `[ipv6]:port`，优先级高于 `ELYFN_HOST`/`ELYFN_PORT`） |
| `ELYFN_HOST` / `ELYFN_PORT` | `0.0.0.0` / `3000` | 监听地址与端口 |
| `ELYFN_SOCKET` / `ELYFN_SOCKET_MODE` | 空 / `0660` | 可选 Unix Domain Socket 路径与权限（设置后替代 TCP 监听） |
| `ELYFN_ADMIN_KEY` | `change-me-admin-secret` | 写与管理权限密钥（生产必填） |
| `ELYFN_EXEC_KEY` | 空（公开调用） | `/catalog`、`/jobs` 与 `POST` 执行鉴权密钥 |
| `ELYFN_CORS_ORIGIN` | `*` | CORS 允许源（生产可收紧为指定 Origin） |
| `ELYFN_WORKER_ENV_ALLOW` | 空 | 放行给 Worker 的宿主机环境变量白名单（逗号分隔） |
| `ELYFN_BASE_DIR` | `<项目根>/functions` | 函数存储目录 |
| `ELYFN_MAX_CONCURRENCY` | `8` | 公网执行 Worker 最大并发数（超限返回 `429`） |
| `ELYFN_MAX_TEST_CONCURRENCY` | `2` | 管理员上传测试 Worker 最大并发数 |
| `ELYFN_MAX_WORKER_MEM_MB` | `64` | 单 Worker 老生代内存上限（MB） |
| `ELYFN_TIMEOUT_MS` | `5000` | 单次同步执行超时时间（毫秒） |
| `ELYFN_ASYNC_TIMEOUT_MS` | `300000` | 后台异步任务超时时间（毫秒） |
| `ELYFN_JOB_TTL_MS` / `ELYFN_MAX_JOBS` | `1800000` / `200` | 已完成异步任务内存保留时长（毫秒）与最大条数 |
| `ELYFN_MAX_FILE_SIZE` / `ELYFN_MAX_BODY_SIZE` | `2097152` / `1048576` | 上传源码上限（2MB）与 POST 请求体上限（1MB） |
| `AGY_PATH` / `PI_PATH` / `GH_CLI_PATH` | 空 | 可选外部 CLI 路径覆盖 |

> `.env` 解析基于 `__dirname` 自动定位项目根目录，系统环境变量与 Docker `env_file` 优先级更高；行内注释要求 `#` 前有空白（如 `MAX=8 # 说明`），未加空格的 `#` 视为值的一部分。

## 测试与验证

```bash
npm test               # 运行 node:test 回归测试（tests/elyfn.test.js）
npm run test:mutation  # 运行安全与配置不变量变异校验（scripts/security-mutations.mjs）
```

## Atlas Workshop 生态

本仓库可独立运行，也可作为 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 的内置或宿主机外置（`host-elyfn`）函数引擎，配合 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)、[**pi-runner**](https://github.com/Hana-ame/pi-runner)、[**git-gateway**](https://github.com/Hana-ame/git-gateway) 与 [**s3proxy**](https://github.com/Hana-ame/s3proxy) 协同使用。
