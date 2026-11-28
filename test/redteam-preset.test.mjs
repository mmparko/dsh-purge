import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  findDeprecatedCompositionKeys,
  installPreset,
  needsCompositionRepair,
  packagePaths,
  redteamDataDir,
  stripSubagentToolFilter,
  userPresetRoot,
} from '../lib/redteam/index.js'
import { readCompositionRows, readPresetDefinition } from '../lib/redteam/preset-composition.js'

const BUNDLED_PRESET_DIR = packagePaths().presetDir
const BUNDLED_YML = readFileSync(join(BUNDLED_PRESET_DIR, 'agent.cordis.yml'), 'utf8')
const BUNDLED_PRESET_META = readFileSync(join(BUNDLED_PRESET_DIR, 'preset.yml'), 'utf8')

function findRowById(rows, id) {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.id === id) return row
    if (row.group === true && Array.isArray(row.config)) {
      const hit = findRowById(row.config, id)
      if (hit) return hit
    }
  }
  return null
}

function injectLegacyToolFilter(yml) {
  const needle = '        maxDepth: 1\n'
  assert.ok(yml.includes(needle), 'expected maxDepth: 1 in template')
  return yml.replace(
    needle,
    `${needle}        toolFilter:\n          deny:\n            - subagent_fork\n            - workflow\n            - ralph\n`,
  )
}

function backupFilesIn(dir) {
  return readdirSync(dir).filter((f) => f.startsWith('agent.cordis.yml.bak-'))
}

function makeEnvSandbox() {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
    DSH_HOME: process.env.DSH_HOME,
    REDTEAM_PRESET_REFRESH: process.env.REDTEAM_PRESET_REFRESH,
  }
  const root = mkdtempSync(join(tmpdir(), 'dsh-purge-redteam-'))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.HOMEDRIVE
  delete process.env.HOMEPATH
  process.env.DSH_HOME = dshHome
  delete process.env.REDTEAM_PRESET_REFRESH
  return {
    root,
    home,
    dshHome,
    restore() {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete process.env[key]
        else process.env[key] = val
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function seedUserPreset(ymlText) {
  const dir = join(userPresetRoot(), 'redteam')
  mkdirSync(dir, { recursive: true })
  const presetFile = join(dir, 'agent.cordis.yml')
  writeFileSync(presetFile, ymlText, 'utf8')
  writeFileSync(join(dir, 'preset.yml'), BUNDLED_PRESET_META, 'utf8')
  return { dir, presetFile }
}

function createMockCtx(initialRegistry = null) {
  const logs = { info: [], warn: [], error: [] }
  const events = []
  const listeners = new Set()
  const cleanups = []
  const provided = {}
  const record = (level, args) => {
    logs[level].push(args)
    const entry = [level, args]
    events.push(entry)
    for (const listener of [...listeners]) listener(entry)
  }
  const ctx = {
    agentPresets: initialRegistry,
    logger: {
      info: (...args) => record('info', args),
      warn: (...args) => record('warn', args),
      error: (...args) => record('error', args),
    },
    get(name) {
      if (name === 'agentPresets') return ctx.agentPresets
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    provide(key, value) {
      provided[key] = value
    },
  }
  const waitForDeclareDone = (timeoutMs = 5000) => {
    const isDone = ([level, args]) => {
      const msg = String(args[0] ?? '')
      if (level === 'info' && msg.includes('declared for mode dropdown')) return true
      if (
        level === 'warn'
        && (
          msg.includes('declared but broken')
          || msg.includes('register failed')
          || msg.includes('read preset failed')
        )
      ) {
        return true
      }
      return false
    }
    const existing = events.find(isDone)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onEvent)
        reject(new Error('timed out waiting for preset declaration completion'))
      }, timeoutMs)
      const onEvent = (entry) => {
        if (!isDone(entry)) return
        clearTimeout(timer)
        listeners.delete(onEvent)
        resolve(entry)
      }
      listeners.add(onEvent)
    })
  }
  return {
    ctx,
    logs,
    events,
    provided,
    waitForDeclareDone,
    dispose() {
      for (const fn of cleanups) fn()
    },
  }
}

describe('bundled presets/redteam template', () => {
  it('parses cleanly, has no deprecated keys, and keeps tool-subagent maxDepth: 1', () => {
    const def = readPresetDefinition('redteam', BUNDLED_PRESET_DIR)
    assert.equal(def.id, 'redteam')
    assert.ok(Array.isArray(def.plugins) && def.plugins.length > 0)
    assert.deepEqual(findDeprecatedCompositionKeys(def.plugins), [])

    const subagent = findRowById(def.plugins, 'tool-subagent')
    assert.ok(subagent, 'tool-subagent row should exist')
    assert.equal(subagent.name, '@deepseek-ai/dsh-tool-subagent')
    assert.equal(subagent.disabled, false)
    assert.equal(subagent.config.provider, 'spawn')
    assert.equal(subagent.config.toolName, 'subagent')
    assert.equal(subagent.config.modelSelectionSettings, true)
    assert.equal(subagent.config.backgroundMode, 'continuable')
    assert.equal(subagent.config.maxDepth, 1)
    assert.equal(Object.hasOwn(subagent.config, 'toolFilter'), false)

    const stripped = stripSubagentToolFilter(BUNDLED_YML)
    assert.equal(stripped.changed, false)
    assert.equal(stripped.text, BUNDLED_YML)
  })
})

describe('stripSubagentToolFilter', () => {
  it('removes multi-line toolFilter block while keeping siblings before/after and trailing comments', () => {
    const input = [
      '- id: delegation',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: tool-subagent',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
      '      disabled: false',
      '      config:',
      '        provider: spawn',
      '        toolName: subagent',
      '        toolFilter:',
      '          # comment strictly inside toolFilter',
      '',
      '          deny:',
      '            - subagent_fork',
      '            - workflow',
      '            - ralph',
      '',
      '        # comment belonging to next sibling key',
      '        maxDepth: 1',
      '',
      '    # comment belonging to next row',
      '    - id: tool-subagent-fork',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
      '      config:',
      '        provider: fork',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    assert.ok(!res.text.includes('toolFilter:'))
    assert.ok(!res.text.includes('comment strictly inside toolFilter'))
    assert.ok(!res.text.includes('- ralph'))
    assert.ok(res.text.includes('# comment belonging to next sibling key'))
    assert.ok(res.text.includes('        maxDepth: 1'))
    assert.ok(res.text.includes('# comment belonging to next row'))
    assert.ok(res.text.includes('        provider: spawn'))

    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    const sub = findRowById(rows, 'tool-subagent')
    assert.equal(sub.config.provider, 'spawn')
    assert.equal(sub.config.toolName, 'subagent')
    assert.equal(sub.config.maxDepth, 1)

    // Idempotent on second call
    const second = stripSubagentToolFilter(res.text)
    assert.equal(second.changed, false)
    assert.equal(second.text, res.text)
  })

  it('works when config precedes name and when id is omitted', () => {
    const input = [
      '- config:',
      '    toolFilter:',
      '      deny:',
      '        - workflow',
      '    maxDepth: 1',
      '  name: "@deepseek-ai/dsh-tool-subagent" # trailing comment',
      '',
      '- name: @deepseek-ai/dsh-tool-subagent # unquoted name',
      '  config:',
      '    provider: spawn',
      '    toolFilter:',
      '      deny:',
      '        - ralph',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0].config, { maxDepth: 1 })
    assert.deepEqual(rows[1].config, { provider: 'spawn' })
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
  })

  it('handles quoted toolFilter keys, inline values, empty value, and multi-line flow maps', () => {
    const input = [
      '- id: single-quoted',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      "    'toolFilter': null",
      '    maxDepth: 1',
      '- id: double-quoted',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    "toolFilter": []',
      '    maxDepth: 1',
      '- id: flow-inline',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: { deny: [workflow] }',
      '    maxDepth: 1',
      '- id: empty-value',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter:',
      '    maxDepth: 1',
      '- id: multiline-flow',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      '      deny: [workflow]',
      '    }',
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.equal(rows.length, 5)
    for (const row of rows) {
      assert.deepEqual(row.config, { maxDepth: 1 })
    }
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
  })

  it('strips toolFilter from secondary @deepseek-ai/dsh-tool-subagent rows (e.g. tool-subagent-fork)', () => {
    const input = [
      '- id: delegation',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: tool-subagent',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
      '      config:',
      '        provider: spawn',
      '        maxDepth: 1',
      '    - id: tool-subagent-fork',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
      '      config:',
      '        provider: fork',
      '        toolFilter:',
      '          deny:',
      '            - ralph',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.deepEqual(findRowById(rows, 'tool-subagent-fork').config, { provider: 'fork' })
  })

  it('removes bare config: line when toolFilter was the only child so config is not parsed as null', () => {
    const input = [
      '- id: sub-only-filter',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter:',
      '      deny:',
      '        - workflow',
      '',
      '- config:',
      '    toolFilter: null',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '',
      '- config:',
      '    toolFilter:',
      '      deny:',
      '        - ralph',
      '  # keep comment before name',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    assert.ok(!/^\s*(?:-\s*)?config:/m.test(res.text))
    assert.ok(res.text.includes('# keep comment before name'))

    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.equal(rows.length, 3)
    for (const row of rows) {
      assert.equal(row.config, undefined)
      assert.equal(Object.hasOwn(row, 'config'), false)
    }
  })

  it('never touches toolFilter inside block scalars, comments, or non-subagent plugins', () => {
    const input = [
      '- id: persona',
      "  name: '@deepseek-ai/dsh-persona'",
      '  config:',
      '    prefix: |- # keep markdown',
      '      - id: fake-subagent',
      "        name: '@deepseek-ai/dsh-tool-subagent'",
      '        config:',
      '          toolFilter:',
      '            deny:',
      '              - workflow',
      '- id: planning',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: plan-mode',
      "      name: '@deepseek-ai/dsh-plan-mode'",
      '      config:',
      '        section: >2',
      '          toolFilter:',
      '            deny: [ralph]',
      '- id: other-tool',
      "  name: '@deepseek-ai/dsh-tool-workflow'",
      '  config:',
      '    toolFilter:',
      '      deny:',
      '        - something',
      '- id: tool-subagent',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    # toolFilter: commented out',
      '    note: |+',
      '      toolFilter:',
      '        deny: [workflow]',
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, false)
    assert.equal(res.text, input)
  })

  it('preserves CRLF newlines when modifying and when unchanged', () => {
    const crlf = [
      '- id: tool-subagent',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    provider: spawn',
      '    toolFilter:',
      '      deny:',
      '        - workflow',
      '    maxDepth: 1',
      '',
    ].join('\r\n')

    const res = stripSubagentToolFilter(crlf)
    assert.equal(res.changed, true)
    assert.ok(res.text.includes('\r\n'))
    assert.ok(!res.text.replace(/\r\n/g, '').includes('\n'))
    assert.ok(!res.text.includes('toolFilter'))

    const second = stripSubagentToolFilter(res.text)
    assert.equal(second.changed, false)
    assert.equal(second.text, res.text)
  })

  it('handles empty/non-sequence inputs, block-scalar toolFilter, expanded dash entries, and UTF-8 BOM', () => {
    assert.deepEqual(stripSubagentToolFilter(''), { text: '', changed: false })
    assert.deepEqual(stripSubagentToolFilter('name: redteam\norder: 10\n'), {
      text: 'name: redteam\norder: 10\n',
      changed: false,
    })

    const tricky = '\uFEFF' + [
      '-',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: |',
      '      line1',
      '      # heading inside block scalar',
      '    # keep comment for maxDepth',
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(tricky)
    assert.equal(res.changed, true)
    assert.ok(res.text.startsWith('\uFEFF'))
    assert.ok(!res.text.includes('heading inside block scalar'))
    assert.ok(res.text.includes('# keep comment for maxDepth'))
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(rows, [{ name: '@deepseek-ai/dsh-tool-subagent', config: { maxDepth: 1 } }])
  })

  it('strips zero-indent sequences under toolFilter without corrupting config', () => {
    const input = [
      '- id: sub-with-sibling',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter:',
      '    - workflow',
      '    - ralph',
      '    maxDepth: 1',
      '- id: sub-only-seq',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter:',
      '    - name: workflow',
      '      note: |',
      '        keep out',
      '    - ralph',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(rows, [
      { id: 'sub-with-sibling', name: '@deepseek-ai/dsh-tool-subagent', config: { maxDepth: 1 } },
      { id: 'sub-only-seq', name: '@deepseek-ai/dsh-tool-subagent' },
    ])
    assert.equal(Object.hasOwn(rows[1], 'config'), false)
  })

  it('handles multi-line quoted strings in flow toolFilter, next-line flow maps, and unclosed braces safely', () => {
    const input = [
      '- id: multiline-quoted-flow',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      '      note: "hello',
      '        # not a comment',
      '        } still in string",',
      '      deny: [workflow]',
      '    }',
      '    maxDepth: 1',
      '- id: next-line-flow',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter:',
      '    {',
      '      deny: [workflow]',
      '    }',
      '    maxDepth: 1',
      '- id: unclosed-flow',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: { deny: [workflow]',
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.equal(rows.length, 3)
    for (const row of rows) {
      assert.deepEqual(row.config, { maxDepth: 1 })
    }
  })

  it('handles nested groups inside groups and duplicate toolFilter keys', () => {
    const input = [
      '- id: outer',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: inner',
      '      name: cordis:group',
      '      group: true',
      '      config:',
      '        - id: tool-subagent',
      "          name: '@deepseek-ai/dsh-tool-subagent'",
      '          config:',
      '            provider: spawn',
      '            toolFilter:',
      '              deny:',
      '                - workflow',
      '            maxDepth: 1',
      '            toolFilter: null',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.deepEqual(findRowById(rows, 'tool-subagent').config, { provider: 'spawn', maxDepth: 1 })
  })

  it('handles - config: at line 0 with UTF-8 BOM when toolFilter is the only child (with and without intervening comment)', () => {
    const bomNoComment = '\uFEFF' + [
      '- config:',
      '    toolFilter:',
      '      deny:',
      '        - workflow',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '',
    ].join('\n')

    const res1 = stripSubagentToolFilter(bomNoComment)
    assert.equal(res1.changed, true)
    assert.ok(res1.text.startsWith('\uFEFF'))
    assert.ok(!/^\s*(?:-\s*)?config:/m.test(res1.text.slice(1)))
    const rows1 = readCompositionRows(res1.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(rows1, [{ name: '@deepseek-ai/dsh-tool-subagent' }])
    assert.equal(Object.hasOwn(rows1[0], 'config'), false)
    assert.deepEqual(stripSubagentToolFilter(res1.text), { text: res1.text, changed: false })

    const bomWithComment = '\uFEFF' + [
      '- config:',
      '    toolFilter:',
      '      deny:',
      '        - ralph',
      '  # keep comment before name',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '',
    ].join('\n')

    const res2 = stripSubagentToolFilter(bomWithComment)
    assert.equal(res2.changed, true)
    assert.ok(res2.text.startsWith('\uFEFF'))
    assert.ok(!/^\s*(?:-\s*)?config:/m.test(res2.text.slice(1)))
    assert.ok(res2.text.includes('# keep comment before name'))
    const rows2 = readCompositionRows(res2.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(rows2, [{ name: '@deepseek-ai/dsh-tool-subagent' }])
    assert.equal(Object.hasOwn(rows2[0], 'config'), false)
    assert.deepEqual(stripSubagentToolFilter(res2.text), { text: res2.text, changed: false })
  })

  it('does not enter quote mode on apostrophes inside plain flow scalars and preserves sibling keys verbatim', () => {
    const input = [
      '- id: flow-map-apostrophe',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      "      note: don't allow,",
      '      deny: [workflow]',
      '    }',
      '    maxDepth: 1',
      '- id: flow-seq-apostrophe',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      "    toolFilter: [don't]",
      "    note: it's ok ]",
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    assert.ok(!res.text.includes('toolFilter'))
    assert.ok(!res.text.includes("don't"))
    assert.ok(res.text.includes("    note: it's ok ]"))
    assert.ok(res.text.includes('    maxDepth: 1'))

    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.deepEqual(rows, [
      { id: 'flow-map-apostrophe', name: '@deepseek-ai/dsh-tool-subagent', config: { maxDepth: 1 } },
      { id: 'flow-seq-apostrophe', name: '@deepseek-ai/dsh-tool-subagent', config: { note: "it's ok ]", maxDepth: 1 } },
    ])
    assert.deepEqual(stripSubagentToolFilter(res.text), { text: res.text, changed: false })
  })

  it('ignores quotes after spaces/colons/line-breaks inside plain flow scalars while respecting real quoted flow scalars', () => {
    const input = [
      '- id: space-apostrophe-seq',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      "    toolFilter: [use 'subagent]",
      "    note: 'ok ]'",
      '    maxDepth: 1',
      '- id: space-apostrophe-map',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      "      note: say 'hi,",
      '      deny: [workflow]',
      '    }',
      "    extra: 'keep }'",
      '    maxDepth: 1',
      '- id: space-double-quote-seq',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: [say "hi]',
      '    extra: "keep ]"',
      '    maxDepth: 1',
      '- id: colon-apostrophe-map',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      "      url: https://example.com/a:'b,",
      '      deny: [workflow]',
      '    }',
      "    extra: 'keep }'",
      '    maxDepth: 1',
      '- id: multiline-plain-apostrophe',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: [',
      '      hello',
      "      'world",
      '    ]',
      "    extra: 'keep ]'",
      '    maxDepth: 1',
      '- id: genuine-quoted-flow-scalars',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '  config:',
      '    toolFilter: {',
      '      "a":\'b}c\',',
      "      b: [ 'd]e', !!str 'f]g' ],",
      '      c:',
      "        'h}i'",
      '    }',
      '    maxDepth: 1',
      '',
    ].join('\n')

    const res = stripSubagentToolFilter(input)
    assert.equal(res.changed, true)
    assert.ok(!res.text.includes('toolFilter'))

    const rows = readCompositionRows(res.text, BUNDLED_PRESET_DIR)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.deepEqual(rows, [
      { id: 'space-apostrophe-seq', name: '@deepseek-ai/dsh-tool-subagent', config: { note: 'ok ]', maxDepth: 1 } },
      { id: 'space-apostrophe-map', name: '@deepseek-ai/dsh-tool-subagent', config: { extra: 'keep }', maxDepth: 1 } },
      { id: 'space-double-quote-seq', name: '@deepseek-ai/dsh-tool-subagent', config: { extra: 'keep ]', maxDepth: 1 } },
      { id: 'colon-apostrophe-map', name: '@deepseek-ai/dsh-tool-subagent', config: { extra: 'keep }', maxDepth: 1 } },
      { id: 'multiline-plain-apostrophe', name: '@deepseek-ai/dsh-tool-subagent', config: { extra: 'keep ]', maxDepth: 1 } },
      { id: 'genuine-quoted-flow-scalars', name: '@deepseek-ai/dsh-tool-subagent', config: { maxDepth: 1 } },
    ])
    assert.deepEqual(stripSubagentToolFilter(res.text), { text: res.text, changed: false })
  })
})

describe('findDeprecatedCompositionKeys', () => {
  it('finds toolFilter recursively on subagent rows only and ignores other rows', () => {
    const plugins = [
      { id: 'other', name: '@deepseek-ai/dsh-tool-workflow', config: { toolFilter: { deny: ['a'] } } },
      { id: 'sub-null-cfg', name: '@deepseek-ai/dsh-tool-subagent', config: null },
      { name: '@deepseek-ai/dsh-tool-subagent', config: { toolFilter: null } },
      {
        id: 'delegation',
        name: 'cordis:group',
        group: true,
        config: [
          { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { maxDepth: 1, toolFilter: { deny: ['workflow'] } } },
          { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork' } },
        ],
      },
    ]
    assert.deepEqual(findDeprecatedCompositionKeys(plugins), [
      { id: null, name: '@deepseek-ai/dsh-tool-subagent', key: 'toolFilter' },
      { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', key: 'toolFilter' },
    ])
    assert.deepEqual(findDeprecatedCompositionKeys(null), [])
  })
})

describe('needsCompositionRepair', () => {
  let sandbox
  beforeEach(() => { sandbox = makeEnvSandbox() })
  afterEach(() => { sandbox.restore() })

  const writeTempYml = (name, content) => {
    const file = join(sandbox.root, name)
    writeFileSync(file, content, 'utf8')
    return file
  }

  it('returns false for bundled template, legacy toolFilter, and legacy skills placeholder', () => {
    assert.equal(needsCompositionRepair(join(BUNDLED_PRESET_DIR, 'agent.cordis.yml')), false)

    const withToolFilter = writeTempYml('with-filter.yml', injectLegacyToolFilter(BUNDLED_YML))
    assert.equal(needsCompositionRepair(withToolFilter), false)

    const withFlowToolFilter = writeTempYml(
      'with-flow-filter.yml',
      BUNDLED_YML.replace('        maxDepth: 1\n', '        maxDepth: 1\n        toolFilter: { deny: [workflow] }\n'),
    )
    assert.equal(needsCompositionRepair(withFlowToolFilter), false)

    const withZeroIndentSeqFilter = writeTempYml(
      'with-seq-filter.yml',
      BUNDLED_YML.replace('        maxDepth: 1\n', '        maxDepth: 1\n        toolFilter:\n        - workflow\n'),
    )
    assert.equal(needsCompositionRepair(withZeroIndentSeqFilter), false)

    const withPlaceholder = writeTempYml(
      'with-placeholder.yml',
      BUNDLED_YML.replace("!!js dshHomePath('redteam/skills')", '{{REDTEAM_SKILLS_DIR}}'),
    )
    assert.equal(needsCompositionRepair(withPlaceholder), false)
  })

  it('returns false when workflow-worker-thread is disabled: true regardless of comments, key order, or quotes', () => {
    const shortComment = writeTempYml('short-comment.yml', [
      '- id: delegation',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: workflow-worker-thread',
      "      name: '@deepseek-ai/dsh-workflow-worker-thread'",
      '      # short',
      '      disabled: true',
      '      config:',
      '        provider: spawn',
      '    - id: workflow-ptc',
      "      name: '@deepseek-ai/dsh-workflow-ptc'",
      '',
    ].join('\n'))
    assert.equal(needsCompositionRepair(shortComment), false)

    const reorderedDoubleQuoted = writeTempYml('reordered.yml', [
      '- id: workflow-worker-thread',
      '  disabled: true',
      '  config:',
      '    provider: spawn',
      '  name: "@deepseek-ai/dsh-workflow-worker-thread"',
      '- id: workflow-ptc',
      '  name: "@deepseek-ai/dsh-workflow-ptc"',
      '',
    ].join('\n'))
    assert.equal(needsCompositionRepair(reorderedDoubleQuoted), false)
  })

  it('returns true when missing, workflow-ptc missing, worker-thread spawn enabled, or unparseable', () => {
    assert.equal(needsCompositionRepair(join(sandbox.root, 'does-not-exist.yml')), true)

    const noPtc = writeTempYml('no-ptc.yml', [
      '- id: tool-subagent',
      "  name: '@deepseek-ai/dsh-tool-subagent'",
      '',
    ].join('\n'))
    assert.equal(needsCompositionRepair(noPtc), true)

    const enabledOmitted = writeTempYml('wt-omitted.yml', [
      '- id: workflow-worker-thread',
      "  name: '@deepseek-ai/dsh-workflow-worker-thread'",
      '  config:',
      '    provider: spawn',
      '- id: workflow-ptc',
      "  name: '@deepseek-ai/dsh-workflow-ptc'",
      '',
    ].join('\n'))
    assert.equal(needsCompositionRepair(enabledOmitted), true)

    const enabledFalseDoubleQuoted = writeTempYml('wt-false.yml', [
      '- id: delegation',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: workflow-worker-thread',
      '      name: "@deepseek-ai/dsh-workflow-worker-thread"',
      '      disabled: false',
      '      config:',
      '        provider: spawn',
      '    - id: workflow-ptc',
      '      name: "@deepseek-ai/dsh-workflow-ptc"',
      '',
    ].join('\n'))
    assert.equal(needsCompositionRepair(enabledFalseDoubleQuoted), true)

    const brokenYaml = writeTempYml('broken.yml', '- id: bad\n\tname: tabs-not-allowed\n')
    assert.equal(needsCompositionRepair(brokenYaml), true)
  })
})

describe('installPreset', () => {
  let sandbox
  beforeEach(() => { sandbox = makeEnvSandbox() })
  afterEach(() => { sandbox.restore() })

  it('fresh install with force: false creates clean preset with zero deprecated keys and no backup', () => {
    const presetFile = join(userPresetRoot(), 'redteam', 'agent.cordis.yml')
    assert.equal(existsSync(presetFile), false)

    const logs = []
    const res = installPreset({ force: false, log: (m) => logs.push(m) })
    assert.equal(res.action, 'installed')
    assert.equal(res.backup, undefined)
    assert.equal(existsSync(presetFile), true)
    assert.equal(existsSync(join(res.dir, 'preset.yml')), true)
    assert.deepEqual(backupFilesIn(res.dir), [])

    const installedText = readFileSync(presetFile, 'utf8')
    assert.ok(!installedText.includes('{{REDTEAM_SKILLS_DIR}}'))
    assert.ok(!installedText.includes('toolFilter:'))
    const rows = readCompositionRows(installedText, res.dir)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.equal(findRowById(rows, 'tool-subagent').config.maxDepth, 1)
    assert.equal(Object.hasOwn(findRowById(rows, 'tool-subagent').config, 'toolFilter'), false)
    assert.equal(needsCompositionRepair(presetFile), false)
  })

  it('force: false repairs legacy toolFilter in-place, preserves user edits, creates no backup, and stabilizes', () => {
    const customYml = injectLegacyToolFilter(BUNDLED_YML)
      .replace('## 红线（复述给你的子智能体）', '## 红线（CUSTOM_USER_PERSONA_MARKER）')
      .replace('thresholdChars: 8192', 'thresholdChars: 16384')
    const { dir, presetFile } = seedUserPreset(customYml)

    const logs = []
    const res = installPreset({ force: false, log: (m) => logs.push(m) })
    assert.equal(res.action, 'repaired')
    assert.ok(res.repaired.split('+').includes('subagent-tool-filter'))
    assert.ok(logs.some((m) => m.includes('toolFilter')))
    assert.deepEqual(backupFilesIn(dir), [])

    const repairedText = readFileSync(presetFile, 'utf8')
    assert.ok(repairedText.includes('CUSTOM_USER_PERSONA_MARKER'))
    assert.ok(repairedText.includes('thresholdChars: 16384'))
    assert.ok(!repairedText.includes('toolFilter:'))

    const rows = readCompositionRows(repairedText, dir)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.equal(findRowById(rows, 'tool-subagent').config.maxDepth, 1)
    assert.equal(findRowById(rows, 'tool-result-pruner').config.thresholdChars, 16384)

    // Second run must not re-trigger subagent-tool-filter and should stay kept
    const res2 = installPreset({ force: false, log: () => {} })
    assert.equal(res2.action, 'kept')
    assert.ok(!res2.repaired)
    assert.deepEqual(backupFilesIn(dir), [])
  })

  it('force: false repairs CRLF user preset with legacy toolFilter in-place, preserves edits, creates no backup, and normalizes LF', () => {
    const customCrlf = injectLegacyToolFilter(BUNDLED_YML)
      .replace('## 红线（复述给你的子智能体）', '## 红线（CRLF_CUSTOM_MARKER）')
      .replace('thresholdChars: 8192', 'thresholdChars: 12288')
      .replace(/\r?\n/g, '\r\n')
    assert.ok(customCrlf.includes('\r\n'))
    const { dir, presetFile } = seedUserPreset(customCrlf)

    const res = installPreset({ force: false, log: () => {} })
    assert.equal(res.action, 'repaired')
    assert.ok(res.repaired.split('+').includes('subagent-tool-filter'))
    assert.deepEqual(backupFilesIn(dir), [])

    const repairedText = readFileSync(presetFile, 'utf8')
    assert.ok(!repairedText.includes('\r'), 'repaired preset should be normalized to LF')
    assert.ok(repairedText.includes('CRLF_CUSTOM_MARKER'))
    assert.ok(repairedText.includes('thresholdChars: 12288'))
    assert.ok(!repairedText.includes('toolFilter:'))

    const rows = readCompositionRows(repairedText, dir)
    assert.deepEqual(findDeprecatedCompositionKeys(rows), [])
    assert.equal(findRowById(rows, 'tool-subagent').config.maxDepth, 1)
    assert.equal(findRowById(rows, 'tool-result-pruner').config.thresholdChars, 12288)

    const res2 = installPreset({ force: false, log: () => {} })
    assert.equal(res2.action, 'kept')
    assert.deepEqual(backupFilesIn(dir), [])
  })

  it('force: true backs up customized preset with exact bytes, skips duplicate backup when identical, and handles same-ms collisions', () => {
    const customYml = injectLegacyToolFilter(BUNDLED_YML)
      .replace('thresholdChars: 8192', 'thresholdChars: 24576')
    const { dir, presetFile } = seedUserPreset(customYml)

    const logs = []
    const res1 = installPreset({ force: true, log: (m) => logs.push(m) })
    assert.equal(res1.action, 'installed')
    assert.ok(res1.backup && existsSync(res1.backup))
    assert.match(res1.backup, /agent\.cordis\.yml\.bak-\d+$/)
    assert.equal(readFileSync(res1.backup, 'utf8'), customYml)
    assert.ok(logs.some((m) => m.includes('覆盖前已备份原预设到') && m.includes(res1.backup)))

    const installedText = readFileSync(presetFile, 'utf8')
    assert.ok(!installedText.includes('thresholdChars: 24576'))
    assert.deepEqual(findDeprecatedCompositionKeys(readCompositionRows(installedText, dir)), [])

    // Re-running force: true when content is already identical must NOT spam backups
    const res2 = installPreset({ force: true, log: () => {} })
    assert.equal(res2.action, 'installed')
    assert.equal(res2.backup, undefined)
    assert.equal(backupFilesIn(dir).length, 1)

    // Same-millisecond collision handling (-1, -2)
    const origNow = Date.now
    const fixedTs = 1700000000123
    Date.now = () => fixedTs
    try {
      const editA = `${installedText}\n# edit-a\n`
      writeFileSync(presetFile, editA, 'utf8')
      const rA = installPreset({ force: true, log: () => {} })
      assert.equal(rA.backup, `${presetFile}.bak-${fixedTs}`)
      assert.equal(readFileSync(rA.backup, 'utf8'), editA)

      const editB = `${installedText}\n# edit-b\n`
      writeFileSync(presetFile, editB, 'utf8')
      const rB = installPreset({ force: true, log: () => {} })
      assert.equal(rB.backup, `${presetFile}.bak-${fixedTs}-1`)
      assert.equal(readFileSync(rB.backup, 'utf8'), editB)

      const editC = `${installedText}\n# edit-c\n`
      writeFileSync(presetFile, editC, 'utf8')
      const rC = installPreset({ force: true, log: () => {} })
      assert.equal(rC.backup, `${presetFile}.bak-${fixedTs}-2`)
      assert.equal(readFileSync(rC.backup, 'utf8'), editC)
    } finally {
      Date.now = origNow
    }
  })
})

describe('apply(ctx) end-to-end', () => {
  let sandbox
  beforeEach(() => { sandbox = makeEnvSandbox() })
  afterEach(() => { sandbox.restore() })

  it('fresh install installs clean preset with no backup and registers cleanly', async () => {
    const dir = join(userPresetRoot(), 'redteam')
    const presetFile = join(dir, 'agent.cordis.yml')
    assert.equal(existsSync(presetFile), false)

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await harness.waitForDeclareDone()

      assert.equal(harness.provided.redteamMode.preset.action, 'installed')
      assert.equal(harness.provided.redteamMode.preset.backup, undefined)
      assert.equal(existsSync(presetFile), true)
      assert.deepEqual(backupFilesIn(dir), [])

      assert.ok(registeredDef, 'preset definition should be registered')
      assert.deepEqual(findDeprecatedCompositionKeys(registeredDef.plugins), [])
      assert.equal(findRowById(registeredDef.plugins, 'tool-subagent').config.maxDepth, 1)
      assert.equal(harness.logs.warn.length, 0)

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('repairs legacy user preset in-place without backup, keeps custom edits, and registers cleanly', async () => {
    const customYml = injectLegacyToolFilter(BUNDLED_YML)
      .replace('## 红线（复述给你的子智能体）', '## 红线（APPLY_CUSTOM_EDIT）')
    const { dir, presetFile } = seedUserPreset(customYml)

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await harness.waitForDeclareDone()

      assert.ok(registeredDef, 'preset definition should be registered')
      assert.deepEqual(findDeprecatedCompositionKeys(registeredDef.plugins), [])
      assert.deepEqual(backupFilesIn(dir), [])
      assert.ok(readFileSync(presetFile, 'utf8').includes('APPLY_CUSTOM_EDIT'))
      assert.equal(harness.logs.warn.length, 0)

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('repairs user preset with inline flow toolFilter in-place without force overwrite or backup', async () => {
    const customYml = BUNDLED_YML
      .replace('        maxDepth: 1\n', '        maxDepth: 1\n        toolFilter: { deny: [workflow] }\n')
      .replace('## 红线（复述给你的子智能体）', '## 红线（FLOW_CUSTOM_EDIT）')
    const { dir, presetFile } = seedUserPreset(customYml)

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await harness.waitForDeclareDone()

      assert.ok(registeredDef, 'preset definition should be registered')
      assert.deepEqual(findDeprecatedCompositionKeys(registeredDef.plugins), [])
      assert.deepEqual(backupFilesIn(dir), [])
      assert.ok(readFileSync(presetFile, 'utf8').includes('FLOW_CUSTOM_EDIT'))
      assert.ok(!readFileSync(presetFile, 'utf8').includes('toolFilter:'))
      assert.equal(findRowById(registeredDef.plugins, 'tool-subagent').config.maxDepth, 1)
      assert.equal(Object.hasOwn(findRowById(registeredDef.plugins, 'tool-subagent').config, 'toolFilter'), false)
      assert.equal(harness.logs.warn.length, 0)

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('automatically backs up user preset with exact bytes and reinstalls clean template when needsCompositionRepair is true', async () => {
    const brokenUserYml = [
      '# CUSTOM_PRE_OVERWRITE_USER_COMMENT',
      '- id: delegation',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: workflow-worker-thread',
      "      name: '@deepseek-ai/dsh-workflow-worker-thread'",
      '      disabled: false',
      '      config:',
      '        provider: spawn',
      '    - id: tool-subagent',
      "      name: '@deepseek-ai/dsh-tool-subagent'",
      '      config:',
      '        maxDepth: 2',
      '',
    ].join('\n')
    const { dir, presetFile } = seedUserPreset(brokenUserYml)
    assert.equal(process.env.REDTEAM_PRESET_REFRESH, undefined)
    assert.equal(needsCompositionRepair(presetFile), true)

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await harness.waitForDeclareDone()

      const backups = backupFilesIn(dir)
      assert.equal(backups.length, 1)
      assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), brokenUserYml)
      assert.ok(harness.logs.info.some((args) => args.join(' ').includes('覆盖前已备份原预设到')))

      const installedText = readFileSync(presetFile, 'utf8')
      assert.ok(!installedText.includes('CUSTOM_PRE_OVERWRITE_USER_COMMENT'))
      assert.equal(needsCompositionRepair(presetFile), false)

      assert.ok(registeredDef, 'preset definition should be registered')
      assert.deepEqual(findDeprecatedCompositionKeys(registeredDef.plugins), [])
      assert.ok(findRowById(registeredDef.plugins, 'workflow-ptc'))
      assert.equal(findRowById(registeredDef.plugins, 'tool-subagent').config.maxDepth, 1)
      assert.equal(harness.logs.warn.length, 0)

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('backs up customized preset and registers clean template when REDTEAM_PRESET_REFRESH=1', async () => {
    const customYml = injectLegacyToolFilter(BUNDLED_YML)
      .replace('thresholdChars: 8192', 'thresholdChars: 32768')
    const { dir } = seedUserPreset(customYml)
    process.env.REDTEAM_PRESET_REFRESH = '1'

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await harness.waitForDeclareDone()

      const backups = backupFilesIn(dir)
      assert.equal(backups.length, 1)
      assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), customYml)

      assert.ok(registeredDef)
      assert.deepEqual(findDeprecatedCompositionKeys(registeredDef.plugins), [])
      assert.equal(findRowById(registeredDef.plugins, 'tool-result-pruner').config.thresholdChars, 8192)
      assert.equal(harness.logs.warn.length, 0)

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('warns about deprecated toolFilter before registry.register when preset on disk still contains it', async () => {
    const { presetFile } = seedUserPreset(BUNDLED_YML)
    const harness = createMockCtx(null)

    let registeredDef = null
    const registry = {
      async register(def) {
        registeredDef = def
        harness.events.push(['register', def.id])
        return async () => {}
      },
      async list() {
        return [{ id: 'redteam', broken: null }]
      },
    }

    try {
      // Initial apply runs installPreset, then waits for delayed agentPresets registry
      apply(harness.ctx)
      // Simulate user/external edit re-introducing toolFilter before delayed registry becomes available
      writeFileSync(presetFile, injectLegacyToolFilter(readFileSync(presetFile, 'utf8')), 'utf8')
      harness.ctx.agentPresets = registry

      await harness.waitForDeclareDone()
      assert.ok(registeredDef, 'preset definition should be registered')
      assert.ok(findDeprecatedCompositionKeys(registeredDef.plugins).length > 0)

      const warnIdx = harness.events.findIndex(
        ([kind, args]) => kind === 'warn' && args.join(' ').includes('toolFilter'),
      )
      const regIdx = harness.events.findIndex(([kind]) => kind === 'register')
      assert.ok(warnIdx >= 0, 'expected deprecation warning mentioning toolFilter')
      assert.ok(regIdx > warnIdx, 'expected deprecation warning before registry.register')

      const warnText = harness.events[warnIdx][1].join(' ')
      assert.ok(warnText.includes('tool-subagent.toolFilter'))
      assert.ok(warnText.includes('REDTEAM_PRESET_REFRESH=1'))

      const status = JSON.parse(readFileSync(join(redteamDataDir(), 'preset-declare.json'), 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('writeStatus writes to captured statusFile directory even if DSH_HOME changes during async registration', async () => {
    seedUserPreset(BUNDLED_YML)
    const capturedDataDir = redteamDataDir()
    const capturedStatusFile = join(capturedDataDir, 'preset-declare.json')
    const redirectedDshHome = join(sandbox.root, 'redirected-dsh')

    let releaseList
    const listStarted = new Promise((resolve) => { releaseList = resolve })
    let proceedList
    const listGate = new Promise((resolve) => { proceedList = resolve })

    const registry = {
      async register() {
        return async () => {}
      },
      async list() {
        releaseList()
        await listGate
        return [{ id: 'redteam', broken: null }]
      },
    }

    const harness = createMockCtx(registry)
    try {
      apply(harness.ctx)
      await listStarted

      // Redirect DSH_HOME and remove the captured directory while registry.list() is pending
      process.env.DSH_HOME = redirectedDshHome
      rmSync(capturedDataDir, { recursive: true, force: true })
      proceedList()

      await harness.waitForDeclareDone()
      assert.equal(existsSync(join(redirectedDshHome, 'redteam')), false)
      assert.equal(existsSync(capturedStatusFile), true)
      const status = JSON.parse(readFileSync(capturedStatusFile, 'utf8'))
      assert.equal(status.ok, true)
      assert.equal(status.phase, 'registered')
    } finally {
      harness.dispose()
    }
  })

  it('makeEnvSandbox isolates and restores Windows homedir env vars (USERPROFILE, HOMEDRIVE, HOMEPATH)', () => {
    const outer = {
      USERPROFILE: process.env.USERPROFILE,
      HOMEDRIVE: process.env.HOMEDRIVE,
      HOMEPATH: process.env.HOMEPATH,
    }
    process.env.USERPROFILE = 'C:\\Users\\real-host-user'
    process.env.HOMEDRIVE = 'C:'
    process.env.HOMEPATH = '\\Users\\real-host-user'
    try {
      const inner = makeEnvSandbox()
      try {
        assert.equal(process.env.HOME, inner.home)
        assert.equal(process.env.USERPROFILE, inner.home)
        assert.equal(process.env.HOMEDRIVE, undefined)
        assert.equal(process.env.HOMEPATH, undefined)
        assert.equal(process.env.DSH_HOME, inner.dshHome)
        assert.equal(process.env.REDTEAM_PRESET_REFRESH, undefined)
      } finally {
        inner.restore()
      }
      assert.equal(process.env.USERPROFILE, 'C:\\Users\\real-host-user')
      assert.equal(process.env.HOMEDRIVE, 'C:')
      assert.equal(process.env.HOMEPATH, '\\Users\\real-host-user')
    } finally {
      for (const [k, v] of Object.entries(outer)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
