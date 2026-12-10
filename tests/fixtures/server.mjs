// Two origins for the e2e suite: http://localhost:$E2E_FIXTURE_PORT (page, default 4100) and
// http://127.0.0.1:<that port + 1> (cross-origin iframe), each serving the same pages.

import http from 'node:http';
import { safetyPages } from './safety-pages.mjs';

export const FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT ?? 4100);
const SITE_A = `http://localhost:${FIXTURE_PORT}`;
const SITE_B = `http://127.0.0.1:${FIXTURE_PORT + 1}`;

const pages = {
  '/index.html': `<!doctype html><html><head><meta charset="utf-8"><title>Fixture Home</title>
<style>body{font-family:sans-serif;margin:20px}.drop{width:220px;height:60px;border:2px dashed #888;margin:8px 0}
.item{width:120px;padding:8px;background:#ddd;cursor:grab}iframe{border:1px solid #999;margin:6px 0}#spacer{height:2200px}</style></head><body>
<h1>Trang thử nghiệm</h1>
<p id="count">Đếm: 0</p>
<button id="inc" onclick="n=(window.n||0)+1;window.n=n;document.getElementById('count').textContent='Đếm: '+n">Tăng</button>
<label>Họ tên <input id="name"></label>
<label>Thành phố <select id="city"><option value="">--</option><option value="hn">Hà Nội</option><option value="hcm">Hồ Chí Minh</option></select></label>
<label><input type="checkbox" id="agree"> Đồng ý điều khoản</label>
<div id="editor" contenteditable="true" aria-label="Soạn thảo" style="border:1px solid #aaa;min-height:30px"></div>
<p id="keys">Phím: </p>
<button id="alert" onclick="document.getElementById('confirm-result').textContent = confirm('Bạn chắc chứ?') ? 'Xác nhận: có' : 'Xác nhận: không'">Hỏi xác nhận</button>
<p id="confirm-result"></p>
<custom-card></custom-card>
<div class="item" id="drag" draggable="true">Kéo tôi</div>
<div class="drop" id="drop" aria-label="Vùng thả" tabindex="0">Thả vào đây</div>
<p id="dropped"></p>
<input type="file" id="file" aria-label="Chọn file">
<p id="file-result"></p>
<iframe id="same" title="Khung cùng nguồn" src="/same.html" width="420" height="90"></iframe>
<iframe id="cross" title="Khung khác nguồn" src="${SITE_B}/cross.html" width="460" height="260"></iframe>
<div id="spacer"></div>
<p id="bottom">Đáy trang</p>
<script>
document.addEventListener('keydown',e=>{document.getElementById('keys').textContent='Phím: '+(e.ctrlKey?'Ctrl+':'')+(e.metaKey?'Meta+':'')+(e.shiftKey?'Shift+':'')+e.key});
const drag=document.getElementById('drag'),drop=document.getElementById('drop');
drag.addEventListener('dragstart',e=>e.dataTransfer.setData('text/plain','drag'));
drop.addEventListener('dragover',e=>e.preventDefault());
drop.addEventListener('drop',e=>{e.preventDefault();document.getElementById('dropped').textContent='Đã thả: '+e.dataTransfer.getData('text/plain')});
document.getElementById('file').addEventListener('change',async e=>{const f=e.target.files[0];document.getElementById('file-result').textContent='File: '+f.name+' = '+(await f.text())});
customElements.define('custom-card',class extends HTMLElement{constructor(){super();const r=this.attachShadow({mode:'closed'});
r.innerHTML='<div><button id="sb">Nút trong shadow</button><span id="ss"></span></div>';
r.getElementById('sb').onclick=()=>{r.getElementById('ss').textContent='Shadow OK'}}});
</script></body></html>`,
  // Asks "Leave site?" once the user (or an agent) has interacted with it, like an editor with unsaved changes.
  '/leave.html': `<!doctype html><meta charset="utf-8"><title>Unsaved editor</title><body>
<label>Ghi chú <input id="note"></label><button onclick="document.title='Edited'">Sửa</button>
<script>addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; });</script></body>`,
  '/console.html': `<!doctype html><meta charset="utf-8"><title>Console Page</title><body><script src="/console-app.js"></script></body>`,
  '/css.html': `<!doctype html><html><head><meta charset="utf-8"><title>CSS Page</title>
<link rel="stylesheet" href="/css-app.css">
<style>
.note { font-size: 20px; color: green; }
.btn { background-color: rgb(1, 2, 3); }
</style></head><body>
<button id="go" class="btn" style="margin: 10px">Go styled</button>
<p class="note">Ghi chú</p>
<iframe id="cssframe" title="Khung CSS" src="/css-frame.html" width="300" height="80"></iframe>
<div id="host"></div>
<button id="under" style="position:fixed;left:20px;top:300px;width:120px;height:40px;background-color:rgb(9, 9, 9)">Dưới lớp phủ</button>
<div id="cover" style="position:fixed;left:0;top:280px;width:400px;height:90px;background:rgba(255,255,255,.01);z-index:10"></div>
<script>
const r = document.getElementById('host').attachShadow({ mode: 'open' });
r.innerHTML = '<style>button { color: rgb(10, 20, 30); }</style><button id="sb">Nút shadow mở</button>';
</script></body></html>`,
  '/css-frame.html': `<!doctype html><meta charset="utf-8"><style>.inner { color: rgb(0, 128, 0); }</style><body><button class="inner">Nút trong khung</button></body>`,
  // Something always moving, so screencast frames keep coming.
  '/anim.html': `<!doctype html><meta charset="utf-8"><title>Animation</title><body style="margin:0">
<div id="box" style="width:120px;height:120px;background:#e33;position:absolute;left:0;top:60px"></div>
<button id="go" onclick="document.body.style.background='#cde'">Đổi nền</button>
<script>let x=0;(function f(){x=(x+7)%600;document.getElementById('box').style.left=x+'px';requestAnimationFrame(f)})()</script></body>`,
  // Random pixels every frame: GIFs of this page are huge, which exercises the size cap.
  '/noise.html': `<!doctype html><meta charset="utf-8"><title>Noise</title><body style="margin:0"><canvas id="c" width="1200" height="700"></canvas>
<script>const c=document.getElementById('c'),g=c.getContext('2d'),d=g.createImageData(1200,700);(function f(){for(let i=0;i<d.data.length;i+=4){d.data[i]=Math.random()*255;d.data[i+1]=Math.random()*255;d.data[i+2]=Math.random()*255;d.data[i+3]=255}g.putImageData(d,0,0);requestAnimationFrame(f)})()</script></body>`,
  '/same.html': `<!doctype html><meta charset="utf-8"><body><button onclick="this.nextElementSibling.textContent='Cùng nguồn OK'">Nút cùng nguồn</button><span></span></body>`,
  '/cross.html': `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif">
<h3>Form trong iframe</h3>
<label>Email trong iframe <input id="email" type="email"></label>
<button onclick="document.getElementById('out').textContent='Đã gửi: '+document.getElementById('email').value">Gửi iframe</button>
<p id="out"></p>
<iframe title="Khung lồng" src="${SITE_A}/nested.html" width="380" height="70"></iframe></body>`,
  // Google-Sheets-like page: a hosting page with the sheet in a cross-origin iframe; the
  // grid is a canvas, keys go to a hidden focused textarea, and a nested same-site
  // iframe holds a paint canvas.
  '/sheet-host.html': `<!doctype html><meta charset="utf-8"><title>Sheet Host</title><body style="margin:0;font-family:sans-serif">
<h2 style="margin:10px">Bảng tính nhúng</h2>
<iframe title="Bảng tính" src="${SITE_B}/sheet.html" width="680" height="560" style="border:1px solid #999;margin-left:30px"></iframe></body>`,
  '/sheet.html': `<!doctype html><meta charset="utf-8"><body style="margin:0;font-family:sans-serif">
<canvas id="grid" width="600" height="264" style="display:block;margin:12px"></canvas>
<textarea id="keys" aria-hidden="true" style="position:absolute;left:-9999px;top:0;opacity:0"></textarea>
<pre id="log" style="margin:0 12px;font-size:12px"></pre>
<iframe title="Khung vẽ" src="${SITE_A}/paint.html" width="420" height="190" style="margin:0 12px;border:1px solid #bbb"></iframe>
<script>
const C=6,R=10,W=100,H=24,cols='ABCDEF',data={};let sel=null;
const g=document.getElementById('grid'),ctx=g.getContext('2d'),keys=document.getElementById('keys'),log=document.getElementById('log');
function draw(){ctx.clearRect(0,0,g.width,g.height);ctx.font='13px sans-serif';
 for(let r=0;r<=R;r++)for(let c=0;c<=C;c++){const x=c*W,y=r*H;ctx.strokeStyle='#ccc';ctx.strokeRect(x+.5,y+.5,W,H);
  ctx.fillStyle='#333';if(r===0&&c>0)ctx.fillText(cols[c-1],x+45,y+16);else if(c===0&&r>0)ctx.fillText(String(r),x+45,y+16);
  else if(r>0&&c>0){const k=cols[c-1]+r;if(data[k])ctx.fillText(data[k],x+6,y+16);}}
 if(sel){ctx.strokeStyle='#1a73e8';ctx.lineWidth=2;ctx.strokeRect(sel.c*W+1,sel.r*H+1,W-2,H-2);ctx.lineWidth=1;}}
g.addEventListener('mousedown',e=>{const b=g.getBoundingClientRect();const c=Math.floor((e.clientX-b.left)/W),r=Math.floor((e.clientY-b.top)/H);
 if(c<1||r<1||c>C||r>R)return;sel={c,r};keys.value='';keys.focus();draw();log.textContent='Chọn ô '+cols[c-1]+r;e.preventDefault();});
keys.addEventListener('keydown',e=>{if(!sel)return;if(e.key==='Enter'){const k=cols[sel.c-1]+sel.r;data[k]=keys.value;log.textContent='Đã ghi '+k+' = '+keys.value;keys.value='';sel={c:sel.c,r:Math.min(R,sel.r+1)};draw();e.preventDefault();}});
draw();
</script></body>`,
  '/paint.html': `<!doctype html><meta charset="utf-8"><body style="margin:0;font-family:sans-serif">
<canvas id="paint" width="400" height="140" style="display:block;background:#fafafa"></canvas><p id="out" style="margin:4px 0;font-size:12px"></p>
<script>const c=document.getElementById('paint'),x=c.getContext('2d'),o=document.getElementById('out');let s=null;
c.addEventListener('mousedown',e=>{s=[e.offsetX,e.offsetY];o.textContent='Vẽ tại '+e.offsetX+','+e.offsetY;});
c.addEventListener('mouseup',e=>{if(s&&(Math.abs(e.offsetX-s[0])>20||Math.abs(e.offsetY-s[1])>20)){x.beginPath();x.moveTo(s[0],s[1]);x.lineTo(e.offsetX,e.offsetY);x.stroke();o.textContent='Kéo từ '+s[0]+','+s[1]+' đến '+e.offsetX+','+e.offsetY;}s=null;});
</script></body>`,
  // Structured content for browser_find / browser_extract / select / wait tests.
  '/data.html': `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>Data Page</title>
<meta name="description" content="Mô tả trang dữ liệu"><meta property="og:title" content="OG Dữ liệu">
<link rel="canonical" href="${SITE_A}/data.html"></head><body>
<h1>Bảng giá</h1><h2>Chi tiết sản phẩm</h2>
<a href="/index.html">Về trang chủ</a> <a href="https://example.com/x">Ví dụ ngoài</a>
<table><caption>Giá trái cây</caption><thead><tr><th>Tên</th><th>Giá</th></tr></thead>
<tbody><tr><td>Táo</td><td>10</td></tr><tr><td>Cam</td><td>20</td></tr></tbody></table>
<form name="order" action="/submit" method="post"><label>Email nhận hàng <input name="email" type="email" required></label>
<select name="size" aria-label="Cỡ"><option>S</option><option>M</option></select>
<label><input type="checkbox" name="gift"> Quà tặng</label></form>
<p id="para">Câu cần chọn nằm ở đây, đừng bỏ sót.</p>
<input id="paste-target" aria-label="Dán vào đây">
<iframe title="Khung dữ liệu" src="${SITE_B}/frame-data.html" width="400" height="80"></iframe>
<script>
setTimeout(()=>{const d=document.createElement('div');d.id='late';d.textContent='Đã tải xong';document.body.appendChild(d)},800);
setTimeout(()=>fetch('/slow.json').then(r=>r.text()).then(()=>{window.__done=true}),150);
</script></body></html>`,
  '/frame-data.html': `<!doctype html><meta charset="utf-8"><body><p>Mã khuyến mãi ẩn trong iframe</p><a href="/x">Liên kết trong khung</a></body>`,
  '/nested.html': `<!doctype html><meta charset="utf-8"><body><button onclick="this.nextElementSibling.textContent='Lồng OK'">Nút lồng</button><span></span></body>`,
};

Object.assign(pages, safetyPages(SITE_B));

function serve(port, host) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/slow.json') {
        // A request that stays in flight long enough for "network idle" waits to matter.
        setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'), 900);
        return;
      }
      if (pathname === '/api/echo' || pathname === '/api/fail') {
        // JSON the devtools-tools tests read back: request method, headers and body.
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const payload = JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
          res.writeHead(pathname === '/api/fail' ? 500 : 200, { 'content-type': 'application/json', 'x-fixture': 'yes' }).end(payload);
        });
        return;
      }
      if (pathname === '/console-app.js') {
        // Line numbers matter to the console tests: failHere throws on line 2, reportBoom logs on line 9.
        res.writeHead(200, { 'content-type': 'text/javascript' }).end(`function failHere() {
  throw new TypeError('x is undefined');
}
function middle() {
  failHere();
}
function outer() {
  middle();
}
function reportBoom() { console.error('boom happened'); }
function logStuff() {
  console.log('hello log');
  console.warn('careful now');
  console.info('fyi');
  for (let i = 0; i < 3; i++) console.log('repeat me');
}
`);
        return;
      }
      if (pathname === '/css-app.css') {
        // Line numbers matter to the css tests: .btn on line 1, #go on line 3.
        res.writeHead(200, { 'content-type': 'text/css' }).end(`.btn { color: rgb(255, 0, 0); padding: 4px; }

#go { color: rgb(0, 0, 255); }
`);
        return;
      }
      if (pathname === '/api/big') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n'));
        return;
      }
      if (pathname === '/img.gif') {
        // A 1x1 transparent GIF.
        res.writeHead(200, { 'content-type': 'image/gif' }).end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
        return;
      }
      const body = pages[pathname === '/' ? '/index.html' : pathname];
      if (!body) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    });
    server.listen(port, host, () => resolve(server));
  });
}

export async function startFixtures() {
  const a = await serve(FIXTURE_PORT, 'localhost');
  const b = await serve(FIXTURE_PORT + 1, '127.0.0.1');
  return { url: `${SITE_A}/index.html`, close: () => Promise.all([a, b].map((s) => new Promise((r) => s.close(r)))) };
}
