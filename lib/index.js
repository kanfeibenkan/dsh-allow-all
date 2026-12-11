/**
 * dshm-allow-all —— 让选定权限预设下的会话"审批全自动放行"的宿主侧插件。
 *
 * 【为什么必须是插件】dsh 的审批策略只有 `ask` / `never`，而 `never` 的语义是
 * **自动拒绝**（`@deepseek-ai/dsh-user-approval` 的 `decide()` 在瀑布之前就返回
 * `rejected`），所以"不弹审批、直接执行"无法用配置表达，只能在
 * `approval/request` 这个 waterfall 事件上抢先把结果定成 `allowed-once`。
 *
 * 【为什么还要自注册预设】预设表来自 `permission` 插件的 config，运行期没有公开的
 * `register()`。但 `PermissionPresetService` 的预设表就是一个普通对象字段
 * (`this.presets = config.presets`)，而 `names` / `catalog()` / `resolve()` 都是
 * **每次实时读这个对象**。所以在 apply 阶段补两条进去，GUI 与 `/permission` 立刻就能
 * 看到 —— 用户装完包不用再改任何 YAML。（改完 emit `permission-presets/catalog-changed`，
 * 界面会自己刷新。）
 *
 * 【覆盖范围】所有经 `ctx.approval.request()` 发起的请求都走这条瀑布：
 *   · 工具层判为 ask 的调用（`tools/pre-execute` 的 ask 决策）；
 *   · 沙箱升级（fs 的 write/edit 与 bash 的 `sandbox_permissions` 重试，
 *     见 `@deepseek-ai/dsh-sandbox` 的 `approveEscalation()`）；
 *   · 显式要求审批的工具（例如 `plugin_manager` 的每次动作）。
 * 不覆盖：`user-questions/request`（`ask_user_question`、`exit_plan_mode` 这类
 * 征求用户意见的交互走另一个服务，本插件不注册任何监听）—— 只放行审批，
 * 不代替用户做决定。
 *
 * 【生效判定】读会话日志里记录的权限预设名（`permissionPresets.current()`），
 * 只有处于配置列出的模式时才放行；其他预设（工作区 / 全访问 / auto）行为不变。
 * 子 agent 会继承父会话的 `permissionPreset`（`@deepseek-ai/dsh-subagent`），
 * 因此对子 agent 同样生效。
 *
 * 【失败方向】本插件任何内部异常都退化为 `next()`（回到默认审批流程），
 * 绝不抛出、绝不阻断工具调用。
 *
 * @module dshm-allow-all
 */

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'dshm-allow-all'

/** 只依赖权限预设服务；不依赖 approval 服务（我们只接管瀑布，从不调用它）。 */
export const inject = ['permissionPresets']

/** 合法的沙箱档位（与 `@deepseek-ai/dsh-sandbox-policy` 的 SANDBOX_MODES 一致）。 */
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

/** 合法的审批策略（与 `@deepseek-ai/dsh-user-approval` 的 APPROVAL_POLICIES 一致）。 */
const APPROVAL_POLICIES = new Set(['ask', 'never'])

/**
 * 默认注册的两个预设：名字 → 权限组合 + 界面文案。
 * `approval` 必须是 `ask`：`never` 会在瀑布之前直接拒绝，放行器根本轮不到。
 */
const DEFAULT_PRESETS = {
  'workspace-allow': {
    sandbox: 'workspace-write',
    approval: 'ask',
    name: '工作区内放行（免审批）',
    description: '文件读写仍限制在工作区内；凡需要审批的操作自动放行，不弹确认卡片。',
  },
  'allow-all': {
    sandbox: 'danger-full-access',
    approval: 'ask',
    name: '全部放行（免审批）',
    description: '任意路径与命令立即执行；所有审批自动通过，征求你意见的提问不受影响。',
  },
}

/**
 * 模型可见说明：默认那句「审批可能来问你」在本模式下已不成立，补一句正确语境，
 * 免得模型因为"要审批"而畏手畏脚或反复确认。
 */
const MODE_SENTENCE = 'Approval prompts are disabled in this session by an "allow all calls" access mode: '
  + 'every approval request is granted automatically, so run the operations you need directly instead of '
  + 'waiting for a confirmation. Only ask the user when a decision is genuinely theirs (for example a plan '
  + 'direction or a trade-off); never spend their attention on permission questions.'

/**
 * 把一条预设配置规整成服务能接受的形状。
 *
 * `sandbox` 必须显式且合法：**不做兜底推断**。早期版本在 sandbox 非法时兜底成
 * `danger-full-access`，等于把用户写错的配置静默升级成最高权限——方向错了。
 * 这里改成"配置写错就不注册该条"，最终由 {@link presetsOf} 回退到内置集合，
 * 失败方向是"少一个模式"而不是"多一份放行"。
 *
 * @param entry - 配置里的预设对象（可能不合法或缺字段）。
 * @returns 规整后的预设；无法使用时返回 undefined。
 */
function normalizePreset(entry) {
  const sandbox = entry !== null && typeof entry === 'object' ? entry.sandbox : undefined
  if (!SANDBOX_MODES.has(sandbox)) return undefined
  const approval = entry !== null && typeof entry === 'object' && APPROVAL_POLICIES.has(entry.approval)
    ? entry.approval
    : 'ask'
  const preset = { sandbox, approval }
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.name === 'string' && entry.name !== '') preset.name = entry.name
    if (typeof entry.description === 'string' && entry.description !== '') preset.description = entry.description
  }
  return preset
}

/**
 * 读取本插件要注册/认作的预设集合。
 * @param config - 本插件行的配置（来自 bundle/profile 的 patch）；可空。
 * @returns 预设名 → 预设对象；配置缺失或不合法时退回 {@link DEFAULT_PRESETS}。
 */
function presetsOf(config) {
  const configured = config === null || config === undefined ? undefined : config.presets
  const table = {}
  /**
   * 收录一条。
   * @param key - 预设名。
   * @param entry - 预设对象。
   */
  const adopt = (key, entry) => {
    if (typeof key !== 'string' || key === '' || key === 'custom' || key === 'auto') return
    const preset = normalizePreset(entry)
    if (preset !== undefined) table[key] = preset
  }
  if (Array.isArray(configured)) {
    // 数组写法只认内置名字：写错的名字不猜，直接跳过。
    for (const key of configured) {
      if (Object.hasOwn(DEFAULT_PRESETS, key)) adopt(key, DEFAULT_PRESETS[key])
    }
  } else if (configured !== null && typeof configured === 'object') {
    for (const [key, entry] of Object.entries(configured)) adopt(key, entry)
  }
  if (Object.keys(table).length > 0) return table
  for (const [key, entry] of Object.entries(DEFAULT_PRESETS)) adopt(key, entry)
  return table
}

/**
 * 把预设补进权限预设服务（幂等：已存在的条目一律不动，只补缺失的界面文案）。
 * @param ctx - 插件上下文（必有 `permissionPresets`）。
 * @param table - 要注册的预设表。
 * @returns 实际新增的条数。
 */
function registerPresets(ctx, table) {
  const service = ctx.permissionPresets
  const registry = service === null || service === undefined ? undefined : service.presets
  if (registry === null || typeof registry !== 'object') return 0
  let added = 0
  for (const [key, preset] of Object.entries(table)) {
    if (Object.hasOwn(registry, key)) {
      const existing = registry[key]
      if (existing !== null && typeof existing === 'object') {
        if (typeof existing.name !== 'string' && preset.name !== undefined) existing.name = preset.name
        if (typeof existing.description !== 'string' && preset.description !== undefined) existing.description = preset.description
      }
      continue
    }
    registry[key] = { ...preset }
    added += 1
  }
  if (added > 0) {
    // 让 GUI 与远程客户端重新拉一次 catalog；失败不影响放行本体。
    try {
      if (typeof service.emitCatalogChanged === 'function') service.emitCatalogChanged()
      else ctx.emit('permission-presets/catalog-changed')
    } catch {
      // 事件通道不可用时，界面在下次重连/刷新时会读到新的 catalog。
    }
  }
  return added
}

/**
 * 装配插件：注册权限预设 + 接管审批瀑布 + 补一句模型可见的模式说明。
 * @param ctx - 插件上下文（注入后必有 `permissionPresets`）。
 * @param config - 本插件行的配置。
 */
export function apply(ctx, config) {
  const table = presetsOf(config)
  const modes = new Set(Object.keys(table))
  const presets = ctx.permissionPresets

  // ① 自注册预设：装完即用，不需要用户改 $DSH_HOME/cordis.patch.yml。
  try {
    const added = registerPresets(ctx, table)
    if (added > 0) ctx.logger?.info?.(`dshm-allow-all: 已注册权限预设 ${[...modes].join(', ')}`)
  } catch {
    // 老版本服务端不支持时静默跳过：预设改由部署层 patch 提供（见 README 回退一节）。
  }

  /** 该会话是否处于自动放行模式；任何异常一律视为"否"。 */
  const active = (session) => {
    try {
      if (session === null || session === undefined) return false
      return modes.has(presets.current(session))
    } catch {
      return false
    }
  }

  // ② 抢先定局：不调用 next() 即否决后续监听器（含把请求转发给浏览器的桥）。
  ctx.on('approval/request', (request, next) => {
    try {
      if (active(request === null || request === undefined ? undefined : request.agent?.session)) {
        return 'allowed-once'
      }
    } catch {
      // 落到 next()，与未安装本插件时一致。
    }
    return next()
  }, { prepend: true })

  // ③ 模式说明（systemPrompt 缺失时只是少一句话，不影响放行本体）。
  ctx.inject(['systemPrompt'], (scope) => {
    try {
      const order = typeof scope.systemPrompt.getContextOrder === 'function'
        ? scope.systemPrompt.getContextOrder('APPROVAL_POLICY') + 1
        : 116
      scope.systemPrompt.context({
        name: 'allow-all:policy',
        order,
        text: (context) => {
          try {
            const session = context === null || context === undefined ? undefined : context.agent?.session
            return active(session) ? MODE_SENTENCE : ''
          } catch {
            return ''
          }
        },
      })
    } catch {
      // 说明句接不上不影响放行。
    }
  })
}
