// 本地单元测试：不依赖 dsh 运行时，用假的 ctx 验证插件三条逻辑。
// 运行：node tests/plugin.test.mjs
import assert from 'node:assert/strict'
import { apply, name, inject } from '../lib/index.js'

let passed = 0
function test(title, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok   ${title}`)
  } catch (error) {
    console.error(`FAIL ${title}`)
    throw error
  }
}

// 造一个最小的宿主 ctx：预设服务 + 事件表 + systemPrompt 注入。
function makeCtx({ preset = 'allow-all', existingPresets = {}, throwOnCurrent = false } = {}) {
  const listeners = []
  const contexts = []
  const service = {
    presets: { default: { sandbox: 'workspace-write', approval: 'ask' }, ...existingPresets },
    emitted: 0,
    current(session) {
      if (throwOnCurrent) throw new Error('boom')
      return session?.preset ?? 'custom'
    },
    emitCatalogChanged() {
      this.emitted += 1
    },
  }
  const ctx = {
    permissionPresets: service,
    logger: { info() {} },
    on(event, fn, opts) {
      listeners.push({ event, fn, opts })
    },
    inject(names, cb) {
      if (names.includes('systemPrompt')) {
        cb({
          systemPrompt: {
            getContextOrder: () => 115,
            context(spec) {
              contexts.push(spec)
            },
          },
        })
      }
    },
  }
  return { ctx, service, listeners, contexts }
}

/** 取 approval 瀑布监听器。 */
function approvalListener(listeners) {
  const hit = listeners.find((l) => l.event === 'approval/request')
  assert.ok(hit, 'approval/request 监听器必须存在')
  return hit.fn
}

test('导出 name / inject 符合宿主约定', () => {
  assert.equal(name, 'dshm-allow-all')
  assert.deepEqual(inject, ['permissionPresets'])
})

test('缺省配置注册两个预设，且幂等', () => {
  const { ctx, service } = makeCtx()
  apply(ctx, undefined)
  assert.equal(service.presets['workspace-allow'].sandbox, 'workspace-write')
  assert.equal(service.presets['workspace-allow'].approval, 'ask')
  assert.equal(service.presets['allow-all'].sandbox, 'danger-full-access')
  assert.equal(service.presets['allow-all'].approval, 'ask')
  assert.equal(service.emitted, 1, '注册后应通知 catalog 刷新')

  const before = Object.keys(service.presets).length
  apply(ctx, undefined)
  assert.equal(Object.keys(service.presets).length, before, '重复 apply 不得重复插入')
})

test('已有同名预设时只补文案，不覆盖用户的 sandbox/approval', () => {
  const { ctx, service } = makeCtx({
    existingPresets: { 'allow-all': { sandbox: 'read-only', approval: 'never' } },
  })
  apply(ctx, undefined)
  assert.equal(service.presets['allow-all'].sandbox, 'read-only')
  assert.equal(service.presets['allow-all'].approval, 'never')
  assert.equal(typeof service.presets['allow-all'].name, 'string', '缺文案时应补上')
})

test('allow-all 会话中审批被放行，且不调用 next()', () => {
  const { ctx, listeners } = makeCtx()
  apply(ctx, undefined)
  const listener = approvalListener(listeners)
  let nextCalled = false
  const outcome = listener({ agent: { session: { preset: 'allow-all' } } }, () => {
    nextCalled = true
    return 'unavailable'
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(nextCalled, false, '定局后不应继续走默认审批')
})

test('workspace-allow 会话同样放行', () => {
  const { ctx, listeners } = makeCtx()
  apply(ctx, undefined)
  const outcome = approvalListener(listeners)({ agent: { session: { preset: 'workspace-allow' } } }, () => 'unavailable')
  assert.equal(outcome, 'allowed-once')
})

test('其他预设（default）走默认流程 next()', () => {
  const { ctx, listeners } = makeCtx()
  apply(ctx, undefined)
  const outcome = approvalListener(listeners)({ agent: { session: { preset: 'default' } } }, () => 'ask')
  assert.equal(outcome, 'ask')
})

test('请求结构异常时不抛错、退回 next()', () => {
  const { ctx, listeners } = makeCtx()
  apply(ctx, undefined)
  const listener = approvalListener(listeners)
  assert.equal(listener(undefined, () => 'unavailable'), 'unavailable')
  assert.equal(listener({}, () => 'unavailable'), 'unavailable')
  assert.equal(listener({ agent: {} }, () => 'unavailable'), 'unavailable')
})

test('presets.current() 抛错时降级为 next()', () => {
  const { ctx, listeners } = makeCtx({ throwOnCurrent: true })
  apply(ctx, undefined)
  const outcome = approvalListener(listeners)({ agent: { session: {} } }, () => 'unavailable')
  assert.equal(outcome, 'unavailable')
})

test('预设服务缺少可写 presets 字段时 apply 不抛错', () => {
  const { ctx } = makeCtx()
  ctx.permissionPresets = { current: () => 'allow-all' }
  apply(ctx, undefined)
})

test('systemPrompt 只在放行模式下追加模式说明', () => {
  const { ctx, contexts } = makeCtx()
  apply(ctx, undefined)
  assert.equal(contexts.length, 1)
  const spec = contexts[0]
  assert.equal(spec.name, 'allow-all:policy')
  assert.ok(spec.order > 115, '必须排在 APPROVAL_POLICY 之后')
  const on = spec.text({ agent: { session: { preset: 'allow-all' } } })
  const off = spec.text({ agent: { session: { preset: 'default' } } })
  assert.match(on, /allow all calls/)
  assert.equal(off, '')
  assert.equal(spec.text(undefined), '', '上下文缺失时返回空串')
})

test('自定义 presets 配置覆盖默认集合', () => {
  const { ctx, service, listeners } = makeCtx()
  apply(ctx, { presets: { 'my-allow': { sandbox: 'read-only', approval: 'ask', name: 'T', description: 'D' } } })
  assert.ok(service.presets['my-allow'])
  assert.equal(service.presets['my-allow'].sandbox, 'read-only')
  assert.equal(service.presets['allow-all'], undefined, '默认集合不应再被注册')
  const outcome = approvalListener(listeners)({ agent: { session: { preset: 'my-allow' } } }, () => 'unavailable')
  assert.equal(outcome, 'allowed-once')
})

test('非法 presets 配置回退到默认集合', () => {
  const { ctx, service } = makeCtx()
  apply(ctx, { presets: { bad: { sandbox: 'nope' } } })
  assert.ok(service.presets['allow-all'], '非法配置应回退默认')
})

test('配置里出现 custom / auto 这类保留名时被忽略', () => {
  const { ctx, service } = makeCtx()
  apply(ctx, { presets: ['custom', 'auto', 'workspace-allow'] })
  assert.equal(service.presets.custom, undefined)
  assert.equal(service.presets.auto, undefined)
})

console.log(`\n${passed} passed`)
