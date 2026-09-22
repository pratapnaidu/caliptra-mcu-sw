# Debugging the MCU emulator runtime in VS Code (Windows + WSL2)

This sets up source-level GDB debugging of the emulated RISC-V MCU firmware
(`platforms/emulator/runtime`) from VS Code running on Windows, executing the
build/emulator/GDB toolchain inside WSL2. Every step below is generic — it
does not depend on a specific username, distro name, or clone path.

## Introduction

There is **no QEMU or other third-party emulator** here. `caliptra-mcu-emulator`
(`emulator/app`) is a purpose-built Rust simulator for Caliptra's exact MCU:
a RISC-V RV32IMC core plus the peripheral models (UART/console, flash,
I3C/MCTP, etc.) this firmware actually talks to. It embeds the [`gdbstub`]
crate so a real GDB client can attach over TCP and drive it exactly like a
piece of physical hardware sitting behind a JTAG probe.

[`gdbstub`]: https://docs.rs/gdbstub/

Two separate binaries are involved, built for two different targets, and
it's easy to confuse them:

| Binary | Target | Role |
| --- | --- | --- |
| `target/riscv32imc-unknown-none-elf/devel/mcu-runtime-emulator` | RISC-V (guest) | The actual Caliptra MCU firmware/tests. Never executed by the host CPU — only used by GDB to resolve `file:line` ↔ address for breakpoints/stepping. |
| `target/debug/emulator` (host `caliptra-mcu-emulator` crate) | x86_64 (host) | The simulator itself: fetches/decodes/executes the guest RISC-V instructions in software and exposes the GDB remote-serial port. |

### Architecture

```mermaid
flowchart LR
    subgraph Windows["Windows"]
        VSC["VS Code (Windows-side window)\nopened via \\\\wsl$\\<distro>\\...\ncaliptra-mcu-debug extension"]
        CPP["cpptools / MIEngine\n(cppdbg debug adapter)"]
        VSC -->|"vscode.debug.startDebugging()"| CPP
    end

    subgraph WSL["WSL2 (Linux)"]
        XTASK["cargo xtask runtime\n--gdb-port <N>"]
        EMU["caliptra-mcu-emulator (host, x86_64)\nRISC-V core + peripherals + gdbstub"]
        FW["mcu-runtime-emulator (guest, riscv32imc)\nCaliptra MCU firmware / test"]
        GDB["gdb-multiarch\n(pipeTransport target)"]
    end

    CPP -->|"pipeTransport: wsl.exe -- gdb-multiarch"| GDB
    GDB <-->|"GDB remote serial protocol\n(TCP, localhost:<gdb-port>)"| EMU
    XTASK -->|"builds & launches"| EMU
    EMU -->|"loads & executes"| FW
    FW -->|"console prints"| OUT["stdout ➜ 'Caliptra MCU' Output Channel"]
```

### Sequence: what happens when you click "Debug MCU Runtime Feature"

```mermaid
sequenceDiagram
    participant You
    participant Ext as caliptra-mcu-debug extension
    participant Xtask as cargo xtask runtime
    participant Emu as caliptra-mcu-emulator (host)
    participant GDB as gdb-multiarch
    participant CppTools as cpptools / MIEngine

    You->>Ext: Command Palette ▸ Debug MCU Runtime Feature
    Ext->>Ext: preflight() checks cargo/rustc/GDB/riscv target
    Ext->>Xtask: cargo xtask runtime --features <f> --gdb-port <N>
    Xtask->>Xtask: build guest firmware (riscv32imc) + host emulator (x86_64)
    Xtask->>Emu: launch, listening on 127.0.0.1:<N>
    Ext-->>You: "Caliptra MCU" output channel streams build + boot logs
    Ext->>CppTools: vscode.debug.startDebugging(cppdbg config,\n  pipeTransport -> wsl.exe gdb-multiarch,\n  miDebuggerServerAddress = 127.0.0.1:<N>)
    CppTools->>GDB: launch via pipeTransport, load symbols from mcu-runtime-emulator ELF
    GDB->>Emu: connect to GDB remote-serial port, set breakpoints, continue
    loop every ~1000 simulated instructions
        Emu->>Emu: run_responsive() batch (checks for Ctrl-C internally)
    end
    Emu-->>GDB: real stop (breakpoint hit / exit)
    GDB-->>CppTools: stop reason
    CppTools-->>You: breakpoint hit, variables/stack/registers shown
```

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

## How we got here: the debugging journey

Getting to a working "set a breakpoint, press go, hit it" experience took
several rounds of diagnosis. This section is a record for future maintainers
of what broke, how we found it, and the exact workarounds used — most of
which are now baked into the extension/config above, so you shouldn't need
to repeat them, but they explain *why* things are set up the way they are.

### 1. The debug adapter config itself (cppdbg / pipeTransport / MIEngine)

The first hurdle was simply getting cpptools to launch GDB *inside WSL* from
a Windows-side VS Code window at all. `cppdbg` supports this via
`pipeTransport`, which wraps every MI command sent to GDB in a pipe process
(here, `wsl.exe -- gdb-multiarch ...`). Getting this right required:
- Setting `pipeTransport.pipeCwd` correctly — cpptools validates this path
  *locally* (on Windows) even though the debugger itself runs remotely, so
  it must be a real Windows-visible path, not a WSL-only one.
- Pointing `miDebuggerPath`/`debuggerPath` at the resolved `gdb-multiarch`
  binary rather than plain `gdb` (see next point).
- Wiring `miDebuggerServerAddress` to `127.0.0.1:<gdb-port>` so GDB attaches
  to the emulator's remote-serial port instead of spawning its own inferior.

This is all implemented in `tools/caliptra-mcu-debug/src/extension.ts`
(`buildDebugConfiguration`), so it's generated fresh for you on every run —
you should never need to hand-edit a `launch.json` for this flow.

### 2. Finding a RISC-V-capable GDB without admin rights

Plain Ubuntu `gdb` (as installed via `apt`) has **no RISC-V support** —
`set architecture riscv:rv32` fails. The fix (`gdb-multiarch`) normally
needs `sudo apt-get install gdb-multiarch`, but on a locked-down/managed
machine `sudo` may simply hang (`sudo: timed out`, no interactive TTY for a
password prompt). Workaround: download the `.deb` and extract it into the
user's own home directory without root:

```bash
mkdir -p ~/.local/opt/gdb-multiarch ~/.cache/gdb-multiarch
cd ~/.cache/gdb-multiarch
apt-get download gdb-multiarch
dpkg-deb -x "$(ls -t gdb-multiarch_*.deb | head -1)" ~/.local/opt/gdb-multiarch
```
This is exactly what's baked into `caliptraDebug.gdbPath`'s default in
section 1 above.

### 3. Build prerequisites that aren't obvious from a clean WSL install

The first `cargo build`/`cargo xtask runtime` on a fresh WSL distro failed
with:
```
Error configuring OpenSSL build:
    Command 'perl' not found. Is perl installed?
```
`openssl-sys` vendors and builds OpenSSL from source when no system OpenSSL
is found, and its `Configure` script is Perl. A stock minimal Ubuntu install
doesn't ship a full `perl`. Fix: `sudo apt-get install -y perl` (now listed
under Prerequisites above, along with `build-essential`, `pkg-config`, and
`libssl-dev` so this doesn't resurface for the next person).

### 4. "Pause" doing nothing / stepping errors

Clicking **Pause** in the VS Code debug toolbar against a `pipeTransport`
MI target is a known limitation of cpptools/MIEngine — for some MI target
setups it does not reliably deliver the interrupt, and subsequent commands
can return an internal MIEngine error such as:
```
Unable to step next. Operation failed with error code 0x80004004.
```
This is a cpptools/MIEngine-side issue, not something under our control from
the emulator or extension. Workaround: don't rely on **Pause** — set
breakpoints up front and use **Continue**/**Step**; only pause by hitting a
breakpoint.

### 5. The real bug: a permanent hang on first continue

Even after all of the above, the very first `continue` would hang forever:
the emulator process sat at **0% CPU** for 4+ minutes with no progress,
right after printing `[mcu-rom] Device lifecycle: ...` during boot. This
was reproduced (and root-caused) with raw `gdb-multiarch` directly against
the emulator, bypassing VS Code entirely, to rule out cpptools as the cause.

**Root cause** — in `emulator/app/src/gdb/gdb_state.rs`:

- `GdbTarget::run_responsive()` (in `gdb_target.rs`) executes the guest CPU
  in batches of ~1000 instructions, then returns early with a *synthetic*
  `Signal::SIGALRM` "stop" — purely so the surrounding event loop gets a
  chance to check whether the GDB client sent anything (like a Ctrl-C byte)
  without blocking forever inside a tight execution loop.
- `GdbEventLoop::wait_for_stop_reason()` (the `gdbstub` `BlockingEventLoop`
  hook) was reporting *that same synthetic signal* straight to gdbstub as
  `Event::TargetStopped` — i.e. a **genuine** stop, indistinguishable from a
  real breakpoint hit.
- GDB has no built-in reason to auto-resume on an arbitrary, unconfigured
  signal for a custom target — so it just sits there, "stopped", forever,
  and nothing ever tells it to continue.
- Compounding this, `NonBlockingTcpStream::peek()` — which
  `wait_for_stop_reason` is supposed to use to check for real incoming
  client data — was a stub that unconditionally returned `Ok(None)`, with a
  comment incorrectly claiming `TcpStream` doesn't support peeking (it does:
  `std::net::TcpStream::peek()`). This was confirmed against the `gdbstub`
  0.6.3 docs, whose `BlockingEventLoop::wait_for_stop_reason` contract
  expects implementations to poll the connection for pending client bytes
  during execution and only report genuine target stops.

```mermaid
sequenceDiagram
    participant GDB
    participant Loop as wait_for_stop_reason (before fix)
    participant Sim as run_responsive()

    GDB->>Loop: continue
    Loop->>Sim: run_responsive() [batch of ~1000 instrs]
    Sim-->>Loop: synthetic Signal::SIGALRM
    Loop-->>GDB: Event::TargetStopped(SIGALRM)  ⚠ reported as a REAL stop
    Note over GDB: GDB has no reason to resume on an<br/>unrecognized signal for a custom target.<br/>Execution is stuck here forever.
```

```mermaid
sequenceDiagram
    participant GDB
    participant Loop as wait_for_stop_reason (after fix)
    participant Sim as run_responsive()
    participant Conn as NonBlockingTcpStream

    GDB->>Loop: continue
    loop until a real stop or client data arrives
        Loop->>Sim: run_responsive() [batch of ~1000 instrs]
        Sim-->>Loop: stop reason
        alt synthetic Signal::SIGALRM (internal checkpoint only)
            Loop->>Conn: peek()
            alt bytes pending (e.g. Ctrl-C)
                Conn-->>Loop: Some(byte)
                Loop-->>GDB: Event::IncomingData(byte)
            else nothing pending
                Conn-->>Loop: None
                Note over Loop: loop again — never reported to GDB
            end
        else genuine stop (breakpoint / exit / real signal)
            Loop-->>GDB: Event::TargetStopped(reason)
        end
    end
```

**The fix** (`emulator/app/src/gdb/gdb_state.rs`):
1. Implement a real `peek()` using `TcpStream::peek()` (toggling
   `set_nonblocking(true)`/`false` around the call so it doesn't disturb the
   blocking `read()` used elsewhere).
2. Rewrite `wait_for_stop_reason()` to loop on `run_responsive()`: whenever
   the result is the synthetic `Signal::SIGALRM`, peek the connection —
   if the client sent something, read and return it as `Event::IncomingData`;
   if not, loop again silently. Only genuine stops (breakpoints, exits, real
   signals) are ever surfaced to gdbstub as `Event::TargetStopped`.

**Verification:** confirmed twice with raw `gdb-multiarch` (bypassing VS
Code) that `cargo xtask runtime --features test-log-flash-circular
--gdb-port <N>` now runs to completion (`[mcu-runtime] Exiting with code 0`)
in under 45 seconds after `continue` — versus a permanent, 0%-CPU hang
before the fix. Then verified end-to-end through the actual VS Code +
cpptools flow described in section 3 above, with the breakpoint in
`circular_log_test.rs` being hit as expected.

### 6. Stepping into external crate sources (cargo/rustup) failed to open

Setting breakpoints and stepping worked fine for files *inside* this repo,
but stepping into a dependency — e.g. `tock-register-interface`'s
`interfaces.rs` from a `~/.cargo/git/checkouts/...` path — showed:
```
The editor could not be opened because the file was not found.
```
even though the file genuinely exists on disk in WSL at that exact path.

The cause: GDB always reports source paths in native Linux form. cpptools
needs a `sourceFileMap` entry to translate each such path into something a
Windows-side VS Code window can open. The generated debug configuration only
mapped the *workspace root* (`wslRoot → environment.root`), so any file
outside the repo — cargo registry/git dependencies under `~/.cargo`, or
rustup's std library sources under `~/.rustup` — had no matching entry, and
cpptools tried to open the bare `/home/<user>/...` path literally, which
isn't a valid Windows path.

**Fix** (`tools/caliptra-mcu-debug/src/extension.ts`): add a catch-all
mapping from WSL's root (`/`) to that distro's UNC share
(`\\wsl$\<distro>`), alongside the existing workspace-specific entry:
```ts
debugConfiguration.sourceFileMap = {
  [wslRoot]: environment.root,          // files inside the repo
  "/": `\\\\wsl$\\${wslDistribution()}`, // everything else (cargo, rustup, ...)
};
```
cpptools matches the *longest* applicable prefix, so the workspace-specific
entry still wins for files inside the repo; every other absolute WSL path
now falls through to the generic distro share and opens correctly. After
changing the extension, rebuild and reinstall it:
```bash
cd tools/caliptra-mcu-debug
npm run compile && npx vsce package --allow-missing-repository
code --install-extension caliptra-mcu-debug-*.vsix --force
```
then **Developer: Reload Window** in VS Code to pick up the new version.

## Making the setup generic (this document, `.vscode/`, and the extension)

Once the fix worked on one machine, the last step was making sure it works
on *any* machine/clone without hand-editing paths:
- `.vscode/settings.json`'s `rust-analyzer` `overrideCommand`s invoke
  `wsl.exe -- bash -lc ...` with **no** `-d <distro>` flag and **no**
  hardcoded `cd <path>`. VS Code spawns that process with its working
  directory already set to the workspace folder (as a
  `\\wsl$\<distro>\...` path); `wsl.exe` resolves both the distro and the
  directory from that automatically — verified directly (`wsl.exe -- pwd`
  run with that working directory lands in the right place) so this needs
  no per-machine edits.
- The `caliptra-mcu-debug` extension (`tools/caliptra-mcu-debug/`) already
  auto-discovers the workspace root (by looking for the repo's marker
  `Cargo.toml` files), resolves the WSL path via `wslpath`, and expands
  `~` in the configured GDB path via the WSL `$HOME` — no source paths are
  hardcoded to a particular user or clone location.
- `.gitignore` previously blanket-ignored `.vscode/`; it now only ignores
  *personal* files there and tracks `settings.json`/`extensions.json`/
  `launch.json` so this setup ships with the repo instead of living only on
  one contributor's machine.
