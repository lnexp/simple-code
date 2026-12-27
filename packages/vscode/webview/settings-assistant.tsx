import type { AssistantFormView, SettingsEdit } from '@simple-code/core'
import { useState } from 'react'
import type { GatewayChats } from '../src/protocol.ts'
import { Field, FormButtons } from './settings-shared.tsx'

/**
 * 「个人助手」分区（12-07 用户批准表单化）：~/.simple-code/assistant/
 * config.json 的表单。字段是本地态、「保存」整包写回（editAssistant 带全部
 * 字段）；宿主逐字段校验，不过整条拒绝、错误显示在分区顶部的 serverError。
 * 配置网关启动时读一次——保存只落盘不换进程，生效提示照此写。
 */

/** 周一~周日；下标 +1 = ISO 星期（workdays 的数字） */
const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

export function AssistantSection({
  assistant,
  busy,
  onWrite,
  result,
  chats,
  chatsBusy,
  onChats,
}: {
  assistant: AssistantFormView
  busy: boolean
  onWrite: (edit: SettingsEdit) => void
  /** 写回回执（nonce 每次写回 +1）：分区只认自己保存之后的回执 */
  result: { nonce: number; ok: boolean; error: string | null }
  chats: GatewayChats | null
  chatsBusy: boolean
  onChats: () => void
}) {
  const [enabled, setEnabled] = useState(assistant.enabled)
  const [folder, setFolder] = useState(assistant.folder)
  const [start, setStart] = useState(assistant.hours.start)
  const [end, setEnd] = useState(assistant.hours.end)
  const [days, setDays] = useState<number[]>(assistant.workdays)
  const [whitelist, setWhitelist] = useState<string[]>(assistant.groupWhitelist)
  const [maxMembers, setMaxMembers] = useState(String(assistant.groupMaxMembers))
  const [poll, setPoll] = useState(String(assistant.pollMinutes))
  // 挂载时的 nonce：本分区只有「保存」一个写入口，之后 nonce 涨了就是自己的回执
  const [mountedNonce] = useState(result.nonce)
  const saved = result.nonce > mountedNonce && result.ok

  const toggleGroup = (id: string): void => {
    setWhitelist((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))
  }
  const toggleDay = (d: number): void => {
    setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]))
  }

  const save = (): void => {
    onWrite({
      op: 'editAssistant',
      enabled,
      folder,
      hours: { start, end },
      workdays: days,
      groupWhitelist: whitelist,
      groupMaxMembers: Number(maxMembers),
      pollMinutes: Number(poll),
    })
  }

  return (
    <>
      <div className="sec">个人助手</div>
      <div className="card">
        <div className="toggle-row">
          <div className="txt">
            <div>启用个人助手</div>
            <div className="hint">
              网关按工作时段轮询飞书私聊与群，消息投给工作目录里的 SC，人只在末端把关。
            </div>
          </div>
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={enabled}
            aria-label="启用个人助手"
            onClick={() => setEnabled(!enabled)}
          />
        </div>
        <div className="side-row">
          <Field label="工作目录" hint="助手 SC 的工作目录（网关把飞书消息投给这里）。">
            <input
              type="text"
              aria-label="工作目录"
              placeholder="如 ~/Code/assistant"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
            />
          </Field>
          <Field
            label="工作时段（24 小时制）"
            hint="时段内轮询并投递；时段外只记台账，开工一起消化。"
          >
            <div className="hm">
              <input
                type="text"
                aria-label="开始时间"
                placeholder="09:00"
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
              <span>–</span>
              <input
                type="text"
                aria-label="结束时间"
                placeholder="22:00"
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </div>
          </Field>
          <Field label="工作日" hint="只在这些天跑；时段与工作日都过才投递。">
            <div className="day-row">
              {DAYS.map((label, i) => (
                <label key={label} className="check">
                  <input
                    type="checkbox"
                    checked={days.includes(i + 1)}
                    onChange={() => toggleDay(i + 1)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="大群人数上限" hint="超过它的群只收 @我 的消息，不记背景消息。">
            <input
              type="number"
              aria-label="大群人数上限"
              min={1}
              value={maxMembers}
              onChange={(e) => setMaxMembers(e.target.value)}
            />
          </Field>
          <Field label="轮询间隔（分钟）" hint="每几分钟拉一次新消息。">
            <input
              type="number"
              aria-label="轮询间隔"
              min={1}
              value={poll}
              onChange={(e) => setPoll(e.target.value)}
            />
          </Field>
          <FormButtons saveLabel="保存" busy={busy} onSave={save} />
          {saved && (
            <div className="hint">已保存。助手配置网关启动时读一次——换网关进程后生效。</div>
          )}
        </div>
      </div>
      <div className="card">
        <div className="toggle-row">
          <div className="txt">
            <div>群白名单</div>
            <div className="hint">
              白名单里的群不管人数都全量看背景消息。点「加载我的群」拉列表勾选，随「保存」写入。
            </div>
            {whitelist.length > 0 && <div className="hint">当前名单：{whitelist.join('、')}</div>}
          </div>
          <button type="button" className="btn secondary" disabled={chatsBusy} onClick={onChats}>
            {chatsBusy ? '加载中…' : '加载我的群'}
          </button>
        </div>
        {chats !== null && chats.error !== null && (
          <div className="field side-row">
            <div className="err">加载不了：{chats.error}</div>
            <div className="hint">
              排查：npm i -g @larksuite/cli、lark-cli auth login；路径写进
              ~/.simple-code/gateway/config.json 的 larkCli。
            </div>
          </div>
        )}
        {chats !== null && chats.error === null && (
          <div className="group-list">
            {chats.chats.length === 0 && <div className="hint">没有拉到群。</div>}
            {chats.chats.map((g) => (
              <label key={g.id} className="check">
                <input
                  type="checkbox"
                  checked={whitelist.includes(g.id)}
                  onChange={() => toggleGroup(g.id)}
                />
                <span>
                  {g.name}（{g.id.slice(-6)}）
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
    </>
  )
}
