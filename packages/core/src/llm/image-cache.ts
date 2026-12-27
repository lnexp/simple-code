import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ImagePart, Part } from './types'

/** 原样放行的标记——存它而不存旧 part，理由见下 */
const PASS = 'pass'

/**
 * 发送侧压缩结果缓存（resizer.ts 用）：原图 sha1 → shrinkPart 的结果。
 *
 * 「库里存原图、每次请求现压」的设计不变，只是同一张图只压一次。photon
 * 是同步 wasm：没有缓存时，带 20 张 Retina 截图的任务每次请求都把宿主主
 * 线程卡 6–13s，面板切目录跟着卡（2026-11-17，note
 * resize-every-request-loop-lag）。命中只付一次 sha1（MB 级几毫秒）。
 *
 * 原样放行存 PASS、命中时还**本次传进来的** part：调用方靠
 * `result === part` 判「没改」并保住消息引用（regions 按引用圈保底区），
 * 还缓存里的旧对象会让整条消息被当成改过。压过的图同理只取 data/mimeType，
 * 其余字段（detail）跟本次的 part 走。
 *
 * Map 按插入序迭代：命中删了重插 = 移到最近；超上限丢头部（最久没用）
 *
 * 磁盘层（可选 diskDir）：reload 重启进程后内存 Map 清零，live 里的旧图
 * 每个会话首轮都要用 photon 同步重压一遍（2026-12-16 assistant 实测 11 张
 * 850ms，loop_lag 1052ms）。按原图 sha1 落盘，进程重建后命中文件不再解码。
 * 只落「原样放行」和成功压出的图；占位符（解码/压缩失败）不落盘，下次重试。
 */
export function createShrinkCache(max: number) {
  const map = new Map<string, Part | typeof PASS>()
  const remember = (key: string, value: Part | typeof PASS): void => {
    map.delete(key)
    map.set(key, value)
    if (map.size > max) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }
  return async (part: ImagePart, shrink: () => Promise<Part>, diskDir?: string): Promise<Part> => {
    const key = createHash('sha1').update(part.data).digest('hex')
    let hit = map.get(key)
    if (hit === undefined && diskDir !== undefined) {
      const disk = readDisk(diskDir, key)
      if (disk !== undefined) {
        remember(key, disk)
        hit = disk
      }
    }
    if (hit !== undefined) {
      remember(key, hit)
      if (hit === PASS) return part
      return hit.type === 'image' ? { ...part, data: hit.data, mimeType: hit.mimeType } : hit
    }
    const result = await shrink()
    const stored = result === part ? PASS : result
    remember(key, stored)
    if (diskDir !== undefined) {
      if (stored === PASS) writeDisk(diskDir, key, PASS, max)
      else if (stored.type === 'image') writeDisk(diskDir, key, stored, max)
    }
    return result
  }
}

type DiskEntry = { pass: true } | { data: string; mimeType: string }

function readDisk(dir: string, key: string): Part | typeof PASS | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')) as DiskEntry | undefined
    if (raw && 'pass' in raw && raw.pass === true) return PASS
    if (
      raw &&
      'data' in raw &&
      'mimeType' in raw &&
      typeof raw.data === 'string' &&
      typeof raw.mimeType === 'string'
    )
      return { type: 'image', data: raw.data, mimeType: raw.mimeType }
  } catch {
    /* 没建过/损坏都当 miss */
  }
  return undefined
}

function writeDisk(dir: string, key: string, value: ImagePart | typeof PASS, max: number): void {
  try {
    mkdirSync(dir, { recursive: true })
    const entry: DiskEntry =
      value === PASS ? { pass: true } : { data: value.data, mimeType: value.mimeType }
    const target = join(dir, `${key}.json`)
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(entry), 'utf8')
    renameSync(tmp, target)
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    if (files.length > max) {
      const oldest = files
        .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime)
        .slice(0, files.length - max)
      for (const { f } of oldest) unlinkSync(join(dir, f))
    }
  } catch {
    /* 磁盘缓存是加速层，写失败不影响本次结果 */
  }
}
