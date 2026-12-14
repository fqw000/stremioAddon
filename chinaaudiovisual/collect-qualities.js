'use strict';
// 全量采集点播多清晰度：遍历 column/subject 接口，按 videoId 建 qualities 索引
const core = require('./lib/cnav-core.js');
const fs = require('fs');
const OUT = 'stremio/qualities.json';
const COLS = ['27','28','29','33','34','35','36','327','329','334','345','350'];
const SUBS = ['14400','14404','14406','14419','14462'];
const RANK = { OD:5, UHD:5, '4K':5, HQ:4.5, HD:4, SQ:4, SD:3, LD:2 };

const sleep = ms => new Promise(r=>setTimeout(r,ms));
function walkAssets(arr, cb){
  for(const it of arr||[]){
    if(it.mediaAsset) cb(it.mediaAsset);
    const mas=(it.subject&&it.subject.mediaAssets)||[];
    for(const m of mas) cb(m);
  }
}
function collectFromAsset(m, idx){
  const av=m.aliVodInfo;
  if(!av||!av.playInfos||!av.playInfos.length) return;
  // videoId 优先，否则从任一 playURL 提取
  let vid=av.videoId||'';
  const valid=av.playInfos.filter(p=>p.playURL);
  if(!valid.length) return;
  if(!vid){const m0=String(valid[0].playURL).match(/vod\.chinaaudiovisual\.cn\/([0-9a-f]+)\//);if(m0)vid=m0[1];}
  if(!vid) return;
  const qs={};
  for(const p of valid){
    const def=p.definition||'SD';
    qs[def]={definition:def,url:String(p.playURL).split('?')[0],format:p.format||'mp4',
      width:p.width||0,height:p.height||0,bitrate:Math.round(Number(p.bitrate)||0)};
  }
  if(!idx[vid]||Object.keys(qs).length>Object.keys(idx[vid]).length) idx[vid]=qs;
}
(async()=>{
  const t=await core.apiCall('', '/web/user/getVisitor', {}, {noToken:true});
  const token=t.json&&t.json.data&&t.json.data.token;
  if(!token){console.error('token 失败',t.text);process.exit(1);}
  const idx={};
  let reqs=0,fails=0;
  async function crawl(path,key,id){
    let cursor=0,page=0;
    for(;;){
      const r=await core.apiCall(token,path,{[key]:id,cursor,size:50},{timeout:12000,retries:1});
      reqs++;
      if(!r.json||r.json.success===false||!r.json.data||r.json.code===400){fails++;break;}
      const arr=Array.isArray(r.json.data)?r.json.data:[];
      walkAssets(arr,m=>collectFromAsset(m,idx));
      page++; cursor=r.json.nextCursor||(cursor+arr.length);
      if(!r.json.hasnext||!arr.length||page>200) break;
      await sleep(120);
    }
  }
  for(const id of COLS){ await crawl('/column/getColumnAllPager','columnId',id); console.error('column',id,'done, idx=',Object.keys(idx).length); }
  for(const id of SUBS){ await crawl('/subject/getSubjectPager','subjectId',id); console.error('subject',id,'done, idx=',Object.keys(idx).length); }
  fs.writeFileSync(OUT, JSON.stringify({generated:new Date().toISOString(),reqs,fails,videoCount:Object.keys(idx).length,qualities:idx},null,0));
  console.error('完成：请求',reqs,'失败',fails,'videoId',Object.keys(idx).length,'→',OUT);
})().catch(e=>{console.error(e);process.exit(1);});
