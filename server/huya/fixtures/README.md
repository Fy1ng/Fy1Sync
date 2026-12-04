# 虎牙发弹幕脱敏离线协议夹具说明

`huya-send-fixtures.json` 仅包含合成标识（`room=660000`、`uid=54321`、`topSid=100001`、`subSid=100002`、`presenterUid=100003`）与手工按 TARS 线协议构造的独立十六进制响应向量，不含任何真实账号、真实房间或线上抓包敏感数据。

## 协议一手参考依据

1. **TARS 线协议与默认零值语义**
   - TarsCloud Protocol Spec: `https://tarscloud.github.io/TarsDocs_en/base/tars-protocol.html`（§1.4.3 / §2.1.2）
   - `TarsCloud/TarsCpp@f3f7ad86320ad12b0e0850fb7d23ff86efc8186e`（`tools/tars2cpp/tars2cpp.cpp:349-363`：非 require 且值等于默认值时线编码可省略，解码侧回落字段默认值）
2. **虎牙 `WSVerifyCookieRsp` 与 `SendMessageRsp` Schema**
   - `BacooTang/huya-danmu@c79a99fafa2de9fb50c54ce74384359ec7908c83`（`lib.js`：`WSVerifyCookieRsp.iValidate` 为可选 `int32`，默认值 `0`）
   - `ligb888/huya-danmu@76596565e534b490723ff4b93de469ceb281c4d5`（`util/lib.js`：`WSVerifyCookieRsp.iValidate`、`SendMessageRsp.iStatus` 均为可选 `int32`，默认值 `0`）
   - `br3ant/huya_barrage@cd6aae8f16848b7816a3dd55af15189d2aca6a5e`（`tars/models.py:254-259, 383-396`）

## 发送回执优先级契约

- 非零 `frameworkCode`（`STATUS_RESULT_CODE`）或非零 `rpcCode` 始终优先判定为 `platform-rejected`（无论 `tRsp` 是否省略或 `iStatus` 是否为 `0`）。
- 缺失 `tRsp` 判定为 `invalid-receipt`（`waiting-user`，不自动重发）。
- `tRsp` 省略 `iStatus`（`explicitStatus === false`）时，无论 `tNotice` 是否存在，均必须存在外层肯定成功码（`rpcCode === 0 || frameworkCode === 0`）方可按默认 `0` 进入回执核验，否则判定为 `invalid-receipt`。
