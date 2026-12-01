const https = require('https');
const fs = require('fs');
function get(u){return new Promise((res)=>{https.get(u,{headers:{'User-Agent':'curl/8'},timeout:30000},(r)=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res({status:r.statusCode,body:b}));}).on('error',e=>res({status:0,body:e.message}));});}
(async()=>{
  const r = await get('https://raw.githubusercontent.com/ChenyangGao/p115client/main/p115client/client.py');
  fs.writeFileSync('.ref/p115client-client.py', r.body, 'utf8');
  const i = r.body.indexOf('获取云下载配额信息');
  console.log(r.body.slice(i, i+2200));
})();
