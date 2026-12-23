# libwasm

Core WebAssembly backend library for the [Drift](https://github.com/driftlang) toolchain, written in Drift.

## Overview

`libwasm` provides the low-level binary emission, symbol management, and module linking pipeline used by `driftc` and [`wasm-cli`](https://github.com):

- **Byte & Section Emission (`emit/`):** Deterministic LEB128 encoding, bytecode stream builder, and Wasm section framing.
- **Module Builder (`builder/`):** Type signatures, function bodies, linear memory / `.rodata` data segments, and import/export tables.
- **Symbol Renamer (`symbols/`):** Deterministic module symbol mangling, export filtering, and name-section rewriting.
- **Linker (`link/`):** Multi-module section merging and function/type/global/memory index remapping.

It uses its own IR, similar to WAT but more linear and readable.

 Built alongside Drift's multi-file module system as the first step in bootstrapping the backend.
