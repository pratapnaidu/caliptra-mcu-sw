import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as vscode from "vscode";
import { ActionsProvider } from "./actionsView";
import { parseRuntimeFeatures } from "./features";
import { runCommand, terminateProcess } from "./process";

const output = vscode.window.createOutputChannel("Caliptra MCU");
const debugProcesses = new Map<string, ChildProcessWithoutNullStreams>();
let debugLaunchPending = false;

interface PreflightResult {
  root: string;
  gdbPath: string;
  elfPath: string;
  featureCount: number;
}

function configuration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("caliptraDebug");
}

function expandHome(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function workspaceRoot(): string {
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const root = folder.uri.fsPath;
    if (
      fs.existsSync(path.join(root, "Cargo.toml")) &&
      fs.existsSync(path.join(root, "xtask", "Cargo.toml")) &&
      fs.existsSync(path.join(root, "platforms", "emulator", "runtime", "Cargo.toml"))
    ) {
      return root;
    }
  }
  throw new Error(
    "Open the caliptra-mcu-sw repository root before running Caliptra commands.",
  );
}

function runtimeElf(root: string): string {
  const configured = expandHome(
    configuration().get<string>(
      "runtimeElf",
      "target/riscv32imc-unknown-none-elf/devel/mcu-runtime-emulator",
    ),
  );
  return path.isAbsolute(configured) ? configured : path.join(root, configured);
}

function wslDistribution(): string {
  return configuration().get<string>("wslDistribution", "Ubuntu");
}

function bashQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function toWslPath(windowsPath: string): Promise<string> {
  const portablePath = windowsPath.replaceAll("\\", "/");
  const result = await runCommand(
    "wsl.exe",
    ["-d", wslDistribution(), "--", "wslpath", "-a", portablePath],
    windowsPath,
  );
  if (result.code !== 0) {
    throw new Error(`Unable to map ${windowsPath} into WSL: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function configuredGdbPath(root: string): Promise<string> {
  const configured = configuration().get<string>(
    "gdbPath",
    "~/.local/opt/gdb-multiarch/usr/bin/gdb-multiarch",
  );
  if (process.platform !== "win32") {
    return expandHome(configured);
  }
  if (configured !== "~" && !configured.startsWith("~/")) {
    return configured;
  }

  const home = await runCommand(
    "wsl.exe",
    ["-d", wslDistribution(), "--", "sh", "-lc", 'printf %s "$HOME"'],
    root,
  );
  if (home.code !== 0 || home.stdout.trim().length === 0) {
    throw new Error(`Unable to resolve the WSL home directory: ${home.stderr}`);
  }
  return configured === "~"
    ? home.stdout.trim()
    : `${home.stdout.trim()}/${configured.slice(2)}`;
}

async function runDevelopmentTool(
  tool: string,
  args: string[],
  root: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (process.platform !== "win32") {
    return runCommand(tool, args, root);
  }
  const wslRoot = await toWslPath(root);
  const command = [tool, ...args].map(bashQuote).join(" ");
  return runCommand(
    "wsl.exe",
    [
      "-d",
      wslDistribution(),
      "--",
      "bash",
      "-lc",
      `source "$HOME/.cargo/env" 2>/dev/null || true; cd ${bashQuote(wslRoot)} && exec ${command}`,
    ],
    root,
  );
}

async function discoverFeatures(root: string): Promise<string[]> {
  const manifest = path.join(root, "platforms", "emulator", "runtime", "Cargo.toml");
  return parseRuntimeFeatures(await fs.promises.readFile(manifest, "utf8"));
}

async function chooseFeature(root: string): Promise<string | undefined> {
  const features = await discoverFeatures(root);
  if (features.length === 0) {
    throw new Error("No test-* runtime features were found.");
  }

  const preferred = configuration().get<string>(
    "defaultFeature",
    "test-log-flash-circular",
  );
  const items = features.map((feature) => ({
    label: feature,
    description: feature === preferred ? "Default" : undefined,
  }));
  items.sort((left, right) => {
    if (left.label === preferred) return -1;
    if (right.label === preferred) return 1;
    return left.label.localeCompare(right.label);
  });

  return (await vscode.window.showQuickPick(items, {
    title: "Select a Caliptra MCU runtime feature",
    placeHolder: preferred,
    matchOnDescription: true,
  }))?.label;
}

async function findFreePort(): Promise<number> {
  const configured = configuration().get<number>("gdbPort", 0);
  if (configured > 0) {
    return configured;
  }

  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Unable to allocate a GDB port."));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function preflight(showSuccess = true): Promise<PreflightResult> {
  const root = workspaceRoot();
  const gdbPath = await configuredGdbPath(root);
  const elfPath = runtimeElf(root);
  const problems: string[] = [];

  if (process.platform !== "linux" && process.platform !== "win32") {
    problems.push("Only Linux and Windows with WSL are supported.");
  }
  if (process.platform === "linux" && !fs.existsSync(gdbPath)) {
    problems.push(`RISC-V GDB was not found at ${gdbPath}.`);
  }

  const [cargo, rustc, gdb, features, xtaskSource] = await Promise.all([
    runDevelopmentTool("cargo", ["--version"], root).catch((error) => ({
      code: -1,
      stdout: "",
      stderr: String(error),
    })),
    runDevelopmentTool("rustc", ["--version"], root).catch((error) => ({
      code: -1,
      stdout: "",
      stderr: String(error),
    })),
    process.platform === "win32" || fs.existsSync(gdbPath)
      ? runDevelopmentTool(
          gdbPath,
          [
            "-q",
            "-batch",
            "-ex",
            "set architecture riscv:rv32",
            "-ex",
            "show architecture",
          ],
          root,
        ).catch((error) => ({ code: -1, stdout: "", stderr: String(error) }))
      : Promise.resolve({ code: -1, stdout: "", stderr: "missing" }),
    discoverFeatures(root),
    fs.promises.readFile(path.join(root, "xtask", "src", "main.rs"), "utf8"),
  ]);

  if (cargo.code !== 0) problems.push(`cargo is unavailable: ${cargo.stderr}`);
  if (rustc.code !== 0) problems.push(`rustc is unavailable: ${rustc.stderr}`);
  if (gdb.code !== 0 || !`${gdb.stdout}${gdb.stderr}`.includes("riscv:rv32")) {
    problems.push(`${gdbPath} does not provide RISC-V rv32 support.`);
  }
  if (!xtaskSource.includes("gdb_port")) {
    problems.push("This checkout does not expose xtask runtime --gdb-port.");
  }
  if (features.length === 0) {
    problems.push("No emulator runtime test features were discovered.");
  }

  output.clear();
  output.appendLine(`Workspace: ${root}`);
  output.appendLine(
    `Execution: ${process.platform === "win32" ? `WSL ${wslDistribution()}` : "Linux"}`,
  );
  output.appendLine(`Cargo: ${cargo.stdout.trim() || cargo.stderr.trim()}`);
  output.appendLine(`Rust: ${rustc.stdout.trim() || rustc.stderr.trim()}`);
  output.appendLine(`GDB: ${gdbPath}`);
  output.appendLine(`Runtime ELF: ${elfPath}`);
  output.appendLine(`Discovered runtime test features: ${features.length}`);

  if (problems.length > 0) {
    for (const problem of problems) {
      output.appendLine(`ERROR: ${problem}`);
    }
    output.show(true);
    throw new Error(problems.join("\n"));
  }

  if (showSuccess) {
    void vscode.window.showInformationMessage(
      `Caliptra debug environment is ready (${features.length} runtime test features).`,
    );
  }
  return { root, gdbPath, elfPath, featureCount: features.length };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function runRuntimeFeature(): Promise<void> {
  const { root } = await preflight(false);
  const feature = await chooseFeature(root);
  if (!feature) return;

  const args = [
    "xtask",
    "runtime",
    "--features",
    feature,
    ...(configuration().get<boolean>("traceInstructions", false) ? ["--trace"] : []),
    ...configuration().get<string[]>("extraRuntimeArgs", []),
  ];
  const terminal =
    process.platform === "win32"
      ? vscode.window.createTerminal({
          name: `Caliptra: ${feature}`,
          shellPath: "wsl.exe",
          shellArgs: ["-d", wslDistribution()],
        })
      : vscode.window.createTerminal({
          name: `Caliptra: ${feature}`,
          cwd: root,
        });
  terminal.show();
  if (process.platform === "win32") {
    const wslRoot = await toWslPath(root);
    terminal.sendText(
      `source "$HOME/.cargo/env" 2>/dev/null || true; cd ${bashQuote(wslRoot)} && ${["cargo", ...args].map(bashQuote).join(" ")}`,
    );
  } else {
    terminal.sendText(["cargo", ...args].map(shellQuote).join(" "));
  }
}

async function waitForGdbServer(
  child: ChildProcessWithoutNullStreams,
  port: number,
  root: string,
  timeoutMs: number,
  cancellation: vscode.CancellationToken,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let portCheckRunning = false;
    let portCheckTimer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (portCheckTimer) clearInterval(portCheckTimer);
      disposable.dispose();
      error ? reject(error) : resolve();
    };
    const inspect = (data: Buffer) => {
      const text = data.toString();
      output.append(text);
      if (text.includes("Waiting for a GDB connection on")) {
        finish();
      }
    };
    const checkWslPort = async () => {
      if (settled || portCheckRunning || process.platform !== "win32") return;
      portCheckRunning = true;
      try {
        const result = await runCommand(
          "wsl.exe",
          [
            "-d",
            wslDistribution(),
            "--",
            "sh",
            "-lc",
            `ss -ltn 'sport = :${port}' | grep -q LISTEN`,
          ],
          root,
          5_000,
        );
        if (result.code === 0) {
          output.appendLine(`GDB server is listening on port ${port}.`);
          finish();
        }
      } catch {
        // The build may not have created the listener yet.
      } finally {
        portCheckRunning = false;
      }
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for the GDB server.`)),
      timeoutMs,
    );
    const disposable = cancellation.onCancellationRequested(() => {
      terminateProcess(child);
      finish(new Error("Caliptra debug launch was cancelled."));
    });

    child.stdout.on("data", inspect);
    child.stderr.on("data", inspect);
    child.on("error", (error) => finish(error));
    child.on("exit", (code, signal) => {
      finish(
        new Error(
          `The emulator exited before GDB was ready (code=${code}, signal=${signal}).`,
        ),
      );
    });
    if (process.platform === "win32") {
      portCheckTimer = setInterval(() => void checkWslPort(), 1_000);
      void checkWslPort();
    }
  });
}

async function debugRuntimeFeature(): Promise<void> {
  for (const [token, process] of debugProcesses) {
    if (process.exitCode === null && !process.killed) {
      void vscode.window.showInformationMessage(
        "A Caliptra MCU debug launch is already active.",
      );
      return;
    }
    debugProcesses.delete(token);
  }
  if (debugLaunchPending) {
    void vscode.window.showInformationMessage(
      "A Caliptra MCU debug launch is already starting.",
    );
    return;
  }
  debugLaunchPending = true;

  try {
    await launchDebugRuntimeFeature();
  } finally {
    debugLaunchPending = false;
  }
}

async function launchDebugRuntimeFeature(): Promise<void> {
  const environment = await preflight(false);
  const feature = await chooseFeature(environment.root);
  if (!feature) return;

  const port = await findFreePort();
  const token = crypto.randomUUID();
  output.clear();
  output.show(true);
  output.appendLine(`Building ${feature} and starting GDB on port ${port}...`);

  const args = [
    "xtask",
    "runtime",
    "--features",
    feature,
    "--gdb-port",
    String(port),
    "--no-stdin",
    ...configuration().get<string[]>("extraRuntimeArgs", []),
  ];
  const wslRoot =
    process.platform === "win32"
      ? await toWslPath(environment.root)
      : environment.root;
  const command = ["cargo", ...args].map(bashQuote).join(" ");
  const child =
    process.platform === "win32"
      ? spawn(
          "wsl.exe",
          [
            "-d",
            wslDistribution(),
            "--",
            "bash",
            "-lc",
            `source "$HOME/.cargo/env" 2>/dev/null || true; cd ${bashQuote(wslRoot)} && exec ${command}`,
          ],
          {
            cwd: environment.root,
            env: process.env,
            stdio: ["pipe", "pipe", "pipe"],
          },
        )
      : spawn("cargo", args, {
          cwd: environment.root,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
  child.stdin.end();
  debugProcesses.set(token, child);

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Building Caliptra ${feature}`,
        cancellable: true,
      },
      async (_progress, cancellation) => {
        const timeout =
          configuration().get<number>("buildTimeoutSeconds", 1800) * 1000;
        await waitForGdbServer(
          child,
          port,
          environment.root,
          timeout,
          cancellation,
        );
      },
    );

    if (!fs.existsSync(environment.elfPath)) {
      throw new Error(`The runtime ELF was not produced at ${environment.elfPath}.`);
    }

    const folder = vscode.workspace.getWorkspaceFolder(
      vscode.Uri.file(environment.root),
    );
    const debugConfiguration: vscode.DebugConfiguration = {
      name: `Caliptra MCU: ${feature}`,
      type: "cppdbg",
      request: "launch",
      program:
        process.platform === "win32"
          ? `${wslRoot}/target/riscv32imc-unknown-none-elf/devel/mcu-runtime-emulator`
          : environment.elfPath,
      // cwd is forwarded to gdb (running inside WSL) as "-environment-cd",
      // so it must be a Linux-side path, not the Windows UNC path. Local
      // directory validation on the Windows side is handled separately by
      // pipeCwd (see pipeTransport below), which cpptools does validate
      // locally -- cwd itself is NOT locally validated when pipeTransport
      // is set.
      cwd: wslRoot,
      MIMode: "gdb",
      miDebuggerServerAddress: `127.0.0.1:${port}`,
      // The emulator is already running and paused waiting for a GDB
      // connection (started via cargo xtask runtime above), so after
      // connecting we must resume it with "-exec-continue", not the default
      // "-exec-run" (which tries to fork/exec the RISC-V ELF as a new local
      // process on the pipeTransport shell and fails with exit code 126,
      // since it's the wrong architecture for that shell).
      launchCompleteCommand: "exec-continue",
      stopAtEntry: false,
      externalConsole: false,
      _caliptraDebugToken: token,
      // Temporary: full MI protocol tracing to diagnose the remote-target
      // connection sequence. Remove once debugging is confirmed working.
      logging: {
        engineLogging: true,
        trace: true,
        traceResponse: true,
      },
      setupCommands: [
        {
          description: "Select RISC-V rv32",
          text: "set architecture riscv:rv32",
          ignoreFailures: false,
        },
        {
          description: "Use unambiguous RISC-V disassembly",
          text: "set disassembler-options numeric,no-aliases",
          ignoreFailures: true,
        },
        // cpptools does NOT auto-generate "-target-select remote" from
        // miDebuggerServerAddress when pipeTransport is also configured (a
        // gdb instance piped in through wsl.exe is treated as a fully local
        // debugger, so miDebuggerServerAddress is silently ignored) --
        // verified via full MI tracing. We issue the connection ourselves
        // here via setupCommands (which runs *before* file-exec-and-symbols
        // in the default launch sequence) rather than via
        // customLaunchSetupCommands, since replacing the default launch
        // sequence triggers a separate cpptools/MIEngine bug: local
        // architecture auto-detection throws "Specified argument was out
        // of range (Parameter 'arch')" for RISC-V ELF headers, which
        // aren't in MIEngine's supported architecture enum (confirmed:
        // explicitly setting targetArchitecture to any RISC-V value is
        // also rejected as "unknown or unsupported"). Keeping the default
        // launch sequence intact (file-exec-and-symbols, etc.) avoids that
        // code path while still letting us inject the missing
        // target-select command.
        {
          description: "Connect to the emulator's GDB stub",
          text: `target remote 127.0.0.1:${port}`,
          ignoreFailures: false,
        },
      ],
    };
    if (process.platform === "win32") {
      // cppdbg rejects a wrapper like wsl.exe as miDebuggerPath (it validates
      // that the path is a real gdb/lldb executable). The supported way to run
      // gdb inside WSL is pipeTransport: cpptools pipes MI protocol traffic
      // through wsl.exe to the debuggerPath found *inside* the distribution.
      debugConfiguration.pipeTransport = {
        pipeProgram: "C:\\Windows\\System32\\wsl.exe",
        // pipeArgs MUST end with "--", "bash", "-c": cpptools appends
        // "<debuggerPath> --interpreter=mi" as a single joined string to the
        // final pipeArgs element, expecting it to be re-split by a shell.
        // Without "bash", "-c" as the last two elements, wsl.exe receives
        // that joined string as a single literal argv/filename and fails
        // with "No such file or directory". With "bash", "-c", bash itself
        // word-splits the string and execs debuggerPath with its arguments.
        pipeArgs: ["-d", wslDistribution(), "--", "bash", "-c"],
        // pipeCwd is the working directory for pipeProgram (wsl.exe) itself,
        // which runs on the *Windows* side -- it must be a real Windows path,
        // not the Linux-side wslRoot (which fails cpptools' local directory
        // validation, and an empty string falls back to a bogus Windows
        // default like /mnt/c/windows/sysnative once relayed into WSL).
        pipeCwd: environment.root,
        debuggerPath: environment.gdbPath,
      };
      // debugConfiguration.cwd stays as wslRoot (set above): it's forwarded
      // to gdb inside WSL via "-environment-cd", not locally validated.
      //
      // GDB reports every source path in its native Linux form, including
      // files *outside* the workspace (crates.io/git dependencies under
      // ~/.cargo, or rustup's std library sources under ~/.rustup). cpptools
      // opens those paths as given -- without a mapping entry, a Windows-side
      // VS Code window can't resolve a bare "/home/..." path at all (it's not
      // a valid Windows path), and stepping into such a file fails with
      // "The editor could not be opened because the file was not found."
      // The workspace-root entry below handles files inside the repo; the
      // catch-all "/" entry maps any other absolute WSL path to the same
      // distro's \\wsl$ share so those sources open too. cpptools matches the
      // longest applicable prefix, so the more specific workspace-root entry
      // still wins for files inside the repo.
      debugConfiguration.sourceFileMap = {
        [wslRoot]: environment.root,
        "/": `\\\\wsl$\\${wslDistribution()}`,
      };
    } else {
      debugConfiguration.miDebuggerPath = environment.gdbPath;
    }

    const started = await vscode.debug.startDebugging(
      folder,
      debugConfiguration,
    );
    if (!started) {
      throw new Error("VS Code did not start the cppdbg session.");
    }
  } catch (error) {
    terminateProcess(child);
    debugProcesses.delete(token);
    output.appendLine(`ERROR: ${String(error)}`);
    output.show(true);
    throw error;
  }
}

function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  void vscode.window.showErrorMessage(`Caliptra MCU Debug: ${message}`);
}

export function activate(context: vscode.ExtensionContext): void {
  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  status.name = "Caliptra MCU Debug";
  status.text = "$(debug-alt) Caliptra MCU";
  status.tooltip = "Select and debug a Caliptra MCU runtime feature";
  status.command = "caliptraDebug.debugRuntimeFeature";
  status.show();

  context.subscriptions.push(
    output,
    status,
    vscode.window.registerTreeDataProvider(
      "caliptraDebug.actions",
      new ActionsProvider(),
    ),
    vscode.commands.registerCommand("caliptraDebug.preflight", async () => {
      try {
        await preflight();
      } catch (error) {
        reportError(error);
      }
    }),
    vscode.commands.registerCommand(
      "caliptraDebug.runRuntimeFeature",
      async () => {
        try {
          await runRuntimeFeature();
        } catch (error) {
          reportError(error);
        }
      },
    ),
    vscode.commands.registerCommand(
      "caliptraDebug.debugRuntimeFeature",
      async () => {
        try {
          await debugRuntimeFeature();
        } catch (error) {
          reportError(error);
        }
      },
    ),
    vscode.debug.onDidTerminateDebugSession((session) => {
      const token = session.configuration._caliptraDebugToken as string | undefined;
      if (!token) return;
      const child = debugProcesses.get(token);
      if (child) terminateProcess(child);
      debugProcesses.delete(token);
    }),
  );

  const root = vscode.workspace.workspaceFolders?.some((folder) =>
    fs.existsSync(path.join(folder.uri.fsPath, "xtask", "Cargo.toml")),
  );
  if (root) {
    void vscode.window
      .showInformationMessage(
        "Caliptra MCU Debug is active.",
        "Check Environment",
        "Debug Feature",
      )
      .then(async (selection) => {
        if (selection === "Check Environment") {
          await vscode.commands.executeCommand("caliptraDebug.preflight");
        } else if (selection === "Debug Feature") {
          await vscode.commands.executeCommand(
            "caliptraDebug.debugRuntimeFeature",
          );
        }
      });
  }
}

export function deactivate(): void {
  for (const child of debugProcesses.values()) {
    terminateProcess(child);
  }
  debugProcesses.clear();
}
