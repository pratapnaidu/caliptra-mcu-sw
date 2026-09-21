# Debugging the MCU emulator runtime in VS Code (Windows + WSL2)

This sets up source-level GDB debugging of the emulated RISC-V MCU firmware
(`platforms/emulator/runtime`) from VS Code running on Windows, executing the
build/emulator/GDB toolchain inside WSL2. Every step below is generic — it
does not depend on a specific username, distro name, or clone path.

## 1. Prerequisites

### Windows side
- Windows 10/11 with **WSL2** enabled and at least one Linux distribution
  installed (these instructions assume Ubuntu; any distro works).
- **VS Code** installed on Windows.
- VS Code extensions:
  - `ms-vscode-remote.remote-wsl` (WSL)
  - `rust-lang.rust-analyzer`
  - `ms-vscode.cpptools` (C/C++, provides the `cppdbg`/MIEngine debug adapter
    used to talk to GDB)
  - `vadimcn.vscode-lldb` (used by the optional "debug the host launcher"
    profile)

### Inside WSL (run once per machine)
```bash
sudo apt-get update
sudo apt-get install -y build-essential curl git perl pkg-config libssl-dev

# Rust toolchain (rustup); the pinned version/components/targets are read
# automatically from rust-toolchain.toml the first time you run cargo in
# the repo, but you can install rustup itself first:
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```
`perl` is required by `openssl-sys`'s vendored OpenSSL build — without it,
the first build fails with `Command 'perl' not found`.

### RISC-V-capable GDB (no admin/sudo rights required)
The debug extension looks for `gdb-multiarch` at
`~/.local/opt/gdb-multiarch/usr/bin/gdb-multiarch` by default (configurable
via the `caliptraDebug.gdbPath` setting). Plain Ubuntu `gdb` does **not**
include RISC-V support. Install a local copy without root:

```bash
mkdir -p ~/.local/opt/gdb-multiarch ~/.cache/gdb-multiarch
cd ~/.cache/gdb-multiarch
apt-get download gdb-multiarch
dpkg-deb -x "$(ls -t gdb-multiarch_*.deb | head -1)" ~/.local/opt/gdb-multiarch
```
(If you have `sudo`, `sudo apt-get install -y gdb-multiarch` also works and
you can then set `caliptraDebug.gdbPath` to `/usr/bin/gdb-multiarch`.)

### The Caliptra MCU Debug VS Code extension
This repo ships the extension's source under `tools/caliptra-mcu-debug/` —
it drives the whole build → launch emulator → attach GDB → map breakpoints
flow with one command, so you don't need to hand-write a `launch.json`.
Build and install it once per machine:

```bash
cd tools/caliptra-mcu-debug
npm install
npm run package        # produces caliptra-mcu-debug-<version>.vsix
code --install-extension caliptra-mcu-debug-*.vsix
```
(Run this either from a WSL shell with `code` on PATH, or from Windows
PowerShell against the same path via `\\wsl$\<Distro>\...`.)

## 2. Open the repository

Open the folder through the **WSL extension** so the editor and all tasks
run natively inside Linux (pick whichever you already have set up):

```powershell
# From Windows PowerShell
code --new-window "\\wsl$\<YourDistro>\home\<you>\path\to\caliptra-mcu-sw-logtest"
```
or, from inside the WSL shell where you cloned the repo:
```bash
cd /path/to/caliptra-mcu-sw-logtest
code .
```
Accept the prompt to install the workspace-recommended extensions if asked.

> The committed `.vscode/settings.json` intentionally does **not** hardcode
> a distro name or an absolute path: it invokes `wsl.exe -- bash -lc ...`
> with no `-d <distro>` and no `cd`. VS Code launches that process with its
> working directory already set to this workspace folder (as a
> `\\wsl$\<distro>\...` path), and `wsl.exe` automatically resolves both the
> right distro and directory from that — so it works unmodified for any
> user/distro/clone location.

## 3. Debug the emulated MCU firmware

1. Set a breakpoint, e.g. in
   `platforms/emulator/runtime/src/tests/circular_log_test.rs`.
2. Open the Command Palette (`Ctrl+Shift+P`) and run
   **Caliptra: Debug MCU Runtime Feature** (or use the **Caliptra** icon in
   the Activity Bar → **MCU Debug** view).
3. Pick a runtime test feature when prompted (defaults to
   `test-log-flash-circular`).
4. Wait for the build + emulator boot. The first build can take a few
   minutes; watch the **Caliptra MCU** output channel for progress. Once
   attached, execution stops at your breakpoint.

Run **Caliptra: Check Debug Environment** first if anything looks wrong — it
validates cargo/rustc/GDB/RISC-V support and reports the exact problem.

## 4. Debug the host launcher (optional)

Use **Caliptra xtask: debug host launcher** (CodeLLDB) to step through Rust
code in `xtask` itself. This does not follow execution into the emulated
RISC-V firmware — use the flow in section 3 for that.

## 5. Run without a debugger

Command Palette → **Caliptra: Run MCU Runtime Feature**, or via terminal:
```bash
cargo xtask runtime --features test-log-flash-circular
```

## Root cause note (for maintainers)

Early attempts at GDB-attached debugging hung forever right after boot with
zero CPU usage. This was a protocol bug in
`emulator/app/src/gdb/gdb_state.rs`: `run_responsive()` returns a synthetic
`Signal::SIGALRM` "stop" every 1000 instructions purely so the event loop
can poll for incoming client bytes (e.g. Ctrl-C), but `wait_for_stop_reason`
was reporting that synthetic stop to GDB as a genuine target stop — and
`peek()` was a stub that always returned `Ok(None)`, so nothing ever told
GDB to resume. The fix implements a real `peek()` via `TcpStream::peek()`
and treats the synthetic `SIGALRM` purely as an internal checkpoint,
resuming automatically unless the client actually sent data.
