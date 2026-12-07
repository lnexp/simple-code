import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeTaskManifest } from '@simple-code/core'
import { afterEach, describe, expect, it } from 'vitest'
import { createTaskCenter } from '../src/tasks.ts'

/** 2026-11-17~26 task_bridge_reject 7 次全是「没有任务「…」」：agent 拿任务书
 * 整行首行（任务名只取前 20 字）或自己改写的说法去续派，报错不给现有名，
 * 只能再跑一次无参列表才认得出。报错直接带上现有任务名。 */
const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const centerWith = async (names: string[]) => {
  const folder = await mkdtemp(join(tmpdir(), 'sc-task-send-'))
  dirs.push(folder)
  names.forEach((name, i) => {
    writeTaskManifest(folder, { owner: `task-t${i}`, name, createdAt: '2026-11-26T00:00:00Z' })
  })
  return createTaskCenter({
    folder,
    post: () => true,
    defaultSummaryInContext: () => false,
    session: async () => {
      throw new Error('名字对不上就该在建 session 之前拒掉')
    },
    requestApproval: async () => 'deny',
  })
}

describe('续派时任务名对不上', () => {
  it('报错带上现有任务名', async () => {
    const center = await centerWith(['dev seq208 的 17 个提交逐', '反思'])
    const error = center.send('17 个提交逐条 dev 实测验证', '继续', undefined, 'agent')
    expect(error).toBe(
      '没有任务「17 个提交逐条 dev 实测验证」；现有任务：「dev seq208 的 17 个提交逐」「反思」',
    )
  })

  it('一个任务都没有时直说', async () => {
    const center = await centerWith([])
    expect(center.send('AgentContext', '继续', undefined, 'agent')).toBe(
      '没有任务「AgentContext」；当前没有任务',
    )
  })
})
