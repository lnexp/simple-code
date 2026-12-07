import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Attendance, ToWebview } from '../src/protocol.ts'
import { createTaskCenter } from '../src/tasks.ts'

/** 2026-12-01 用户拍板：审批默认值守按谁开的任务分——用户开的默认弹卡
 *  询问、agent 派的照旧按无人处理拒。此前一刀切 unattended：用户开的任务
 *  遇审批也静默拒，想被问得先去任务卡手动切「询问」。 */
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const makeCenter = (folder: string, store: Record<string, Attendance> = {}) =>
  createTaskCenter({
    folder,
    post: ((_msg: ToWebview) => true) as unknown as (m: ToWebview) => boolean,
    defaultSummaryInContext: () => false,
    session: async () => {
      throw new Error('这些用例不应建立 session')
    },
    requestApproval: async () => 'deny',
    attendanceStore: {
      get: (owner: string) => store[owner] ?? null,
      set: (owner: string, mode: Attendance) => {
        store[owner] = mode
      },
    },
  })

const writeManifest = (folder: string, m: Record<string, unknown>): void => {
  const d = join(folder, '.simple-code', 'tasks')
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${m.owner}.json`), JSON.stringify(m))
}

describe('审批默认值守按谁开的分（2026-12-01）', () => {
  it('用户开的任务（create，+ 任务）：默认询问 attended', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-att-'))
    dirs.push(folder)
    const center = makeCenter(folder)
    const r = await center.create({ name: '查一下构建', text: 'hi' }, '', {})
    expect('name' in r).toBe(true)
    expect(center.attendanceOf('查一下构建')).toBe('attended')
  })

  it('agent 派的任务（dispatchUnique）：默认拒绝 unattended', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-att-'))
    dirs.push(folder)
    const center = makeCenter(folder)
    const r = await center.dispatchUnique('检查构建状态', { parent: '' })
    expect('name' in r).toBe(true)
    expect(center.attendanceOf('检查构建状态')).toBe('unattended')
  })

  it('reload 恢复：manifest.via=user 默认询问；无 via 的老任务、agent 派的默认拒绝', () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-att-'))
    dirs.push(folder)
    writeManifest(folder, {
      owner: 't1',
      name: '用户开的',
      createdAt: '2026-11-30T00:00:00.000Z',
      via: 'user',
    })
    writeManifest(folder, { owner: 't2', name: '老任务', createdAt: '2026-11-29T00:00:00.000Z' })
    writeManifest(folder, {
      owner: 't3',
      name: 'agent派的',
      createdAt: '2026-11-28T00:00:00.000Z',
      via: 'agent',
    })
    const center = makeCenter(folder)
    expect(center.attendanceOf('用户开的')).toBe('attended')
    expect(center.attendanceOf('老任务')).toBe('unattended')
    expect(center.attendanceOf('agent派的')).toBe('unattended')
  })

  it('reload 恢复：手动切过的值守态（attendanceStore，owner 键）压过 via 默认', () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-att-'))
    dirs.push(folder)
    writeManifest(folder, {
      owner: 't1',
      name: '用户开的',
      createdAt: '2026-11-30T00:00:00.000Z',
      via: 'user',
    })
    writeManifest(folder, {
      owner: 't3',
      name: 'agent派的',
      createdAt: '2026-11-28T00:00:00.000Z',
      via: 'agent',
    })
    const center = makeCenter(folder, { t1: 'off', t3: 'attended' })
    expect(center.attendanceOf('用户开的')).toBe('off')
    expect(center.attendanceOf('agent派的')).toBe('attended')
  })
})
