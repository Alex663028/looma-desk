# looma-node

把一台常在线机器（旧手机、树莓派、NAS、闲置 PC）变成 looma 可治理的远程 MCP 节点。
零依赖，Node.js 18+ 即可运行；与 looma 的 MCP over HTTP 客户端协议兼容。

Turn an always-on machine into a governable remote MCP node for looma.
Zero dependencies, Node.js 18+, speaks Streamable HTTP MCP.

## 快速开始

```sh
node looma-node.mjs --init            # 生成 looma-node.json，打印一次 Bearer token
node looma-node.mjs                   # 启动，默认监听 127.0.0.1:8765
```

`--init` 只打印一次 token，请当密码保管；配置文件以 0600 权限写入，且不会覆盖已有配置。

在 looma 里添加 MCP server：传输选 HTTP，URL 填 `http://<节点地址>:8765/mcp`，
headers 填 `{"authorization": "Bearer <token>"}`。looma 侧的默认拒绝授权、
破坏性工具审批和审计与本地 server 完全一致。

## 部署

目标机只需 Node >= 18。Alpine：`apk add nodejs`；Debian：`apt install nodejs`。
零依赖、无原生模块，musl 上不用编译任何东西。

三种安装方式：

```sh
# 1) tarball（推荐）：解包后运行安装脚本
tar xzf looma-node-<version>.tar.gz && cd looma-node-<version>
sh install.sh                    # 默认装到 /opt/looma-node，需 root
# 或免 root：PREFIX=$HOME/looma-node sh install.sh

# 2) git clone
git clone <looma-desk 仓库> && cd looma-desk/node && sh install.sh

# 3) 手动拷贝：把 node/ 整个目录拷到目标机，node looma-node.mjs --init 即可
```

`install.sh` 幂等：复制代码、建数据目录、没有配置时 `--init` 生成
（打印一次 token），已有配置和数据永不覆盖。升级 = 用新 tarball
重跑 `install.sh`（配置和数据目录保留）；卸载 = 删掉安装目录并注销服务。

注册为服务（三选一，文件都在 `deploy/`，配置路径约定
`/opt/looma-node/looma-node.json`）：

- systemd：`deploy/looma-node.service`（专用用户、Restart=on-failure、
  ProtectSystem 加固；文件头有安装命令）
- OpenRC（Alpine）：`deploy/looma-node.openrc` → `/etc/init.d/looma-node`
- leinit.d（无 init 系统的旧手机 Alpine）：`deploy/50-looma-node.sh`
  → `/etc/leinit.d/`，后台启动、防重复、日志落文件

安装后验证：

```sh
# 无 token 必须是 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8765/mcp -d '{}'
# 带 token initialize 应成功（返回 serverInfo looma-node）
curl -s -X POST http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer <token>" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

## 工具组（默认只开 system）

| 工具 | 说明 | 标注 |
|---|---|---|
| `system.status` | 主机名、OS、运行时长、负载、CPU、内存、磁盘 | 只读 |
| `files.list` / `files.read` | 限定根目录内列目录/读文件（大小上限） | 只读 |
| `files.write` | 限定根目录内写文件（拒绝符号链接） | 破坏性，需审批 |
| `schedule.list` | 列定时任务及上次结果 | 只读 |
| `schedule.add` / `schedule.remove` | cron 五字段定时任务，只跑白名单命令、无 shell | 破坏性，需审批 |
| `ha.states` | Home Assistant 实体状态（可按 domain 过滤） | 只读 |
| `ha.call_service` | 调用 HA 服务 | 破坏性，需审批 |

工具组在配置 `tools` 里逐组开启；`files`/`schedule`/`ha` 默认关闭。
`ha` 组需要配置 HA 地址和长期访问令牌（HA 个人资料页创建），未配置时工具不存在。

## 配置要点

见 `config.example.json`。关键字段：

- `listen.host` 默认 `127.0.0.1`。要让局域网里的 looma 连上，改成节点局域网 IP
  或 `0.0.0.0`（启动时会警告）。跨网访问请走 Tailscale/EasyTier 等 VPN，不要把端口暴露公网。
- `ipAllowlist` 可选，只允许列出的来源 IP。
- `files.root` 是文件工具的唯一活动范围；`../` 穿越和符号链接逃逸都会被拒绝。
- `schedule.commands` 是命令白名单：名字 → 绝对路径 + 固定参数；
  `allowExtraArgs` 默认关，开启后调用方参数仍逐个校验且不经过 shell。
- `dataDir` 存放审计日志（`audit.jsonl`，参数只记哈希）和定时任务持久化。

## 安全模型

- 所有请求必须带 Bearer token，常量时间比较；无/错 token 一律返回相同的 401，
  不泄漏失败原因，拒绝记录进审计日志。
- 请求体上限 256KB，请求超时 30 秒；工具响应有大小上限。
- 审计日志 JSONL 落盘并按大小轮转，记录时间、工具、参数哈希、结果和耗时，
  不记录参数明文（文件内容、HA 数据不会进日志）。
- 节点不做 TLS：token 在链路上是明文。只在可信网络（LAN/VPN）内使用，
  跨网请用 VPN 或反向代理加 TLS。

## 限制（诚实标注）

- v0.1 是演示级：旧手机（如刷 Alpine 的 Le Max2）能跑，但电池/内核老旧，
  长期主力节点建议树莓派、NAS 或闲置 PC。
- 无 OAuth、无多用户、无 TLS 内置；一个 token 就是全部凭据，泄漏请改配置换 token。
- 定时任务在进程内调度，守护进程停机期间错过的任务不会补跑。
- HA 转发走 REST 而非 HA 官方 MCP；只做状态查询和服务调用，不做设备管理。
- 不打包单文件二进制：目标机需要 Node >= 18（零依赖，无原生模块，
  musl/Alpine 没问题）。
