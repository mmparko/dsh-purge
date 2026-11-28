/**
 * 预设 YAML 自愈与废弃配置检测（从 `lib/redteam/index.js` 拆出，专注行级扫描）。
 *
 * 仅处理 `@deepseek-ai/dsh-tool-subagent` 的 `toolFilter` 字段剥离与解析后检查，
 * 保留用户注释、人设正文与其他插件配置。
 */

const BLANK_OR_COMMENT_RE = /^[ \t]*(?:#.*)?$/
const SUBAGENT_PLUGIN_NAME = '@deepseek-ai/dsh-tool-subagent'

function stripLineBom(line, index) {
  return index === 0 && line.startsWith('\uFEFF') ? line.slice(1) : line
}

function indentOf(line) {
  const m = /^ */.exec(line)
  return m ? m[0].length : 0
}

function isSequenceEntry(line, indent) {
  if (line[indent] !== '-') return false
  return line.length === indent + 1 || line[indent + 1] === ' ' || line[indent + 1] === '\t'
}

function closingQuote(text) {
  const quote = text[0]
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"' && ch === '\\') {
      i += 1
      continue
    }
    if (quote === "'" && ch === "'" && text[i + 1] === "'") {
      i += 1
      continue
    }
    if (ch === quote) return i
  }
  return -1
}

function unquoteSafe(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('"')) {
    const end = closingQuote(trimmed)
    if (end !== trimmed.length - 1) return null
    return trimmed.slice(1, end).replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, escape) => {
      switch (escape[0]) {
        case 'n': return '\n'
        case 't': return '\t'
        case 'r': return '\r'
        case '0': return '\0'
        case 'u':
        case 'x': return String.fromCharCode(Number.parseInt(escape.slice(1), 16))
        default: return escape
      }
    })
  }
  if (trimmed.startsWith("'")) {
    const end = closingQuote(trimmed)
    if (end !== trimmed.length - 1) return null
    return trimmed.slice(1, end).replaceAll("''", "'")
  }
  return trimmed
}

function matchYamlKeyEntry(text) {
  if (text.startsWith("'") || text.startsWith('"')) {
    const end = closingQuote(text)
    if (end === -1) return null
    const after = text.slice(end + 1).trimStart()
    if (!after.startsWith(':')) return null
    const key = unquoteSafe(text.slice(0, end + 1))
    if (key === null) return null
    return { key, rest: after.slice(1).trim() }
  }
  if (
    text.startsWith('{')
    || text.startsWith('[')
    || text.startsWith('&')
    || text.startsWith('!')
    || text.startsWith('*')
  ) {
    return null
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '#' && i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) break
    if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      return { key: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() }
    }
  }
  return null
}

function parseScalarString(rest) {
  const value = rest.trim()
  if (!value) return null
  if (value.startsWith("'") || value.startsWith('"')) {
    const end = closingQuote(value)
    if (end === -1) return null
    const tail = value.slice(end + 1).trim()
    if (tail !== '' && !tail.startsWith('#')) return null
    return unquoteSafe(value.slice(0, end + 1))
  }
  const comment = /[ \t]#/.exec(value)
  const plain = (comment ? value.slice(0, comment.index) : value).trim()
  if (!plain || plain.startsWith('#')) return null
  return plain
}

function parsePlainBool(rest) {
  const value = rest.trim()
  if (!value || value.startsWith("'") || value.startsWith('"')) return null
  const comment = /[ \t]#/.exec(value)
  const plain = (comment ? value.slice(0, comment.index) : value).trim()
  if (plain === 'true' || plain === 'True' || plain === 'TRUE') return true
  if (plain === 'false' || plain === 'False' || plain === 'FALSE') return false
  return null
}

function isEmptyOrComment(rest) {
  const value = rest.trim()
  return value === '' || value.startsWith('#')
}

function parseBlockScalarHeader(rest) {
  const m = /^[|>]([+-]|[1-9]|[+-][1-9]|[1-9][+-])?[ \t]*(?:#.*)?$/.exec(rest)
  if (!m) return null
  const ind = m[1] || ''
  const digit = /[1-9]/.exec(ind)
  return { explicitIndent: digit ? Number(digit[0]) : undefined }
}

function createFlowState() {
  return {
    depth: 0,
    quote: null,
    atTokenStart: true,
    afterJsonNode: false,
    inTagOrAnchor: false,
  }
}

/** 推进流式集合（`{}` / `[]`）的嵌套深度与引号状态；仅在 YAML 流式节点起始边界打开引号标量。 */
function advanceFlowState(text, state) {
  let depth = state.depth
  let quote = state.quote
  let atTokenStart = state.atTokenStart
  let afterJsonNode = state.afterJsonNode
  let inTagOrAnchor = state.inTagOrAnchor
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1
        continue
      }
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        atTokenStart = false
        afterJsonNode = true
        inTagOrAnchor = false
      }
      continue
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) break
    if (ch === ' ' || ch === '\t') {
      if (inTagOrAnchor) {
        inTagOrAnchor = false
        atTokenStart = true
      }
      continue
    }
    if ((ch === "'" || ch === '"') && atTokenStart) {
      quote = ch
      atTokenStart = false
      afterJsonNode = false
      inTagOrAnchor = false
      continue
    }
    if (ch === '{' || ch === '[') {
      depth += 1
      atTokenStart = true
      afterJsonNode = false
      inTagOrAnchor = false
      continue
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1)
      atTokenStart = false
      afterJsonNode = true
      inTagOrAnchor = false
      continue
    }
    if (ch === ',') {
      atTokenStart = true
      afterJsonNode = false
      inTagOrAnchor = false
      continue
    }
    const next = text[i + 1]
    const nextIsSep = next === undefined || next === ' ' || next === '\t'
    if (ch === ':' && (nextIsSep || afterJsonNode || next === ',' || next === ']' || next === '}')) {
      atTokenStart = true
      afterJsonNode = false
      inTagOrAnchor = false
      continue
    }
    if (ch === '?' && atTokenStart && nextIsSep) {
      atTokenStart = true
      afterJsonNode = false
      inTagOrAnchor = false
      continue
    }
    if ((ch === '!' || ch === '&') && atTokenStart) {
      inTagOrAnchor = true
      atTokenStart = false
      afterJsonNode = false
      continue
    }
    atTokenStart = false
    afterJsonNode = false
  }
  if (inTagOrAnchor) {
    inTagOrAnchor = false
    atTokenStart = true
  }
  return { depth, quote, atTokenStart, afterJsonNode, inTagOrAnchor }
}

/** 预标记位于 `|` / `>` 块标量正文内的行，避免误把人设正文里的 YAML 示例当作配置项。 */
function markBlockScalarLines(lines) {
  const inBlockScalar = new Uint8Array(lines.length)
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripLineBom(lines[i], i)
    if (BLANK_OR_COMMENT_RE.test(line)) continue
    const indent = indentOf(line)
    let header = null
    let parentIndent = indent
    if (isSequenceEntry(line, indent)) {
      const afterDash = line.slice(indent + 1)
      const trimmed = afterDash.trimStart()
      if (trimmed && !trimmed.startsWith('#')) {
        const entry = matchYamlKeyEntry(trimmed)
        if (entry) {
          header = parseBlockScalarHeader(entry.rest)
          parentIndent = indent + 1 + (afterDash.length - trimmed.length)
        } else {
          header = parseBlockScalarHeader(trimmed)
          parentIndent = indent
        }
      }
    } else {
      const entry = matchYamlKeyEntry(line.slice(indent))
      if (entry) {
        header = parseBlockScalarHeader(entry.rest)
        parentIndent = indent
      }
    }
    if (!header) continue
    let blockIndent
    let j = i + 1
    let lastContent = -1
    while (j < lines.length) {
      const bl = lines[j]
      if (bl.trim() === '') {
        j += 1
        continue
      }
      const bIndent = indentOf(bl)
      if (bIndent <= parentIndent) break
      if (blockIndent === undefined) {
        blockIndent = header.explicitIndent === undefined ? bIndent : parentIndent + header.explicitIndent
      }
      if (bIndent < blockIndent) break
      inBlockScalar[j] = 1
      lastContent = j
      j += 1
    }
    if (lastContent >= 0) {
      for (let b = i + 1; b < lastContent; b += 1) {
        inBlockScalar[b] = 1
      }
      i = lastContent
    }
  }
  return inBlockScalar
}

/** 计算单个序列项（`- ...`）的结束行号（不含）。 */
function findSequenceEntryEnd(lines, inBlockScalar, start, end, dashIndent) {
  let entryEnd = start + 1
  while (entryEnd < end) {
    if (!inBlockScalar[entryEnd] && !BLANK_OR_COMMENT_RE.test(lines[entryEnd])) {
      if (indentOf(lines[entryEnd]) <= dashIndent) break
    }
    entryEnd += 1
  }
  return entryEnd
}

/** 解析序列项顶层映射的直接键及其各自的值行区间 `[lineIndex, end)`。 */
function parseEntryDirectKeys(lines, inBlockScalar, start, entryEnd, dashIndent) {
  const rawLine = stripLineBom(lines[start], start)
  const afterDash = rawLine.slice(dashIndent + 1)
  const trimmed = afterDash.trimStart()
  let mapIndent = -1
  const keys = []

  if (trimmed !== '' && !trimmed.startsWith('#')) {
    const firstEntry = matchYamlKeyEntry(trimmed)
    if (firstEntry) {
      mapIndent = dashIndent + 1 + (afterDash.length - trimmed.length)
      keys.push({ ...firstEntry, lineIndex: start, indent: mapIndent, onDashLine: true })
    }
  } else {
    for (let f = start + 1; f < entryEnd; f += 1) {
      if (inBlockScalar[f] || BLANK_OR_COMMENT_RE.test(lines[f])) continue
      const fIndent = indentOf(lines[f])
      if (!isSequenceEntry(lines[f], fIndent)) {
        const firstEntry = matchYamlKeyEntry(lines[f].slice(fIndent))
        if (firstEntry) {
          mapIndent = fIndent
          keys.push({ ...firstEntry, lineIndex: f, indent: mapIndent, onDashLine: false })
        }
      }
      break
    }
  }

  if (mapIndent === -1) return null

  let mapEnd = entryEnd
  for (let k = keys[0].lineIndex + 1; k < entryEnd; k += 1) {
    if (inBlockScalar[k] || BLANK_OR_COMMENT_RE.test(lines[k])) continue
    const kIndent = indentOf(lines[k])
    if (kIndent < mapIndent) {
      mapEnd = k
      break
    }
    if (kIndent > mapIndent) continue
    if (isSequenceEntry(lines[k], kIndent)) continue
    const entry = matchYamlKeyEntry(lines[k].slice(kIndent))
    if (entry) {
      keys.push({ ...entry, lineIndex: k, indent: mapIndent, onDashLine: false })
    }
  }

  for (let idx = 0; idx < keys.length; idx += 1) {
    keys[idx].end = idx + 1 < keys.length ? keys[idx + 1].lineIndex : mapEnd
  }

  return { mapIndent, keys }
}

/** 计算 `toolFilter` 键及其值（多行块、零缩进序列或流式集合）的最后一行索引（含）。 */
function findToolFilterEnd(lines, inBlockScalar, keyLine, rest, childIndent, limit) {
  const emptyRest = isEmptyOrComment(rest)
  let startedFlow = rest.startsWith('{') || rest.startsWith('[')
  let flowState = startedFlow
    ? advanceFlowState(rest, createFlowState())
    : createFlowState()
  let lastIndentDelete = keyLine
  let lastFlowDelete = keyLine
  let crossedSiblingIndent = false
  let seenValueBody = !emptyRest
  let inZeroIndentSeq = false

  for (let m = keyLine + 1; m < limit; m += 1) {
    const ml = lines[m]
    if (flowState.quote !== null) {
      if (ml.trim() !== '') {
        const mIndent = indentOf(ml)
        if (mIndent < childIndent) break
        if (mIndent === childIndent) crossedSiblingIndent = true
        else if (!crossedSiblingIndent) lastIndentDelete = m
        flowState = advanceFlowState(ml, flowState)
        lastFlowDelete = m
      }
      continue
    }
    if (inBlockScalar[m]) {
      if (ml.trim() !== '') {
        seenValueBody = true
        if (!crossedSiblingIndent) lastIndentDelete = m
      }
      continue
    }
    if (BLANK_OR_COMMENT_RE.test(ml)) continue
    const mIndent = indentOf(ml)
    if (flowState.depth > 0) {
      if (mIndent < childIndent) break
      if (mIndent === childIndent) crossedSiblingIndent = true
      else if (!crossedSiblingIndent) lastIndentDelete = m
      lastFlowDelete = m
      flowState = advanceFlowState(ml, flowState)
      seenValueBody = true
      continue
    }
    if (inZeroIndentSeq) {
      if (mIndent > childIndent || (mIndent === childIndent && isSequenceEntry(ml, mIndent))) {
        lastIndentDelete = m
        continue
      }
      break
    }
    if (!seenValueBody && mIndent >= childIndent) {
      if (mIndent === childIndent && isSequenceEntry(ml, mIndent)) {
        inZeroIndentSeq = true
        seenValueBody = true
        lastIndentDelete = m
        continue
      }
      const afterIndent = ml.slice(mIndent)
      if (afterIndent.startsWith('{') || afterIndent.startsWith('[')) {
        startedFlow = true
        seenValueBody = true
        if (mIndent === childIndent) crossedSiblingIndent = true
        else lastIndentDelete = m
        lastFlowDelete = m
        flowState = advanceFlowState(afterIndent, createFlowState())
        continue
      }
    }
    if (mIndent > childIndent) {
      seenValueBody = true
      if (!crossedSiblingIndent) lastIndentDelete = m
      continue
    }
    break
  }

  return (startedFlow && flowState.depth === 0 && flowState.quote === null)
    ? lastFlowDelete
    : lastIndentDelete
}

/** 若 `config:` 下已无剩余子键，同步移除裸 `config:` 行，避免被 YAML 解析为 `null`。 */
function removeBareConfigKey(lines, inBlockScalar, configKey, keys, dashIndent, edits) {
  for (let m = configKey.lineIndex + 1; m < configKey.end; m += 1) {
    if (edits.deleted.has(m)) continue
    if (inBlockScalar[m] ? lines[m].trim() !== '' : !BLANK_OR_COMMENT_RE.test(lines[m])) {
      return
    }
  }

  if (!configKey.onDashLine) {
    edits.deleted.add(configKey.lineIndex)
    return
  }

  const nextKey = keys.length > 1 ? keys[1] : null
  let hasIntervening = false
  if (nextKey) {
    for (let m = configKey.lineIndex + 1; m < nextKey.lineIndex; m += 1) {
      if (!edits.deleted.has(m)) {
        hasIntervening = true
        break
      }
    }
  }

  const bomLen = configKey.lineIndex === 0 && lines[0].startsWith('\uFEFF') ? 1 : 0
  if (nextKey && !hasIntervening) {
    const prefix = lines[configKey.lineIndex].slice(0, bomLen + configKey.indent)
    edits.replacements.set(configKey.lineIndex, prefix + lines[nextKey.lineIndex].slice(nextKey.indent))
    edits.deleted.add(nextKey.lineIndex)
  } else {
    const bomPrefix = bomLen ? '\uFEFF' : ''
    edits.replacements.set(configKey.lineIndex, bomPrefix + ' '.repeat(dashIndent) + '-')
  }
}

/** 剥离单个 `@deepseek-ai/dsh-tool-subagent` 行 `config:` 块下的全部 `toolFilter` 键。 */
function stripSubagentConfigBlock(lines, inBlockScalar, configKey, keys, dashIndent, edits) {
  let firstChild = -1
  for (let c = configKey.lineIndex + 1; c < configKey.end; c += 1) {
    if (inBlockScalar[c] || BLANK_OR_COMMENT_RE.test(lines[c])) continue
    firstChild = c
    break
  }
  if (firstChild === -1) return

  const childIndent = indentOf(lines[firstChild])
  const firstChildContent = lines[firstChild].slice(childIndent)
  if (
    childIndent <= configKey.indent
    || isSequenceEntry(lines[firstChild], childIndent)
    || firstChildContent.startsWith('{')
    || firstChildContent.startsWith('[')
    || !matchYamlKeyEntry(firstChildContent)
  ) {
    return
  }

  let removedHere = false
  for (let k = firstChild; k < configKey.end; k += 1) {
    if (inBlockScalar[k] || BLANK_OR_COMMENT_RE.test(lines[k])) continue
    const kIndent = indentOf(lines[k])
    if (kIndent < childIndent) break
    if (kIndent > childIndent) continue
    if (isSequenceEntry(lines[k], kIndent)) continue
    const entry = matchYamlKeyEntry(lines[k].slice(kIndent))
    if (!entry) continue
    if (entry.key !== 'toolFilter') {
      k = findToolFilterEnd(lines, inBlockScalar, k, entry.rest, childIndent, configKey.end)
      continue
    }

    const lastDelete = findToolFilterEnd(lines, inBlockScalar, k, entry.rest, childIndent, configKey.end)
    for (let d = k; d <= lastDelete; d += 1) {
      edits.deleted.add(d)
    }
    removedHere = true
    k = lastDelete
  }

  if (removedHere) {
    removeBareConfigKey(lines, inBlockScalar, configKey, keys, dashIndent, edits)
  }
}

/** 递归扫描插件序列（含嵌套 `group: true`），收集需删除/替换的行编辑。 */
function scanSubagentSequence(lines, inBlockScalar, start, end, seqIndent, edits) {
  let i = start
  while (i < end) {
    const rawLine = stripLineBom(lines[i], i)
    if (inBlockScalar[i] || BLANK_OR_COMMENT_RE.test(rawLine)) {
      i += 1
      continue
    }
    const indent = indentOf(rawLine)
    if (indent < seqIndent) break
    if (indent !== seqIndent || !isSequenceEntry(rawLine, indent)) {
      i += 1
      continue
    }

    const entryEnd = findSequenceEntryEnd(lines, inBlockScalar, i, end, indent)
    const parsed = parseEntryDirectKeys(lines, inBlockScalar, i, entryEnd, indent)
    if (!parsed) {
      i = entryEnd
      continue
    }

    const { keys } = parsed
    const nameKey = keys.find((item) => item.key === 'name')
    const groupKey = keys.find((item) => item.key === 'group')
    const configKey = keys.find((item) => item.key === 'config')
    const rowName = nameKey ? parseScalarString(nameKey.rest) : null
    const isGroup = groupKey ? parsePlainBool(groupKey.rest) === true : false

    if (isGroup && configKey && isEmptyOrComment(configKey.rest)) {
      for (let c = configKey.lineIndex + 1; c < configKey.end; c += 1) {
        if (inBlockScalar[c] || BLANK_OR_COMMENT_RE.test(lines[c])) continue
        const childIndent = indentOf(lines[c])
        if (isSequenceEntry(lines[c], childIndent)) {
          scanSubagentSequence(lines, inBlockScalar, c, configKey.end, childIndent, edits)
        }
        break
      }
    } else if (rowName === SUBAGENT_PLUGIN_NAME && configKey && isEmptyOrComment(configKey.rest)) {
      stripSubagentConfigBlock(lines, inBlockScalar, configKey, keys, indent, edits)
    }

    i = entryEnd
  }
}

/**
 * 自愈：移除 `@deepseek-ai/dsh-tool-subagent` 行 `config` 下 dsh 0.2.2+ 已废弃的 `toolFilter` 配置。
 * 按 YAML 行结构扫描并跟踪块标量（`|`/`>`），不碰人设正文或其它插件的同名键，保留用户其余配置。
 *
 * @param {string} text
 * @returns {{ text: string, changed: boolean }}
 */
export function stripSubagentToolFilter(text) {
  const raw = String(text ?? '')
  const nl = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.split(/\r?\n/)
  const inBlockScalar = markBlockScalarLines(lines)

  let firstIdx = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripLineBom(lines[i], i)
    if (!inBlockScalar[i] && !BLANK_OR_COMMENT_RE.test(line)) {
      firstIdx = i
      break
    }
  }
  if (firstIdx === -1) return { text: raw, changed: false }
  const firstLine = stripLineBom(lines[firstIdx], firstIdx)
  const rootIndent = indentOf(firstLine)
  if (!isSequenceEntry(firstLine, rootIndent)) return { text: raw, changed: false }

  const edits = { deleted: new Set(), replacements: new Map() }
  scanSubagentSequence(lines, inBlockScalar, firstIdx, lines.length, rootIndent, edits)
  if (edits.deleted.size === 0 && edits.replacements.size === 0) {
    return { text: raw, changed: false }
  }

  const out = []
  for (let i = 0; i < lines.length; i += 1) {
    if (edits.deleted.has(i)) continue
    out.push(edits.replacements.has(i) ? edits.replacements.get(i) : lines[i])
  }
  return { text: out.join(nl), changed: true }
}

/**
 * 检查已解析的预设插件行中是否仍含 dsh 0.2.2+ 已移除的配置键（目前为 subagent.toolFilter）。
 *
 * @param {unknown} plugins
 * @returns {Array<{ id: string | null, name: string, key: string }>}
 */
export function findDeprecatedCompositionKeys(plugins) {
  const findings = []
  const walk = (rows) => {
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      if (row.group === true && Array.isArray(row.config)) {
        walk(row.config)
        continue
      }
      if (
        row.name === SUBAGENT_PLUGIN_NAME
        && row.config
        && typeof row.config === 'object'
        && !Array.isArray(row.config)
        && Object.hasOwn(row.config, 'toolFilter')
      ) {
        findings.push({ id: row.id || null, name: row.name, key: 'toolFilter' })
      }
    }
  }
  walk(plugins)
  return findings
}
