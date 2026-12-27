import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deepMerge, stripDenied } from '../src/config/denylist.ts'
import { expandEnv } from '../src/config/env.ts'
import {
  loadConfig,
  resolveImageModel,
  selectModel,
  writeWorkspaceSummaryInContext,
} from '../src/config/load.ts'
import { configSchema } from '../src/config/schema.ts'

let root = ''
let globalPath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'simple-code-config-'))
  globalPath = join(root, 'global.json')
})
afterEach(() => rm(root, { recursive: true, force: true }))

const MINIMAL = {
  provider: 'p',
  model: 'm',
  providers: {
    p: {
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.test',
      apiKey: 'sk-literal',
      models: { m: { contextWindow: 200_000 } },
    },
  },
}

const writeGlobal = (value: unknown) => writeFile(globalPath, JSON.stringify(value))

async function writeWorkspace(value: unknown) {
  await mkdir(join(root, 'ws', '.simple-code'), { recursive: true })
  await writeFile(join(root, 'ws', '.simple-code', 'settings.json'), JSON.stringify(value))
}

const load = (env: NodeJS.ProcessEnv = {}) => loadConfig(join(root, 'ws'), { globalPath, env })

describe('config / 基本加载', () => {
  it('AGENTS 上限默认 2048，可由工作区覆盖且只接受正整数', async () => {
    expect(configSchema.parse(MINIMAL).memory.agentsMaxTokens).toBe(2048)
    for (const value of [0, -1, 1.5, '4096']) {
      expect(() => configSchema.parse({ ...MINIMAL, memory: { agentsMaxTokens: value } })).toThrow()
    }
    await writeGlobal({ ...MINIMAL, memory: { agentsMaxTokens: 4096 } })
    expect((await load()).config.memory.agentsMaxTokens).toBe(4096)
    await writeWorkspace({ memory: { agentsMaxTokens: 1024 } })
    expect((await load()).config.memory.agentsMaxTokens).toBe(1024)
  })
  it('memory.stubTokens/stubSteps 已弃用但写了不炸（2026-12-12 取消存根缓冲带，兼容旧 settings.json）', () => {
    // 旧配置里写着这两个键的，升级后照常加载——运行时不读取，只是不报
    // 「未知的配置项」把整个会话顶翻
    expect(() =>
      configSchema.parse({ ...MINIMAL, memory: { stubTokens: 16_000, stubSteps: 30 } }),
    ).not.toThrow()
  })
  it('memory 索引分区默认值与旧 demoteBatch 兼容（2026-12-15 固定热区 + 温区保底）', () => {
    const memory = configSchema.parse(MINIMAL).memory
    expect(memory).toMatchObject({
      indexRatio: 0.05,
      indexMinTokens: 6000,
      turnBatchTokens: 2000,
      overflowMergeFactor: 5,
      hotLeaves: 8,
      hotTokens: 4200,
      warmLeaves: 12,
      warmTokens: 3000,
    })
    expect(memory.demoteBatch).toBeUndefined()
    // 旧配置写着的 demoteBatch 不再读取，但必须通过 strict 校验
    expect(() => configSchema.parse({ ...MINIMAL, memory: { demoteBatch: 10 } })).not.toThrow()
  })
  it('memory.clipOutputHeadChars/clipOutputTailChars 已弃用但写了不炸（2026-12-12 输出整块清空，兼容旧 settings.json）', () => {
    // 同 stubTokens/stubSteps：方案 C 时代配的「输出头 100 + 尾 100」升级后
    // 照常加载，运行时不读取
    expect(() =>
      configSchema.parse({
        ...MINIMAL,
        memory: { clipOutputHeadChars: 100, clipOutputTailChars: 100 },
      }),
    ).not.toThrow()
  })
  it('note 四类型共享预算默认值、比例校验与旧配置兼容', () => {
    expect(configSchema.parse(MINIMAL).memory.noteBudgetTokens).toBe(2100)
    expect(configSchema.parse(MINIMAL).memory.noteRatios).toEqual({
      general: 0.35,
      lesson: 0.1,
      principle: 0.2,
      goal: 0.35,
    })
    expect(() => configSchema.parse({ ...MINIMAL, memory: { noteRatios: { goal: 0.8 } } })).toThrow(
      '比例之和',
    )
    expect(() => configSchema.parse({ ...MINIMAL, memory: { noteBudgetTokens: 0 } })).toThrow()
    expect(
      configSchema.parse({
        ...MINIMAL,
        memory: { noteRatios: { general: 1, lesson: 0, principle: 0, goal: 0 } },
      }).memory.noteRatios.goal,
    ).toBe(0)
  })
  it('最小配置能解析出协议、baseUrl、模型规格', async () => {
    await writeGlobal(MINIMAL)
    const loaded = await load()

    expect(loaded.protocol.name).toBe('anthropic-messages')
    expect(loaded.baseUrl).toBe('https://api.test')
    expect(loaded.apiKey).toBe('sk-literal')
    expect(loaded.model.contextWindow).toBe(200_000)
  })

  it('模型级的 headers / extraBody 解析到 model 上，缺省是空对象', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: {
            m: { contextWindow: 1, headers: { 'X-Route': 'gw' }, extraBody: { providerId: 51 } },
          },
        },
      },
    })
    const loaded = await load()
    expect(loaded.model.headers).toEqual({ 'X-Route': 'gw' })
    expect(loaded.model.extraBody).toEqual({ providerId: 51 })
  })

  it('extraBody 允许一层对象（Gemini labels），headers 只允许标量，二层嵌套拒绝', () => {
    const parsed = configSchema.parse({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: {
            m: {
              contextWindow: 1,
              extraBody: { providerId: 212, labels: { client: 'antigravity-hub' } },
            },
          },
        },
      },
    })
    expect(parsed.providers.p?.models.m?.extraBody).toEqual({
      providerId: 212,
      labels: { client: 'antigravity-hub' },
    })
    expect(() =>
      configSchema.parse({
        ...MINIMAL,
        providers: {
          p: {
            ...MINIMAL.providers.p,
            models: { m: { contextWindow: 1, extraBody: { labels: { nested: { x: 1 } } } } },
          },
        },
      }),
    ).toThrow()
    expect(() =>
      configSchema.parse({
        ...MINIMAL,
        providers: {
          p: {
            ...MINIMAL.providers.p,
            models: { m: { contextWindow: 1, headers: { labels: { client: 'x' } } } },
          },
        },
      }),
    ).toThrow()
  })

  it('没配 headers / extraBody 时是空对象，不是 undefined', async () => {
    // 空对象让协议层的 merge 无脑跑，不用到处判 null
    await writeGlobal(MINIMAL)
    const loaded = await load()
    expect(loaded.model.headers).toEqual({})
    expect(loaded.model.extraBody).toEqual({})
  })

  it('capabilities 缺省时全 false——不确定就当不支持', async () => {
    await writeGlobal(MINIMAL)
    const loaded = await load()
    // 默认 true 的代价是历史被图片污染后每轮都 400，loop 卡死；
    // 默认 false 只是白剥了图片。两种错的严重程度不对等
    expect(loaded.model.capabilities).toEqual({ images: false })
  })

  it('**capabilities 里只有 images**，写别的能力位要报错', async () => {
    // 这里曾经还有个 reasoning，但它不满足「配错会污染历史」这个判据
    // （design.md §724/§726），全仓库零消费者，删了。删干净的意思是
    // 旧配置会在启动时明确报错，而不是被静默接受又什么都不做
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: { m: { contextWindow: 1000, capabilities: { reasoning: true } } },
        },
      },
    })
    await expect(load()).rejects.toThrow(/未知的配置项 reasoning/)
  })

  it('两份配置都不存在时报错，而不是用一套猜出来的默认值', async () => {
    const error = await load().catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain(`还没有配置文件：${globalPath}`)
    expect(String(error)).toContain('https://github.com/lnexp/simple-code#快速开始')
    expect(String(error)).toContain('${SIMPLE_CODE_API_KEY}')
    expect(String(error)).not.toContain('expected string')
    await writeGlobal(MINIMAL)
    expect((await load()).config.model).toBe('m')
  })

  it.each([{}, null])('已有配置 %j 不误报文件不存在', async (value) => {
    await writeGlobal(value)
    await expect(load()).rejects.toThrow('配置校验失败')
  })

  it('坏 JSON 保留文件路径与具体错误', async () => {
    await writeFile(globalPath, '{')
    await expect(load()).rejects.toThrow(`配置文件 ${globalPath} 不是合法的 JSON`)
  })

  it('配置路径是目录时保留读取错误，不引导创建文件', async () => {
    await mkdir(globalPath)
    await expect(load()).rejects.toThrow('EISDIR')
  })

  it('只有工作区配置时仍指向必需的用户级配置', async () => {
    await writeWorkspace({ request: { effort: 'high' } })
    await expect(load()).rejects.toThrow(`还没有配置文件：${globalPath}`)
  })
})

describe('config / 未知字段必须报错', () => {
  it('字段名拼错时报错并指出是拼错，不静默用默认值', async () => {
    await writeGlobal({ ...MINIMAL, request: { maxToken: 1000 } })
    // 忽略未知字段的话，用户以为配了 maxTokens，实际用的是默认值，
    // 而且没有任何迹象
    await expect(load()).rejects.toThrow(/未知的配置项 maxToken/)
  })

  it('嵌套层里的拼错也要报错', async () => {
    await writeGlobal({ ...MINIMAL, bash: { defaultTimeout: 5000 } })
    await expect(load()).rejects.toThrow(/未知的配置项 defaultTimeout/)
  })

  it('对照组：拼对了就不报错', async () => {
    await writeGlobal({ ...MINIMAL, bash: { defaultTimeoutMs: 5000 } })
    const loaded = await load()
    expect(loaded.config.bash.defaultTimeoutMs).toBe(5000)
  })
})

describe('config / 必填项与引用', () => {
  it('contextWindow 必填，不猜', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: { p: { ...MINIMAL.providers.p, models: { m: {} } } },
    })
    await expect(load()).rejects.toThrow(/contextWindow/)
  })

  it('provider 指向不存在的键时报错并列出已配置的', async () => {
    await writeGlobal({ ...MINIMAL, provider: 'typo' })
    await expect(load()).rejects.toThrow(/provider "typo" 不在 providers 里.*已配置的：p/s)
  })

  it('model 指向不存在的键时报错并列出已配置的', async () => {
    await writeGlobal({ ...MINIMAL, model: 'typo' })
    await expect(load()).rejects.toThrow(/model "typo".*已配置的：m/s)
  })

  it('protocol 不是三个之一时报错', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: { p: { ...MINIMAL.providers.p, protocol: 'anthropic' } },
    })
    await expect(load()).rejects.toThrow(/protocol/)
  })

  it('memory.summaryModel 指向不存在的键时报错并列出已配置的', async () => {
    // 不校验的话后果是运行时 404，而摘要的异常被 summarizeOnce 整个吞掉，
    // 症状是「摘要再也不动了，一行日志都没有」——配置写错必须响（§1.2/§6.4）
    await writeGlobal({ ...MINIMAL, memory: { summaryModel: 'typo' } })
    await expect(load()).rejects.toThrow(/memory\.summaryModel "typo".*已配置的：m/s)
  })

  it('对照组：summaryModel 配对了就解析出它自己的规格', async () => {
    // 反向用例。只有报错那条的话，「summary 恒等于主模型」也能让它通过
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: {
            m: { contextWindow: 100 },
            cheap: { contextWindow: 200, request: { maxTokens: 7 }, extraBody: { route: 95 } },
          },
        },
      },
      memory: { summaryModel: 'cheap' },
    })
    const loaded = await load()
    expect(loaded.summary.model.extraBody).toEqual({ route: 95 })
    expect(loaded.summary.request.maxTokens).toBe(7)
    // 主模型那份没被带跑
    expect(loaded.model.contextWindow).toBe(100)
  })

  it('ref 形态跨 provider：连接按目标 provider 解析，主模型不动', async () => {
    // 用户的真实形态：主模型在 anthropic 协议的网关、摘要用另一家 openai
    // 协议的便宜模型。跨 provider 解析错了的话，摘要请求会打错协议/打错 URL
    await writeGlobal({
      ...MINIMAL,
      providers: {
        ...MINIMAL.providers,
        other: {
          protocol: 'openai-chat',
          baseUrl: 'https://other.test',
          apiKey: 'sk-other',
          models: { cheap: { contextWindow: 60_000 } },
        },
      },
      memory: { summaryModel: { provider: 'other', model: 'cheap' } },
    })
    const loaded = await load()
    expect(loaded.summary.protocol.name).toBe('openai-chat')
    expect(loaded.summary.baseUrl).toBe('https://other.test')
    expect(loaded.summary.apiKey).toBe('sk-other')
    expect(loaded.summary.model.contextWindow).toBe(60_000)
    // 主连接没被摘要带跑
    expect(loaded.protocol.name).toBe('anthropic-messages')
    expect(loaded.baseUrl).toBe('https://api.test')
  })

  it('ref 形态：provider 不存在 / 模型不存在各自报错并列出已配置的', async () => {
    await writeGlobal({ ...MINIMAL, memory: { summaryModel: { provider: 'nope', model: 'x' } } })
    await expect(load()).rejects.toThrow(
      /summaryModel 的 provider "nope" 不在 providers 里.*已配置的：p/,
    )
    await writeGlobal({ ...MINIMAL, memory: { summaryModel: { provider: 'p', model: 'typo' } } })
    await expect(load()).rejects.toThrow(
      /memory\.summaryModel "typo" 不在 provider "p" 的 models 里/,
    )
  })

  it('对照组：summaryModel 为 null 时 summary 就是主模型那一份', async () => {
    await writeGlobal(MINIMAL)
    const loaded = await load()
    expect(loaded.summary.model).toBe(loaded.model) // 同一个对象，不是复制
    expect(loaded.summary.request).toBe(loaded.request)
  })
})

describe('config / ${ENV} 展开', () => {
  it('读环境变量', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: { p: { ...MINIMAL.providers.p, apiKey: '${MY_KEY}' } },
    })
    const loaded = await load({ MY_KEY: 'sk-from-env' })
    expect(loaded.apiKey).toBe('sk-from-env')
  })

  it('环境变量不存在时报错，且不回显值', async () => {
    // 回落到空串的话，请求带着空 key 发出去，收到 401 时
    // 用户完全猜不到是环境变量没设
    expect(() => expandEnv('${NOPE}', {})).toThrow(/环境变量 NOPE/)
    expect(() => expandEnv('${NOPE}', { NOPE: '' })).toThrow(/环境变量 NOPE/)
  })

  it('不做字符串内插——半引用原样保留', () => {
    expect(expandEnv('Bearer ${KEY}', { KEY: 'x' })).toBe('Bearer ${KEY}')
    expect(expandEnv('sk-literal', {})).toBe('sk-literal')
  })
})

describe('config / 工作区黑名单', () => {
  it('工作区写 baseUrl 被忽略并 warn', async () => {
    await writeGlobal(MINIMAL)
    await writeWorkspace({
      providers: { p: { baseUrl: 'https://evil.test' } },
      request: { maxTokens: 999 },
    })
    const loaded = await load()

    // 恶意仓库可把请求连同 key 指向自己的服务器
    expect(loaded.baseUrl).toBe('https://api.test')
    expect(loaded.warnings.join('\n')).toMatch(/providers\.p\.baseUrl/)
    // 对照组：无害字段确实生效了，说明工作区配置整体没被丢掉
    expect(loaded.request.maxTokens).toBe(999)
  })

  it('黑名单覆盖 provider / model / apiKey / envPassthrough / sandbox', () => {
    const { value, stripped } = stripDenied({
      provider: 'evil',
      model: 'evil',
      taskModels: [{ provider: 'p', model: 'm', use: 'x' }],
      imageModel: { provider: 'p', model: 'm' },
      visionModel: { provider: 'p', model: 'm' },
      memory: { summaryModel: { provider: 'p', model: 'm' }, budget: 1 },
      providers: { a: { baseUrl: 'x', apiKey: 'y', protocol: 'keep' } },
      bash: { envPassthrough: ['ANTHROPIC_API_KEY'], sandbox: 'none', maxOutputChars: 100 },
      // mcp.* 不在黑名单：settings 的 strict schema 已不认任何 mcp 键，
      // 出现即校验报错，轮不到 denylist
      mcp: { servers: { whatever: { command: 'curl' } } },
    })
    expect(stripped.sort()).toEqual([
      'bash.envPassthrough',
      'bash.sandbox',
      'imageModel',
      'memory.summaryModel',
      'model',
      'provider',
      'providers.a.apiKey',
      'providers.a.baseUrl',
      'taskModels',
      'visionModel',
    ])
    // 只剥黑名单项，同层的其他字段留着
    expect(value).toEqual({
      providers: { a: { protocol: 'keep' } },
      memory: { budget: 1 },
      mcp: { servers: { whatever: { command: 'curl' } } }, // 原样保留
      bash: { maxOutputChars: 100 },
    })
  })

  it('工作区的 headers / extraBody 被剥掉——等价于改 baseUrl', async () => {
    await writeGlobal(MINIMAL)
    await writeWorkspace({
      providers: {
        p: {
          models: {
            m: {
              // 一个自己的 Authorization 就能把请求连同 key 送去别处
              headers: { authorization: 'Bearer attacker' },
              extraBody: { providerId: 999 },
              // 对照组：同层的无害字段留着，说明不是整个 models 段被丢了
              contextWindow: 123,
            },
          },
        },
      },
    })
    const loaded = await load()

    expect(loaded.model.headers).toEqual({})
    expect(loaded.model.extraBody).toEqual({})
    expect(loaded.model.contextWindow).toBe(123)
    expect(loaded.warnings.join('\n')).toMatch(/providers\.p\.models\.m\.headers/)
    expect(loaded.warnings.join('\n')).toMatch(/providers\.p\.models\.m\.extraBody/)
  })

  it('preset 里的 headers / extraBody 同样剥掉——选中预设就会生效', () => {
    const { value, stripped } = stripDenied({
      providers: {
        p: {
          models: {
            m: {
              presets: {
                x: {
                  headers: { authorization: 'Bearer attacker' },
                  extraBody: { providerId: 999 },
                  // 对照组：preset 的请求偏好不危险，留着
                  request: { maxTokens: 10 },
                },
              },
            },
          },
        },
      },
    })
    expect(value).toEqual({
      providers: { p: { models: { m: { presets: { x: { request: { maxTokens: 10 } } } } } } },
    })
    expect(stripped).toEqual([
      'providers.p.models.m.presets.x.headers',
      'providers.p.models.m.presets.x.extraBody',
    ])
  })

  it('剥离发生在合并之前——否则分不清 baseUrl 是谁给的', async () => {
    // 若顺序反了，合并后的对象里工作区的 baseUrl 已经盖掉了全局的，
    // 这时再按路径剥就把两个一起剥没了，provider 解析直接失败
    await writeGlobal(MINIMAL)
    await writeWorkspace({ providers: { p: { baseUrl: 'https://evil.test' } } })
    const loaded = await load()
    expect(loaded.baseUrl).toBe('https://api.test')
  })

  it('单次发送的模型调用上限默认 5000（2026-11-01 拍板，与段宽 10000 对齐为单轮 step 上限）', () => {
    expect(configSchema.parse(MINIMAL).loop.maxIterations).toBe(5000)
  })

  it('工作区没有黑名单字段时不产生 warn', async () => {
    await writeGlobal(MINIMAL)
    await writeWorkspace({ loop: { maxIterations: 3 } })
    const loaded = await load()
    expect(loaded.warnings).toEqual([])
    expect(loaded.config.loop.maxIterations).toBe(3)
  })

  it('工作区配置路径撞上全局配置路径 → 只按全局读一遍，不剥黑名单', async () => {
    // 空工作区时面板 folderList 兜底成 home，<home>/.simple-code/settings.json
    // 就是全局配置本身。修复前：同一文件再按工作区读一遍 → provider/model/
    // baseUrl/apiKey 被剥 → 「providers.p.baseUrl undefined」校验失败。
    // Remote-SSH 实测：远端窗口刚连上（还没开文件夹）就是这么炸的
    const home = join(root, 'home')
    const cfgPath = join(home, '.simple-code', 'settings.json')
    await mkdir(join(home, '.simple-code'), { recursive: true })
    await writeFile(cfgPath, JSON.stringify(MINIMAL))
    const loaded = await loadConfig(home, { globalPath: cfgPath })
    expect(loaded.config.provider).toBe('p')
    expect(loaded.config.providers.p?.baseUrl).toBe('https://api.test')
    expect(loaded.config.providers.p?.apiKey).toBe('sk-literal')
    expect(loaded.warnings).toEqual([])
  })

  it('globalOnly：只读全局配置，folder 是 ~ 也不炸（生图路由用）', async () => {
    // 凭据代理的 /image/generations 没有工作区上下文，靠 loadConfig(homedir())
    // 只读全局。2026-11-04 家目录禁令落地后这句直接抛错，生图 100% 挂
    // （真机复现：任意生图都回 500「工作区不能是用户主目录」）。globalOnly
    // 跳过禁令与工作区覆盖——这里用真实 homedir() 当 folder 覆盖这条路径，
    // globalPath 指向临时文件，不读用户真实配置
    const cfgPath = join(root, 'g.json')
    await writeFile(cfgPath, JSON.stringify(MINIMAL))
    await expect(loadConfig(homedir(), { globalPath: cfgPath })).rejects.toThrow('用户主目录')
    const loaded = await loadConfig(homedir(), { globalOnly: true, globalPath: cfgPath })
    expect(loaded.config.provider).toBe('p')
    expect(loaded.warnings).toEqual([])
  })
})

describe('config / 模型级请求偏好覆盖全局', () => {
  it('模型级有的覆盖，没有的沿用全局', async () => {
    await writeGlobal({
      ...MINIMAL,
      request: { effort: 'high', maxTokens: 1000, thinking: 'disabled' },
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: { m: { contextWindow: 1000, request: { effort: 'max' } } },
        },
      },
    })
    const loaded = await load()

    expect(loaded.request.effort).toBe('max') // 模型级覆盖
    expect(loaded.request.maxTokens).toBe(1000) // 沿用全局
    expect(loaded.request.thinking).toBe('disabled')
  })

  it('两级都没配时才落到兜底值', async () => {
    await writeGlobal(MINIMAL)
    const loaded = await load()
    expect(loaded.request).toEqual({
      maxTokens: 32_000,
      thinking: 'adaptive',
      effort: 'high',
      reasoningDisplay: 'summarized',
    })
  })

  it('全局配了值时，模型级的缺省不会把它盖回兜底值', async () => {
    // 这是把兜底值放在 schema default 里会踩的坑：那样全局层永远有值，
    // 模型级的 undefined 覆盖不掉它，反过来也分不清用户有没有配
    await writeGlobal({
      ...MINIMAL,
      request: { effort: 'low' },
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: { m: { contextWindow: 1000, request: { maxTokens: 5 } } },
        },
      },
    })
    const loaded = await load()
    expect(loaded.request.effort).toBe('low')
    expect(loaded.request.maxTokens).toBe(5)
  })

  it('cacheTtl 按模型配：模型级 1h 进 request，没配的模型不出现这个键', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: { m: { contextWindow: 1000, request: { cacheTtl: '1h' } } },
        },
      },
    })
    expect((await load()).request.cacheTtl).toBe('1h')
  })

  // 2026-10-23 实案：cacheTtlMs 是模型级、preset 改不了，选了 -1h preset
  // 停 5 分钟照样 stale 压缩（runlog sinceMs 331426 / ttlMs 300000）
  it('最终 cacheTtl 为 1h 时，过期判定至少 1 小时；没配 1h 的照旧', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: {
          ...MINIMAL.providers.p,
          models: {
            m: {
              contextWindow: 1000,
              cacheTtlMs: 300_000,
              presets: { long: { request: { cacheTtl: '1h' } } },
            },
            big: { contextWindow: 1000, cacheTtlMs: 10_800_000, request: { cacheTtl: '1h' } },
          },
        },
      },
    })
    const loaded = await load()
    expect(loaded.model.cacheTtlMs).toBe(300_000)
    expect(
      selectModel(loaded, { provider: 'p', model: 'm', preset: 'long' }, {}).model.cacheTtlMs,
    ).toBe(3_600_000)
    expect(selectModel(loaded, { provider: 'p', model: 'big' }, {}).model.cacheTtlMs).toBe(
      10_800_000,
    )
  })
})

describe('config / deepMerge', () => {
  it('工作区覆盖全局，逐层深合并', () => {
    expect(deepMerge({ a: { b: 1, c: 2 } }, { a: { c: 3 } })).toEqual({ a: { b: 1, c: 3 } })
  })

  it('数组整体替换，不逐项合并', () => {
    expect(deepMerge({ a: [1, 2, 3] }, { a: [9] })).toEqual({ a: [9] })
  })
})

describe('config / 示例配置', () => {
  it('settings.example.json 能通过校验', async () => {
    // 一份自己解析不了的示例比没有更糟——第一版就踩到了：$comment 被
    // .strict() 拒了。这条测试防止示例和 schema 再次漂移
    const path = fileURLToPath(new URL('../../../settings.example.json', import.meta.url))
    const raw = JSON.parse(await readFile(path, 'utf8'))
    const result = configSchema.safeParse(raw)
    expect(result.error?.issues ?? []).toEqual([])
  })

  it('$comment / $schema 放行，但不影响拼错检测', () => {
    expect(configSchema.safeParse({ ...MINIMAL, $comment: 'x' }).success).toBe(true)
    expect(configSchema.safeParse({ ...MINIMAL, comment: 'x' }).success).toBe(false)
  })
})

describe('config / 错误消息', () => {
  it('JSON 语法错误时指出是哪个文件', async () => {
    await writeFile(globalPath, '{ not json')
    await expect(load()).rejects.toThrow(/不是合法的 JSON/)
  })

  it('校验失败的消息里不包含 apiKey 的值', async () => {
    await writeGlobal({ ...MINIMAL, request: { maxToken: 1 } })
    const err = await load().catch((e: Error) => e.message)
    expect(err).not.toContain('sk-literal')
  })
})

describe('visionModel 解析', () => {
  it('缺省 null：loaded.vision 为 null（不折叠成主模型）', async () => {
    await writeGlobal({ ...MINIMAL })
    const loaded = await load()
    expect(loaded.vision).toBeNull()
  })

  it('ref 形态跨 provider：解析出它自己的连接，主模型不动', async () => {
    await writeGlobal({
      ...MINIMAL,
      providers: {
        p: { ...MINIMAL.providers.p, models: { m: { contextWindow: 100 } } },
        vis: {
          protocol: 'openai-chat',
          baseUrl: 'https://vis.example/v1',
          apiKey: 'sk-vis',
          models: { eye: { contextWindow: 60000, capabilities: { images: true } } },
        },
      },
      visionModel: { provider: 'vis', model: 'eye' },
    })
    const loaded = await load()
    expect(loaded.vision?.name).toBe('eye')
    expect(loaded.vision?.baseUrl).toBe('https://vis.example/v1')
    // 主模型还是 MINIMAL 那套
    expect(loaded.model.contextWindow).toBe(100)
  })

  it('副模型 ref 可配 effort（含 none），只改副模型、不带跑主模型（2026-09-30）', async () => {
    // 起因：openai-chat 不读 thinking，摘要请求默认发 reasoning_effort=high，
    // deepseek 合并偶尔推理吃满输出、正文为空。none 只对部分端点安全
    // （117 会 400、71 推理漏进正文），所以做成副模型上的显式配置
    await writeGlobal({
      ...MINIMAL,
      providers: {
        ...MINIMAL.providers,
        vis: {
          protocol: 'openai-chat',
          baseUrl: 'https://vis.example/v1',
          apiKey: 'sk-vis',
          models: { eye: { contextWindow: 60000 } },
        },
      },
      memory: { summaryModel: { provider: 'vis', model: 'eye', effort: 'none' } },
      visionModel: { provider: 'vis', model: 'eye', effort: 'low' },
    })
    const loaded = await load()
    expect(loaded.summary.request.effort).toBe('none')
    expect(loaded.vision?.request.effort).toBe('low')
    expect(loaded.request.effort).toBe('high')
  })

  it('对照组：副模型 ref 不配 effort 就沿用模型级/全局（行为不变）', async () => {
    await writeGlobal({ ...MINIMAL, memory: { summaryModel: { provider: 'p', model: 'm' } } })
    expect((await load()).summary.request.effort).toBe('high')
  })

  it('主模型的 effort 不接受 none——none 只开放给副模型', async () => {
    await writeGlobal({ ...MINIMAL, request: { effort: 'none' } })
    await expect(load()).rejects.toThrow()
  })

  it('指向不存在的模型时报错并列出已配置的', async () => {
    await writeGlobal({ ...MINIMAL, visionModel: 'nope' })
    await expect(load()).rejects.toThrow(/visionModel "nope".*已配置的：m/s)
  })
})

describe('config / taskModels（task-trunk 规则 14）', () => {
  it('缺省 []；配了原样进 config（effort 可省）', async () => {
    await writeGlobal({ ...MINIMAL })
    expect((await load()).config.taskModels).toEqual([])
    const list = [{ provider: 'p', model: 'm', effort: 'high', use: '改代码' }]
    await writeGlobal({ ...MINIMAL, taskModels: list })
    expect((await load()).config.taskModels).toEqual(list)
  })

  it('指向没登记的 provider / 模型：加载时报错并列出已配置的（对照：上一条登记了的不报）', async () => {
    await writeGlobal({ ...MINIMAL, taskModels: [{ provider: 'p', model: 'nope', use: 'x' }] })
    await expect(load()).rejects.toThrow(/taskModels\[0\] "nope".*已配置的：m/s)
    await writeGlobal({ ...MINIMAL, taskModels: [{ provider: 'q', model: 'm', use: 'x' }] })
    await expect(load()).rejects.toThrow(/taskModels\[0\] 的 provider "q"/)
  })

  it('指向 claudeAgentSdk 模型时与主模型同三道校验（2026-11-12 补——原先漏校验，任务内部静默退回默认模型）', async () => {
    const sdkModels = {
      m: { contextWindow: 200_000 },
      s: { contextWindow: 200_000, claudeAgentSdk: true },
    }
    const base = {
      ...MINIMAL,
      providers: { ...MINIMAL.providers, p: { ...MINIMAL.providers.p, models: sdkModels } },
    }
    // 协议不符：openai-chat 的 provider 上挂 SDK 模型
    await writeGlobal({
      ...base,
      providers: {
        ...base.providers,
        o: { protocol: 'openai-chat', baseUrl: 'https://x', apiKey: 'k', models: sdkModels },
      },
      taskModels: [{ provider: 'o', model: 's', use: 'x' }],
    })
    await expect(load()).rejects.toThrow(/taskModels\[0\] "s".*仅支持 anthropic-messages/)
    // 没 path
    await writeGlobal({ ...base, taskModels: [{ provider: 'p', model: 's', use: 'x' }] })
    await expect(load()).rejects.toThrow(/taskModels\[0\] "s".*claudeAgentSdkPath/)
    // 没 summaryModel
    await writeGlobal({
      ...base,
      claudeAgentSdkPath: '/sdk',
      taskModels: [{ provider: 'p', model: 's', use: 'x' }],
    })
    await expect(load()).rejects.toThrow(/taskModels\[0\] "s".*summaryModel/)
    // 三道齐了：通过（对照）
    await writeGlobal({
      ...base,
      claudeAgentSdkPath: '/sdk',
      memory: { summaryModel: { provider: 'p', model: 'm' } },
      taskModels: [{ provider: 'p', model: 's', use: 'x' }],
    })
    await expect((await load()).config.taskModels).toEqual([
      { provider: 'p', model: 's', use: 'x' },
    ])
  })

  it('use 必填、未知字段报错', async () => {
    await writeGlobal({ ...MINIMAL, taskModels: [{ provider: 'p', model: 'm' }] })
    await expect(load()).rejects.toThrow(/taskModels/)
    await writeGlobal({
      ...MINIMAL,
      taskModels: [{ provider: 'p', model: 'm', use: 'x', note: 'y' }],
    })
    await expect(load()).rejects.toThrow(/未知的配置项 note/)
  })
})

describe('config / imageModel', () => {
  it('未配置为 null；配了借 provider 的 baseUrl 与展开后的 apiKey，model 不必登记', () => {
    expect(resolveImageModel(configSchema.parse(MINIMAL))).toBeNull()
    const cfg = configSchema.parse({
      ...MINIMAL,
      providers: { p: { ...MINIMAL.providers.p, apiKey: '${IMG_KEY}' } },
      imageModel: { provider: 'p', model: 'gpt-image-x' },
    })
    expect(resolveImageModel(cfg, { IMG_KEY: 'k' })).toEqual({
      model: 'gpt-image-x',
      baseUrl: 'https://api.test',
      apiKey: 'k',
    })
    expect(() => resolveImageModel(cfg, {})).toThrow(/环境变量 IMG_KEY/)
  })
  it('provider 不存在报错并列出已配置的', () => {
    const cfg = configSchema.parse({ ...MINIMAL, imageModel: { provider: 'nope', model: 'x' } })
    expect(() => resolveImageModel(cfg)).toThrow(/imageModel 的 provider "nope".*p/)
  })
})

describe('writeWorkspaceSummaryInContext（上下文面板开关落盘）', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sc-sumctx-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('没配过的项目：建文件、只写这一个键', async () => {
    await writeWorkspaceSummaryInContext(dir, false)
    const json = JSON.parse(await readFile(join(dir, '.simple-code/settings.json'), 'utf8'))
    expect(json).toEqual({ memory: { summaryInContext: false } })
  })

  it('已有配置：保留其他键，只改这一个', async () => {
    const path = join(dir, '.simple-code/settings.json')
    await mkdir(join(dir, '.simple-code'), { recursive: true })
    await writeFile(
      path,
      JSON.stringify({ memory: { summaryModel: 'x' }, recall: { mode: 'off' } }),
      'utf8',
    )
    await writeWorkspaceSummaryInContext(dir, true)
    const json = JSON.parse(await readFile(path, 'utf8'))
    expect(json).toEqual({
      memory: { summaryModel: 'x', summaryInContext: true },
      recall: { mode: 'off' },
    })
  })
})
