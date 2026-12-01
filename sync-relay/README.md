# 好友同步对时中转（sync-relay）

独立于赛程中转（`relay/`）的纯内存轻量 WebSocket 信令服务，供 Fy1Sync「好友同步对时」建房、心跳锚点同步、按需转发画面或音频指纹与手动打标使用。

好友匹配默认使用画面。新版中继在 `welcome` 中声明 `audioFingerprint: true`，双方都选择「音频匹配」后才交换参考流的频谱变化指纹和媒体时间。原始声音留在各自的客户端。旧版中继仍可用于画面匹配。

- 纯内存房间状态，不落盘，不依赖账号体系
- 不记录访问日志、客户端 IP、房间码或昵称
- 关闭 WebSocket `perMessageDeflate`，单消息上限 `256 KiB`，按连接及客户端 IP 限制入站消息频率
- 房间最长存续 12 小时，到期时通知在线成员退出
- 协议版本随路径 `/v1/sync` 与首包 `hello.protocolVersion` 协商，不兼容返回 `protocol-unsupported` 并以 `4001` 断开

## 接口

- `GET /healthz` / `HEAD /healthz`：返回 `{ ok, protocolVersion, rooms, connections }`，`Cache-Control: no-store`
- `WS /v1/sync`：协议版本 1 房间信令通道

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `SYNC_RELAY_HOST` | `127.0.0.1` | 直接运行时的监听地址。Compose 容器内默认监听 `0.0.0.0`，宿主机仅发布到 `127.0.0.1`。如需覆盖容器内地址，需允许宿主机通过发布端口访问。 |
| `SYNC_RELAY_PORT` | `5082` | 监听端口。Compose 的容器端口、宿主机端口与健康检查使用同一值。直接运行时可设为 `0` 以分配测试端口。 |
| `SYNC_RELAY_TRUST_PROXY` | `false` | 设为 `true` 或 `1` 时，根据可信反代提供的真实客户端地址执行每 IP 限流。 |
| `SYNC_RELAY_TAG` | `latest` | Compose 镜像标签。 |

Compose 从宿主环境或 `.env` 读取上述变量。**仅当中继严格绑定在回环地址或隔离内网，并且只有受信任的反向代理能够访问中继时，才开启 `SYNC_RELAY_TRUST_PROXY=true`。** 在 Compose 中保留宿主机端口的回环绑定，并限制同一 Docker 网络内对中继的直接访问。反向代理必须覆盖客户端提供的转发头，或在 `X-Forwarded-For` 最右侧追加真实客户端地址。使用 `X-Real-IP` 时，代理必须覆盖该头。经反代访问且未开启此项时，所有客户端共享代理 IP 的连接、建房和消息限额。

正式域名上的反代和环境变量需由部署方核查。确认满足上述隔离条件后，可在部署环境中设置此项并重新创建容器。

正式中继域名为 `friend.fy1ng.cn`，客户端默认连接 `wss://friend.fy1ng.cn/v1/sync`。开发或自托管可通过环境变量 `FY1SYNC_SYNC_RELAY` 覆盖（仅允许 `wss://` 或本地环回 `ws://127.0.0.1:<port>` / `ws://localhost:<port>`）。

## 本地构建与验证

```powershell
npm run build:sync-relay
npx vitest run --configLoader runner --no-cache --project server sync-relay
```

单文件产物为 `dist/sync-relay/sync-relay.cjs`，仅依赖 Node 24 内置模块，不含原生可选依赖。
