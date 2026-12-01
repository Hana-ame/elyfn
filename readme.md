# elyfn — 轻量级自托管 JS/TS 函数引擎（v2.4.2）

**elyfn** 面向「**开发者独占上传与管理权限、调用方仅通过受控接口执行**」的自托管 FaaS 场景，提供读写权限分离、双池并发与内存保护、同步与后台异步任务、4 级降级 TypeScript 编译、内置可视化开发控制台（`/manage`）以及串行化原子热更新，支持 **Docker**、**Linux / macOS / Windows** 与 **Android Termux** 部署。

## 完整路由与访问权限总览

目录名与函数/文件名仅允许 `[a-zA-Z0-9_-]+`，源码文件扩展名支持 `.js` / `.ts`。下表按 **匿名 Client**、**带 Auth（`ELYFN_EXEC_KEY`）**、**Admin（`ELYFN_ADMIN_KEY`）** 三档权限标出全部端点：

| 方法 | 路径 | 访问权限 | 鉴权凭据 / 条件 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/` | **匿名 Client** | 无 | 引擎存活与状态 JSON |
| `GET` | `/manage`、`/manage/` | **匿名 Client（仅 HTML 外壳）** | 无（浏览器端输入 `ELYFN_ADMIN_KEY`） | 可视化开发控制台页面（零密钥内嵌） |
| `GET` | `/catalog` | **带 Auth**（未设 `ELYFN_EXEC_KEY` 时匿名） | `Authorization: Bearer <ELYFN_EXEC_KEY>`（`ADMIN_KEY` 通用） | 已部署可调用函数的只读目录（不含源码） |
| `GET` | `/jobs` | **Admin** | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 列出最近异步任务（仅管理员，防止 `EXEC_KEY` 留空时跨用户列举） |
| `GET` | `/jobs/:id` | **带 Auth**（未设 `ELYFN_EXEC_KEY` 时匿名） | `Authorization: Bearer <ELYFN_EXEC_KEY>`（`ADMIN_KEY` 通用） | 轮询单个异步任务状态与结果 |
| `POST` | `/:folder/:fn`（可带或不带 `.js`/`.ts`） | **带 Auth**（未设 `ELYFN_EXEC_KEY` 时匿名） | `Authorization: Bearer <ELYFN_EXEC_KEY>`（`ADMIN_KEY` 通用） | 在受限 `worker_threads` 池中执行 `main(payload)`；加 `?async=1` 或 `X-Elyfn-Async: 1` 走异步 |
| `GET` | `/manage/list` | **Admin** | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 列出所有目录与已部署 `.js` 模块 |
| `PUT` | `/:folder/:file.{js,ts}` | **Admin** | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 上传 multipart `file`、编译并校验 `testCases` 后原子上线（失败回滚） |
| `GET` | `/:folder/:file.{js,ts}` | **Admin** | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 下载已存储的函数源码 |
| `DELETE` | `/manage/:folder/:fn` | **Admin** | `Authorization: Bearer <ELYFN_ADMIN_KEY>` | 原子删除编译产物与源码并即时下线 |

## 核心特性

* **读写权限严格分离**：`ELYFN_ADMIN_KEY` 保护上传、删除、`/jobs` 任务列表与源码下载；`ELYFN_EXEC_KEY` 独立控制 `/catalog`、`/jobs/:id` 与 `POST` 函数调用（留空则允许公开调用，`ADMIN_KEY` 同时具备执行权限）。
* **双池并发与 Worker 隔离**：公网执行（`ELYFN_MAX_CONCURRENCY`，默认 `8`）与管理员上传测试（`ELYFN_MAX_TEST_CONCURRENCY`，默认 `2`）使用独立并发池，避免公网打满饿死部署操作；每个 Worker 受 V8 老生代内存上限（默认 `64MB`）、超时强杀（`504`）与请求体大小限制（`413`）保护，并默认剥离宿主敏感环境变量（通过 `ELYFN_WORKER_ENV_ALLOW` 白名单按需放行，Windows 下大小写无关匹配）。
* **同步执行与后台异步任务**：常规 `POST /:folder/:fn` 同步返回 JSON；携带 `?async=1` 或 `X-Elyfn-Async: 1` 立即返回 `202` 与 `jobId`，通过 `GET /jobs/:id` 轮询执行状态与结果。
* **串行化原子热更新**：按函数名加锁防止并发写/删竞态；先写入同目录临时文件并在隔离测试池跑通 `testCases`（`util.isDeepStrictEqual`），失败自动回滚不污染线上版本；支持 `SIGTERM` / `SIGINT` 优雅停机并清理临时文件。
* **4 级 TypeScript 编译降级链**：依次尝试 `esbuild (npm)` → 系统 `esbuild` CLI（兼容 Termux pkg 与 Windows `.cmd`）→ `esbuild-wasm` → Node.js 内置 `stripTypeScriptTypes`（第 4 级仅擦除类型，需使用 `module.exports`）。

## 部署方式

### 方式一：Docker 部署（推荐）

```bash
cp .env.example .env
# 编辑 .env，设置强随机 ELYFN_ADMIN_KEY
docker compose up -d --build
```

### 方式二：常规宿主机部署（Linux / macOS / Windows，Node.js ≥ 18）

```bash
cp .env.example .env
# 编辑 .env，设置 ELYFN_ADMIN_KEY
npm install --omit=dev
npm start
```

### 方式三：Android Termux 部署

```bash
pkg update && pkg upgrade && pkg install nodejs-lts esbuild tmux
cp .env.example .env
# 建议调低并发与单 Worker 内存：ELYFN_MAX_CONCURRENCY=2, ELYFN_MAX_WORKER_MEM_MB=32
npm install --omit=dev && termux-wake-lock && npm start
```

## 环境变量配置（`.env`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ELYFN_ADDR` / `ELYFN_HOST` / `ELYFN_PORT` | `0.0.0.0:3000` | 监听地址（`ELYFN_ADDR` 优先级更高） |
| `ELYFN_SOCKET` / `ELYFN_SOCKET_MODE` | 空 / `0660` | 可选 Unix Domain Socket 路径与权限 |
| `ELYFN_ADMIN_KEY` | `change-me-admin-secret` | 写与管理权限密钥（生产必填） |
| `ELYFN_EXEC_KEY` | 空（公开调用） | `/catalog`、`/jobs/:id` 与 `POST` 执行鉴权密钥（`/jobs` 列表需 `ELYFN_ADMIN_KEY`） |
| `ELYFN_CORS_ORIGIN` | `*` | CORS 允许源 |
| `ELYFN_WORKER_ENV_ALLOW` | 空 | 放行给 Worker 的宿主机环境变量白名单（逗号分隔） |
| `ELYFN_BASE_DIR` | `<项目根>/functions` | 函数存储目录 |
| `ELYFN_MAX_CONCURRENCY` / `ELYFN_MAX_TEST_CONCURRENCY` | `8` / `2` | 公网执行与上传测试 Worker 最大并发数 |
| `ELYFN_MAX_WORKER_MEM_MB` / `ELYFN_TIMEOUT_MS` | `64` / `5000` | 单 Worker 内存上限（MB）与同步超时（毫秒） |
| `ELYFN_ASYNC_TIMEOUT_MS` / `ELYFN_JOB_TTL_MS` / `ELYFN_MAX_JOBS` | `300000` / `1800000` / `200` | 异步任务超时、保留时长与最大条数 |

## 测试与验证

```bash
npm test               # 运行 node:test 回归测试（tests/elyfn.test.js）
npm run test:mutation  # 运行安全与配置不变量变异校验（scripts/security-mutations.mjs）
```

## Atlas Workshop 生态

本仓库可独立运行，也可作为 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 的内置或宿主机外置（`host-elyfn`）函数引擎，配合 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)、[**pi-runner**](https://github.com/Hana-ame/pi-runner)、[**git-gateway**](https://github.com/Hana-ame/git-gateway) 与 [**s3proxy**](https://github.com/Hana-ame/s3proxy) 协同使用。
