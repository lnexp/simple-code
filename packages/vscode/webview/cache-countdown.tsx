import { useEffect, useState } from 'react'

/** 倒计时的显示态。null = 不渲染（从没响应过 / 没有 TTL 数据） */
export type CacheCountdownState = {
  /** 分钟文本（12-11 起紧凑式，紧跟图标、无「缓存」二字）：`5分` / `<1分`；
      过期为空串——只剩灰图标，状态改写进 title */
  value: string
  /** 过了 TTL：整颗灰显 */
  expired: boolean
} | null

/**
 * 「🕒 N分」的显示计算（12-11 冻结例外；
 * 当晚改紧凑式方案 B：无「缓存」二字，过期只剩灰图标）。
 * 纯函数不碰钟——now 由调用方传，分钟边界可测。
 *
 * - 在途（running 且无挂起工具）：满值不动。起点是 markResponded、
 *   每次请求结束都刷新，请求在途时恒显示满值
 * - 工具执行/等审批/空闲：从起点往下数，剩余向下取整到分；不足 1 分 `<1分`
 * - 超过 TTL：值空串（组件只渲染灰图标）
 */
export const cacheCountdown = (opts: {
  anchor: number | null
  ttlMs: number
  now: number
  running: boolean
  pendingTools: boolean
}): CacheCountdownState => {
  const { anchor, ttlMs, now, running, pendingTools } = opts
  if (anchor === null || ttlMs <= 0) return null
  if (running && !pendingTools) {
    return { value: `${Math.floor(ttlMs / 60_000)}分`, expired: false }
  }
  const remainMs = ttlMs - (now - anchor)
  if (remainMs <= 0) return { value: '', expired: true }
  const remainMin = Math.floor(remainMs / 60_000)
  return { value: remainMin >= 1 ? `${remainMin}分` : '<1分', expired: false }
}

/** 底栏的缓存倒计时。15s 一跳：显示粒度是分钟，每秒重画纯属浪费 */
export function CacheCountdown(props: {
  anchor: number | null
  ttlMs: number
  running: boolean
  pendingTools: boolean
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (props.anchor === null || props.ttlMs <= 0) return
    const id = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(id)
  }, [props.anchor, props.ttlMs])
  const st = cacheCountdown({ ...props, now })
  if (st === null) return null
  // title 开头先说状态（紧凑式下过期时连字都没有，悬停是唯一去处），
  // 再接估算口径的原文
  const status = st.expired ? '缓存已过期。' : `缓存约剩 ${st.value}。`
  return (
    <span
      className={st.expired ? 'usage-cache expired' : 'usage-cache'}
      title={`${status}SC 按 cacheTtlMs（${Math.floor(props.ttlMs / 60_000)} 分钟）估算：距上次响应超过它，下一条消息会全价重写缓存并顺带压缩；服务端实际缓存可能更久`}
    >
      <i className="codicon codicon-clock" aria-hidden="true" />
      {st.value}
    </span>
  )
}
