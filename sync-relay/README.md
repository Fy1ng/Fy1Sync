# 好友同步对时中转（sync-relay）

独立于赛程中转（`relay/`）的纯内存轻量 WebSocket 信令服务，供 Fy1Sync「好友同步对时」建房、心跳锚点同步、按需画面指纹转发与手动打标使用。

- 纯内存房间状态，不落盘，不依赖账号体系
- 不记录访问日志、客户端 IP、房间码或昵称
- 关闭 WebSocket `perMessageDeflate`，限制单消息上限 `256 KiB`
- 协议版本随路径 `/v1/sync` 与首包 `hello.protocolVersion` 协商，不兼容返回 `protocol-unsupported` 并以 `4001` 断开

## 接口

- `GET /healthz` / `HEAD /healthz`：返回 `{ ok, protocolVersion, rooms, connections }`，`Cache-Control: no-store`
- `WS /v1/sync`：协议版本 1 房间信令通道

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `SYNC_RELAY_HOST` | `127.0.0.1` | 监听地址（容器内为 `0.0.0.0`，宿主机仅发布回环） |
| `SYNC_RELAY_PORT` | `5082` | 监听端口（测试可设为 `0`） |
| `SYNC_RELAY_TRUST_PROXY` | `false` | 仅当部署在受信任反向代理之后时设为 `1`/`true`，用于读取反代追加的客户端地址做限流 |
| `SYNC_RELAY_TAG` | `latest` | Compose 镜像标签 |

客户端默认连 `wss://sync.fy1ng.cn/v1/sync`（占位），开发或自托管可通过环境变量 `FY1SYNC_SYNC_RELAY` 覆盖（仅允许 `wss://` 或本地环回 `ws://127.0.0.1:<port>` / `ws://localhost:<port>`）。

## 本地构建与验证

```powershell
npm run build:sync-relay
npx vitest run --project server sync-relay
```

单文件产物为 `dist/sync-relay/sync-relay.cjs`，仅依赖 Node 24 内置模块，不含原生可选依赖。
