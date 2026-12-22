# CI-PARSE5 · Restore the dependency audit

## Done

On `3fc8b4e4`, the existing CI command reported 16 high findings across two dependency chains.

- Jest Expo's `jsdom@26.1.0` and `@types/jsdom@21.1.7` requested `parse5@7`. Override that major to [8.1.1](https://github.com/advisories/GHSA-wp8c-jm64-5g84). Share the existing web parser and `entities@9.0.0` with those consumers.
- Expo's Xcode toolchain pulled in `plist@3.1.1`. Override vulnerable versions under `simple-plist` to [5.0.1](https://github.com/advisories/GHSA-rwwr-mcmf-whxp). Xcode reads `.xccurrentversion` with `simple-plist.readFileSync`. That library uses `plist` for XML and its own `bplist-parser` for binary data.

A first `npm install --package-lock-only` left both old versions and removed three unrelated entries. Discarded that output. Reused the exact web parser records, removed their duplicate nested copies and took only the new `plist` record from an isolated npm install of `simple-plist@1.3.1` with this override. The lock changes cover those three package names only. No direct dependencies, tests or CI settings changed.

## Tests run (commands and results)

Windows, Node 24.24.0, npm 11.21.3.

| Command | Result |
| --- | --- |
| `npm audit --audit-level=moderate` on base | Exit 1, 16 high severity vulnerabilities |
| `npm ci` | Added 1217 packages, audited 1224, exit 0 |
| `npm audit --audit-level=moderate` after install | Found 0 vulnerabilities |
| `npm ls parse5 plist entities` | Only 8.1.1, 5.0.1 and 9.0.0 respectively, exit 0 |
| `npm run typecheck` | All workspaces, exit 0 |
| `npm test -w @sah/mobile` | 26 suites, 331 tests passed |
| `npm test -w @sah/web -- --maxWorkers=2` | 24 files, 403 tests passed |

Ran the following with `node` on standard input. Both jsdom versions passed location, fragment and serialization checks. The Xcode dependency read the expected model name from XML and binary files.

```js
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const from = (name, req = require) => createRequire(req.resolve(name))
const jestEnv = from('jest-environment-jsdom')
for (const req of [jestEnv, require]) {
  const { JSDOM } = req('jsdom')
  const jsdom = from('jsdom', req)
  assert.equal(jsdom.resolve('parse5'), require.resolve('parse5'))
  const dom = new JSDOM('<p>A &amp; B</p>', { includeNodeLocations: true })
  const p = dom.window.document.querySelector('p')
  assert.equal(dom.nodeLocation(p).startOffset, 0)
  p.innerHTML += '<b>2</b>'
  assert.equal(p.textContent, 'A & B2')
  assert.match(dom.serialize(), /<p>A &amp; B<b>2<\/b><\/p>/)
  console.log('jsdom', req('jsdom/package.json').version, 'OK')
  dom.window.close()
}
const config = from('@expo/config-plugins')
const xcode = from('xcode', config)
assert.equal(typeof config('xcode').project, 'function')
const plist = xcode('simple-plist')
assert.equal(from('simple-plist', xcode).resolve('plist'), require.resolve('plist'))
const dir = mkdtempSync(join(tmpdir(), 'ci-parse5-'))
try {
  const file = join(dir, '.xccurrentversion')
  const v = { _XCCurrentVersionName: 'Foo & Bar.xcdatamodel' }
  for (const write of [plist.writeFileSync, plist.writeBinaryFileSync]) {
    write(file, v)
    assert.deepEqual(plist.readFileSync(file), v)
  }
  console.log('xcode XML and binary OK')
} finally {
  rmSync(dir, { recursive: true })
}
```

## Contract

None.

## Requests to other lanes

Atlas to obtain independent review and the full hosted workflow, then refresh dependent PRs. CX-1 can remove each override when upstream consumers request patched releases.

## Known gaps

Both overrides cross major versions. These CommonJS callers load ES modules on the repository's Node 24 runtime. No native iOS build or physical device run. Full Linux and PostgreSQL validation remains with CI.

## Next ticket can start

Yes. Work blocked by the audit can rerun CI against the updated base once this change lands.
