import type { Session } from './session.ts'

/**
 * 排一个定时器，返回取消它的函数。换掉它测试就不用真的等几秒 */
export type SetTimer = (ms: number, fn: () => void) => () => void

const defaultTimer: SetTimer = (ms, fn) => {
  const handle = setTimeout(fn, ms)
  return () => clearTimeout(handle)
}

/**
 * 空闲超过 `idleSummarizeDelayMs` 就让 session 去做一个 turn 的 L0 摘要
 * （design.md §9.7）。
 *
 * 「空闲」由调用方定义：CLI 是「提示符出来了、用户还没敲完一行」，VS Code
 * 面板是「一轮跑完了、用户还没发下一条」。两个前端在各自的空闲起点 arm，
 * 空闲被打断（敲了东西 / 发了新消息）时 disarm。
 *
 * **一段空闲只触发一次，跑完不重新计时。** 攒下的几段照样会摘完：kickSummary
 * 有进展（真产出了摘要）就自己 setTimeout 续下一次（session.ts）。这里原来
 * 跑完就重新计时，没活可干也每 3 秒一圈——每圈全量读摘要表 6–7 遍，真库
 * （主任务 8682 行、trunk 4905 行，99% 已被合并顶掉）一圈 1–2s，每个空闲会话
 * 各转各的，扩展宿主主线程一半时间耗在空转上，切目录排在后面
 * （2026-11-25 CPU profile，note dir-switch-lag-v3-sqlite-reads）。代价：摘要/
 * 合并失败后不再自动重试，等该会话下一个 step 或下一轮
 *
 * 并发规则由 `session.summarizeIdle` 自己保证（同时最多一个、已经在跑的不打断），
 * 这里不判断——判断散在两处迟早对不上。**「loop 跑着就不开新的」那条已经不在了**
 * （§9.7 修正二）：摘要现在也由每个 step 跑完时触发，空闲只是它的另一个入口，
 * 不再是唯一入口。
 *
 * 放在 core 而不是各前端各写一份的理由是实测过的教训：watchIdle 起初只在
 * CLI 里，VS Code 扩展上线后没人记得接这条线，摘要在扩展里一次都没跑过——
 * 538 条消息攒着没有 L0，卸载全退化成「头部+路径」，窗口压不下去。
 */
export function watchIdle(session: Session, setTimer: SetTimer = defaultTimer) {
  const delay = session.config.config.memory.idleSummarizeDelayMs
  let cancel: (() => void) | null = null

  const arm = () => {
    // 配 0 就是关掉这个功能。配置项本来就允许 0（schema 是 nonnegative），
    // 不挡的话会排一个 0ms 定时器，变成每轮结束都摘一次
    if (delay <= 0) return
    cancel?.()
    cancel = setTimer(delay, () => {
      cancel = null
      // 不 await：这里是定时器回调，没人接它的 promise。摘要本身永不抛异常
      // （session.ts 的注释），所以不会有未处理的 rejection
      void session.summarizeIdle()
    })
  }

  return {
    arm,
    disarm: () => {
      cancel?.()
      cancel = null
    },
  }
}
