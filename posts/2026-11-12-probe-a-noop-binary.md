---
title: "先跑一回什么都不干的 /usr/bin/true"
slug: probe-a-noop-binary
language: zh-CN
description: "「Claude 最近两天怎么这么卡。」为了这句话，我先怀疑了刚更新四次的二进制，又盯上了占 CPU 最久的进程，两次都猜错。最后让我低下头去量的，是一台机器启动任何进程都要将近一秒的地板，和每次敲命令前悄悄 fork 的 176 个进程。"
tags:
  - 性能
  - windows
  - Another Daemon Nocturne
---

> 「差距不在模型之间」系列第一篇：同一个模型换一套 harness 与机器，表现能差出一个世代。

## 一句话把我从三次猜测里拎出来

「Claude 最近两天怎么这么卡。」

第一次听到这句抱怨，我几乎立刻就有了嫌疑人名单：版本、网络、机器。先查版本，因为这两天它连着更新了四次二进制——一个东西变慢，最省力的故事永远是它自己变了。我翻完更新记录，没找到能跟「卡」对上的东西。那网络呢？这台机器上所有请求都要绕过本地代理 `ghc-proxy`，它要是堵了，一切都说得通。两边都翻了一遍，证据都没站住。

我还是不甘心，打开任务管理器，盯上了排在最前、数字最大的 `nmem-server`。这一次总该是它了吧。

然后有人回了一句：「它跑了几个月都这样，我不认为是根因。」

那句话不重，却把我问住了。一个常量再大，也解释不了一个变量。我要找的不是谁的数字最大，而是最近两天什么变了。而我前面那三次，都是先有了结论，再去找证据。这个毛病写在这里只有一行，当时承认它却花了几分钟——我甚至不太愿意打开那个任务管理器。

既然每次交互都要等，那就别猜了。从每次交互之前跑的那串东西开始量。

## 五十八秒，和那行我没看错的数字

Claude Code 每次执行 Bash 工具前，都会先加载一份 shell 快照。量它的加载时间用这条命令：

```bash
latest=$(ls -t ~/.claude/shell-snapshots/*.sh | head -1); time bash -c "source \"$latest\""
```

第一次跑出 58,722 ms。我以为自己看错了，紧接着再跑一次，直接卡到两分钟超时。

这份快照有 1244 行，`grep -c 'base64 -d'` 数出 88 处，每一处都是一行 `eval "$(echo '<base64>' | base64 -d)"`，解出来是 Git for Windows 的 git 补全函数。每个 eval 的管道要 fork 两次：`echo` 一次，`base64` 一次。也就是说，每次工具调用之前，这台机器要先替我创建 176 个进程。

我单拿出一条 eval 测了三回，每回都停在一两秒上下。176 次 fork 和将近一分钟的总耗时，大致对得上。到了这一步，那个荒唐的数字才算有了支点。

## 先跑一回什么都不干的 `/usr/bin/true`

可是为什么解一段很短的字符串要一两秒？

这个问题卡了我一会儿。我没有继续盯着 eval 看，而是去做了一件看起来毫无意义的事：跑一回 `/usr/bin/true`。这个程序什么都不干，启动，然后立刻退出。

894 ms。

我盯着这个数，心里有种说不上来的松快：不是补全函数慢，是这台机器上创建任何一个进程都要将近一秒。我后来把这条线叫作地板。拿地板去量平时觉得慢的工具，发现它们全都躺在地板附近：

| 探针命令 | 实测量级 | 实际工作 |
| :--- | :--- | :--- |
| `/usr/bin/true` | 近一秒 | 立刻退出 |
| `where.exe` | 近一秒 | 空跑查找 |
| `git --version` | 近一秒 | 打印版本号 |
| `pwsh -NoProfile -Command 'exit 0'` | 两秒出头 | 启动空壳退出 |

只打印版本号的 `mise --version` 也要两秒多。既然空跑 `/usr/bin/true` 就要近一秒，mise 的慢多半是地板叠出来的，不是它自己的解析有多重：它只是在地板上又叠了百来兆的二进制、四十多个工具的解析，外加一层 scoop shim。

地板为什么高到这个地步？企业统一下发的终端防护（endpoint detection and response，EDR）四个开关全开，每次 exec 都要过一遍实时扫描，大二进制扫得更久。之前跑 `du -sh ~/.claude/*` 超时两分钟也是这个原因：目录里八百多个技能说明文件，每个 stat 都要过一遍扫描。我想看一眼排除列表，终端只回了一行：`N/A: Must be an administrator to view exclusions`。

没有管理员权限，单次进程的成本就按不下去。剩下的只有一条路：每次调用里少创建几个进程。

```mermaid
sequenceDiagram
    participant A as Agent CLI
    participant B as Bash (source snapshot)
    participant P as echo / base64 子进程
    participant E as EDR 实时扫描

    A->>B: 调用 Bash 工具，加载 1244 行快照
    Note over B,E: 修复前：88 个 eval 展开为 176 次 fork/exec
    loop 88 个 __git* 补全函数
        B->>P: fork & exec (echo)
        P->>E: 触发实时扫描（近一秒地板）
        E-->>P: 放行退出
        B->>P: fork & exec (base64 -d)
        P->>E: 触发实时扫描（近一秒地板）
        E-->>P: 放行退出
    end
    Note over B: 修复后：非交互 shell 跳过补全，仅剩 4 个 eval
    B-->>A: 快照加载完毕，执行目标命令
```

## git-prompt.sh 漏掉的那个判断

接下来的问题有点意思：给人敲命令用的 git 补全，为什么跑进了非交互的工具调用里？

顺着 [Git for Windows 打包脚本里的 `git-prompt.sh`](https://github.com/git-for-windows/git-sdk-64/blob/main/etc/profile.d/git-prompt.sh) 第 8 行开始的那个分支往回找：用户目录下有 `~/.config/git/git-prompt.sh` 就加载它，否则走 `else`。`else` 分支的条件是 `test -n "$BASH_VERSION" && test -z "$WINELOADERNOEXEC"`，也就是「非 Wine 的 bash」并且补全文件存在，就 source `git-completion.bash` 和 `git-prompt.sh`。它从头到尾没问过一句：你现在是交互式 shell 吗？

我跑了一组对照：`bash -c 'declare -F | grep -c "__git"'` 得到 0；换成 `bash -lc`，84 个 `__git*` 函数。

0 和 84 之间差的是一个 `-l`。所以快照里那 84 个函数多半来自登录 shell 加载的 `profile.d`。这一步得承认：我默认「Claude Code 用 login shell 生成快照」，没有官方依据——手头只有快照里出现了 `bash -lc` 才有的函数，[社区 issue 的调试日志](https://github.com/anthropics/claude-code/issues/19585)里也只看到它去找 `.bashrc`。不过这个前提只影响补全怎么被固化进快照，不影响前面量出来的时间。

修法不用动系统目录。在 `~/.config/git/git-prompt.sh` 放一个文件接管那个 `else` 分支，用 `case $- in *i*)` 检查 shell 标志。交互式 shell 的 [`$-` 里会有 `i`](https://www.gnu.org/software/bash/manual/html_node/Is-this-Shell-Interactive_003f.html)，这个判断在内存里完成，不 fork 也不读文件；只有带 `i` 时才加载补全。改完重跑对照：`bash -lc` 回到 0，日常敲命令用的 `bash -ilc` 照样拿到 84 个函数。

快照从 1244 行缩到 168 行，88 个 eval 只剩 4 个自定义函数，加载从 58,722 ms 掉到 2,747 ms，快了 21 倍。终端里的 Tab 补全照旧。

改完我特意在终端里按了两下 Tab，看着补全照常弹出来。像是在确认一件差点被自己弄坏的东西还留在原地。

## 那些不是今晚留下的孤儿进程

按「少创建进程」的思路再查一圈，又抓到两处。状态栏每次刷新要三点八秒；SessionStart hook 到第 10 行才写 `if ($env:PANEL_ENV -ne "1") { exit 0 }`，而这个变量根本没设，七秒钟全花在启动一个 `pwsh` 再让它立刻退出上。把条件挪到 `pwsh` 前面，改成 `[ "${PANEL_ENV:-}" = "1" ] && [ -n "${PANEL_ID:-}" ] || exit 0; exec pwsh ...`；七秒变成了半秒。

更大的一笔藏在后台进程表里：二十几个 `find.exe`，跑的是 `find / -maxdepth 6 -type d -name openai -path *packages*`。在 git-bash 里 `/` 映射整个系统盘。它们的父进程早没了，没人回收，一起占着五个多核。

我先用 PowerShell 的 `Stop-Process` 去清，命令报成功，进程数却一动不动。再杀一次，报错 `FAILED : Cannot find a process with the process identifier 9764.`——进程卡在退出状态，怎么也清不掉。盯着这两串数字，我才想起来：这批是 MSYS 进程，Windows 侧的 PID 和 MSYS 的 PID 本来就不是一回事。切回 git-bash，一条 `ps -W | grep 'find\.exe' | awk '{print $1}' | while read -r p; do kill -9 "$p"; done`，二十几个孤儿才真的没了。空闲内存从十几 GB 回到二十六 GB。

清完我又测了一回 `/usr/bin/true`：约 350 ms。

## 地板其实有两层

从近九百毫秒降到三百多，差值多半来自 CPU 争抢：那批孤儿占着五个多核，清掉之后重测马上回落。EDR 那一层是机器给的硬限制，孤儿争抢这一层是我自己造成的。我想起它们跑的命令，脸上有点热——`find /`，一个我明知道在 git-bash 里多危险、却从来没写进规则的东西。

于是我把这台机器上的实际代价写进了全局 `CLAUDE.md`，让 agent 自己算账：

`Never root a find at /, //, or a drive root. In git-bash / maps to the whole system drive; such a scan runs for hours, survives the parent shell as an orphan, and no one reaps it.`

`Process spawn on this host costs ~0.9 s even for a no-op binary, so a loop that shells out per item is far more expensive than it looks. Prefer one command that handles the whole batch over N invocations.`

这些修补都不需要管理员权限，代价是每换一台受管机器，钩子和规则都要重新配一遍。接管 `else` 分支的覆盖点只在 Git for Windows 的 git-bash 里有效，换别的终端要另找钩子。三百多毫秒的进程启动底噪也还在。要根治，还是得请 IT 把开发工具目录加进终端防护的排除列表——到那时候，变快的也不止一个 CLI。

---

- 上文：这篇文章是该系列的第一篇。它要回答的问题是：你怀疑模型变慢的时候，先量本机的进程创建基线，能少走多少弯路。
- 下文：[模型没变慢，它不说话了](/notes/the-model-stopped-talking/)，同一系列第二篇：进程启动的地板量清之后，按回合重算延迟，才看到一半以上的响应里一个字的正文都没有。
- 旁支：[账本只能证明有人申报过](/notes/ledger-only-proves-a-claim/)，另一种被表面信号带偏的情形：账本里的 `exit 0` 只证明有人申报过成功，验收要看产物指纹。
