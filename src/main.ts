/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { enableNodeCompileCache } from './vs/base/node/nodeCompileCache.js';

enableNodeCompileCache('main');

// Ruya Academy: the dashboard shell IS the application; the editor
// workbench is one section inside it. The shell is the DEFAULT for every
// plain launch (installer shortcut, old shortcut without arguments,
// taskbar pin, apply-update relaunch helper, double-clicking the exe):
// stranding users in the bare editor because a shortcut lacked a flag
// must be impossible. The editor section is entered only when the shell
// spawns it explicitly (RUYA_EDITOR_SECTION=1 or --ruya-editor), and
// genuine CLI invocations (--version, --list-extensions, ...) keep going
// to the workbench CLI. `--ruya-shell` from older shortcuts still works.
// Shell code is plain JS copied into out/ruya-shell by CI, loaded by
// absolute file URL so the bundler does not try to resolve it at build time.
const CLI_FLAGS = [
	'--version', '-v', '--help', '-h', '--status', '--goto', '-g', '--diff', '-d',
	'--merge', '-m', '--wait', '-w', '--new-window', '-n', '--reuse-window', '-r',
	'--add', '-a', '--remove', '--list-extensions', '--show-versions',
	'--install-extension', '--uninstall-extension', '--update-extensions',
	'--disable-extensions', '--disable-extension', '--inspect-extensions',
	'--prof-startup', '--verbose', '--log', '--sync', '--tunnel', '--serve-web',
	'--cli', '--locate-shell-integration-path'
];
const isEditorSection =
	process.env.RUYA_EDITOR_SECTION === '1' ||
	process.argv.includes('--ruya-editor');
const isCli = process.env.VSCODE_GENERATE_NODE_COMPILE_CACHE === '1' ||
	process.argv.slice(1).some(arg =>
		CLI_FLAGS.includes(arg) || arg.startsWith('--inspect') || arg.startsWith('--type='));

if (!isEditorSection && !isCli) {
	const { dirname, join } = await import('node:path');
	const { fileURLToPath, pathToFileURL } = await import('node:url');
	const shellMain = join(dirname(fileURLToPath(import.meta.url)), 'ruya-shell', 'main.cjs');
	await import(pathToFileURL(shellMain).href);
} else {
	await import('./mainImpl.js');
}
