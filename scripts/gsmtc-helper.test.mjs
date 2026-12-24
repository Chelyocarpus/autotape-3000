import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHelper, helperState, helperWarning } from './gsmtc-helper.mjs'

describe('is the player helper current', () => {
  let root
  const source = (name, text) => writeFileSync(join(root, 'native', 'gsmtc-helper', name), text)
  const exe = () => join(root, 'resources', 'gsmtc-helper', 'GsmtcHelper.exe')
  /** Stands in for dotnet: writes an exe. */
  const compile = (text = 'exe 1') => () => {
    mkdirSync(join(root, 'resources', 'gsmtc-helper'), { recursive: true })
    writeFileSync(exe(), text)
    return { status: 0 }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autotape-helper-test-'))
    mkdirSync(join(root, 'native', 'gsmtc-helper', 'obj'), { recursive: true })
    source('Program.cs', 'one\ntwo\n')
    source('GsmtcHelper.csproj', '<Project />\n')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('says so when it was never built, and how to build it', () => {
    expect(helperState(root)).toBe('missing')
    expect(helperWarning(root)).toContain('pnpm build:gsmtc-helper')
  })

  it('is quiet right after a build', () => {
    expect(buildHelper(root, compile())).toBeNull()
    expect(helperState(root)).toBe('current')
    expect(helperWarning(root)).toBeNull()
  })

  it('warns when a source file was changed, added or removed since', () => {
    buildHelper(root, compile())
    source('Program.cs', 'one\nthree\n')
    expect(helperState(root)).toBe('outdated')
    source('Program.cs', 'one\ntwo\n')
    expect(helperState(root)).toBe('current')
    source('CoverArt.cs', 'new\n')
    expect(helperState(root)).toBe('outdated')
    expect(helperWarning(root)).toContain('older than its source code')
  })

  it('sees everything the build can read: subfolders, build settings, resources', () => {
    buildHelper(root, compile())
    mkdirSync(join(root, 'native', 'gsmtc-helper', 'Players'))
    for (const name of [join('Players', 'Firefox.cs'), 'Directory.Build.props', 'app.manifest']) {
      source(name, 'new')
      expect(helperState(root), name).toBe('outdated')
      rmSync(join(root, 'native', 'gsmtc-helper', name))
      expect(helperState(root), name).toBe('current')
    }
  })

  it('is not misled by file dates, line endings or build leftovers', () => {
    buildHelper(root, compile())
    source('Program.cs', 'one\r\ntwo\r\n')
    source(join('obj', 'Generated.cs'), 'made by dotnet')
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(root, 'native', 'gsmtc-helper', 'Program.cs'), later, later)
    expect(helperState(root)).toBe('current')
  })

  it('does not vouch for a helper it did not build', () => {
    compile()()
    expect(helperState(root)).toBe('unknown')
    buildHelper(root, compile())
    writeFileSync(exe(), 'another exe')
    expect(helperState(root)).toBe('unknown')
  })

  it('does not call the helper current after a failed build', () => {
    buildHelper(root, compile())
    expect(buildHelper(root, () => ({ status: 1 }))).toContain('exit code 1')
    expect(helperState(root)).toBe('unknown')
    expect(buildHelper(root, () => ({ status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }))).toContain('.NET SDK')
  })

  it('reports a build that says it worked but made no helper', () => {
    expect(buildHelper(root, () => ({ status: 0 }))).toContain('made no')
    expect(helperState(root)).toBe('missing')
  })

  it('counts a source file edited during the build as newer than the helper', () => {
    buildHelper(root, () => {
      source('Program.cs', 'edited meanwhile\n')
      return compile()()
    })
    expect(helperState(root)).toBe('outdated')
  })

  it('never throws, so it cannot stop the app from starting', () => {
    buildHelper(root, compile())
    rmSync(join(root, 'native'), { recursive: true })
    expect(helperWarning(root)).toContain('Could not check')
    expect(existsSync(exe())).toBe(true)
  })
})
