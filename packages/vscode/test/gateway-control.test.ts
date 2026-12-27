import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkLarkCli, listLarkGroups } from '../src/gateway-control.ts'

/** checkLarkCli 用真子进程跑：假 lark-cli 按 argv 演两种形态（正常 /
 *  登录态读不到），外加一个真不存在的路径。 */
describe('checkLarkCli（设置页「飞书推送」检测按钮）', () => {
  const fake = (authJson: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-lark-'))
    const script = join(dir, 'fake-lark-cli.mjs')
    writeFileSync(
      script,
      `import process from 'node:process'
const args = process.argv.slice(2)
if (args.at(-1) === '--version') { console.log('lark-cli version 9.9.9'); process.exit(0) }
if (args.includes('status')) { console.log(${JSON.stringify(authJson)}); process.exit(0) }
process.exit(3)
`,
    )
    return script
  }
  const NODE = process.execPath

  it('装好且登录：installed + version + auth=ready', async () => {
    const script = fake('{"identities":{"bot":{"status":"ready"}}}')
    const r = await checkLarkCli(NODE, script)
    expect(r).toEqual({
      larkCli: script,
      installed: true,
      version: 'lark-cli version 9.9.9',
      auth: 'ready',
    })
  })

  it('装了但登录态读不到（输出不是 JSON / 字段缺）：auth=null，不算失败', async () => {
    const r = await checkLarkCli(NODE, fake('not-json'))
    expect(r.installed).toBe(true)
    expect(r.auth).toBeNull()
  })

  it('路径悬空：installed=false 带原因', async () => {
    const r = await checkLarkCli(NODE, '/definitely/not/here/lark-cli')
    expect(r.installed).toBe(false)
    expect(r.error).toBeTruthy()
  })
})

/** listLarkGroups 同款真子进程：假 lark-cli 演 chat-list 的三种形态 */
describe('listLarkGroups（个人助手分区「加载我的群」）', () => {
  const fakeChatList = (out: string, code = 0, err = ''): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-lark-'))
    const script = join(dir, 'fake-lark-cli.mjs')
    writeFileSync(
      script,
      `import process from 'node:process'
const args = process.argv.slice(2)
if (args.includes('+chat-list')) { console.log(${JSON.stringify(out)}); console.error(${JSON.stringify(err)}); process.exit(${code}) }
console.error(${JSON.stringify(err)})
process.exit(3)
`,
    )
    return script
  }
  const NODE = process.execPath

  it('拉到群列表：只留群行（p2p 剔掉），id 与名字带出', async () => {
    const script = fakeChatList(
      JSON.stringify({
        ok: true,
        data: {
          chats: [
            { chat_id: 'oc_a', name: '示例群', chat_mode: 'group' },
            { chat_id: 'ou_b', name: '某人', chat_mode: 'p2p', p2p_target_type: 'user' },
            { chat_id: 'oc_c', name: '无名校', chat_mode: 'group' },
          ],
        },
      }),
    )
    const r = await listLarkGroups(NODE, script)
    expect(r.error).toBeNull()
    expect(r.chats).toEqual([
      { id: 'oc_a', name: '示例群' },
      { id: 'oc_c', name: '无名校' },
    ])
  })

  it('命令口径与网关侧一致：user 身份、群类型、全量分页', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-lark-'))
    const script = join(dir, 'args-lark-cli.mjs')
    writeFileSync(
      script,
      `import process from 'node:process'
const args = process.argv.slice(2)
if (args.includes('+chat-list')) { console.error(JSON.stringify(args)); process.exit(3) }
process.exit(3)
`,
    )
    const r = await listLarkGroups(NODE, script)
    const argv = JSON.parse(r.error ?? '[]') as string[]
    expect(argv).toContain('im')
    expect(argv).toContain('+chat-list')
    expect(argv).toContain('--as')
    expect(argv).toContain('user')
    expect(argv).toContain('--types')
    expect(argv).toContain('group')
    expect(argv).toContain('--page-all')
  })

  it('退出码非 0 → error 带 stderr 尾巴', async () => {
    const script = fakeChatList('', 3, 'boom: not logged in')
    const r = await listLarkGroups(NODE, script)
    expect(r.chats).toEqual([])
    expect(r.error).toContain('boom')
  })

  it('路径悬空 → error', async () => {
    const r = await listLarkGroups(NODE, '/definitely/not/here/lark-cli')
    expect(r.chats).toEqual([])
    expect(r.error).toBeTruthy()
  })
})
