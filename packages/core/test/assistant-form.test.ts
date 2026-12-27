import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ASSISTANT_CONFIG_PATH,
  applyAssistantEdit,
  type EditAssistantOp,
  readAssistantForm,
  writeAssistantEdit,
} from '../src/config/assistant-form.ts'
import { readSettingsView } from '../src/config/settings-edit.ts'
import { applySettingsEdit } from '../src/config/settings-write.ts'

/**
 * 个人助手配置（~/.simple-code/assistant/config.json）的表单化读写
 * （12-07 用户批准设置页加分区）。读取的回落语义对齐网关侧
 * readAssistantConfig（gateway-assistant.ts）：字段非法回默认、不猜。
 */

let dir = ''
let assistantPath = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'simple-code-assistant-'))
  await mkdir(join(dir, 'assistant'))
  assistantPath = join(dir, 'assistant', 'config.json')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const SAMPLE = `{
  // 我的助手配置：网关启动时读一次
  "enabled": true,
  "folder": "~/Code/assistant",
  "hours": { "start": "09:00", "end": "22:00" },
  "workdays": [1, 2, 3, 4, 5],
  "groupWhitelist": ["oc_abc123", "oc_def456"],
  "groupMaxMembers": 30,
  "pollMinutes": 5
}`

/** SAMPLE 带注释——断言值用 jsonc 解析 */
const parseJ = (t: string): Record<string, unknown> =>
  parse(t, undefined, { allowTrailingComma: true }) as Record<string, unknown>

const DEFAULTS = {
  enabled: false,
  folder: '',
  hours: { start: '09:00', end: '22:00' },
  workdays: [1, 2, 3, 4, 5, 6, 7],
  groupWhitelist: [],
  groupMaxMembers: 30,
  pollMinutes: 5,
}

describe('readAssistantForm（读侧投影）', () => {
  it('文件不存在 → 全默认形态（页面可从零创建）', async () => {
    expect(await readAssistantForm(assistantPath)).toEqual({ ...DEFAULTS, path: assistantPath })
  })

  it('坏 JSON → 同默认形态', async () => {
    await writeFile(assistantPath, '{Oops', 'utf8')
    expect(await readAssistantForm(assistantPath)).toEqual({ ...DEFAULTS, path: assistantPath })
  })

  it('合法文件 → 字段读出', async () => {
    await writeFile(assistantPath, SAMPLE, 'utf8')
    expect(await readAssistantForm(assistantPath)).toEqual({
      path: assistantPath,
      enabled: true,
      folder: '~/Code/assistant',
      hours: { start: '09:00', end: '22:00' },
      workdays: [1, 2, 3, 4, 5],
      groupWhitelist: ['oc_abc123', 'oc_def456'],
      groupMaxMembers: 30,
      pollMinutes: 5,
    })
  })

  it('字段级残缺回落与 readAssistantConfig 同语义：非法回默认、不猜', async () => {
    await writeFile(
      assistantPath,
      JSON.stringify({
        enabled: 'yes',
        folder: 42,
        hours: { start: '09:00' },
        workdays: [1, 9, 2, 2],
        groupWhitelist: ['oc_abc123', 7, ''],
        groupMaxMembers: 0,
        pollMinutes: 15,
      }),
      'utf8',
    )
    const v = await readAssistantForm(assistantPath)
    expect(v.enabled).toBe(false) // !== true 就是关（enabled 非 true 整个不跑）
    expect(v.folder).toBe('')
    expect(v.hours).toEqual({ start: '09:00', end: '22:00' }) // end 缺 → 整组回默认
    expect(v.workdays).toEqual([1, 2]) // 1-7 过滤（9 剔掉），重复去重
    expect(v.groupWhitelist).toEqual(['oc_abc123']) // 只留非空字符串
    expect(v.groupMaxMembers).toBe(30) // < 1 回默认
    expect(v.pollMinutes).toBe(15) // 合法保留
  })
})

describe('applyAssistantEdit（纯文本写）', () => {
  it('部分更新只动带上的键：手写注释与其余字段原样保留', () => {
    const out = applyAssistantEdit(SAMPLE, assistantPath, {
      op: 'editAssistant',
      hours: { start: '08:30', end: '21:00' },
    })
    expect(out).toContain('// 我的助手配置：网关启动时读一次')
    expect(out).toContain('"start": "08:30"')
    expect(out).toContain('"end": "21:00"')
    expect(out).toContain('"folder": "~/Code/assistant"') // 没带的键不动
    const j = parseJ(out)
    expect(j.folder).toBe('~/Code/assistant')
    expect(j.workdays).toEqual([1, 2, 3, 4, 5])
  })

  it('enabled 单独写（关助手不碰别的键）', () => {
    const out = applyAssistantEdit(SAMPLE, assistantPath, { op: 'editAssistant', enabled: false })
    const j = parseJ(out)
    expect(j.enabled).toBe(false)
    expect(j.folder).toBe('~/Code/assistant')
  })

  it('从零建：带全部字段 → 完整配置', () => {
    const out = applyAssistantEdit(null, assistantPath, {
      op: 'editAssistant',
      enabled: true,
      folder: '/Users/u/Code/assistant',
      hours: { start: '09:00', end: '22:00' },
      workdays: [1, 2, 3, 4, 5],
      groupWhitelist: ['oc_a', 'oc_b'],
      groupMaxMembers: 20,
      pollMinutes: 10,
    })
    expect(JSON.parse(out)).toEqual({
      enabled: true,
      folder: '/Users/u/Code/assistant',
      hours: { start: '09:00', end: '22:00' },
      workdays: [1, 2, 3, 4, 5],
      groupWhitelist: ['oc_a', 'oc_b'],
      groupMaxMembers: 20,
      pollMinutes: 10,
    })
  })

  it('空 edit 拒绝：没有要改的字段', () => {
    expect(() => applyAssistantEdit(SAMPLE, assistantPath, { op: 'editAssistant' })).toThrow(
      '没有要改的字段',
    )
  })

  it('坏 JSON 文件上写 → 抛给用户看的文案', async () => {
    await writeFile(assistantPath, '{Oops', 'utf8')
    const text = await readFile(assistantPath, 'utf8')
    expect(() =>
      applyAssistantEdit(text, assistantPath, { op: 'editAssistant', enabled: false }),
    ).toThrow('不是合法的 JSON')
  })

  it('workdays 去重保序', () => {
    const out = applyAssistantEdit(SAMPLE, assistantPath, {
      op: 'editAssistant',
      workdays: [3, 1, 3, 7],
    })
    expect(parseJ(out).workdays).toEqual([3, 1, 7])
  })
})

describe('applyAssistantEdit（宿主守卫：校验不过整条拒绝）', () => {
  const bad = (edit: EditAssistantOp): string => {
    try {
      applyAssistantEdit(SAMPLE, assistantPath, edit)
      return ''
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  it('enabled 非布尔', () => {
    expect(bad({ op: 'editAssistant', enabled: 'yes' as unknown as boolean })).toContain('布尔')
  })
  it('folder 空串 / 非字符串', () => {
    expect(bad({ op: 'editAssistant', folder: '  ' })).toContain('工作目录')
    expect(bad({ op: 'editAssistant', folder: 42 as unknown as string })).toContain('工作目录')
  })
  it('folder ~ 开头展开成绝对路径（网关原样精确比较，~ 形态会静默失效）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-af-'))
    try {
      await writeAssistantEdit(join(dir, 'config.json'), {
        op: 'editAssistant',
        folder: '~/Code/assistant',
      })
      expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')).folder).toBe(
        join(homedir(), 'Code/assistant'),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('hours 格式坏', () => {
    expect(bad({ op: 'editAssistant', hours: { start: '9', end: '22:00' } })).toContain('HH:MM')
    expect(bad({ op: 'editAssistant', hours: { start: '24:00', end: '22:00' } })).toContain('HH:MM')
    expect(bad({ op: 'editAssistant', hours: { start: '09:00' } as never })).toContain('HH:MM')
  })
  it('hours start >= end（写进去网关读不出，要在写侧拦）', () => {
    expect(bad({ op: 'editAssistant', hours: { start: '22:00', end: '22:00' } })).toContain('晚于')
    expect(bad({ op: 'editAssistant', hours: { start: '23:00', end: '08:00' } })).toContain('晚于')
  })
  it('workdays 空数组 / 越界 / 非整数', () => {
    expect(bad({ op: 'editAssistant', workdays: [] })).toContain('至少选一个工作日')
    expect(bad({ op: 'editAssistant', workdays: [0] })).toContain('1-7')
    expect(bad({ op: 'editAssistant', workdays: [8] })).toContain('1-7')
    expect(bad({ op: 'editAssistant', workdays: [1.5] })).toContain('1-7')
  })
  it('groupWhitelist 空串元素 / 非数组', () => {
    expect(bad({ op: 'editAssistant', groupWhitelist: ['oc_a', ' '] })).toContain('白名单')
    expect(bad({ op: 'editAssistant', groupWhitelist: 'oc_a' as unknown as string[] })).toContain(
      '白名单',
    )
  })
  it('groupMaxMembers / pollMinutes 非正整数', () => {
    expect(bad({ op: 'editAssistant', groupMaxMembers: 0 })).toContain('正整数')
    expect(bad({ op: 'editAssistant', groupMaxMembers: 1.5 })).toContain('正整数')
    expect(bad({ op: 'editAssistant', pollMinutes: 0 })).toContain('正整数')
    expect(bad({ op: 'editAssistant', pollMinutes: 2.5 })).toContain('正整数')
  })
})

describe('applySettingsEdit（分流到 assistant 文件）', () => {
  it('editAssistant 写到 assistant 文件：不存在新建 mode 600，返回视图带 assistant 段', async () => {
    // settings.json 得先在（设置页列表形态的前提），只验 assistant 分流
    const settings = join(dir, 'settings.json')
    await writeFile(settings, '{"provider":"p"}', 'utf8')
    const view = await applySettingsEdit(
      settings,
      {
        op: 'editAssistant',
        enabled: true,
        folder: '/Users/u/Code/assistant',
        hours: { start: '09:00', end: '22:00' },
        workdays: [1, 2, 3, 4, 5],
        groupWhitelist: [],
        groupMaxMembers: 30,
        pollMinutes: 5,
      },
      assistantPath,
    )
    const j = JSON.parse(await readFile(assistantPath, 'utf8')) as Record<string, unknown>
    expect(j).toEqual({
      enabled: true,
      folder: '/Users/u/Code/assistant',
      hours: { start: '09:00', end: '22:00' },
      workdays: [1, 2, 3, 4, 5],
      groupWhitelist: [],
      groupMaxMembers: 30,
      pollMinutes: 5,
    })
    expect((await stat(assistantPath)).mode & 0o777).toBe(0o600)
    expect(view.assistant).toMatchObject({
      enabled: true,
      folder: '/Users/u/Code/assistant',
    })
  })

  it('editAssistant 不动 settings.json（宿主没接路径 → 拒绝）', async () => {
    const settings = join(dir, 'settings.json')
    await writeFile(settings, '{"provider":"p"}', 'utf8')
    await expect(
      applySettingsEdit(settings, { op: 'editAssistant', enabled: false }),
    ).rejects.toThrow('助手')
    expect(await readFile(settings, 'utf8')).toBe('{"provider":"p"}')
    expect(await readFile(assistantPath, 'utf8').catch(() => 'ENOENT')).toBe('ENOENT') // 拒绝时不新建
  })

  it('宿主守卫在 fs 层同样生效：非法 hours 不落盘', async () => {
    await expect(
      applySettingsEdit(
        join(dir, 'settings.json'),
        { op: 'editAssistant', hours: { start: '25:00', end: '22:00' } },
        assistantPath,
      ),
    ).rejects.toThrow('HH:MM')
    expect(await readFile(assistantPath, 'utf8').catch(() => 'ENOENT')).toBe('ENOENT')
  })
})

describe('readSettingsView 的 assistant 段', () => {
  it('带 assistantPath → 投影那份文件；不带 → null（测试/未接宿主）', async () => {
    const settings = join(dir, 'settings.json')
    await writeFile(settings, '{"provider":"p"}', 'utf8')
    await writeFile(assistantPath, JSON.stringify({ enabled: true }), 'utf8')
    const withA = await readSettingsView(settings, assistantPath)
    expect(withA.assistant).toMatchObject({ enabled: true, folder: '' })
    const without = await readSettingsView(settings)
    expect(without.assistant).toBeNull()
  })
})

it('ASSISTANT_CONFIG_PATH 指到用户级 assistant 目录', () => {
  expect(ASSISTANT_CONFIG_PATH).toMatch(/\.simple-code[\\/]assistant[\\/]config\.json$/)
})
