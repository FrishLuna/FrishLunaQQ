# OneBot 12 适配层

内置协议端默认说 OneBot v11。这一层让它同时也能说 OneBot 12：
**v11 的动作实现与事件构造一行没改**，v12 只在协议边界上做翻译
（事件、消息段、动作三个方向），所以两套协议可以同时挂在同一个端口上，
老客户端不会因为这次改动换到另一套形状。

规范依据：[botuniverse/onebot](https://github.com/botuniverse/onebot) 的 specs（12.onebot.dev）。

## 1. 怎么开

| 方式 | 写法 | 作用范围 |
|---|---|---|
| 事件格式 | 面板 → 运行设置 → 事件格式 `v12`（或 `both`） | 全局，网络矩阵里每条连接可单独覆盖 |
| HTTP 路径前缀 | `POST /onebot/v12/send_message`、`POST /v12/get_group_list` | 单次请求 |
| 查询串 | `?format=v12` | 单次请求 |
| 请求头 | `X-OneBot-Format: v12` | 单次请求 |
| 动作名 | 直接调 v12 独有动作名 | 单次请求 |

v12 独有的动作名（`send_message`、`delete_message`、`get_self_info`、`get_user_info`、
`get_version`、`leave_group`、`upload_file`、`get_latest_events`）即使没声明格式，
也会按 v12 处理——这些名字在 v11 里本来就不存在，不存在歧义。

优先级：路径前缀 > 查询串 > 请求头 > 该连接配置。配置成 `v11` 的连接不会被误判成 v12。

## 2. HTTP 示例

```bash
TOKEN='<你的协议端令牌>'

# 发群消息（v12 用 detail_type 区分私聊/群聊）
curl -s -X POST http://127.0.0.1:5760/onebot/v12/send_message \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"detail_type":"group","group_id":"1000000001",
       "message":[{"type":"text","data":{"text":"在的"}},
                  {"type":"mention","data":{"user_id":"1000000002"}}]}'

# 取自身信息 / 版本
curl -s -X POST http://127.0.0.1:5760/v12/get_self_info -H "Authorization: Bearer $TOKEN" -d '{}'
curl -s -X POST http://127.0.0.1:5760/v12/get_version   -H "Authorization: Bearer $TOKEN" -d '{}'

# 事件轮询（没有事件时最多等 10 秒）
curl -s -X POST http://127.0.0.1:5760/v12/get_latest_events \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"limit":50,"timeout":10}'
```

正向 WS / 反向 WS 同样认 `/onebot/v12/` 与 `/v12` 前缀，连接建立后的第一条事件是
`meta.connect`（带 `version`），之后是 `meta.heartbeat`。

## 3. 事件映射

v12 事件必须带 `id` / `time` / `type` / `detail_type` / `sub_type`，
非元事件还要带 `self`。本层补上这些字段，ID 一律字符串化。

| v11 | v12 | 备注 |
|---|---|---|
| `post_type: message` / `message_sent` | `type: message` | v12 没有 `message_sent`，本号消息靠 `user_id == self.user_id` 区分，另附 `qq_message_sent: true` |
| `message_type: group/private` | `detail_type: group/private` | |
| `notice.group_increase`（`approve`） | `notice.group_member_increase`（`sub_type: join`） | `invite` 原样保留 |
| `notice.group_decrease` | `notice.group_member_decrease` | `leave` / `kick` |
| `notice.group_recall` | `notice.group_message_delete`（`sub_type: recall`） | |
| `notice.friend_recall` | `notice.private_message_delete` | |
| `notice.friend_add` | `notice.friend_increase` | |
| `notice.notify` + `sub_type: poke` | `notice.qq.poke` | 扩展事件 |
| `notice.group_admin` / `group_ban` / `group_card` / `group_upload` / `essence` | `qq.group_admin` / `qq.group_ban` / `qq.group_card` / `qq.group_file_upload` / `qq.essence` | v12 标准未定义，按扩展事件加 `qq.` 前缀 |
| `meta_event.lifecycle` | `meta.connect` | 带 `version` |
| `meta_event.heartbeat` | `meta.heartbeat` | `interval` 毫秒 |

`alt_message` 由消息段重建，非文本段用人话占位（`[图片]`、`@全体成员`），
不塞 CQ 码。v11 的 `sender` 不是 v12 标准字段，作为扩展保留，方便已经在读它的客户端。

## 4. 消息段映射

| v11 | v12 |
|---|---|
| `text` | `text` |
| `at` | `mention`（`at` `all` → `mention_all`） |
| `reply` | `reply`（`id` → `message_id`） |
| `image` | `image`（`file_id`） |
| `record` | `voice` |
| `video` | `video` |
| `file` | `file` |
| `json` | `json` |
| `face` / `mface` / `dice` / `rps` | `text` 占位（v12 无标准段） |

反方向（客户端 → 本端）同样支持：`mention` / `mention_all` / `reply` / `image` /
`voice` / `audio` / `video` / `file` / `json`，以及 `qq.face`、`qq.mface`、`qq.dice`、
`qq.rps` 这几个扩展段。`location` 没有对应能力，**显式报错**，不会静默降级成文本。

## 5. 动作映射

| v12 动作 | 落到 v11 实现 | 说明 |
|---|---|---|
| `send_message` | `send_msg` | `detail_type` → `message_type`；`detail_type=channel` 未实现 |
| `delete_message` | `delete_msg` | |
| `get_self_info` | `get_login_info` | 响应整形为 `user_id` / `user_name` / `user_displayname` |
| `get_user_info` | `get_stranger_info` | 响应整形为 `user_id` / `user_name` / `user_displayname` / `user_remark` |
| `get_version` | `get_version_info` | 响应 `{impl, version, onebot_version}` |
| `leave_group` | `set_group_leave` | |
| `upload_file` | 本层实现 | `type=url/path/data`，返回 `file_id` |
| `get_file` | 本层实现 | `type=url/path/data` |
| `get_latest_events` | 本层实现 | 见第 6 节 |
| `get_group_list` / `get_group_info` / `get_group_member_info` / `get_group_member_list` / `set_group_name` | 同名实现 | 响应裁到 v12 标准字段 |

`get_supported_actions` 在 v12 连接上返回 v12 口径的动作名（`send_msg` 会显示成
`send_message`，并补上 `upload_file`、`get_latest_events`）。

返回码按规范分段：`0` 成功，`10001`–`10007` 请求错误，`20002` 处理器异常，
`3xxxx` 执行错误。v11 的返回码在这一层换算（`1400 → 10003`、`1403 → 10002`、
`1404 → 35001`、其它 → `34001`）。

## 6. get_latest_events

HTTP 轮询必须支持它，语义是「取走即清空」：

- 缓冲区与推送通道**互相独立**：不管有没有 WS 订阅，事件都会进缓冲；
- `limit` 为 0 表示不限，只取最新的 `limit` 条（更旧的直接丢弃）；
- `timeout` 为 0 是短轮询，大于 0 时长轮询（本端上限 60 秒），没有事件就等到超时再返回空列表；
- 容量默认 1000 条，用 `FL_OB_EVENT_BUFFER` 调整，`0` 表示关闭轮询；
- 多个轮询方共享同一份缓冲，先取的先拿到（规范允许实现自定义并发语义）；
- 元事件不进缓冲。

## 7. file_id 与文件动作

QQ 这边没有通用的文件句柄（图片是 URL、语音是 silk、群文件是 fileUuid），
所以 `upload_file` 会把内容落到 `app/data/tmp/upload/`，登记成 `fl_` 开头的短 ID：

```bash
# 上传 → 拿 file_id
curl -s -X POST http://127.0.0.1:5760/v12/upload_file \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"url","name":"logo.png","url":"https://example.com/logo.png"}'
# → {"file_id":"fl_abcdef01"}

# 再取回（type: path / url / data）
curl -s -X POST http://127.0.0.1:5760/v12/get_file \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"file_id":"fl_abcdef01","type":"path"}'
```

消息段里的 `file_id` 也走这张表；表里没有、但值本身是 URL / 本地路径 / base64 的，
直接当文件用（很多客户端习惯这么传）。

`send_message` 里的 `file` 段在 QQ 里没有「消息里直接带文件」这条通道，
会单独走 `upload_group_file` / `upload_private_file`，且**不能和文字/图片混排**。

## 8. 已知边界

- **没有在真机 QQ 上验收**：本层只有纯函数自检与 HTTP 冒烟（`node tools/onebot12-selftest.mjs`），
  收发链路依赖内核，验证方式与 v11 相同。
- `detail_type=channel`（QQ 频道）未实现，回 `10004`。
- MessagePack（`application/msgpack`）未实现，只支持 JSON。
- 分片文件动作 `upload_file_fragmented` / `get_file_fragmented` 未实现。
- `request` 事件（好友申请、入群申请）不是 v12 标准事件，`detail_type` 保留
  `friend` / `group` 作为扩展。
- `face` / `mface` / `dice` / `rps` 在 v12 没有标准段：推给客户端时降级成文本占位，
  客户端发过来时可用 `qq.` 前缀的扩展段还原。
- 事件 `id` 只在进程内唯一（时间戳 + 自增序号），用于客户端去重足够，不做跨进程保证。
- `file_id` 是内存登记表，面板重启后失效；旧 ID 会收到「未知的 file_id」，不会静默发错文件。
  上传副本落在 `app/data/tmp/upload/`，按 7 天清理（与 `clean_cache` 管的 `data/media` 分开）。
- 视频 / 语音段仍要求本地文件（沿用内核限制），HTTP 直链会被明确拒绝。
- `both` 模式会同时推 v11 与 v12 两帧事件，客户端要按 `type` / `post_type` 自己分辨。

## 9. 自检

```bash
node tools/onebot12-selftest.mjs
```

覆盖格式协商、事件/段/动作三向翻译、返回码换算、动作列表与文件登记表的 LRU 行为，
共 119 项断言，不需要 QQ 在跑。
