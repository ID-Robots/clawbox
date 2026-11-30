import http from 'node:http';
import { createReadStream } from 'node:fs';
import path from 'node:path';

// The Store knows this listener's PORT. Private backend ports never appear in
// launch links. Authentication, CSRF and the upstream sandbox rules stay intact.
export function storeGateway({ root, manifest, instructions, isReady, backendURL }) {
  const prefix = `/apps/${manifest.slug}/`;
  const rootApp = ['gotify-clawbox', 'ntfy-clawbox'].includes(manifest.slug);
  const entry = rootApp ? '/' : prefix;
  const flag = '__clawbox_local';
  const sockets = new Set();
  const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const server = http.createServer(handle);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const launchURL = () => origin() + prefix;
  const originalURL = () => origin() + entry + (rootApp ? '' : `?${flag}=1`);
  function hostAllowed(req) {
    return [new URL(origin()).host, `localhost:${server.address().port}`].includes(req.headers.host);
  }
  function originAllowed(req) {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return false;
    return req.headers['sec-fetch-site'] !== 'cross-site' || req.headers['sec-fetch-mode'] === 'navigate';
  }
  function upstreamHeaders(req) {
    const upstream = new URL(backendURL());
    const headers = {...req.headers, host: upstream.host, 'accept-encoding':'identity'};
    for (const key of Object.keys(headers)) if (key.startsWith('x-forwarded-') || key === 'forwarded') delete headers[key];
    // Only an already-validated same-origin request is translated across this
    // loopback proxy hop. Foreign and opaque origins are rejected, not rewritten.
    if (headers.origin) headers.origin = upstream.origin;
    if (headers.referer) {
      try { const referer = new URL(headers.referer); if (referer.origin === `http://${req.headers.host}`) headers.referer = upstream.origin + referer.pathname + referer.search; } catch {}
    }
    return headers;
  }
  function publicText(text) { return text.replaceAll(new URL(backendURL()).origin, origin()); }
  function requestURL(req) {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return null;
    try {
      const url = new URL(req.url, origin());
      return url.origin === origin() ? url : null;
    } catch { return null; }
  }
  function requestPath(req) {
    const url = new URL(req.url, origin());
    if (!url.searchParams.has(flag)) return req.url;
    url.searchParams.delete(flag);
    return url.pathname + url.search;
  }
  function handle(req, res) {
    if (!hostAllowed(req)) { res.writeHead(400).end('Invalid host'); return; }
    const url = requestURL(req);
    if (!url) { res.writeHead(400).end('Invalid request target'); return; }
    const read = ['GET','HEAD'].includes(req.method);
    if (read && url.pathname === prefix.slice(0,-1)) { res.writeHead(308,{Location:prefix+url.search}).end(); return; }
    const assets = {[`${prefix}favicon.png`]:['favicon.png','image/png'],[`${prefix}corresponding-source.tar.gz`]:['corresponding-source.tar.gz','application/gzip']};
    if (read && assets[url.pathname]) {
      const [file,type]=assets[url.pathname];res.writeHead(200,{'Content-Type':type,'X-Content-Type-Options':'nosniff'});
      if(req.method==='HEAD')res.end();else createReadStream(path.join(root,file)).on('error',()=>res.destroy()).pipe(res);
      return;
    }
    if (read && url.pathname === prefix && !url.searchParams.has(flag)) {
      const name=escape(manifest.name);
      res.writeHead(isReady()?200:503,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
      // Normal browser navigations returning to the app's root can continue
      // automatically. A sandboxed document cannot access storage and stays here.
      const resume=isReady()?`<script>try{void localStorage;void document.cookie;location.replace(${JSON.stringify(originalURL())});}catch{}</script>`:'';
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><link rel="icon" href="${prefix}favicon.png"><style>body{margin:0;background:#10151c;color:#e8edf5;font:17px/1.65 system-ui}main{max-width:680px;margin:8vh auto;padding:32px}img{width:72px;height:72px;object-fit:contain}h1{font-size:36px;margin:.5em 0}p{color:#bbc7d8}a{color:#9ecbff}a.launch{display:inline-block;background:#a4d3ff;color:#102035;padding:12px 22px;border-radius:9px;font-weight:650;text-decoration:none}.note{border-top:1px solid #334050;padding-top:18px;font-size:14px}</style><main><img src="${prefix}favicon.png" alt="${name} logo"><h1>${name}</h1><p>${escape(manifest.description)}</p>${isReady()?`<a class="launch" id="open-app" href="${escape(launchURL())}" target="_self">Open ${name} on this device</a>`:'<p>Preparing the application. Reload this page shortly.</p>'}<p>This opens the original application in this local browser tab, where sign-in and browser storage are available.</p><p>${escape(instructions)}</p><p class="note">Linux x86_64 · Local device only. Keep the app running while using it. Owner data is stored separately from this release.<br><a href="${prefix}corresponding-source.tar.gz">Corresponding application source</a> · License and dependency notices accompany this release.</p></main>${resume}</html>`);
      return;
    }
    if (!isReady()) { res.writeHead(503,{'Retry-After':'1'}).end('Application is starting'); return; }
    if (!originAllowed(req)) { res.writeHead(403).end('Local same-origin access required'); return; }
    const upstream = http.request(new URL(backendURL()).origin+requestPath(req),{method:req.method,headers:upstreamHeaders(req)}, incoming=>{
      const headers={...incoming.headers};
      if(headers.location)headers.location=publicText(headers.location);
      const rewrite=req.method!=='HEAD' && (/^text\/html/i.test(headers['content-type']||'') || url.pathname==='/config.js');
      if(rewrite){
        delete headers['content-length'];delete headers.etag;
        const chunks=[];incoming.on('data',chunk=>chunks.push(chunk));
        incoming.on('end',()=>{res.writeHead(incoming.statusCode,headers).end(publicText(Buffer.concat(chunks).toString('utf8')))});
      }else{res.writeHead(incoming.statusCode,headers);incoming.pipe(res);}
      incoming.on('error',()=>res.destroy());
    });
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end('Application backend unavailable')});
    req.on('aborted',()=>upstream.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream);
  }
  server.on('upgrade',(req,socket,head)=>{
    if(!hostAllowed(req)||!isReady()||!originAllowed(req)){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
    if(!requestURL(req)){socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');return;}
    const upstream=http.request(new URL(backendURL()).origin+requestPath(req),{headers:upstreamHeaders(req)});
    upstream.on('upgrade',(response,remote,remoteHead)=>{
      sockets.add(remote);remote.once('close',()=>sockets.delete(remote));
      let headers = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`;
      for (let i=0; i<response.rawHeaders.length; i+=2) headers += `${response.rawHeaders[i]}: ${response.rawHeaders[i+1]}\r\n`;
      socket.write(headers+'\r\n');
      if(head.length)remote.write(head);if(remoteHead.length)socket.write(remoteHead);
      socket.pipe(remote).pipe(socket);socket.on('error',()=>remote.destroy());remote.on('error',()=>socket.destroy());socket.on('close',()=>remote.destroy());remote.on('close',()=>socket.destroy());
    });
    upstream.on('response',response=>{socket.end(`HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\n\r\n`);response.resume()});upstream.on('error',()=>socket.destroy());upstream.end();
  });
  return {server,launchURL,closeConnections:()=>{for(const socket of sockets)socket.destroy()}};
}
