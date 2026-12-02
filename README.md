# 时空切片动画器 · Spacetime Slice Animator

把屏幕上的每个像素映射到源视频的**呈现时刻**（PTS 秒），沿任意时间场切出一帧“时空切片”。逐像素求值、媒体时间查询、解码缓存与像素重采样已拆分为可替换组件，二者在浏览器与 Node 中运行同一内核。

## 图形入口（主入口）

**所有编辑与导出都在网页界面完成，命令行仅供辅助。**

```bash
npm install
npm start            # 默认 http://127.0.0.1:8787/
```

浏览器打开 `http://127.0.0.1:8787/`，页面即时空切片的图形入口：

| 区块 | 作用 |
| --- | --- |
| ① 时间场编辑 | 选择水平/径向/运动场、形状、越界与手绘时间场。 |
| ② 时间窗口与镜头边界 | 设定源时间窗口、镜头边界策略（raw / clamp / monotone）与越界政策。 |
| **②b 逐行映射切片** | 切换 `时间场 / 逐行映射` 两种映射来源。逐行映射下可对选中行插入**静止帧 + 慢放区**、**编辑共享源内容**（影响所有引用）、**移动实例播放时间**（只改该实例）。状态区实时显示映射身份与对应异常。 |
| ③ 像素 → 源帧对应 | 在结果图上移动光标，查看该像素的源时刻、源帧、镜头与采样方式。 |
| ④ 导出可复算产物 | 导出 MP4 / GIF / PNG / ZIP，产物含 `params.json`、`audit.json`、像素时刻表与时间图；审计记录映射身份（`mapping.identity`）与单位契约。 |
| 内核运行状态 | 实时渲染状态、缓存统计、可一键“运行内核核对”。 |

## 命令行（辅助）

```bash
npm run calib                 # 重建内置 VFR 校准素材
npm run verify                # 运行 17 组内核核对，写 outputs/verify-report.json
npm run reproduce <导出目录>   # 用 params.json 复算导出帧，验证可复现
npm run selftest              # verify --quick
```

## 组件边界与时间单位

内核按四个可替换组件分层，每层的时间单位与边界行为都在 `src/kernel/units.js` 中显式声明（`COMPONENT_BOUNDARY`，由 `describeUnits()` 输出、并写入导出审计的 `units` 字段）：

```
field-eval  (SCREEN_PIXEL → FIELD_COORD)        src/kernel/spacetime/field-eval.js
media-time  (FIELD_COORD → SOURCE_SECONDS)      src/kernel/spacetime/media-time.js
rowmap      (SCREEN_PIXEL → SOURCE_SECONDS)     src/kernel/spacetime/rowmap.js
decode-cache(FRAME_INDEX 区间驻留)              src/media/framestore.js
resample    (SOURCE_SECONDS → RGBA)             src/kernel/spacetime/resample.js
```

时间单位：`SCREEN_PIXEL`、`FIELD_COORD`、`SOURCE_SECONDS`、`OUTPUT_SECONDS`、`FRAME_INDEX`。**源时间一律为真实 PTS 秒，VFR 输入按真实呈现时间做邻域加权，绝不退化为帧序号 × 帧率。**

`src/kernel/spacetime/pipeline.js` 负责编排；`mapping.js` 把映射计划（含映射身份）外提；`scheduler.js` 是离线读帧调度器（代际递增，移动切片时旧任务晚返回即丢弃）。旧的像素→时间入口 `resolvePixelTime` 仍作为**兼容适配**保留，内部改为调用 `evaluatePixelTime`。

## 逐行映射：共享内容 vs 实例播放

每一输出行由若干水平区间段组成。每段区分：

- **共享源内容**（`offsetSec` / `spanSec` / `freezeSec`，以 `sourceEditId` 被引用）——`editSourceContent` 会更新所有引用该 id 的段（所有引用一起移动）。
- **实例播放位置**（`phaseSec`）——`moveInstance` 只改该实例，共享内容与其他实例不变。
- `kind = freeze`：静止帧，整段采样**同一个**源时刻，多列映射到同一源帧。
- `kind = slow`：慢放区，源时间步进乘以 `timeScale`（<1），同一源时刻被拉长到多个屏幕列。

映射身份为内容哈希：`sourceEditIdentity` 只哈希共享内容（实例移动不变），`rowMapIdentity` 含播放位置（完整映射）。预览与导出对同一像素请求推导出同一身份，证明二者读的是同一帧谱。

**快照限制**：仅当从渲染快照逆推唯一源编辑点时被禁止（`inferSourceEditPoint(..., { snapshotOnly: true })` 一律拒绝）；实时编辑允许对唯一可定位的段逆推并列出全部引用。

## 校验

`npm run verify` 共 17 组核对，重点包括：

- 拆分等价：36 组非均匀帧距 + 越界用例，源时间误差 0、采样颜色差 0。
- 逐行切片：静止帧使同一源帧对应多个屏幕时刻、慢放区拉伸源时间。
- 共享编辑影响全部引用、实例移动只改该实例；**导出行像素颜色**证明传播范围（上下两行共享编辑同时变色，无关行不变；实例移动只改该行像素）。
- 渲染快照禁止逆推唯一源编辑点；对应异常（陈旧行、跨镜头、越界黑）标出。
- 离线调度器：移动切片后旧代任务晚返回被丢弃并报告陈旧。
- 预览/导出同一像素请求映射身份相同、源时刻一致（VFR 真实时间）。
- 导出真实动画且 `params.json` 可复算（MP4/GIF/PNG/ZIP）。
