/**
 * dsh-purge 演练台自举（host 半侧）
 *
 * 资产库、工具、预设、技能都在本插件目录内。本文件负责：
 *   1. 首次把 `presets/redteam` 落到 `$DSH_HOME/.agent-presets/redteam/`
 *   2. 随包技能落到 `$DSH_HOME/redteam/skills`，预设用 `dshHomePath` 指向它
 *   3. 已有用户预设时只修失效路径 / 旧包名，不整份覆盖
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CompositionError, readCompositionRows, readPresetDefinition } from './preset-composition.js'
import { findDeprecatedCompositionKeys, stripSubagentToolFilter } from './preset-repair.js'

export { findDeprecatedCompositionKeys, stripSubagentToolFilter }

/** Cordis 插件名。 */
export const name = 'dsh-purge-redteam'

/** 与梁神一致：不硬依赖 agentPresets，就绪后软取并声明。 */
export const inject = []

/** 模式下拉里的预设 id（目录名 / registry id）。 */
const REDTEAM_PRESET_ID = 'redteam'

/** 插件根目录（lib/redteam → 上两级）。 */
export function packagePaths() {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  return {
    root,
    presets: join(root, 'presets'),
    presetDir: join(root, 'presets', 'redteam'),
    skills: join(root, 'skills', 'redteam'),
    setupScript: join(root, 'scripts', 'redteam-setup.sh'),
  }
}

/** 环境数据目录（与 store/tools 用的同一份约定）。 */
export function redteamDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'redteam')
}

/**
 * 把随包分发的环境安装脚本落到 `$DSH_HOME/redteam/setup.sh`。
 *
 * 市场包用户装完只有 node_modules，仓库不在盘上；预检若只说"从仓库取脚本"，
 * 用户拿不到脚本、首次引导就断了。所以脚本随包走，启动时落一份可执行的副本。
 * 语义：目标不存在 → 装；已存在但内容不同 → 覆盖（脚本无用户可改状态）；
 *       内容相同 → 不动（避免每次启动都写盘）。
 *
 * @returns `{ action: 'installed'|'updated'|'kept'|'missing', path }`
 */
export function installSetupScript() {
  const paths = packagePaths()
  const target = join(redteamDataDir(), 'setup.sh')
  if (!existsSync(paths.setupScript)) return { action: 'missing', path: target }
  let wanted
  try {
    wanted = readFileSync(paths.setupScript, 'utf8')
  } catch {
    return { action: 'missing', path: target }
  }
  try {
    mkdirSync(redteamDataDir(), { recursive: true })
    if (existsSync(target)) {
      let current
      try { current = readFileSync(target, 'utf8') } catch { current = '' }
      if (current === wanted) {
        /* 权限可能被外部改掉，这里顺手补回来（脚本要能直接 bash 执行） */
        try { chmodSync(target, 0o755) } catch { /* 忽略 */ }
        return { action: 'kept', path: target }
      }
      writeFileSync(target, wanted, { encoding: 'utf8', mode: 0o755 })
      return { action: 'updated', path: target }
    }
    writeFileSync(target, wanted, { encoding: 'utf8', mode: 0o755 })
    return { action: 'installed', path: target }
  } catch (error) {
    return { action: 'missing', path: target, error: error && error.message ? error.message : String(error) }
  }
}

/** 用户 preset 根（与 dsh-agent-presets 的 USER_PRESET_DIR 保持一致）。 */
export function userPresetRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, '.agent-presets')
}

/**
 * 预设模板里技能目录的占位符（build.mjs 写进打包预设，落地时才替换）。
 * 扩展名等都不允许写成别的形式，否则替换会漏。
 */
const SKILLS_PLACEHOLDER = '{{REDTEAM_SKILLS_DIR}}'

/** customSkillDirs 里"像本包 skills/ 目录"的那一行（老的绝对路径 / 占位符都算）。 */
function isSkillsDirLine(line) {
  const text = line.trim().replace(/^-\s*/, '')
  if (text === SKILLS_PLACEHOLDER) return true
  return /[/\\](dsh-redteam-mode|redteam-bundle)[/\\]skills\/?$/.test(text)
    || /[/\\]vendor[/\\]redteam[/\\]skills\/?$/.test(text)
    || /[/\\]skills[/\\]redteam\/?$/.test(text)
}

/** 预设里随包技能那一行。加载时按当前 DSH_HOME 解析，不写本机绝对路径。 */
const BUNDLED_SKILLS_EXPR = "!!js dshHomePath('redteam/skills')"

/**
 * 把占位符或写死的本机路径改成 `dshHomePath('redteam/skills')`。
 *
 * 占位符留在 YAML 里会被解析成对象，整个预设挂不上。写死
 * `profiles/desktop/node_modules/...` 又只在这一台桌面安装上成立，
 * Web、另一台机器、换过安装位置都会指空。技能文件由 installBundledSkills
 * 放到 `$DSH_HOME/redteam/skills`。
 */
function renderSkillsDir(text) {
  if (text.includes(SKILLS_PLACEHOLDER)) {
    return { text: text.split(SKILLS_PLACEHOLDER).join(BUNDLED_SKILLS_EXPR), changed: true, reason: 'placeholder' }
  }
  let changed = false
  const out = text.split('\n').map((line) => {
    if (!isSkillsDirLine(line)) return line
    const indent = /^(\s*)/.exec(line)[1]
    const wanted = indent + '- ' + BUNDLED_SKILLS_EXPR
    if (line === wanted) return line
    changed = true
    return wanted
  }).join('\n')
  return { text: out, changed, reason: changed ? 'stale-path' : 'none' }
}

/**
 * 技能同步目标目录（第一个是主目标，其余是"顺手补一份"）。
 *
 * `$DSH_HOME` 有两个可能来源：插件进程的 `process.env.DSH_HOME || homedir()/.dsh`，
 * 与宿主 `dshHomePath()` 解析出的 home。换盘 / 换 profile / `HOME` 为空的机器上两者
 * 会分叉 —— 技能只落到一边，预设指向另一边时就是"装了却列不出来 / 显示不可用"。
 * 所以：主目标必写，另外那个候选 home 只要在本机真实存在就补一份（不凭空造 home）。
 */
function skillSyncTargets() {
  const homes = []
  const push = (p) => { if (p && !homes.includes(p)) homes.push(p) }
  push(process.env.DSH_HOME)
  push(join(homedir(), '.dsh'))
  const primary = join(redteamDataDir(), 'skills')
  const dirs = [primary]
  for (const home of homes) {
    if (!existsSync(home)) continue
    const dir = join(home, 'redteam', 'skills')
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

/**
 * 把包内 `skills/redteam/*.md` 同步到 `$DSH_HOME/redteam/skills`（分叉时两个 home 都放一份）。
 * 同名文件按包内内容覆盖。用户自己的副本在 `$DSH_HOME/skills`，不在这里改。
 */
export function installBundledSkills() {
  const paths = packagePaths()
  const targets = skillSyncTargets()
  if (!existsSync(paths.skills)) return { action: 'missing', path: targets[0], copied: 0 }
  const files = readdirSync(paths.skills).filter((f) => f.endsWith('.md'))
  let copied = 0
  for (const target of targets) {
    mkdirSync(target, { recursive: true })
    for (const file of files) {
      const wanted = readFileSync(join(paths.skills, file))
      const dest = join(target, file)
      let same = false
      try { same = readFileSync(dest).equals(wanted) } catch { same = false }
      if (same) continue
      writeFileSync(dest, wanted)
      if (target === targets[0]) copied += 1
    }
  }
  return { action: copied > 0 ? 'updated' : 'kept', path: targets[0], copied, targets }
}

const WORKER_THREAD_PLUGIN_NAME = '@deepseek-ai/dsh-workflow-worker-thread'

/** 旧组合会把整份预设标 broken（worker-thread 未装 / 缺少 workflow-ptc / 空文件或非法 Tab 缩进）。 */
export function needsCompositionRepair(presetFile) {
  if (!existsSync(presetFile)) return true
  let raw
  try {
    raw = readFileSync(presetFile, 'utf8')
  } catch {
    return false
  }
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  if (withoutBom.split(/\r\n|\r|\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line))) {
    return true
  }
  try {
    const normalized = stripSubagentToolFilter(renderSkillsDir(raw).text).text
    const rows = readCompositionRows(normalized, dirname(presetFile))
    let hasWorkflowPtc = false
    let hasEnabledSpawnWorkerThread = false
    const walk = (list) => {
      for (const row of list) {
        if (!row || typeof row !== 'object') continue
        if (row.id === 'workflow-ptc') hasWorkflowPtc = true
        if (
          row.name === WORKER_THREAD_PLUGIN_NAME
          && row.disabled !== true
          && row.config
          && typeof row.config === 'object'
          && !Array.isArray(row.config)
          && row.config.provider === 'spawn'
        ) {
          hasEnabledSpawnWorkerThread = true
        }
        if (row.group === true && Array.isArray(row.config)) {
          walk(row.config)
        }
      }
    }
    walk(rows)
    return !hasWorkflowPtc || hasEnabledSpawnWorkerThread
  } catch (error) {
    return error instanceof CompositionError
      && /^line \d+: tabs must not be used for indentation$/.test(error.message)
  }
}

/** 从独立红队包迁进 dsh-purge 后，预设里的工具行包名要跟着改。 */
function renderToolsPackage(text) {
  if (!text.includes('dsh-redteam-mode/tools')) {
    return { text, changed: false }
  }
  return {
    text: text.split('dsh-redteam-mode/tools').join('dsh-purge/redteam/tools'),
    changed: true,
  }
}

/**
 * 自愈：指挥职责标题 + 在 Agent Teams profile 下强制重新启用 classic subagent。
 * 不整份覆盖用户预设，只改会让派活失败的几处。
 */
function repairDelegation(text) {
  let next = String(text || "")
  let changed = false
  if (next.includes("## 你是谁、你不做什么")) {
    next = next.split("## 你是谁、你不做什么").join("## 指挥职责（硬约束）")
    changed = true
  }
  const mark = "**必须用原生 `subagent` 工具派活**"
  if (next.includes("## 指挥职责") && !next.includes(mark)) {
    const needle = "`redteam_session_info`。"
    const at = next.indexOf(needle)
    if (at >= 0) {
      next =
        next.slice(0, at + needle.length) +
        "\n      " + mark +
        "；不要改用 Agent Teams 的 `spawn_teammate`（红队角色稿 / 并发闸门 / 叶子约束都挂在 `subagent` 路径上）。" +
        next.slice(at + needle.length)
      changed = true
    }
  }
  for (const id of [
    "tool-subagent-control",
    "tool-subagent-list-agents",
    "tool-subagent",
    "tool-subagent-fork",
  ]) {
    const idLine = `- id: ${id}`
    let from = 0
    while (from < next.length) {
      const at = next.indexOf(idLine, from)
      if (at < 0) break
      const endId = at + idLine.length
      const ch = next[endId] || "\n"
      // 避免 tool-subagent 误匹配 tool-subagent-control / fork / codex
      if (ch !== "\n" && ch !== "\r" && ch !== " " && ch !== "\t") {
        from = endId
        continue
      }
      const after = endId
      const rest = next.slice(after)
      const endRel = rest.search(/\n[ \t]*- id: /)
      const block = endRel < 0 ? rest : rest.slice(0, endRel)
      if (/disabled:\s*false/.test(block)) break
      if (/disabled:\s*true/.test(block)) {
        const patched = block.replace(/disabled:\s*true/, "disabled: false")
        next = next.slice(0, after) + patched + next.slice(after + block.length)
        changed = true
        break
      }
      const indentMatch = /\n([ \t]+)name:/.exec(block)
      const indent = indentMatch ? indentMatch[1] : "      "
      next = next.slice(0, after) + `\n${indent}disabled: false` + next.slice(after)
      changed = true
      break
    }
  }
  return { text: next, changed }
}

/** 包内锚点门相对预设模板的标记（仅匹配第 0 列），用来给已有用户预设补一行，不整份覆盖。 */
const ANCHOR_ROW_RE = /^- id: anchor-gate(?:[ \t]*(?:#.*)?)?$/m
const ANCHOR_BLOCK_START_RE = /^# 锚点门/m
const REDTEAM_TOOLS_RE = /^- id: redteam-tools(?:[ \t]*(?:#.*)?)?$/m
const TOP_LEVEL_ROW_RE = /^-(?:$|[ \t]).*$/gm

/** 仅对顶层 0 缩进且在受控子集内可可靠解析的块序列返回已解析行，避免破坏合法流式列表等自定义 YAML。 */
function readSafeAnchorRows(text, targetDir) {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  const lines = withoutBom.split(/\r\n|\r|\n/)
  const firstSignificant = lines.find((line) => !/^[ \t]*(?:#.*)?$/.test(line))
  if (!firstSignificant || !/^-(?:$|[ \t])/.test(firstSignificant)) return null
  try {
    return readCompositionRows(text, targetDir)
  } catch {
    return null
  }
}

/** 递归检查已解析行（含嵌套 group）是否已包含锚点门，避免非规范写法被重复注入。 */
function hasAnchorGateRow(rows, anchorGateUrl) {
  if (!Array.isArray(rows)) return false
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.id === 'anchor-gate' || row.name === anchorGateUrl) return true
    if (row.group === true && Array.isArray(row.config) && hasAnchorGateRow(row.config, anchorGateUrl)) {
      return true
    }
  }
  return false
}

function anchorBlockBounds(ymlText) {
  const startMatch = ANCHOR_BLOCK_START_RE.exec(ymlText)
  const endMatch = REDTEAM_TOOLS_RE.exec(ymlText)
  if (!startMatch || !endMatch || startMatch.index >= endMatch.index) return null
  const between = ymlText.slice(startMatch.index, endMatch.index)
  const topLevelRows = between.match(TOP_LEVEL_ROW_RE) || []
  if (topLevelRows.length !== 1 || !ANCHOR_ROW_RE.test(topLevelRows[0])) return null
  return { start: startMatch.index, end: endMatch.index }
}

function readAnchorBlockFromTemplate() {
  let template = ''
  try {
    template = readFileSync(join(packagePaths().presetDir, 'agent.cordis.yml'), 'utf8')
  } catch {
    return null
  }
  const bounds = anchorBlockBounds(template)
  if (!bounds) return null
  return template.slice(bounds.start, bounds.end).trim()
}

/**
 * 锚点门脚本每次用包内副本覆盖（没有用户可改状态）。
 * YAML 里锚点配置块与包内模板不一致时也会替换（bootstrapMaxTokens 等），其余 preset 正文保留。
 * @returns {'inserted'|'updated'|'config-updated'|'kept'|'missing'}
 */
function syncAnchorGate(targetDir) {
  const src = join(packagePaths().presetDir, 'anchor-gate.mjs')
  const dest = join(targetDir, 'anchor-gate.mjs')
  if (!existsSync(src)) return 'missing'
  const syncScript = () => {
    mkdirSync(targetDir, { recursive: true })
    const wanted = readFileSync(src, 'utf8')
    let current = ''
    try { current = readFileSync(dest, 'utf8') } catch { current = '' }
    if (current !== wanted) {
      writeFileSync(dest, wanted, 'utf8')
      return 'updated'
    }
    return 'kept'
  }
  const presetFile = join(targetDir, 'agent.cordis.yml')
  if (!existsSync(presetFile)) return syncScript()
  let text
  try { text = readFileSync(presetFile, 'utf8') } catch { return syncScript() }
  const rows = readSafeAnchorRows(text, targetDir)
  if (!rows) {
    return text.includes('./anchor-gate.mjs') ? syncScript() : 'kept'
  }
  const script = syncScript()
  const templateBlock = readAnchorBlockFromTemplate()
  if (!templateBlock) return script
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? text.slice(1) : text
  const nl = body.includes('\r\n') ? '\r\n' : '\n'
  const rendered = templateBlock.replace(/\r\n/g, '\n').replace(/\n/g, nl)
  const anchorGateUrl = pathToFileURL(resolve(targetDir, './anchor-gate.mjs')).href

  if (hasAnchorGateRow(rows, anchorGateUrl)) {
    if (!ANCHOR_ROW_RE.test(body)) return script
    const bounds = anchorBlockBounds(body)
    if (!bounds) return script
    const currentBlock = body.slice(bounds.start, bounds.end).trim()
    if (currentBlock === rendered.trim()) return script
    const next = body.slice(0, bounds.start) + rendered + nl + nl + body.slice(bounds.end)
    writeFileSync(presetFile, bom + next, 'utf8')
    return script === 'updated' ? 'updated' : 'config-updated'
  }

  const toolsMatch = REDTEAM_TOOLS_RE.exec(body)
  const next = toolsMatch === null
    ? body.replace(/\s*$/, '') + nl + nl + rendered + nl
    : body.slice(0, toolsMatch.index) + rendered + nl + nl + body.slice(toolsMatch.index)
  writeFileSync(presetFile, bom + next, 'utf8')
  return 'inserted'
}

/** 为 force 覆盖生成不冲突的备份路径（同一毫秒内递增 -1/-2 后缀）。 */
function nextBackupPath(presetFile) {
  const base = `${presetFile}.bak-${Date.now()}`
  if (!existsSync(base)) return base
  let seq = 1
  while (existsSync(`${base}-${seq}`)) seq += 1
  return `${base}-${seq}`
}

/**
 * 把包内预设落地到用户 preset 根。
 *
 * 语义（v0.9.0 起）：
 *   · 目标不存在 → 完整安装（占位符替换成真实路径）；
 *   · 目标已存在 → **默认不覆盖用户内容，但会自愈**：只要里面还留着
 *     `{{REDTEAM_SKILLS_DIR}}` 或写死的本机技能路径，就改成 `dshHomePath('redteam/skills')`，
 *     并移除 dsh 0.2.2+ 不再支持的 `subagent.toolFilter`。
 *     锚点门脚本会更新，缺了那一行会补上。其余内容保留。
 *   · `force: true` 才用包内模板整体覆盖（内容变化时先备份原预设）。
 *
 * @param options - `{ force?: boolean, log?: (msg: string) => void }`
 * @returns `{ action: 'installed'|'kept'|'repaired', dir, skillsDir, skills, repaired?, backup? }`
 */
export function installPreset(options = {}) {
  const paths = packagePaths()
  const bundled = installBundledSkills()
  const target = join(userPresetRoot(), 'redteam')
  const log = options.log ?? (() => {})
  const skillCount = existsSync(paths.skills)
    ? readdirSync(paths.skills).filter((f) => f.endsWith('.md')).length
    : 0
  const presetFile = join(target, 'agent.cordis.yml')

  if (existsSync(presetFile) && options.force !== true) {
    /* 自愈：占位符没替换 / 技能目录指向已失效的旧包路径 / 废弃 toolFilter → 就地修好 */
    let text
    try {
      text = readFileSync(presetFile, 'utf8')
    } catch (error) {
      log(`读取 ${presetFile} 失败：${error && error.message ? error.message : String(error)}`)
      return { action: 'kept', dir: target, skillsDir: bundled.path, skills: skillCount }
    }
    const rendered = renderSkillsDir(text)
    const tools = renderToolsPackage(rendered.text)
    const delegation = repairDelegation(tools.text)
    const toolFilter = stripSubagentToolFilter(delegation.text)
    const next = toolFilter.text
    if (rendered.changed || tools.changed || delegation.changed || toolFilter.changed) {
      writeFileSync(presetFile, next.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8')
      const notes = []
      if (rendered.changed) {
        notes.push(
          (rendered.reason === 'placeholder'
            ? '预设里还留着 ' + SKILLS_PLACEHOLDER + '（会导致整个预设挂载失败）'
            : '预设里的技能目录写成了本机绝对路径')
          + '，已改为 dshHomePath(\'redteam/skills\')',
        )
      }
      if (tools.changed) notes.push('工具包名已改为 dsh-purge/redteam/tools')
      if (delegation.changed) notes.push('已修复指挥派活约束 / 重新启用 subagent')
      if (toolFilter.changed) notes.push('已移除 dsh 0.2.2 不再支持的 subagent toolFilter 配置')
      log(notes.join('；'))
    }
    const anchor = syncAnchorGate(target)
    if (anchor === 'inserted') log('已把锚点门补进现有预设（其余内容保留）')
    else if (anchor === 'updated') log('已更新锚点门脚本')
    else if (anchor === 'config-updated') log('已同步锚点门配置（bootstrapMaxTokens / maxBootstrapSteps 等）')
    const repaired = [
      rendered.changed ? rendered.reason : null,
      tools.changed ? 'tools-package' : null,
      delegation.changed ? 'delegation' : null,
      toolFilter.changed ? 'subagent-tool-filter' : null,
      anchor === 'inserted' ? 'anchor-gate' : null,
      anchor === 'updated' ? 'anchor-script' : null,
      anchor === 'config-updated' ? 'anchor-config' : null,
    ].filter(Boolean)
    if (repaired.length > 0) {
      return {
        action: 'repaired', dir: target, skillsDir: bundled.path, skills: skillCount,
        repaired: repaired.join('+'),
      }
    }
    log(`已存在用户自己的预设 ${target}，保留不动（要覆盖：REDTEAM_PRESET_REFRESH=1 启动一次）`)
    return { action: 'kept', dir: target, skillsDir: bundled.path, skills: skillCount }
  }

  let backup
  mkdirSync(target, { recursive: true })
  for (const file of readdirSync(paths.presetDir)) {
    const text = readFileSync(join(paths.presetDir, file), 'utf8')
    const rendered = renderToolsPackage(renderSkillsDir(text).text).text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    const dest = join(target, file)
    if (file === 'agent.cordis.yml' && existsSync(dest)) {
      let existing = null
      try {
        existing = readFileSync(dest, 'utf8')
      } catch {
        existing = null
      }
      if (existing !== rendered) {
        backup = nextBackupPath(dest)
        copyFileSync(dest, backup)
        log(`覆盖前已备份原预设到 ${backup}`)
      }
    }
    writeFileSync(dest, rendered, 'utf8')
  }
  syncAnchorGate(target)
  log(`预设已安装到 ${target}（随包技能 ${skillCount} 个，目录 ${bundled.path}）`)
  return {
    action: 'installed',
    dir: target,
    skillsDir: bundled.path,
    skills: skillCount,
    ...(backup ? { backup } : {}),
  }
}

/**
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const paths = packagePaths()
  let result
  try {
    result = installPreset({
      force: process.env.REDTEAM_PRESET_REFRESH === '1'
        || needsCompositionRepair(join(userPresetRoot(), 'redteam', 'agent.cordis.yml')),
      log: (msg) => ctx.logger?.info?.('redteam-mode: ' + msg),
    })
  } catch (error) {
    ctx.logger?.error?.('redteam-mode: 预设安装失败：%s', error && error.message ? error.message : String(error))
    result = { action: 'failed', dir: join(userPresetRoot(), 'redteam'), skillsDir: join(redteamDataDir(), 'skills'), skills: 0 }
  }
  let setupResult
  try {
    setupResult = installSetupScript()
  } catch (error) {
    setupResult = { action: 'missing', error: error && error.message ? error.message : String(error) }
  }
  if (setupResult.action === 'installed' || setupResult.action === 'updated') {
    ctx.logger?.info?.('redteam-mode: 环境安装脚本已就位 %s（%s）', setupResult.path, setupResult.action)
  }

  /*
   * Web 0.1.7+ 模式下拉只认 agent-preset registry.register()，
   * 扫磁盘 .agent-presets 不会出现在下拉里（梁神同款）。
   */
  const statusFile = join(redteamDataDir(), 'preset-declare.json')
  const writeStatus = (patch) => {
    try {
      mkdirSync(dirname(statusFile), { recursive: true })
      let prev = {}
      try { prev = JSON.parse(readFileSync(statusFile, 'utf8')) } catch { /* first */ }
      writeFileSync(statusFile, JSON.stringify({ ...prev, ...patch, at: new Date().toISOString() }, null, 2), 'utf8')
    } catch { /* ignore */ }
  }
  writeStatus({ ok: false, phase: 'apply-start', skillsDir: result.skillsDir, presetDir: result.dir })

  let releaseDeclared
  let closed = false
  const softRegistry = () => {
    try {
      if (ctx.agentPresets && typeof ctx.agentPresets.register === 'function') return ctx.agentPresets
    } catch { /* without inject */ }
    try {
      const reg = ctx.get('agentPresets')
      if (reg && typeof reg.register === 'function') return reg
    } catch { /* missing */ }
    return null
  }
  const undeclare = async () => {
    const dispose = releaseDeclared
    releaseDeclared = undefined
    if (!dispose) return
    try { await dispose() } catch (error) {
      ctx.logger?.warn?.('redteam-mode: undeclare failed: %s', error?.message || String(error))
    }
  }
  const buildDefinition = () => {
    const fromDisk = join(userPresetRoot(), 'redteam')
    if (!existsSync(join(fromDisk, 'agent.cordis.yml'))) {
      installPreset({ force: false, log: () => {} })
    }
    const readyDir = existsSync(join(userPresetRoot(), 'redteam', 'agent.cordis.yml'))
      ? join(userPresetRoot(), 'redteam')
      : paths.presetDir
    return readPresetDefinition(REDTEAM_PRESET_ID, readyDir)
  }
  const registerOnce = (registry) => {
    let definition
    try {
      definition = buildDefinition()
    } catch (error) {
      writeStatus({ ok: false, phase: 'read-failed', error: error?.message || String(error) })
      ctx.logger?.warn?.('redteam-mode: read preset failed: %s', error?.message || String(error))
      return
    }
    const deprecated = findDeprecatedCompositionKeys(definition.plugins)
    if (deprecated.length > 0) {
      const fields = deprecated.map((item) => `${item.id || item.name}.${item.key}`).join(', ')
      ctx.logger?.warn?.(
        'redteam-mode: 预设仍含 dsh 0.2.2+ 已移除的配置字段（%s），可能被宿主拒绝挂载；请移除对应字段，或设置 REDTEAM_PRESET_REFRESH=1 重启（覆盖前会自动备份原预设）',
        fields,
      )
    }
    writeStatus({
      ok: false,
      phase: 'registering',
      id: definition.id,
      name: definition.name,
      plugins: Array.isArray(definition.plugins) ? definition.plugins.length : -1,
    })
    Promise.resolve()
      .then(async () => {
        await undeclare()
        releaseDeclared = await registry.register(definition)
        let broken = null
        try {
          const row = (await registry.list()).find((p) => p.id === REDTEAM_PRESET_ID)
          broken = row?.broken || null
        } catch { /* ignore */ }
        writeStatus({
          ok: !broken,
          phase: broken ? 'registered-broken' : 'registered',
          id: definition.id,
          name: definition.name,
          plugins: Array.isArray(definition.plugins) ? definition.plugins.length : -1,
          broken,
        })
        if (broken) ctx.logger?.warn?.('redteam-mode: declared but broken: %s', broken)
        else ctx.logger?.info?.('redteam-mode: declared for mode dropdown: %s', definition.name || REDTEAM_PRESET_ID)
      })
      .catch((error) => {
        writeStatus({ ok: false, phase: 'register-failed', error: error?.message || String(error) })
        ctx.logger?.warn?.('redteam-mode: register failed: %s', error?.message || String(error))
      })
  }

  ctx.effect(() => {
    let tries = 0
    const tick = () => {
      if (closed) return true
      tries += 1
      const registry = softRegistry()
      if (!registry) {
        writeStatus({ ok: false, phase: 'waiting-registry', tries })
        return false
      }
      registerOnce(registry)
      return true
    }
    let timer
    let stop
    if (!tick()) {
      timer = setInterval(() => {
        if (tick()) {
          clearInterval(timer)
          timer = undefined
          if (stop) clearTimeout(stop)
        }
      }, 400)
      if (typeof timer.unref === 'function') timer.unref()
      stop = setTimeout(() => {
        if (timer) {
          clearInterval(timer)
          timer = undefined
          writeStatus({ ok: false, phase: 'timeout-waiting-registry', tries })
        }
      }, 45000)
      try { stop.unref?.() } catch { /* ignore */ }
    }
    return () => {
      closed = true
      if (timer) clearInterval(timer)
      if (stop) clearTimeout(stop)
      void undeclare()
    }
  }, 'dsh-purge-redteam: declare agent preset')

  ctx.provide('redteamMode', Object.freeze({ paths, preset: result, setup: setupResult }))
  ctx.logger?.info?.(
    'redteam-mode: 就绪（数据目录默认 $DSH_HOME/redteam；预设 %s；技能目录 %s）',
    result.dir, result.skillsDir,
  )
}

export default { name, inject, apply }
