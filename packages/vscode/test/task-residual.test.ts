import { describe, expect, it } from 'vitest'
import type { ToWebview } from '../src/protocol.ts'
import { createTaskCenter } from '../src/tasks.ts'

/** 2026-11-24 真机：close 成功后 postTasks 被 detach 丢弃，切回面板
 * rehydrate 空守卫不补推，残条可点、close 报「没有任务」。两条行为回归：
 * ① close 查无此任务幂等清条（推空列表 + ok）② rehydrate 空也推。 */
const makeCenter = () => {
  const posted: ToWebview[] = []
  const center = createTaskCenter({
    folder: '/tmp/sc-test',
    post: (msg) => {
      posted.push(msg)
      return true
    },
    defaultSummaryInContext: () => false,
    session: async () => {
      throw new Error('这两个用例不应建立 session')
    },
    requestApproval: async () => 'deny',
  })
  return { center, posted }
}

const emptyTasksMsg = (posted: ToWebview[]) =>
  posted.find((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')

describe('任务条残留修复', () => {
  it('close 查无此任务：幂等返回 ok 并推空列表清条', async () => {
    const { center, posted } = makeCenter()
    const r = await center.close('反思', 'ui')
    expect(r.ok).toBe(true)
    expect(emptyTasksMsg(posted)?.tasks).toEqual([])
  })

  it('rehydrate：runs 空也推送空列表（替换 webview 旧快照）', () => {
    const { center, posted } = makeCenter()
    center.rehydrate()
    expect(emptyTasksMsg(posted)?.tasks).toEqual([])
  })
})
