// Does a visible element of this client's VSCodium match a CSS selector? Exit 0 if so, 1 if
// not, 2 if it could not be asked (a window that is loading or closing: the caller polls).
//
//   ELECTRON_RUN_AS_NODE=1 codium dom.js <devtools port> <css selector>
//
// Only ever used to WAIT for the workbench to be ready for the next key (lib.sh `wait_dom`: a
// dialog is up, an input box has the focus). What a row asserts is still read from the remote.
// Runs in VSCodium's own Electron, so the image needs no Node; lib.sh starts VSCodium with
// its DevTools endpoint on the container's loopback.
'use strict';

const [port, selector] = process.argv.slice(2);
const expression = `[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => e.checkVisibility({ visibilityProperty: true }))`;

function evaluate(url) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url);
		socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }));
		socket.onmessage = event => {
			socket.close();
			resolve(JSON.parse(event.data).result?.result?.value === true);
		};
		socket.onerror = () => reject(new Error(`no DevTools connection to ${url}`));
	});
}

async function matches() {
	const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
	for (const { type, webSocketDebuggerUrl } of targets) {
		if (type === 'page' && await evaluate(webSocketDebuggerUrl)) {
			return true;
		}
	}
	return false;
}

setTimeout(() => process.exit(2), 5000).unref();
matches().then(found => process.exit(found ? 0 : 1), error => {
	console.error(error.message);
	process.exit(2);
});
