import * as vscode from "vscode";

interface ActionItemDefinition {
  label: string;
  command: string;
  icon: string;
  description: string;
}

const actions: ActionItemDefinition[] = [
  {
    label: "Check environment",
    command: "caliptraDebug.preflight",
    icon: "checklist",
    description: "Verify Rust, Cargo, GDB, and the repository",
  },
  {
    label: "Debug runtime feature",
    command: "caliptraDebug.debugRuntimeFeature",
    icon: "debug-alt",
    description: "Build, start the emulator, and attach GDB",
  },
  {
    label: "Run runtime feature",
    command: "caliptraDebug.runRuntimeFeature",
    icon: "run",
    description: "Build and run without attaching a debugger",
  },
];

export class ActionsProvider implements vscode.TreeDataProvider<ActionItemDefinition> {
  getTreeItem(element: ActionItemDefinition): vscode.TreeItem {
    const item = new vscode.TreeItem(
      element.label,
      vscode.TreeItemCollapsibleState.None,
    );
    item.description = element.description;
    item.iconPath = new vscode.ThemeIcon(element.icon);
    item.command = {
      command: element.command,
      title: element.label,
    };
    return item;
  }

  getChildren(): ActionItemDefinition[] {
    return actions;
  }
}
