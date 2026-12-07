import { describe, expect, it, vi } from 'vitest'

/**
 * Windows 路径语义回归（2026-11-28 Windows 真机栈溢出）。
 *
 * 现场：`cd /c/Users/…` 后在 win32 语义下 cwd 算成 `C:\c\Users\…`（≠ 项目
 * root），随后命令里的相对路径进「cd 后按 cwd 解析」分支——旧守卫用
 * `t.startsWith('/')` 判绝对路径，`C:\…` 判不出、被当相对反复 resolve，
 * 而 resolve(cwd, 绝对) 原样返回 → 每圈都进同一分支 → 无限递归 → 爆栈。
 *
 * path.win32 是纯函数（Mac 上也能跑），fs 打桩让 `C:\` 路径「存在」，
 * 两者合起来在非 Windows 机器上复现 Windows 的判定语义。
 */
vi.mock('node:path', async (orig) => {
  const real = (await orig()) as typeof import('node:path')
  const w = real.win32
  return { ...real, ...w, default: w }
})
vi.mock('node:fs', async (orig) => {
  const real = (await orig()) as typeof import('node:fs')
  const isWin = (p: unknown) => String(p).startsWith('C:')
  return {
    ...real,
    existsSync: (p: string) => (isWin(p) ? true : real.existsSync(p)),
    realpathSync: (p: string) => (isWin(p) ? p : real.realpathSync(p)),
  }
})

const { classify } = await import('../src/tools/approval.ts')

const ROOT = 'C:\\Users\\winuser\\Desktop\\test'
const base = { askCommands: [], denyCommands: [], env: { HOME: 'C:\\Users\\winuser' } }

describe('Windows：cd 后相对路径的落点判定', () => {
  it('cwd 是 C:\\ 风格且不等于 root 时收敛，不再无限递归', () => {
    // `cd /c/Users/…` 的 cwd 在 win32 语义下是 C:\c\Users\…（≠ root）：
    // 相对路径 x.ps1 要按它解析——修复前这里爆栈
    const v = classify('cd /c/Users/winuser/Desktop/test && cat x.ps1', ROOT, base)
    expect(v.kind).toBe('ask')
  })

  it('cwd 落在项目外时相对路径按 cwd 判项目外', () => {
    // cwd 与 root 不同（cd 到项目外目录），相对路径按 cwd 解析后判 ask
    const v = classify('cd /c/x && cat y.txt', ROOT, base)
    expect(v.kind).toBe('ask')
  })
})
