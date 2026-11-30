# Decky Vox

Decky Vox 是面向 Steam Deck / Decky Loader 的按键语音输入插件。按住 R4 说话，松开后
由云端 API 转写，再通过 Steam 控制器键盘接口把文字输入录音开始时的目标。
自动按 Enter 默认关闭。

麦克风收到首批音频后会播放开始提示音并显示「在听」。录音停止时会播放结束提示音，
两者都使用 Steam 的界面音效开关。屏幕底部居中的冷蓝浮层和五柱波形沿用 Decky AI 的风格。
松开 R4 后，浮层显示「转写中」，
文字写入后收起。如果没听清、转写失败或文字已复制到剪贴板，底部提示会停留约两秒。
提示显示期间可直接按 R4 重录。
整个转写或输出等待超过 40 秒时，会显示「转写超时」并结束当前会话。

## 安装与云端配置

1. 在 Steam Deck 上安装并启用 [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader)。
2. 通过 Decky Loader 的开发者安装入口安装 Releases 中的 `decky-vox.zip`。
3. 在 Decky Vox 设置目录创建 `cloud.json`。默认位于
   `~/homebrew/settings/decky-vox/cloud.json`，以 `DECKY_PLUGIN_SETTINGS_DIR` 为准。
4. 将文件权限设为 `0600`，重新加载插件。在面板看到 Ready 和 Cloud transcription 后使用。

```json
{
  "base_url": "https://api.siliconflow.cn/v1",
  "api_key": "YOUR_API_KEY",
  "model": "Qwen/Qwen3-ASR-1.7B"
}
```

`base_url` 填写兼容 OpenAI 转写接口的 HTTPS API 基础地址，插件会附加
`/audio/transcriptions`。修改配置后需重新加载插件。旧版本下载的 Whisper 文件位于
设置目录的 `data/voxtype/models/`，升级后可删除其中的旧权重以释放空间。

## 使用

默认设置：

| 设置 | 默认值 |
| --- | --- |
| Language | `auto`（可选固定中文 `zh`） |
| PTT mode | 按住说话（hold） |
| Primary button | R4 |
| Optional chord button | 无 |
| Output mode | `steam_input` |
| Auto-send delay | 250 ms |
| Auto-start on boot | 开启 |

最安全的操作流程：

1. 打开 Steam 快捷菜单中的好友聊天。
2. **先让目标聊天输入框获得焦点。** Decky Vox 在按下 R4 时记住目标。
3. 按住 R4，听到开始提示音或看到「在听」后再说话。
4. 松开 R4，等待 Transcribing 完成。
5. `steam_input` 模式只输入文本，由你检查后手动发送。

可以选择第二个按键形成组合键。hold 模式下，两键都按下才开始，任意一个松开就
停止；toggle 模式下，完整按下一次开始，再完整按下一次停止，松键只负责重新布防。
重复的按下/松开事件会被去重。监听属于插件生命周期，因此关闭插件面板后仍工作。

Language 默认使用 `Auto detect`。主要说中文时可选 `Chinese (zh)`，将中文作为提示
传给支持该参数的 API。语言设置在下一次按下 PTT 时生效。

插件只在 PTT 会话期间用 SteamOS 的 PipeWire 打开麦克风，录音上限为 60 秒。
确认麦克风开始送出采样后，面板才显示 Recording。录音结束后，插件把内存中的 WAV
传给配置的 HTTPS 服务。录音取消时丢弃会话，取消前已送出的请求由服务端处理。

## 输出模式与风险

- `steam_input`：目标仍一致时输入文字，由你检查并发送。默认且推荐。
- `steam_input_send`：输入文字，等待配置的延迟，再发送 Return（HID 40）的按下与
  释放。必须在 UI 中主动确认误发风险后才能启用。
- `clipboard`：只复制到剪贴板，用作兼容模式。

转写结束时，如果已切换聊天框、游戏窗口或无法确认目标，Vox 会把文字复制到剪贴板，
并在底部显示提示。开启自动发送后，按 Enter 前还会检查一次目标。如果这时目标已变，
Vox 会保留原草稿，把文字复制到剪贴板。

**启用自动发送前先确认目标输入框。** Vox 能识别 Steam 输入框和前台游戏窗口，
同一游戏窗口内的文字焦点由游戏管理。250 ms 的默认延迟给文本框留出处理输入的时间。

`SteamClient.Input.ControllerKeyboardSendText()` 返回 `void`。因此“调用没有抛异常”
只表示 Decky Vox 已提交输入请求，不能证明聊天框真的收到中文；`Sent` 也只表示文字
注入和 Return 调用未抛异常，不代表消息已经通过网络送达。这一边界只能在真实硬件上
验证。

安全规则：

- 空白转写不会输入、复制或按 Enter。
- 转写失败、旧会话结果、core 退出或协议故障不会按 Enter。
- 原生文字注入缺失或抛异常时会尝试复制到剪贴板，但绝不继续自动发送。
- 文字注入后若 Return 接口失败，不会再次复制，以免产生重复文本。
- Return 始终成对发送；即使取消、异常或卸载也会 best-effort 释放，避免按键卡住。
- 会话开始时和真正发送前都必须仍处于 `steam_input_send`，中途关闭会阻止发送。

## 状态

后端阶段为 Stopped、Setup required、Ready、Recording、Transcribing 或 Failed。
Ready 表示云端配置已加载、Rust core 与控制器监听已待命。下一次 PTT 会检查麦克风并
在录音结束后连到 API。最近一次输出会显示 Input completed、Sent、Copied to clipboard、
No speech recognized 或 Failed。

Decky Vox 在请求开始录音、等待后端确认期间显示 Starting。录音、转写和输出状态
显示在插件面板中。

## 故障排查

### 一直显示 Setup required

检查 `cloud.json` 的位置、JSON 格式和 `0600` 权限，修正后重新加载插件。

### 云端转写失败

检查服务地址、API Key、模型 ID 和网络。HTTP 401/403 通常需要检查服务授权，
429 表示请求受限。请求失败会在面板显示错误，连接恢复后可重新录音。
云端请求会尽量复用已建立的 HTTPS 连接。新建连接（含 TLS 握手）的等待上限为 6 秒，
HTTP 请求的超时为 30 秒。

### 按 R4 没有开始录音

确认 Enable Decky Vox 已开启，面板显示 Ready。组合键无响应时，可先试单键绑定。

### 无法使用内置麦克风

检查 SteamOS 的默认录音源和权限，关闭占用麦克风的程序后重试。插件以最小权限运行，
不会为了绕过权限自动提升为 root。错误 `MICROPHONE_UNAVAILABLE` 表示录音服务未就绪。

### 中文短句识别不准确

如果经常漏掉开头，按住 PTT 后等 Starting 变为 Recording 再说话；说完后再松键。
主要说中文时，可在 Settings 中将 Language 改为 `Chinese (zh)`。各云端服务对语言
提示的支持以其接口文档为准。

### 显示 Input completed，但输入框没有文字

先确认目标文本框从按下 PTT 到转写完成期间一直有焦点。Steam 的原生输入调用没有回执；
可切换到 `clipboard` 验证转写本身，再手动粘贴。剪贴板只是回退，不会自动点击粘贴。

### 自动发送没有发生

只有显式选择并确认 `steam_input_send`、当前会话未取消、文字非空、原生注入未抛异常且
Return 接口可用时才发送。任何不确定情况都会 fail closed。先用 `steam_input` 验证中文
注入，再在非重要对话中测试自动发送。

### Backend unavailable / Core crashed / Protocol mismatch

重新加载插件。如果持续出现，检查 Decky 日志及 ZIP 是否包含 `bin/decky-vox-core`。

## 录音、配置和日志

完成 PTT 后，录音会传给 `cloud.json` 中指定的服务。录音保存在内存，插件日志记录运行错误和状态。API Key 保存在设备的私有配置文件中。

## 架构

```text
Steam Deck physical back-grip reports
  -> TypeScript PTT state machine
  -> thin Python Decky bridge
  -> versioned NDJSON over stdio
  -> Rust decky-vox-core
  -> SteamOS PipeWire -> HTTPS transcription API

transcription event
  -> TypeScript OutputCoordinator
  -> Steam native text input / clipboard / optional Return
```

Rust 管理设置、录音和转写请求。Python 只读监听内置背键并通过 Decky 转发事件。
TypeScript 管理按键录音状态并调用 Steam 文字输入。

## 开发与验证

前端、Python bridge 与主机侧 Rust 测试：

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm run test:ts
python3 -m unittest discover -s tests/python -p 'test_*.py'
PYTHONPYCACHEPREFIX=/tmp/decky-vox-pycache python3 -m py_compile main.py

cd backend
cargo fmt --all -- --check
cargo clippy --all-targets --all-features --locked -- -D warnings
cargo test --all-targets --locked
```

Linux amd64 与 Decky ZIP：

```bash
scripts/test-backend-linux.sh
scripts/package.sh
python3 scripts/check_zip.py out/decky-vox.zip
scripts/check-linux-zip.sh out/decky-vox.zip
```

打包要求 Docker daemon 和固定版本的 Decky CLI，默认在 `cli/decky`，也可通过
`DECKY_CLI` 指定。ZIP 验证会检查单一顶层目录、必需文件、core 的 ELF64 x86-64
架构与执行权限，以及私有配置和模型文件。Linux 容器使用 `readelf` 和 `ldd` 检查
core 的架构和动态依赖。

## 真实 Steam Deck 验收

- 在游戏模式验证背键、组合键、面板关闭后的监听和内置麦克风。
- 使用可安全测试的文本框验证中文云端转写与焦点输入。
- 验证取消或失败后录音进程退出，断网时面板显示云端错误。
- 验证可选的自动 Enter 能完整按下和释放。

## 上游与许可证

Decky Vox 采用 BSD-3-Clause，并感谢：

- [Decky Loader / Decky Plugin Template](https://github.com/SteamDeckHomebrew/decky-plugin-template)
- [mimed95/decky-voxtype](https://github.com/mimed95/decky-voxtype)，控制器监听与
  SteamOS 环境适配参考，上游许可证为 BSD-3-Clause。
