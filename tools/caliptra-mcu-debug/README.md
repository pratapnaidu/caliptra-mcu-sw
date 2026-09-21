# Caliptra MCU Debug

Internal VS Code extension for building, running, and debugging Caliptra MCU emulator
runtime features.

## Commands

- **Caliptra: Check Debug Environment**
- **Caliptra: Run MCU Runtime Feature**
- **Caliptra: Debug MCU Runtime Feature**

The extension also adds a **Caliptra** activity-bar icon, a **Caliptra MCU** status-bar
button, and an activation notification when a Caliptra MCU repository is opened.

The extension discovers `test-*` features from
`platforms/emulator/runtime/Cargo.toml`, starts `cargo xtask runtime`, allocates a GDB
port, waits for the emulator GDB server, and attaches VS Code to the generated RISC-V ELF.

## Usage

1. Open the repository as a normal Windows folder in VS Code.
2. Select the Caliptra icon in the Activity Bar.
3. Run **Check environment** once.
4. Run **Debug runtime feature** and select a `test-*` feature.

Do not use VS Code Remote WSL or the removed fixed-port `.vscode/launch.json`
profile. The extension starts the emulator in WSL and configures `cppdbg`
automatically.

## Requirements

- Open the repository in either a normal Windows VS Code window or a Linux/WSL window.
- On Windows, the extension invokes the configured WSL distribution automatically and
  connects the Windows C++ debugger through `pipeTransport`.
- The checkout must support `cargo xtask runtime --gdb-port`.
- Install a RISC-V-capable GDB. The default path is:

  ```text
  ~/.local/opt/gdb-multiarch/usr/bin/gdb-multiarch
  ```

- Install the recommended Rust Analyzer and C/C++ debugger extensions.

## Build and package

```bash
npm install
npm test
npm run package
```

Install the generated package:

```bash
code --install-extension caliptra-mcu-debug-0.1.6.vsix --force
```

## Current artifact policy

The extension uses the ELF produced by the current workspace:

```text
target/riscv32imc-unknown-none-elf/devel/mcu-runtime-emulator
```

This avoids loading symbols from firmware built from a different commit. A future artifact
mode can consume a signed manifest containing the source commit, feature, profile, firmware
images, ELF, and SHA-256 hashes.
