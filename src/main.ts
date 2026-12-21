/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { enableNodeCompileCache } from './vs/base/node/nodeCompileCache.js';

enableNodeCompileCache('main');

// Ruya Academy: the dashboard shell is the application; the editor
// workbench is one section inside it. `--ruya-shell` (installer shortcut)
// starts the shell window; without it this binary is the editor section
// spawned and embedded by the shell. Shell code is plain JS copied into
// out/ruya-shell by CI, loaded by absolute file URL so the bundler does
// not try to resolve it at build time.
if (process.argv.includes('--ruya-shell')) {
	const { dirname, join } = await import('node:path');
	const { fileURLToPath, pathToFileURL } = await import('node:url');
	const shellMain = join(dirname(fileURLToPath(import.meta.url)), 'ruya-shell', 'main.cjs');
	await import(pathToFileURL(shellMain).href);
} else {
	await import('./mainImpl.js');
}
