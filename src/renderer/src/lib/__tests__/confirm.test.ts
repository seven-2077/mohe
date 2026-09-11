import { describe, expect, it } from 'vitest'
import {
  askConfirm,
  getPendingConfirm,
  mapConfirmKey,
  settleConfirm,
  subscribeConfirm
} from '../confirm'

/**
 * T10-A:应用内确认服务(替代 window.confirm)纯逻辑测试。
 * 服务为渲染层模块级单例,与 DOM 无关,可在 node 环境直测:
 * 未决态/应答解析/并发防御/订阅通知。
 * M2c Task 3 补:Esc=取消 的按键语义映射(mapConfirmKey 纯函数,
 * ConfirmDialog 的 onKeyDown 委托它做按键→动作决策)与「新确认打开后
 * Esc 自然归位」链路 —— 仓库 vitest 仅含 .test.ts(node 无 jsdom),
 * 组件键盘行为以此纯映射 + 服务链路的等价覆盖代替 DOM 派发测试。
 */

describe('lib/confirm(T10-A 应用内确认服务)', () => {
  it('askConfirm 后存在未决确认;settleConfirm(true) 解析为 true 并清空', async () => {
    const promise = askConfirm({ message: '有未保存的修改,确定放弃?' })
    const pending = getPendingConfirm()
    expect(pending).not.toBeNull()
    expect(pending?.message).toBe('有未保存的修改,确定放弃?')
    // 默认文案兜底
    expect(pending?.title).toBe('确认')
    expect(pending?.confirmText).toBe('确定')
    expect(pending?.cancelText).toBe('取消')
    settleConfirm(true)
    await expect(promise).resolves.toBe(true)
    expect(getPendingConfirm()).toBeNull()
  })

  it('settleConfirm(false) 解析为 false(取消=保留语义)', async () => {
    const promise = askConfirm({ message: 'm' })
    settleConfirm(false)
    await expect(promise).resolves.toBe(false)
    expect(getPendingConfirm()).toBeNull()
  })

  it('自定义标题/按钮文案与 danger 原样透出', () => {
    void askConfirm({
      title: '放弃未保存修改',
      message: '正文已在你生成期间被修改,仍要应用 AI 结果吗?',
      confirmText: '仍要应用',
      cancelText: '取消',
      danger: true
    })
    const pending = getPendingConfirm()
    expect(pending?.title).toBe('放弃未保存修改')
    expect(pending?.confirmText).toBe('仍要应用')
    expect(pending?.cancelText).toBe('取消')
    expect(pending?.danger).toBe(true)
    settleConfirm(true)
  })

  it('未决期间再次 askConfirm 以 false 关闭先前请求(并发防御)', async () => {
    const first = askConfirm({ message: 'first' })
    const second = askConfirm({ message: 'second' })
    await expect(first).resolves.toBe(false)
    expect(getPendingConfirm()?.message).toBe('second')
    settleConfirm(false)
    await expect(second).resolves.toBe(false)
    expect(getPendingConfirm()).toBeNull()
  })

  it('settleConfirm 在无未决请求时为空操作(不抛)', () => {
    expect(getPendingConfirm()).toBeNull()
    expect(() => settleConfirm(true)).not.toThrow()
    expect(() => settleConfirm(false)).not.toThrow()
  })

  it('subscribeConfirm 在未决变化时通知,退订后不再通知', () => {
    let calls = 0
    const unsubscribe = subscribeConfirm(() => {
      calls += 1
    })
    void askConfirm({ message: 'c1' })
    expect(calls).toBe(1)
    settleConfirm(false)
    expect(calls).toBe(2)
    unsubscribe()
    void askConfirm({ message: 'c2' })
    expect(calls).toBe(2) // 退订后不再收到通知
    settleConfirm(false)
    expect(getPendingConfirm()).toBeNull()
  })

  it('Esc 应答链路:mapConfirmKey 命中 cancel → settleConfirm(false),作用于当前未决确认(新确认打开后 Esc 自然归位)', async () => {
    // 前一个确认未决时再 ask:并发防御先以 false 关闭旧请求,当前未决为新请求
    const first = askConfirm({ message: 'first' })
    const second = askConfirm({ message: 'second' })
    await expect(first).resolves.toBe(false)
    expect(getPendingConfirm()?.message).toBe('second')
    // 用户在弹窗内按 Esc:ConfirmDialog 委托 mapConfirmKey 判定为取消 → 应答当前确认
    if (mapConfirmKey({ key: 'Escape' }) === 'cancel') {
      settleConfirm(false)
    }
    await expect(second).resolves.toBe(false)
    expect(getPendingConfirm()).toBeNull()
  })
})

describe('mapConfirmKey(Esc=取消 按键→动作映射,M2c Task 3)', () => {
  it('Escape 映射为 cancel(取消=安全默认)', () => {
    expect(mapConfirmKey({ key: 'Escape' })).toBe('cancel')
  })

  it('其余按键不映射(含大小写变体与历史键名),返回 null 交给默认行为', () => {
    expect(mapConfirmKey({ key: 'escape' })).toBeNull()
    expect(mapConfirmKey({ key: 'Esc' })).toBeNull()
    expect(mapConfirmKey({ key: 'Enter' })).toBeNull()
    expect(mapConfirmKey({ key: 'Tab' })).toBeNull()
    expect(mapConfirmKey({ key: ' ' })).toBeNull()
    expect(mapConfirmKey({ key: 'a' })).toBeNull()
    expect(mapConfirmKey({ key: '' })).toBeNull()
  })
})
