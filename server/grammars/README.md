# Grammars kept here

Go to definition (`server/symbols.ts`) parses code with tree-sitter grammars compiled to WebAssembly. Most come with
the `@vscode/tree-sitter-wasm` package. A grammar it doesn't have is kept here as a file: its npm package also builds
native code when installed (`node-gyp-build`, and a native `tree-sitter` peer dependency), and only its `.wasm`
is needed.

| File | From | License |
| --- | --- | --- |
| `tree-sitter-haskell.wasm` | npm `tree-sitter-haskell@0.23.1` (github.com/tree-sitter/tree-sitter-haskell), the `.wasm` in its package; tarball integrity `sha512-qG4CYhejveu9DLMLEGBz/n9/TTeGSFLC6wniwOgG6m8/v7Dng8qR0ob0EVG7+XH+9WiOxohpGA23EhceWuxY4w==`, file sha256 `37a6b07b1a838d02ffb4f4c2a06863637a8efe48432d60a275f50f1d08f1092c` | MIT, `LICENSE-tree-sitter-haskell` |

To update one: `npm pack tree-sitter-haskell@<version>` (downloads the package without installing it), check the
tarball against `npm view tree-sitter-haskell@<version> dist.integrity`, copy the `.wasm` and its license here, update
this table, and run `npm test` (`test/symbols.test.ts` parses Haskell). The runtime in `@vscode/tree-sitter-wasm`
loads grammars of ABI 13 to 15.
