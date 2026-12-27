/**
 * system prompt 里两份 AGENTS.md 段的引导句——session.ts 拼接、regions.ts
 * 拆区共用一份。与 DYN_INDEX_SECTION_HEADER 同一个理由（e83a4b2）：两处各写
 * 各的，改字就会拆歪，还不会有人发现（拆歪只是明细数字错位，总量守恒照旧）。
 */
export const USER_AGENTS_SECTION_LEAD =
  '以下是用户的个人约定（所有项目通用），来自 ~/.simple-code/AGENTS.md；与下面的项目约定冲突时以项目约定为准，与上面的内建段冲突时以内建段为准（发现冲突时告诉用户是哪两句）：'

export const PROJECT_AGENTS_SECTION_LEAD =
  '以下是本项目的约定，来自 AGENTS.md；与上面的内建段冲突时以内建段为准（发现冲突时告诉用户是哪两句）：'
