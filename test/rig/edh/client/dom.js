// Does a visible element of this client's VSCodium match a CSS selector? Exit 0 if so, 1 if
// not, 2 if it could not be asked (a window that is loading or closing: the caller polls).
//
//   ELECTRON_RUN_AS_NODE=1 codium dom.js <devtools port> <css selector> [text]
//
// With `text`, prints the text of each such element, one per line. Used to WAIT for the workbench
// to be ready for the next key (lib.sh `wait_dom`: a dialog is up, an input box has the focus).
// Rows assert on the remote; only what nobody but the editor knows (which notification it shows)
// is asserted from here.
// Runs in VSCodium's own Electron, so the image needs no Node; lib.sh starts VSCodium with
// its DevTools endpoint on the container's loopback.
'use strict';

const [port, selector, wantsText] = process.argv.slice(2);
const expression = `JSON.stringify([...document.querySelectorAll(${JSON.stringify(selector)})]
	.filter(e => e.checkVisibility({ visibilityProperty: true })).map(e => e.innerText.replace(/\\s+/g, ' ').trim()))`;

function evaluate(url) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url);
		socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }));
		socket.onmessage = event => {
			socket.close();
			const answer = JSON.parse(event.data).result?.result?.value;
			if (answer === undefined) {
				reject(new Error(`no answer from ${url}`)); // the page is loading: that is not "nothing there"
			} else {
				resolve(JSON.parse(answer));
			}
		};
		socket.onerror = () => reject(new Error(`no DevTools connection to ${url}`));
	});
}

async function matches() {
	const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
	const pages = targets.filter(({ type }) => type === 'page');
	if (pages.length === 0) {
		throw new Error('no window to ask');
	}
	return (await Promise.all(pages.map(({ webSocketDebuggerUrl }) => evaluate(webSocketDebuggerUrl)))).flat();
}

setTimeout(() => process.exit(2), 5000).unref();
matches().then(texts => {
	if (wantsText && texts.length > 0) {
		console.log(texts.join('\n'));
	}
	process.exit(texts.length > 0 ? 0 : 1);
}, error => {
	console.error(error.message);
	process.exit(2);
});
