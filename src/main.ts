/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { enableNodeCompileCache } from './vs/base/node/nodeCompileCache.js';

enableNodeCompileCache('main');

// Ruya Academy: the dashboard shell is the application; the editor
// workbench is one section inside it. `--ruya-shell` (installer shortcut)
// starts the shell window; without it this binary is the editor section
// spawned and embedded by the shell.
if (process.argv.includes('--ruya-shell')) {
	// @ts-ignore shell is plain JS copied into out/ by CI
	await import('./ruya-shell/main.js');
} else {
	await import('./mainImpl.js');
}
