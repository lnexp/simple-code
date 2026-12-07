import { describe, expect, it } from 'vitest'
import { type SetTimer, watchIdle } from '../src/session/idle.ts'
import type { Session } from '../src/session/session.ts'

/** 手动定时器：记下排了几个、手动触发 */
const manualTimer = () => {
  const pending: (() => void)[] = []
  const setTimer: SetTimer = (_ms, fn) => {
    pending.push(fn)
    return () => {
      const i = pending.indexOf(fn)
      if (i >= 0) pending.splice(i, 1)
    }
  }
  return { pending, setTimer }
}

/** summarizeIdle 由测试手动放行，模拟「摘要正在跑」 */
const fakeSession = () => {
  let finish: () => void = () => {}
  let calls = 0
  const session = {
    config: { config: { memory: { idleSummarizeDelayMs: 3000 } } },
    summarizeIdle: () => {
      calls++
      return new Promise<void>((resolve) => {
        finish = resolve
      })
    },
  } as unknown as Session
  return { session, finish: () => finish(), calls: () => calls }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('watchIdle', () => {
  // 续摘靠 kickSummary 的进展链（session.ts），这里跑完不再排——原来无条件
  // 重排，空闲会话没活也每 3 秒全量读一圈摘要表，扩展宿主主线程一半耗在空转
  // 上（2026-11-25，note dir-switch-lag-v3-sqlite-reads）。不重排也就没有了
  // 2026-09-28~30 那种「disarm 后在跑的摘要跑完又排一个、3 秒后读已关的库」
  it('摘要跑完不再自动排下一次', async () => {
    const t = manualTimer()
    const s = fakeSession()
    const idle = watchIdle(s.session, t.setTimer)
    idle.arm()
    expect(t.pending).toHaveLength(1) // 前提：确实排上了、下面触发的是它
    t.pending.shift()?.()
    expect(s.calls()).toBe(1) // 到点确实去摘了
    s.finish()
    await flush()
    expect(t.pending).toHaveLength(0)
  })
})
