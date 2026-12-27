import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShrinkCache } from '../src/llm/image-cache'
import type { ImagePart, Part } from '../src/llm/types'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const image = (data = 'orig'): ImagePart => ({ type: 'image', data, mimeType: 'image/png' })

describe('createShrinkCache 磁盘层', () => {
  it('新实例（模拟 reload）命中盘上的压缩结果，不再调用 shrink', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-image-cache-'))
    dirs.push(dir)
    const first = createShrinkCache(8)
    const shrink = vi.fn(
      async (): Promise<Part> => ({
        type: 'image',
        data: 'shrunk',
        mimeType: 'image/jpeg',
      }),
    )
    const out1 = await first(image(), shrink, dir)
    expect(out1).toMatchObject({ type: 'image', data: 'shrunk', mimeType: 'image/jpeg' })
    expect(shrink).toHaveBeenCalledTimes(1)
    const second = createShrinkCache(8)
    const fail = vi.fn(async (): Promise<Part> => {
      throw new Error('should not shrink')
    })
    const out2 = await second(image(), fail, dir)
    expect(out2).toMatchObject({ type: 'image', data: 'shrunk', mimeType: 'image/jpeg' })
    expect(fail).not.toHaveBeenCalled()
  })

  it('原样放行（PASS）也落盘，新实例命中返回传入的 part', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-image-cache-'))
    dirs.push(dir)
    const part = image('small')
    const first = createShrinkCache(8)
    await first(part, async () => part, dir)
    const second = createShrinkCache(8)
    const fail = vi.fn(async (): Promise<Part> => {
      throw new Error('should not shrink')
    })
    const out = await second(part, fail, dir)
    expect(out).toBe(part)
    expect(fail).not.toHaveBeenCalled()
  })

  it('失败占位符不落盘，新实例仍会重试', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-image-cache-'))
    dirs.push(dir)
    const first = createShrinkCache(8)
    const bad = await first(
      image(),
      async () => ({ type: 'text', text: '[image omitted: could not decode image]' }),
      dir,
    )
    expect(bad.type).toBe('text')
    const second = createShrinkCache(8)
    const retry = vi.fn(
      async (): Promise<Part> => ({
        type: 'image',
        data: 'ok',
        mimeType: 'image/jpeg',
      }),
    )
    const out = await second(image(), retry, dir)
    expect(out).toMatchObject({ type: 'image', data: 'ok' })
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
