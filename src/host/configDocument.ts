import * as vscode from 'vscode';

/** A missing configuration file starts as an unsaved editor at the intended path. */
export async function openConfigDocument(file: vscode.Uri) {
  try {
    await vscode.workspace.fs.stat(file);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
    return vscode.window.showTextDocument(file.with({ scheme: 'untitled' }));
  }
  return vscode.window.showTextDocument(file);
}
