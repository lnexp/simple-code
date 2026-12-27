import { useState } from 'react'
import { fmtTok, type TurnUsage } from './events.ts'

/**
 * 一轮结束后挂在最后一条 assistant 消息下的元信息条。
 *
 * **只做我们真有数据的那几项。** agent 模式徽章、provider logo、改动
 * 文件列表、导出图片、朗读——我们没有 agent 模式概念，也没引
 * html-to-image，硬凑等于造假数据（CLAUDE.md §2：不加没要求的东西）。
 */

export const formatElapsed = (ms: number): string => {
  const sec = ms / 1000
  // 不足一分钟给一位小数，超过就 "2m 34s"——
  // 秒数三位以上时小数位没有信息量
  if (sec < 60) return `${sec.toFixed(1)}s`
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`
}

/**
 * 时间戳。同一天只给时分——聊天里绝大多数消息就是今天的，带上日期是噪音。
 * 跨天了才补日期，避免「11:11」到底是哪天说不清
 */
const formatStamp = (at: number): string => {
  const date = new Date(at)
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  return sameDay ? hhmm : `${date.getMonth() + 1}/${date.getDate()} ${hhmm}`
}

/**
 * 页脚的 token 用量与缓存命中率（本轮累计：轮内每次请求的 usage 相加）。
 * 口径同 core 的 Usage：inputTokens 不含缓存，全部输入 = 未缓存 + 缓存写入
 * + 缓存命中；命中率 = 缓存命中 ÷ 全部输入。全 0 = 渠道没报 usage，不显示
 */
export function UsageFooterItems({ usage }: { usage?: TurnUsage | null | undefined }) {
  if (usage == null) return null
  const totalInput = usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens
  if (totalInput + usage.outputTokens === 0) return null
  // 向下截断到 1 位小数，不用四舍五入：99.7% 舍成 100% 会把未命中的
  // 那部分藏掉（整数运算避免 0.29*1000=289.99 这类浮点误差）
  const hitPct =
    totalInput === 0 ? null : Math.floor((usage.cacheReadInputTokens * 1000) / totalInput) / 10
  return (
    <>
      <span
        className="footer-item footer-tokens"
        title={`本轮累计：输入 ${fmtTok(totalInput)}（未缓存 ${fmtTok(usage.inputTokens)} · 缓存写入 ${fmtTok(usage.cacheCreationInputTokens)} · 缓存命中 ${fmtTok(usage.cacheReadInputTokens)}）· 输出 ${fmtTok(usage.outputTokens)}`}
      >
        <i className="codicon codicon-symbol-numeric" aria-hidden />↑{fmtTok(totalInput)} ↓
        {fmtTok(usage.outputTokens)}
      </span>
      {hitPct !== null && (
        <span
          className="footer-item footer-cache"
          title={`缓存命中率 ${hitPct}% = 缓存命中 ${fmtTok(usage.cacheReadInputTokens)} ÷ 全部输入 ${fmtTok(totalInput)}`}
        >
          <i className="codicon codicon-pie-chart" aria-hidden />
          缓存命中 {hitPct}%
        </span>
      )}
    </>
  )
}

/**
 * 复制按钮。成功后图标切成对勾 1.2s——**没有这个反馈的话点了和没点一样**，
 * 用户会反复点。navigator.clipboard 在 webview 里可用（同源 https 上下文）
 */
function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)

  const copy = (): void => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setDone(true)
        setTimeout(() => setDone(false), 1200)
      },
      // 失败就保持原图标。这里没有能给用户看的地方，弹窗又太重
      () => undefined,
    )
  }

  return (
    <button
      type="button"
      className="footer-btn"
      data-done={done}
      title={done ? '已复制' : '复制回答'}
      aria-label={done ? '已复制' : '复制回答'}
      onClick={copy}
    >
      <i className={`codicon codicon-${done ? 'check' : 'copy'}`} aria-hidden />
    </button>
  )
}

export function MessageFooter({
  model,
  elapsedMs,
  finishedAt,
  usage,
  text,
}: {
  /** 来自扩展侧的 `state` 消息。session 建起来之前是 null，那时不显示 */
  model: string | null
  elapsedMs: number | undefined
  finishedAt: number
  usage?: TurnUsage | null | undefined
  text: string
}) {
  return (
    <div className="footer">
      {model !== null && (
        <span className="footer-item footer-model" title={model}>
          <i className="codicon codicon-chip" aria-hidden />
          {model}
        </span>
      )}
      <UsageFooterItems usage={usage} />
      {elapsedMs !== undefined && (
        // 本轮有「处理过程」那一行时，耗时已在那行显示，这里由 CSS 藏掉（style.ts
        // .footer-elapsed）。没有命令的轮没有那一行，耗时只在这里
        <span className="footer-item footer-elapsed" title="本轮耗时">
          <i className="codicon codicon-watch" aria-hidden />
          {formatElapsed(elapsedMs)}
        </span>
      )}
      <span className="footer-item footer-time" title={new Date(finishedAt).toLocaleString()}>
        <i className="codicon codicon-clock" aria-hidden />
        {formatStamp(finishedAt)}
      </span>
      <span className="footer-actions">
        <CopyButton text={text} />
      </span>
    </div>
  )
}
