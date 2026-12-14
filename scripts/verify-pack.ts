import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const repoRoot = resolve(import.meta.dirname, "..")
const tempDir = mkdtempSync(join(tmpdir(), "opencode-neuralwatt-pack-"))

try {
  const packOutput = execFileSync(
    "npm",
    ["pack", "--json", "--pack-destination", tempDir],
    { cwd: repoRoot, encoding: "utf8" },
  )

  const packMeta = JSON.parse(packOutput) as Array<{
    filename: string
    files: Array<{ path: string }>
  }>
  const first = packMeta[0]
  assert.ok(first?.filename, "npm pack did not return a tarball filename")

  const packedPaths = new Set(first.files.map((f) => f.path))
  const expectedFiles = [
    "package.json",
    "README.md",
    "src/index.ts",
    "src/config.ts",
    "src/types.ts",
    "src/mapper.ts",
    "src/auth.ts",
    "src/client.ts",
    "src/cache.ts",
    "src/sync.ts",
    "src/transform.ts",
  ]
  for (const file of expectedFiles) {
    assert.ok(packedPaths.has(file), `expected packed tarball to contain ${file}`)
  }

  for (const packed of packedPaths) {
    assert.equal(packed.startsWith("test/"), false, `tarball must not include ${packed}`)
    assert.equal(packed.startsWith("spec/"), false, `tarball must not include ${packed}`)
    assert.equal(packed.startsWith("scripts/"), false, `tarball must not include ${packed}`)
    assert.equal(packed.startsWith("node_modules/"), false, `tarball must not include ${packed}`)
    assert.notEqual(packed, "AGENTS.md", "tarball must not include AGENTS.md")
  }

  const tarballPath = join(tempDir, first.filename)
  execFileSync("tar", ["-xzf", tarballPath, "-C", tempDir])

  const unpackedRoot = join(tempDir, "package")
  const pkgJson = JSON.parse(readFileSync(join(unpackedRoot, "package.json"), "utf8")) as {
    exports?: Record<string, string>
  }
  const entryRel = pkgJson.exports?.["."]
  assert.equal(entryRel, "./src/index.ts", 'expected exports["."] to be "./src/index.ts"')

  // Simulate OpenCode 2 host runtime providing @opencode/plugin
  symlinkSync(join(repoRoot, "node_modules"), join(unpackedRoot, "node_modules"), "dir")

  const entryUrl = pathToFileURL(join(unpackedRoot, entryRel)).href
  const mod = (await import(entryUrl)) as {
    default?: { id?: unknown; setup?: unknown }
  }

  assert.equal(mod.default?.id, "neuralwatt.models", 'expected default.id === "neuralwatt.models"')
  assert.equal(typeof mod.default?.setup, "function", "expected default.setup to be a function")

  const srcFiles = readdirSync(join(unpackedRoot, "src"))
  console.log(
    `verify:pack OK — ${first.filename} (${packedPaths.size} files, ${srcFiles.length} src modules, plugin id="${mod.default.id}")`,
  )
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
