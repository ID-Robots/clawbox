import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, open, rm, readdir, realpath, rename } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareRuntime } from './runtime.mjs';

process.umask(0o077);
const root = await realpath(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(path.join(root, 'clawbox.json')));
const pins = JSON.parse(await readFile(path.join(root, 'runtime-pins.json')));
const appId = process.env.CLAWBOX_APP_ID || manifest.slug;
if (!/^[a-z0-9][a-z0-9-]*$/.test(appId)) throw new Error('Invalid CLAWBOX_APP_ID');
const prefix = `/apps/${appId}`;
const requested = Number(process.env.PORT ?? manifest.port);
if (!Number.isInteger(requested) || requested < 0 || requested > 65535 || requested > 0 && requested < 1024) throw new Error('PORT must be 0 or an unprivileged port');
// Separate from the reviewed development runtime, whose database may be newer.
const state = path.resolve(process.env.CLAWBOX_DATA_DIR || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'jellyfin-clawbox-store-v12'));
if (state === root || state.startsWith(root + path.sep)) throw new Error('Data must be external to this release');
await mkdir(state, { recursive: true, mode: 0o700 });
const resolvedState = await realpath(state);
if (resolvedState === root || resolvedState.startsWith(root + path.sep)) throw new Error('Data symlink resolves into this release');
const marker = path.join(state, 'installer-state.json');
const existing = await readdir(state);
if (existing.length && !existing.includes('installer-state.json')) throw new Error('Unrecognized existing data directory; refusing migration or downgrade. Select a new empty CLAWBOX_DATA_DIR.');
if (existing.includes('installer-state.json')) {
  const previous = JSON.parse(await readFile(marker));
  if (previous.runtimeVersion !== pins.version || previous.schema !== 1) throw new Error('Runtime/data version mismatch; explicit migration review required');
}
const lockPath = path.join(state, 'installer.lock');
const lock = await open(lockPath, 'wx', 0o600).catch(() => { throw new Error('This data directory is locked. Stop its launcher first. After a crash, verify the PID in installer.lock is gone before removing that lock.'); });
await lock.writeFile(JSON.stringify({ pid: process.pid })); await lock.close();
await writeFile(marker, JSON.stringify({ schema: 1, runtimeVersion: pins.version }) + '\n', { mode: 0o600 });
let child, childExit, generation, backendPort, localURL, localOrigin, localPort, gatewayPort;
let stopping = false, ready = false, busy = false, failed = false, status = 'Preparing Jellyfin';
const abort = new AbortController();
const retryToken = randomUUID();
const sockets = new Set();
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
function update(message) { status = message; console.log('INSTALLER_STATUS ' + message); }
function hostAllowed(req, port) { return [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host); }
function track(server) { server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); }); return server; }
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
});
const gateway = track(http.createServer((req, res) => {
  if (!hostAllowed(req, gatewayPort)) { res.writeHead(403).end(); return; }
  const pathname = req.url.split('?')[0];
  if (req.method === 'POST' && pathname === prefix + '/retry/' + retryToken) {
    // Opaque Store origins can submit this narrowly scoped capability, never APIs.
    if (!busy && failed) void start();
    res.writeHead(303, { Location: prefix + '/' }).end(); return;
  }
  if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
  if (pathname === prefix) { res.writeHead(302, { Location: prefix + '/' }).end(); return; }
  if (pathname === prefix + '/favicon.png' || pathname === '/favicon.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'X-Content-Type-Options':'nosniff' });
    if (req.method === 'HEAD') res.end(); else createReadStream(path.join(root, 'favicon.png')).pipe(res); return;
  }
  if (pathname === prefix + '/status') {
    res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
    res.end(JSON.stringify({ ready, busy, failed, status })); return;
  }
  if (![prefix, prefix + '/', '/'].includes(pathname)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jellyfin</title><link rel="icon" href="favicon.png">${busy ? '<meta http-equiv="refresh" content="5">' : ''}<style>body{margin:0;background:#10151c;color:#edf1fa;font:17px/1.6 system-ui}main{max-width:700px;margin:7vh auto;padding:32px}img{width:80px;height:80px}h1{font-size:36px;margin:.4em 0}p{color:#c3cede}a{color:#a4d3ff}button,.launch{display:inline-block;background:#a4d3ff;color:#102035;padding:12px 22px;border:0;border-radius:8px;font:600 17px system-ui;text-decoration:none}.note{border-top:1px solid #334050;padding-top:18px;font-size:14px}[hidden]{display:none!important}</style></head><body><main><img src="${prefix}/favicon.png" alt="Jellyfin logo"><h1>Jellyfin</h1><p id="status" role="status">${escape(status)}</p>${failed ? `<form method="post" action="${prefix}/retry/${retryToken}"><button>Retry download and start</button></form>` : ''}${ready ? `<p id="local"><a id="open-app" class="launch" target="_self" href="${escape(localURL)}">Open Jellyfin on this device</a></p>` : ''}<p id="context">The original Jellyfin login and media player need browser storage in a regular local tab. Create your administrator account on first use.</p><p id="blocked" hidden><strong>Embedded Store launch is blocked.</strong> The inherited iframe sandbox prevents Jellyfin browser storage. A same-frame link or inherited popup does not escape it. This installer needs a supported platform action that opens a regular local browser tab. Store login and playback acceptance remain pending.</p><p class="note">Linux x64 only · Official Jellyfin ${escape(pins.version)} · First launch downloads about 166 MiB; later launches verify the external cache. Media and accounts remain outside this replaceable release.<br>Runtime downloads, notices and exact source revisions: see README.txt and runtime-pins.json in the installed package.</p></main><script>if(self!==top){document.getElementById('blocked').hidden=false;document.getElementById('context').hidden=true;const link=document.getElementById('local');if(link)link.hidden=true;}</script></body></html>`);
}));
function allowed(req) {
  const pathname = req.url.split('?')[0];
  if (!hostAllowed(req, localPort)) return 403;
  if (/%2f|%5c|%2e|\\/i.test(pathname) || !(pathname === prefix || pathname.startsWith(prefix + '/'))) return 404;
  const asset = ['GET','HEAD'].includes(req.method) && pathname.startsWith(prefix + '/web/');
  if (!asset && req.headers.origin && req.headers.origin !== localOrigin) return 403;
  if (!asset && req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') return 403;
  return 0;
}
function upstreamHeaders(req) {
  const headers = { ...req.headers, host: `127.0.0.1:${backendPort}` };
  for (const key of Object.keys(headers)) if (key.startsWith('x-forwarded-') || key === 'forwarded') delete headers[key];
  return headers;
}
const local = track(http.createServer((req, res) => {
  const denied = allowed(req);
  if (denied) { res.writeHead(denied).end('Local same-origin access required'); return; }
  if (!backendPort) { res.writeHead(503).end('Jellyfin is starting'); return; }
  const upstream = http.request({ host:'127.0.0.1', port:backendPort, path:req.url, method:req.method, headers:upstreamHeaders(req) }, response => {
    const headers = { ...response.headers };
    for (const key of Object.keys(headers)) if (key.startsWith('access-control-')) delete headers[key];
    res.writeHead(response.statusCode, headers);
    pipeline(response, res, () => { /* Pipeline closes both streams on failure. */ });
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Jellyfin backend unavailable'); });
  req.once('aborted', () => upstream.destroy()); res.once('close', () => upstream.destroy()); req.pipe(upstream);
}));
local.on('upgrade', (req, socket, head) => {
  if (allowed(req) || !ready) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
  const upstream = http.request({ host:'127.0.0.1', port:backendPort, path:req.url, headers:upstreamHeaders(req) });
  upstream.on('upgrade', (response, remote, remoteHead) => {
    sockets.add(remote); remote.on('close', () => sockets.delete(remote));
    socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` + Object.entries(response.headers).map(([k,v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    if (remoteHead.length) socket.write(remoteHead); if (head.length) remote.write(head);
    remote.pipe(socket).pipe(remote); socket.on('close', () => remote.destroy());
    remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy());
  });
  upstream.on('response', () => { upstream.destroy(); socket.destroy(); }); upstream.on('error', () => socket.destroy()); upstream.end();
});
async function stopChild() {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    await childExit; clearTimeout(timer);
  }
  if (generation) { await rm(generation, { recursive:true, force:true }); generation = undefined; }
}
let starting;
async function stop() {
  if (stopping) return;
  stopping = true; ready = false; abort.abort();
  gateway.close(); local.close(); for (const socket of sockets) socket.destroy();
  await starting?.catch(() => {});
  // Startup can open this listener after the first close while it awaits I/O.
  local.close(); for (const socket of sockets) socket.destroy();
  await stopChild();
  await rm(lockPath, { force:true });
}
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => void stop());
async function launch() {
  busy = true; failed = false; ready = false;
  try {
    await stopChild();
    if (process.platform !== pins.platform || process.arch !== pins.arch) throw new Error('Only Linux x64 is supported. ARM64 is unsupported and has not been tested.');
    generation = await prepareRuntime(state, pins, abort.signal, update);
    abort.signal.throwIfAborted();
    for (const name of ['config','data','cache','log']) await mkdir(path.join(state, name), { recursive:true, mode:0o700 });
    if (!local.listening) {
      let saved;
      try { saved = JSON.parse(await readFile(path.join(state, 'local-port.json'))).port; } catch {}
      if (!Number.isInteger(saved) || saved < 1024 || saved > 65535 || saved === gatewayPort) saved = 0;
      localPort = await listen(local, saved); // Do not steal a port held by another service.
      localOrigin = `http://127.0.0.1:${localPort}`;
      localURL = `${localOrigin}${prefix}/web/index.html`;
      const temporary = path.join(state, 'local-port.json.partial');
      await writeFile(temporary, JSON.stringify({ port:localPort }) + '\n'); await rename(temporary, path.join(state, 'local-port.json'));
    }
    const reservation = net.createServer(); backendPort = await listen(reservation, 0); await new Promise(resolve => reservation.close(resolve));
    await writeFile(path.join(state, 'config/network.xml'), `<?xml version="1.0"?><NetworkConfiguration><BaseUrl>${prefix}</BaseUrl><InternalHttpPort>${backendPort}</InternalHttpPort><PublicHttpPort>${localPort}</PublicHttpPort><EnableHttps>false</EnableHttps><RequireHttps>false</RequireHttps><EnableIPv4>true</EnableIPv4><EnableIPv6>false</EnableIPv6><AutoDiscovery>false</AutoDiscovery><EnableUPnP>false</EnableUPnP><EnableRemoteAccess>false</EnableRemoteAccess><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><LocalNetworkSubnets><string>127.0.0.0/8</string></LocalNetworkSubnets></NetworkConfiguration>`);
    const env = { ...process.env, PORT:String(backendPort), CLAWBOX_PORT:String(backendPort), DOTNET_PROCESSOR_COUNT:'4', UV_THREADPOOL_SIZE:'4' };
    for (const key of Object.keys(env)) if (/^(JELLYFIN_|ASPNETCORE_|DOTNET_)/.test(key) && key !== 'DOTNET_PROCESSOR_COUNT') delete env[key];
    const args = ['--datadir',path.join(state,'data'),'--configdir',path.join(state,'config'),'--cachedir',path.join(state,'cache'),'--logdir',path.join(state,'log'),'--webdir',path.join(generation,'server/jellyfin-web'),'--ffmpeg',path.join(generation,'ffmpeg/ffmpeg'),'--nonetchange','--service'];
    abort.signal.throwIfAborted(); update('Starting the official Jellyfin server');
    child = spawn(path.join(generation,'server/jellyfin'), args, { cwd:state, env, stdio:['ignore','inherit','inherit'] });
    childExit = new Promise(resolve => { child.once('error', error => { status = error.message; resolve(); }); child.once('close', resolve); });
    let exited = false;
    childExit.then(() => { exited = true; if (ready && !stopping) { ready = false; failed = true; update('Jellyfin stopped unexpectedly. Check its external log directory, then Retry.'); } });
    for (let i=0; i<180; i++) {
      abort.signal.throwIfAborted();
      if (exited) throw new Error('Jellyfin exited during startup. Check its log directory and Linux runtime prerequisites.');
      try { const response = await fetch(`${localOrigin}${prefix}/System/Info/Public`, { signal:AbortSignal.any([abort.signal,AbortSignal.timeout(1000)]) }); const info = await response.json(); if (!exited && response.ok && [pins.version, `${pins.version}.0`].includes(info.Version)) { ready = true; break; } } catch {}
      await delay(1000, undefined, { signal:abort.signal });
    }
    if (!ready) throw new Error('Jellyfin did not become ready in three minutes. Check its external log directory.');
    update('Jellyfin is ready for a regular local browser tab');
    console.log('STORE_READY ' + JSON.stringify({ port:gatewayPort, url:`http://127.0.0.1:${gatewayPort}${prefix}/`, localURL, localPort, backendPort, dataDir:state, pid:process.pid, backendPid:child.pid }));
  } catch (error) {
    ready = false; await stopChild();
    if (!stopping) { failed = true; update(error.message); console.log('INSTALLER_FAILED ' + error.message); }
  } finally { busy = false; }
}
function start() { if (busy || stopping) return starting; starting = launch(); return starting; }
try {
  gatewayPort = await listen(gateway, requested);
  console.log('INSTALLER_LISTENING ' + JSON.stringify({ port:gatewayPort, url:`http://127.0.0.1:${gatewayPort}${prefix}/`, pid:process.pid }));
  await start();
} catch (error) { console.error(error.message); process.exitCode=1; await stop(); }
