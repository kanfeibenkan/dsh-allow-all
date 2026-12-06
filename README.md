# dshm-allow-all

> 给 DeepSeek Harness 加一个「**免审批放行**」访问模式：切到该模式后，所有审批请求立即放行，
> 工具调用不再停在审批卡片前；而 `ask_user_question` / `exit_plan_mode` 这类**征求你意见**的
> 交互完全不受影响。

一个极小的 Cordis 插件（114 行 JS，零依赖、无编译、无构建步骤）。装上后，会话里只有
「需要你拍板的问题」会来找你，权限类询问全部自动通过。

## 它解决什么问题

dsh 的审批策略只有两个值：`ask` 和 `never`。直觉上「`never` = 不弹审批、直接执行」，
但**实际语义是相反**的：`never` 会在审批瀑布之前就返回 `rejected`（自动拒绝）。
所以「不弹卡片、直接执行」这件事**无法用配置表达**，只能在 `approval/request` 这个
waterfall 事件上抢先把结果定成 `allowed-once` —— 这就是本插件存在的唯一理由。

## 两个模式

装上并完成下面的「一次手工步骤」后，权限选择器里会多出两个预设：

| 预设 key | 沙箱 | 审批策略 | 效果 |
|---|---|---|---|
| `workspace-allow` | `workspace-write` | `ask` | 文件读写仍限制在工作区内；**凡需要审批处自动放行**（含沙箱升级），不弹卡片 |
| `allow-all` | `danger-full-access` | `ask` | 任意路径、任意命令立即执行；**凡需要审批处自动放行**，不弹卡片 |

切换是**会话级**的：切回普通预设，审批立刻恢复原样。子 agent 会继承父会话的预设，
所以对子 agent 同样生效。

## 覆盖范围

会被自动放行的（都走 `ctx.approval.request()`）：

- 工具层判定为 ask 的调用；
- **沙箱升级**：`write` / `edit` / `bash` 带 `sandbox_permissions` 的一次性越权重试
  （`@deepseek-ai/dsh-sandbox` 的 `approveEscalation()`）；
- 显式要求审批的工具（例如 `plugin_manager` 的每次动作）。

**不会**被碰的：

- `user-questions/request` —— `ask_user_question`、`exit_plan_mode` 走另一个服务，
  本插件不注册任何监听，你的决策权不受影响；
- 其他预设（`workspace-write` / `danger-full-access` / `auto`）行为完全不变。

## 安装

### 方式一：地址安装（推荐，git 仓库）

```bash
# CLI（把 <profile> 换成你的 profile 名，例如 default / desktop）
dsh plugin --profile <profile> add github:你的用户名/dshm-allow-all#v0.1.0
```

也可以在 GUI 的插件页 / 插件市场的安装输入框里直接粘贴地址：

```
github:你的用户名/dshm-allow-all#v0.1.0
```

装完 dsh 会自动把包登记进 profile 的 `dsh.profile.bundles`（检测到 `dsh.bundle` 时），
重启应用生效。

支持的形式（`@deepseek-ai/dsh-plugin-manager` 的 `parseInstallSpec`）：

| 形式 | 例子 |
|---|---|
| GitHub 简写（**推荐**，可钉 tag / 子目录） | `github:user/repo#v0.1.0`、`github:user/repo#v0.1.0&path:/packages/allow-all` |
| git 协议 | `git+https://github.com/user/repo.git#v0.1.0`、`git@github.com:user/repo.git#v0.1.0` |
| tarball | `https://example.com/dshm-allow-all-0.1.0.tgz` |
| npm 包名 | `dshm-allow-all@0.1.0`（需先发布到 registry） |
| 本地绝对路径 | `/abs/path/to/dshm-allow-all` |

> 钉 tag（`#v0.1.0`）比用默认分支稳妥：分支一变，别人装到的内容就变了。
> DSHM 端侧还会把 `https://github.com/user/repo` 或 `user/repo` 这类裸地址自动归一化成
> `github:user/repo#ref&path:/sub`，粘贴网页地址也能装。

本包**没有构建步骤**（纯 JS，无 `prepare` / `postinstall`），所以不会触发 pnpm 的
build-script 拦截，不需要额外 `allowBuilds`。

### 方式二：本地目录安装

```bash
dsh plugin --profile <profile> add /绝对路径/to/dshm-allow-all
```

或按老办法手动放置：包拷到 `$DSH_HOME/profiles/<profile>/node_modules/dshm-allow-all/`，
`package.json` 的 `dependencies` 与 `dsh.profile.bundles` 各加一条，重启。

### 必做：一次性把「预设表」写进 home 层

插件只负责**放行**；两个模式的**定义**是配置，必须写在 `$DSH_HOME/cordis.patch.yml`
（home 层）。因为 dsh 的 patch 应用顺序是：

```
bundle 层 → profiles/<profile>/cordis.patch.yml → $DSH_HOME/cordis.patch.yml → --patch 覆盖层
```

home 层最靠后、且不属于任何会被自动重建的目录，所以模式定义放这里不会被覆盖。

往 `$DSH_HOME/cordis.patch.yml` 追加（已有同 id 的 `permission` 行就整行替换，**config 是整块替换**，
`defaultPreset` 和整张 `presets` 表要写全）：

```yaml
- id: permission
  config:
    defaultPreset: danger-full-access      # 想默认就用新模式，改成 workspace-allow / allow-all
    presets:
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
      workspace-allow:                     # ← 本插件新增
        sandbox: workspace-write
        approval: ask
      allow-all:                           # ← 本插件新增
        sandbox: danger-full-access
        approval: ask
```

改完重启应用。

两个必须注意的点：

1. **`approval` 必须是 `ask`**。写成 `never` 会在进入审批瀑布前直接 `rejected`，插件根本轮不到。
2. **预设条目里不要写 `name` / `description`**。DSHM（鸿蒙端）的 home 层预检会把这里的 `name:`
   当成"插件引用"去解析，一旦解析不到就把**整份 `cordis.patch.yml` 隔离**掉
   （现象：重启后所有模式凭空消失，`dshm-host.log` 里有一行「home 层预检：隔离 cordis.patch.yml」）。
   不带这两个字段在任何环境都安全，UI 会直接显示 key。

## 使用

```bash
/permission allow-all          # 切到全放行
/permission workspace-allow    # 切到工作区内放行
/permission                    # 不带参数：列出全部预设 / 查看当前值
```

GUI 里也能在权限选择器里点选。验证放行是否生效：找一个平时会弹审批的操作（例如
`plugin_manager` 的任意动作、写工作区外的文件），看它是否**直接执行**。

## 配置

插件行可带 `config.presets` 覆盖它认作"自动放行"的预设名集合（默认
`['workspace-allow', 'allow-all']`）：

```yaml
- insert:
    - id: dshm-allow-all
      name: dshm-allow-all
      config:
        presets: ['allow-all', 'my-custom-preset']
```

想挂到别处而不是根层，改 `cordis.patch.yml` 的 `insert` 位置即可；但挂在根层才能让每个
agent（含子 agent 的作用域链）共享同一个审批瀑布闸口。

## 实机限制（如实登记）

- 审批层只拿得到 `toolName / callId / reason`，**没有路径与参数**，所以「只放行工作区内的东西」
  无法在审批层实现 —— `workspace-allow` 的边界完全来自文件沙箱本身；而模型一旦自己发起
  `sandbox_permissions` 升级，由于审批自动通过，那条调用就是一次性全权。
- `workspace-allow` 下如果本机 `workspace-write` 没有可用沙箱后端（缺 Landlock / bwrap，
  鸿蒙端侧即如此），普通 `bash` 会直接报 `SandboxUnavailableError`；要"任何命令都立即跑"请用
  `allow-all`。
- `allow-all` 等于**完全信任**：任意路径读写、任意命令、`plugin_manager` 安装/卸载插件都不再确认。
  只在你确实要无人值守执行时使用。
- 插件不改变新会话的默认预设，默认值仍由上面 `defaultPreset` 决定。

## 回滚

- 只撤某个模式：从 `$DSH_HOME/cordis.patch.yml` 的 `presets` 里删掉对应条目（并同步改插件的
  `config.presets`），重启。
- 撤模式定义：删掉整个 `permission` 行（或整个 home patch 文件），重启 → 回到出厂预设。
- 撤插件：从 profile 的 `dsh.profile.bundles` 删掉 `dshm-allow-all` 并卸载依赖
  （`dsh plugin --profile <profile> remove dshm-allow-all`），重启。

## 兼容性

- 插件只用 `approval/request` 瀑布、`permissionPresets.current()`、`systemPrompt.context()`
  三处公开接口，内部异常一律 `next()` 降级（绝不阻断工具调用、绝不抛错）。
- 刻意**不声明** `engines.dsh` / dsh 相关 `peerDependencies`：声明了就会在版本不匹配时
  被拒绝安装或激活。若你只在某个确定版本上使用，建议自行加上：
  ```json
  "engines": { "dsh": ">=0.2.0" }
  ```
- 无原生依赖，理论上跨平台（Windows / macOS / Linux / 鸿蒙端侧均可）。

## 目录结构

```
dshm-allow-all/
├── package.json          # dsh.bundle.patch 指向 cordis.patch.yml
├── cordis.patch.yml      # bundle patch：把插件 insert 到根层
├── lib/index.js          # 全部逻辑（114 行）
├── locale/{en,zh}.json   # 插件元数据文案
└── README.md
```

## 开发记录（本机实测，2026-12-06）

- 首版：预设表最初写在 `profiles/<profile>/cordis.patch.yml`，重启后被 DSHM 整份重建抹掉 → 改到 home 层。
- home 层初版在预设条目里写了 `name` / `description`，被 home 层预检误判为"引用了不可加载的插件"，
  整份文件被隔离；去掉这两个字段后通过。
- 实机验证（会话切到 `allow-all`）：
  - 会话投影 `permissions = { preset: "allow-all", sandbox: "danger-full-access", approval: "ask" }`；
  - `plugin_manager list_plugins`（平时必须审批）**无卡片直接返回** ⇒ 放行生效；
  - `ask_user_question` **照常弹卡片并拿到回答** ⇒ 征求意见的通道未被影响；
  - 系统提示里同时出现 approval 服务的 `ask` 说明与插件补的模式说明。
- `workspace-allow` 分支验证：
  - 不申请升级直接写工作区外 → `[sandbox: file access denied under workspace-write mode]`
    ⇒ 文件边界仍然生效；
  - 同一写入带 `sandbox_permissions: danger-full-access` + `justification` → 无审批卡片、直接成功
    ⇒ 升级被自动放行；
  - 普通 `bash` → `SandboxUnavailableError`（本机无沙箱后端，既有事实）。

## License

MIT
