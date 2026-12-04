import { statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { CodexHarnessStartError, inflateBundledBinary, inflateBundledCodeModeHost, resolveCodexAppServerPath } from '../src/harness.ts'

const platformName = 'codex-app-server-' + process.platform + '-' + process.arch
const hostPlatformName = 'codex-code-mode-host-' + process.platform + '-' + process.arch

describe('resolveCodexAppServerPath', () => {
  it('returns an explicit override verbatim', () => {
    expect(resolveCodexAppServerPath('/custom/codex-app-server', '/never/read', '/never/cache')).toBe('/custom/codex-app-server')
  })

  it('prefers the platform-qualified bundled binary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-resolve-'))
    try {
      await writeFile(join(dir, platformName), '')
      expect(resolveCodexAppServerPath(undefined, dir, join(dir, 'cache'))).toBe(join(dir, platformName))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prefers an already inflated cache copy over the plain name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-resolve-'))
    try {
      const cacheDir = join(dir, 'cache')
      await mkdir(cacheDir)
      await writeFile(join(cacheDir, platformName), '')
      await writeFile(join(dir, 'codex-app-server'), '')
      expect(resolveCodexAppServerPath('', dir, cacheDir)).toBe(join(cacheDir, platformName))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the plain bundled name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-resolve-'))
    try {
      await writeFile(join(dir, 'codex-app-server'), '')
      expect(resolveCodexAppServerPath('', dir, join(dir, 'cache'))).toBe(join(dir, 'codex-app-server'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the PATH command when nothing is bundled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-resolve-'))
    try {
      expect(resolveCodexAppServerPath(undefined, dir, join(dir, 'cache'))).toBe('codex-app-server')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('inflateBundledBinary', () => {
  it('inflates the packaged archive into an executable cache copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-inflate-'))
    try {
      const cacheDir = join(dir, 'cache')
      const payload = '#!/bin/sh\necho hi\n'
      await writeFile(join(dir, platformName + '.gz'), gzipSync(payload))
      const destination = inflateBundledBinary(dir, cacheDir)
      if (destination === undefined) throw new Error('expected the bundled binary to inflate')
      expect(destination).toBe(join(cacheDir, platformName))
      expect(await readFile(destination, 'utf8')).toBe(payload)
      expect(statSync(destination).mode & 0o777).toBe(0o755)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reuses an existing cache copy without re-inflating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-inflate-'))
    try {
      const cacheDir = join(dir, 'cache')
      await writeFile(join(dir, platformName + '.gz'), gzipSync('original'))
      const destination = inflateBundledBinary(dir, cacheDir)
      if (destination === undefined) throw new Error('expected the bundled binary to inflate')
      await writeFile(destination, 'replaced')
      expect(inflateBundledBinary(dir, cacheDir)).toBe(destination)
      expect(await readFile(destination, 'utf8')).toBe('replaced')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined when no archive is packaged for this platform', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-inflate-'))
    try {
      expect(inflateBundledBinary(dir, join(dir, 'cache'))).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails loudly on a corrupt archive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-inflate-'))
    try {
      await writeFile(join(dir, platformName + '.gz'), 'not gzip data')
      expect(() => inflateBundledBinary(dir, join(dir, 'cache'))).toThrow(CodexHarnessStartError)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('inflateBundledCodeModeHost', () => {
  it('inflates the host archive under its fixed sibling name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-host-inflate-'))
    try {
      const cacheDir = join(dir, 'cache')
      const payload = '#!/bin/sh\necho host\n'
      await writeFile(join(dir, hostPlatformName + '.gz'), gzipSync(payload))
      const destination = inflateBundledCodeModeHost(dir, cacheDir)
      if (destination === undefined) throw new Error('expected the bundled code-mode host to inflate')
      expect(destination).toBe(join(cacheDir, 'codex-code-mode-host'))
      expect(await readFile(destination, 'utf8')).toBe(payload)
      expect(statSync(destination).mode & 0o777).toBe(0o755)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reuses an existing host copy without re-inflating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-host-inflate-'))
    try {
      const cacheDir = join(dir, 'cache')
      await writeFile(join(dir, hostPlatformName + '.gz'), gzipSync('original'))
      const destination = inflateBundledCodeModeHost(dir, cacheDir)
      if (destination === undefined) throw new Error('expected the bundled code-mode host to inflate')
      await writeFile(destination, 'replaced')
      expect(inflateBundledCodeModeHost(dir, cacheDir)).toBe(destination)
      expect(await readFile(destination, 'utf8')).toBe('replaced')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined when no host archive is packaged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-host-inflate-'))
    try {
      expect(inflateBundledCodeModeHost(dir, join(dir, 'cache'))).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails loudly on a corrupt host archive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-host-inflate-'))
    try {
      await writeFile(join(dir, hostPlatformName + '.gz'), 'not gzip data')
      expect(() => inflateBundledCodeModeHost(dir, join(dir, 'cache'))).toThrow(CodexHarnessStartError)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
