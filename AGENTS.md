---
title: "Blog repo contract (instruction file, not a post)"
slug: blog-repo-contract
language: zh-CN
description: "本仓库的写作流水线、模型选择与发布门禁。"
tags:
  - 说明
publish: false
---

# ~/repos/blog — 仓库契约

公开站点 `undefined noise`（<https://wxxb789.github.io/>）的内容仓。远端 `wxxb789/wxxb789.github.io`，分支 `main`，GitHub Pages 由 workflow 构建。本文件只约束本仓库内的写稿与发布流程。

## 文件

| 路径 | 作用 |
|---|---|
| `posts/<YYYY-MM-DD>-<slug>.md` | 成稿。frontmatter：`title` `slug` `language: zh-CN` `description`（带引号）`tags`（YAML 列表，含 `Another Daemon Nocturne`） |
| `WRITING.md` | 单篇怎么写：表象、内核、句子、自检 |
| `WRITING-WXXB.md` | wxxb 第一人称的写作契约：读者、深度→广度、取材；只用于「用我的口吻写」的约稿 |
| `BRIEF.md` | 系列与选题：写几篇、每篇写什么、素材够不够 |
| `publish.config.yaml` | 站点配置（title / origin / exclude） |
| `.publish-set.json` | 发布集，`review` 生成，需提交 |
| `.harness/` | 仓库 harness，单一门禁 `pnpm run check`（成稿 lint、自测、行尾检查；先 `pnpm install`）。检查项与 CI 接线见 `.harness/README.md` |
| `package.json` / `pnpm-lock.yaml` | lint 依赖与锁文件；`packageManager` 固定 pnpm 12.26.0，CI 用 `pnpm install --frozen-lockfile` 安装 |
| `README.md` | 仓库说明与生成器 pin（完整 SHA 只在 workflow 的 `uses:` 行）。不进站点 |

根目录的说明文件由 `publish.config.yaml` 的 `exclude`（`*.md`）统一挡在站外；`AGENTS.md` / `BRIEF.md` / `WRITING.md` / `WRITING-WXXB.md` 另带 `publish: false` 兜底，`README.md` 不带 frontmatter，靠生成器按文件名排除根目录 README。新增说明类文件放到根目录即可，不用再改配置。

两套声音：默认 ADN（`WRITING.md`）；owner 说「用我的口吻」时改用 `WRITING-WXXB.md`，不套用 `WRITING.md` 的声音条款。`Another Daemon Nocturne` tag 只给 ADN 文章。

## 成稿流水线

**执行者：Studio**（owner 2026-11-14；见 `~/claw/bots/studio/AGENTS.md`）。Zoe 负责上游（选题 → 事实清单）
与发布门禁（`git push` 前的核对 + 标题 3 选 1 交 owner）。产线正本：ob-flow `gtd/projects/content-brand/_index.md`。

1. **归集事实**：素材来自 owner 对话、`~/claw/tasks/<date>/<task>/` 下的 run-log / ledger / 报告、ob-flow 笔记。先把数字、时间、命令、事件先后整理成事实清单，每个数字标出处；冲突照实写冲突，不替 owner 择一。素材里缺现场细节时（`WRITING.md` 第 1 节第 5 项），先向 owner 问两三个具体问题，回答原样记进清单，标「owner 原话」；正文里的「我」是写稿的 AI，它的现场与心路只从事实清单和运行记录里取。
2. **定系列与选题**：按 `BRIEF.md` 确认这一篇承担哪个决定、属于哪个系列、素材够不够、要不要拆篇。三问答不出就停，不写。
3. **写稿**：事实清单 + `BRIEF.md` + `WRITING.md` 全文一起给模型，一次出稿。标题先出 3 个候选（附承诺与兑现表），由 owner 选。
4. **核对**：逐条数字回源比对；跑 `WRITING.md` 第 11 节自检；`markdownlint-cli2` 过一遍；先 `pnpm install --frozen-lockfile`，再跑 `pnpm run check`，error 必须清零，warning 逐条判断（段长、单句段、用词表等是启发式，可能误报）。CI 在 PR 与 push 上跑同一个 `pnpm run check`，有 error 就不部署；本地改完也要先跑一遍。跨材料推出的新视角，正文要在同一句里交代依据。
5. **构建**：commit → `node ~/repos/anc/bin/anc.mjs build --content . --out dist` → 读 `content-report.json`（`dropped` 里只该有配置文件、被 `exclude` 挡下的根目录文档（`excluded-by-pattern`；README 记为 `repository-readme`），以及正文引用的图片——图片记为 `not-markdown`，但照常作为资源发布；`.harness/` 以点开头，walk 在查 `exclude` 之前就整目录剪掉，所以不会出现在报告里，也不要把它写进 `exclude`——零命中的 pattern 会让构建失败）。
6. **发布**：owner 已授权直接推。`git push origin main` 触发 GitHub Pages 部署，用 `gh run watch` 看结论，部署后回读线上页面确认标题与正文。

## 模型

**成稿用单模型三轮：`ghc-proxy-chat/gemini-4-carbon`**（owner 2026-11-12 定）。三轮 = 初稿 → 冷读 → 按逐条清单改 → 去味，每轮都回源核事实。冷读：只把成稿正文（不带事实清单和素材）交给一个没参与写稿的模型，让它逐条标出读一遍跟不上、要回头重读的句子，没解释就出现的自造词、内部代号和缩写，以及读完说不出核心主张的段落；标注交给第二轮逐条改。冷读只出意见，不改正文。第三轮去味：对照 `WRITING.md` 第 9 节删掉模板腔的句子，只做删减和同义替换，不新增事实；新增内容回到第二轮做。

```bash
export PATH="$HOME/.local/share/mise/shims:$PATH"
~/claw/tools/pi-run.sh --model ghc-proxy-chat/gemini-4-carbon --thinking low -o draft-v1.md @prompts/40-draft.md
```

**三模型流水线（DeepSeek V4.1 flash / Gemini 4 argon / Gemini 4 carbon + DeepSeek 选版）只用于评审与查错，不用于出稿。** 实测（2026-11-12，同一篇 A 稿两轮对照）它能稳定抓到单模型看不见的四类错：删掉承重证据、数字自相矛盾、承诺式开头、编造材料里没有的出处；但成稿能力不稳——小节数与小句节奏仍不如单模型三轮，且评委自己会把违禁的承诺清单读成「结构感」。命令与产物：`~/claw/tools/blog-three-model.sh --prompt <p> --out <dir>`。

- **凡是要给人读的正文，一律低推理档**（`--thinking low`）：初稿、逐条改、去味、多模型迭代，不分模型、不分轮次。低档交回的句子更顺；档次开高会把文字熬成均匀的算法腔。
- **审计不设档位约束**：事实核验、契约评审、选版判断、查无出处清单，用模型默认档即可（`blog-three-model.sh` 里 `JUDGE_THINKING` 默认空 = 不传 `--thinking`）。审计只出意见与判据，**不许直接生成或改写正文**——改稿必须由走 low 的那一轮做。
- 旧版本此处写的 `--thinking high` 与 skill `writing` 的「低推理档」规则冲突（owner 2026-11-12 把范围从「终稿」扩到「初稿与修订」），已作废。`WRITING.md` 本身没有推理档条款，别去那里找。
- 一律经 `~/claw/tools/pi-run.sh` 调用，**不要裸调 `pi`**：`--no-tools` 下会自己「想去查/去跑命令」的推理模型（实测 `deepseek-v4.1-flash`）可能只产出 thinking 块、没有 text 块，`pi` 打印 **0 字节并 exit 0**——是空回答，不是上游故障。wrapper 加 guard、重试一次、再落兜底模型，全空时退出码 3。细节见 skill `agent-harness-model-gateways` 第 15 条。
- pi / omp 由 mise 安装（`mise which pi`），shims 目录不在默认 PATH，调用前导出或用绝对路径。
- 长 prompt 走 `@file`，单次约 150KB 可用，超长要分段；大附件在 omp 会被截断，那是兜底不是首选。
- 后台跑，等完成通知或 `process_manage wait`，不要前台 sleep 轮询。
- 兜底：`hermes chat --oneshot --query-file <p> -m gemini-4-argon --provider local-chat -t clarify --reasoning low -Q`。

## 发布门禁

- `git push` 会触发 GitHub Pages 部署，属于公开发布。当前 owner 已授权本仓库直接推送；换成别的站点或加新内容域前，仍先问。
- 不提交 `.env`、不 force-push、不改写历史。
- 提交身份固定为 owner：`wxxb789 <wxxb789@outlook.com>`。commit 前跑 `git var GIT_AUTHOR_IDENT` 核对；不许用 `git -c user.name=… -c user.email=…` 或 `GIT_AUTHOR_*` 换成 bot 名（历史上出现过 `Zoe <zoe@local>`）。不符就停手报告，不要自己改全局 git 配置。
- 预览构建与 release 构建不是一回事：`build` 是预览，`build --release` 需要已提交且未变的 `.publish-set.json`。CI 走 release 路径。
- 生成器（ANC）永远用**最新 stable 版本**（owner 2026-12-30 定）：ANC 每发一个新 stable release，本仓库的 pin（`.github/workflows/publish.yml` 的 `uses:` 行，完整 SHA + 尾注 `# v<version>`）必须同步升上去，不留在旧版本；不追预发布/rc。升级走 branch → 改 pin → PR → CI 绿 → merge → 看 deploy/smoke → 回读线上。
