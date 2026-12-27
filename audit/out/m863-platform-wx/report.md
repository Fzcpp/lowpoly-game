# M863: Platform wx follow-ups wave21 (post-M832/M803)

Branch `feat/platform-wx-follow-ups-wave21` (worktree `wt-863`). Scope
touched (only): `audit/src/platform/wx/wx-env.mjs`,
`audit/test/platform-wx/wx-env-m863-followups.test.mjs` (new),
`audit/test/platform-wx/wx-env-m832-round3.test.mjs` (one readdir pin,
see G1), and this report. Evidence is pure Node (no Chrome, no cargo,
no npm install) from the worktree `audit/` dir. Nothing here is a
browser, wx L3/L4 or milestone claim; the shim's header keeps the
`L1-static-host-shim` evidence layer.

M832 (wave20, three review rounds) closed the FS write-side family,
`statSync` shape parity and `Image.decode`; M803 (wave19) closed
spacing metrics, storage `currentSize` and `createPattern(null)`.
Re-deriving remaining concrete in-scope gaps by probe after M832
(all 【代码实证】) gives the set below. Every row was probed red
against the pre-fix `wx-env.mjs` first, then pinned green.

| # | Gap (probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|----------------------------|---------------------------|
| G1 | packageOnly tree (packageFiles declared, no seeded bytes) had NO directory topology: `statSync`/`accessSync` denied the package file's own parents and `readdirSync` denied its directory, while the file itself was reachable. | Constructor seeds parent dirs for every declared package file (`_addParentDirs`), so traversal, stat and readdir agree with file reachability. The M832-r3 round3 readdir pin was updated to the new topology (`['audit-smoke', 'manual']`). |
| G2 | M832-r2/r3 guarded package files and copy/rename destinations, but plain `writeFile`/`appendFile` of a NEW path inside the package directory succeeded and stayed readable/writable in the read-only namespace. | `isPackageSubtree(p)` refusal (`WX_SHIM_PACKAGE_READONLY`) on `writeFile`/`writeFileSync` (new) and `appendBytesCore` (covers `appendFile`/`appendFileSync`), mirroring the copy/rename destination guards. Refused files never land. |
| G3 | `writeFile`/`appendFile`/`truncate` on an existing DIRECTORY silently turned it into a file (append kept it readable as text). | `WX_SHIM_IS_DIRECTORY` refusal on write/append/truncate when the target is an existing directory (all faces); directory left intact. |
| G4 | Non-recursive `mkdir` auto-created every missing parent (Node-style recursive default); real wx fails when the parent does not exist. | Non-recursive `mkdir`/`mkdirSync` require an existing parent (`WX_SHIM_DIR_NOT_FOUND`), creating nothing on failure; `recursive:true` (boolean `{recursive:true}` on sync faces, per M832-r1) still synthesizes the chain. |
| G5 | `Image.decode()` after a settled FAILURE hung forever: it only waited for a future `onload`/`onerror` that would never fire again. | `ShimImage` tracks the settled load outcome (`_loadState`/`_loadError`, token-superseded loads dropped); post-failure `decode()` rejects immediately with the load error. In-flight `decode()` chaining (M832) unchanged. |
| G6 | `createImageData(ImageData)` accepted any `Uint8ClampedArray` with positive integer dims even when `data.length !== width*height*4`, while `putImageData` (M777 G2) rejects the same shape. | Copy form rejects mismatched lengths with `WX_SHIM_INVALID_IMAGE_DATA`, same code as `putImageData`. |
| G7 | `setLineDash` accepted negative segments; Chrome treats a negative segment as a whole-call no-op, so `getLineDash()` readback returned a shape no browser produces. | Whole call ignored when any segment is negative (previous dash kept). |
| G8 (fix-pass) | `mkdir`/`mkdirSync` created directories inside the package subtree on both faces, materializing writable topology in the read-only namespace. | `isPackageSubtree(p)` refusal (`WX_SHIM_PACKAGE_READONLY`) pre-mutation on both `mkdir` faces, recursive form included. Sibling dirs under a package ancestor stay creatable. |
| G9 (fix-pass) | `normalizePath` kept `a//b`, `a/./b`, `a/../a/b` and trailing-slash spellings as distinct keys, so every package guard (exact membership + subtree prefix) was bypassable by respelling: `writeFileSync('games//audit-smoke/game.js')` overwrote the package slot under a second key, `appendFileSync('games/./...')` appended to dual-seeded bytes, `unlinkSync('games//...')` deleted the seeded entry. | Lexical collapse in `normalizePath` (redundant separators, `.` segments, `..` resolved and clamped at the root; leading `/` and `scheme://` pins preserved; empty input still `''` so `WX_SHIM_INVALID_PATH` behavior is unchanged). All spellings now hit the same slot and the same guard. |
| G10 (fix-pass) | Cross-kind confusion on remaining faces: `unlink`/`readFile`/`getFileInfo` on an existing DIRECTORY reported `WX_SHIM_FILE_NOT_FOUND` (as if missing) on both faces; `truncate`/`saveFile` of a brand-new path inside the package subtree reported `FILE_NOT_FOUND` instead of the package refusal the write/append faces give. | Directory targets refuse `WX_SHIM_IS_DIRECTORY` (unlink/readFile/getFileInfo/saveFile, both faces); new package-subtree targets refuse `WX_SHIM_PACKAGE_READONLY` (truncate core, save core). Missing-path behavior unchanged. |

Explicitly not done, with reasons (carried from M803 F1-F7 / M832):

- `fontVariantNumeric` metrics, spec-default context attributes, blank
  `getImageData`, `getFileInfo.digest === ''`: unchanged for the M832
  reasons (no fabrication in a static shim; no in-repo consumer reads
  fabricated values).
- wx-level API counts unchanged (44 implemented / 76 unsupported): the
  new/changed surface is on the FS manager / Image / 2d-context objects,
  not new `wx.*` APIs (pinned by the existing contract test, green).

## Verification (real exit codes from worktree `audit/`)

- Fix-pass delta: `node --test test/platform-wx/wx-env-m863-followups.test.mjs`
  -> 10 pass / 0 fail, exit 0 (7 wave21 tests + 3 fix-pass tests).
- Directed module suite (the tower instruction's
  `test/platform/*.test.mjs` does not exist at this tip — same finding
  as rev-m832-r1; the module suite is `test/platform-wx/` plus the
  adjacent `test/air-platform/` wasm-loader suite):
  `node --test test/platform-wx/*.test.mjs test/air-platform/*.test.mjs`
  -> 420 pass / 0 fail, exit 0 (417 at the pre-fix-pass tip + 3 new).
- Full `npm test` not run (directed module evidence only, L1-static;
  same bound as M832/M803).
