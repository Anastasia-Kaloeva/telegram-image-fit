#!/usr/bin/env node
'use strict';
// Offline geometry for one still photo in a Telegram post. No account or network.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { parseArgs } = require('node:util');

function getSharp() {
  const bundled = path.join(os.homedir(), '.cache', 'codex-runtimes',
    'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'sharp');
  for (const id of [bundled, 'sharp']) {
    try { return require(id); } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  throw Error('Нужен sharp из среды Codex или установленный локально. Скрипт ничего не скачивает.');
}
const sharp = getSharp();
const limits = { sd: 1280, hd: 2560 };
const maxPixels = 48000000;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
function check(test, why) { if (!test) throw Error(why); }
function tuple(s, count, label) {
  const parts = s.split(',');
  check(parts.length === count && parts.every(p => /^\d+$/.test(p) && Number.isSafeInteger(+p)),
    label + ' — нужны ' + count + ' целых координат через запятую.');
  return parts.map(Number);
}
function rect(str, bounds, label) {
  if (!str) return bounds.slice();
  const [l,t,r,b] = tuple(str, 4, label);
  check(l >= bounds[0] && t >= bounds[1] && l < r && t < b && r <= bounds[2] && b <= bounds[3],
    label + ' выходит за границы изображения или области.');
  return [l,t,r,b];
}
function decoded(bytes, w, h) {
  return sharp(bytes, { raw:{width:w, height:h, channels:3} });
}

// A hint for the agent, not a content detector. Compare both local changes
// and drift from the first row to reject lines, textures and strong gradients.
function quietRow(rgb,stride,y,first) {
  for (let i=y*stride; i<(y+1)*stride; ++i) {
    if (Math.abs(rgb[i]-rgb[i-stride])>12 ||
        (i%stride>=3 && Math.abs(rgb[i]-rgb[i-3])>12) ||
        Math.abs(rgb[i]-rgb[first*stride+i%stride])>24) return false;
  }
  return true;
}
function flatBands(rgb,w,h) {
  const bands=[];
  let start=1;
  for(let y=1;y<h;y++) {
    if(y===h-1 || !quietRow(rgb,3*w,y,start)) {
      if(y-start>=Math.max(32,h*0.02))bands.push([start,y]);
      start=y+1;
    }
  }
  return bands;
}
// Shrink only an explicitly selected blank horizontal strip. Other rows
// are copied 1:1, including text and faces.
async function tighten(rgb, width, height, from, to, left) {
  check(from > 0 && to < height && left >= 2 && left < to-from, 'Проверь границы пустого интервала.');
  const stride = 3*width;
  for (let y=from;y<to;y++)
    check(quietRow(rgb,stride,y,from),'В выбранном промежутке есть детали или перепад цвета. Сокращение отменено.');
  const strip = await decoded(rgb.subarray(from*stride,to*stride),width,to-from)
    .resize(width,left,{fit:'fill',kernel:'lanczos3'}).raw().toBuffer();
  return Buffer.concat([rgb.subarray(0,from*stride),strip,rgb.subarray(to*stride)]);
}

// Bounds use half-open pixel coordinates in the visually oriented source.
// The keep rectangle is a hard constraint. A portrait may expand a little
// beyond 4:5, but we deliberately leave headroom above the Desktop 3:4 limit.
function geometry(w,h,keep,shape) {
  const [l,t,r,b]=keep;
  let cw=w, ch=h;
  if (shape==='square') cw=ch=Math.min(w,h);
  if (shape==='portrait') {
    if (w*5 >= h*4) cw=Math.round(h*4/5);
    else ch=Math.round(w*5/4);
  }
  if (shape==='auto' && w/h<0.8) {
    const desired=Math.round(w*5/4);
    const maxH=Math.min(h,Math.floor(w*1.30));
    ch=Math.min(maxH,Math.max(desired,b-t));
  }
  if (shape==='auto' && w>3*h) cw=3*h;
  check(cw>=1 && ch>=1 && r-l<=cw && b-t<=ch,
    'Важная область не помещается. Сохрани кадр через --shape keep и предупреди о возможных полях. Для длинной инструкции подойдут фрагменты через --area.');
  const left=clamp(Math.round((l+r-cw)/2),0,w-cw);
  const top=clamp(Math.round((t+b-ch)/2),0,h-ch);
  const extraY = Math.max(0, ch-cw);
  const safe = t>=top+Math.ceil(extraY/2) && b<=top+ch-Math.ceil(extraY/2);
  return { crop:{left,top,width:cw,height:ch}, fitsCenteredVerticalTrim:safe };
}
function dims(w,h,limit) {
  const factor=Math.min(1,limit/Math.max(w,h));
  return [Math.max(1,Math.round(w*factor)),Math.max(1,Math.round(h*factor))];
}

async function exclusive(name, bytes) {
  await fs.mkdir(path.dirname(name),{recursive:true});
  await fs.writeFile(name,bytes,{flag:'wx'});
}
function animatedPng(src) {
  for(let pos=8;pos+12<=src.length;pos+=12+src.readUInt32BE(pos)) {
    const type=src.toString('ascii',pos+4,pos+8);
    if(type==='acTL') return true;
    if(type==='IDAT' || type==='IEND') return false;
  }
  return false;
}
async function readImage(input) {
  const stat=await fs.stat(input);
  check(stat.isFile() && stat.size<=100*1024*1024,'Нужен обычный файл до 100 МБ.');
  const src=await fs.readFile(input);
  const img=sharp(src,{limitInputPixels:maxPixels,failOn:'error'});
  const meta=await img.metadata();
  check(['jpeg','png','webp','gif','heif','tiff','avif'].includes(meta.format),
    'Нужен статичный растровый файл. Попробуй JPG или PNG.');
  check((meta.pages||1)===1 && !(meta.format==='png' && animatedPng(src)),
    'Найдено несколько кадров. Сохранять только первый кадр без согласования нельзя.');
  const ow=meta.autoOrient?.width ?? (meta.orientation>=5?meta.height:meta.width);
  const oh=meta.autoOrient?.height ?? (meta.orientation>=5?meta.width:meta.height);
  check(ow>0 && oh>0 && ow*oh<=maxPixels,'Слишком большой исходник.');
  return {src,img,meta,ow,oh};
}
const opaque=(img,matte)=>img.autoOrient().toColourspace('srgb').flatten({background:matte}).removeAlpha();
// Local, two-step alternative for a tall scene that cannot be cropped.
// The square guide has neutral gutters. An edited copy supplies ONLY the
// sides, with a narrow, smooth transition into the original at each seam.
async function sideCanvas(img,area,settings,output) {
  const [left,top,right,bottom]=area;
  const w=right-left,h=bottom-top,x0=Math.floor((h-w)/2);
  check(h>w+1 && h*h<=maxPixels,'Для бокового расширения нужен вертикальный кадр с допустимым размером холста.');
  check(/\.png$/i.test(output) && !settings.keep && !settings.gap &&
    !settings.quality && !settings.shape && !settings.preview,
    'Для промежуточного квадрата укажи выходной PNG и при необходимости только --area. Формат и качество выбери при экспорте.');
  check(!(settings.guide && settings.sides),'Сначала создай шаблон, затем отдельно подставь дорисованные края.');
  const original=await opaque(img,settings.matte||'#ffffff')
    .extract({left,top,width:w,height:h}).raw().toBuffer();
  let canvas,feather=0;
  if(settings.guide) {
    canvas=Buffer.alloc(h*h*3,217);
  } else {
    const side=await readImage(settings.sides);
    check(side.ow===side.oh,'Нужна квадратная версия исходного шаблона.');
    canvas=await opaque(side.img,'#ffffff').resize(h,h,{kernel:'lanczos3'}).raw().toBuffer();
    // Reject a shifted or unrelated background before compositing. A small
    // error is only a sanity check; inspect the join at full resolution too.
    let delta=0, count=0;
    for(let y=0;y<h;y+=3)for(let x=0;x<w;x+=3) {
      const source=(y*w+x)*3, dest=(y*h+x+x0)*3;
      for(let c=0;c<3;c++) delta+=Math.abs(original[source+c]-canvas[dest+c]);
      count+=3;
    }
    check(delta/count<20,'Центр слишком отличается от оригинала. Проверь масштаб и положение фона.');
    // A guide (including one with just one side filled) is not an edit.
    for (const [a,b] of [[0,x0],[x0+w,h]]) {
      let filled=0, samples=0;
      const step=Math.max(1,Math.floor((b-a)/48));
      for (let y=0;y<h;y+=3) for (let x=a;x<b;x+=step) {
        const i=(y*h+x)*3;
        if (Math.max(...[0,1,2].map(c=>Math.abs(canvas[i+c]-217)))>5) filled++;
        samples++;
      }
      check(filled>samples*0.02,'В шаблоне осталось серое поле. Нужна версия с заполненными краями.');
    }
    feather=Math.min(32,Math.floor(w*0.03));
  }
  for(let y=0;y<h;y++) {
    const srcRow=y*w*3,dstRow=(y*h+x0)*3;
    original.copy(canvas,dstRow+feather*3,srcRow+feather*3,srcRow+(w-feather)*3);
    for(let j=0;j<feather;j++) {
      const t=(j+1)/(feather+1), weight=t*t*(3-2*t);
      for(const x of [j,w-1-j]) for(let c=0;c<3;c++) {
        const i=dstRow+3*x+c;
        canvas[i]=Math.round(weight*original[srcRow+3*x+c]+(1-weight)*canvas[i]);
      }
    }
  }
  await exclusive(output,await decoded(canvas,h,h).png().toBuffer());
  return {stage:settings.guide?'guide-only':'source-restored',output:path.resolve(output),
    area,size:[h,h],sourceX:x0,transitionWidth:feather,unchangedX:[x0+feather,x0+w-feather]};
}
async function inspect(input) {
  const {img,meta,ow,oh}=await readImage(input);
  const rgb=await opaque(img,'#ffffff').raw().toBuffer();
  const ratio=ow/oh;
  return {size:[ow,oh],format:meta.format,alpha:meta.hasAlpha,ratio:+ratio.toFixed(4),
    maxPortraitHeight:Math.round(ow*1.25),squareSide:Math.min(ow,oh),
    needsFraming:ratio<1/1.30 || ratio>3,
    flatBandsToReview:flatBands(rgb,ow,oh),
    note:'Координаты y с нуля, конец не включен. Проверь каждый участок глазами.'};
}
async function run(input,output,settings={}) {
  const {shape='auto', quality='hd', preview, matte='#ffffff'}=settings;
  const extending=Boolean(settings.guide || settings.sides);
  if(extending) check(settings['allow-outpaint']===true,
    'Дорисовка отключена. Для подготовки шаблона и подстановки краев нужна прямая просьба пользователя о дорисовке этого фото.');
  else check(!settings['allow-outpaint'],'При обычном кадрировании не указывай --allow-outpaint.');
  check(['auto','square','portrait','keep'].includes(shape),'Неизвестный формат кадра.');
  check(quality==='hd'||quality==='sd','Качество — hd или sd.');
  check(/^#[\da-f]{6}$/i.test(matte),'Цвет фона — #rrggbb.');
  check(/\.(jpe?g|png)$/i.test(output),'Выбери расширение .jpg или .png.');
  check(!preview || /\.png$/i.test(preview),'Для превью укажи путь с расширением .png.');
  const paths=[input,output,preview,settings.sides].filter(Boolean).map(p=>path.resolve(p).toLowerCase());
  check(new Set(paths).size===paths.length,'Выбери разные пути для оригинала, результата и превью.');
  for(const name of [output,preview].filter(Boolean)) {
    const exists=await fs.lstat(name).catch(e=>{if(e.code!=='ENOENT')throw e;});
    check(!exists,'Файл уже есть. Укажи новое имя — '+name);
  }
  const {src,img,meta,ow,oh}=await readImage(input);
  const area=rect(settings.area,[0,0,ow,oh],'--area');
  if(extending) return sideCanvas(img,area,settings,output);
  const keep=rect(settings.keep,area,'--keep');
  const [x,y,right,bottom]=area;
  const w=right-x;
  let h=bottom-y;
  let gap=null;
  if(settings.gap) {
    const [a,b,n]=tuple(settings.gap,3,'--gap');
    check(a>y && b<bottom && n>1 && b-a>n, 'Сокращать можно только часть пустого участка внутри кадра.');
    check(![keep[1],keep[3]].some(z=>z>a && z<b),'Граница важной области внутри промежутка.');
    gap=[a-y,b-y,n];
    h-=b-a-n;
    for (const i of [1,3]) if(keep[i]>=b) keep[i]-=b-a-n;
  }
  const local=[keep[0]-x,keep[1]-y,keep[2]-x,keep[3]-y];
  const {crop,fitsCenteredVerticalTrim}=geometry(w,h,local,shape);
  const [width,height]=dims(crop.width,crop.height,limits[quality]);
  const jpeg=!/\.png$/i.test(output);
  const unchanged=!settings.area && !gap && width===ow && height===oh;
  const copy=unchanged && !meta.hasAlpha && !meta.orientation && !meta.exif && !meta.xmp &&
    !meta.iptc && !meta.comments?.length && !meta.hasProfile && meta.space==='srgb' &&
    meta.format==='jpeg' && jpeg && meta.isProgressive;
  let bytes;
  if(copy) bytes=src;
  else {
    let pipe=opaque(img,matte);
    if(gap) {
      const rgb=await pipe.extract({left:x,top:y,width:w,height:bottom-y}).raw().toBuffer();
      const compact=await tighten(rgb,w,bottom-y,...gap);
      pipe=decoded(compact,w,h).extract(crop);
    } else {
      pipe=pipe.extract({...crop,left:x+crop.left,top:y+crop.top});
    }
    if(width!==crop.width || height!==crop.height)
      pipe.resize({width:limits[quality],height:limits[quality],fit:'inside',withoutEnlargement:true,kernel:'lanczos3'});
    bytes=await (jpeg
      ? pipe.jpeg({quality:95,chromaSubsampling:'4:4:4',progressive:true,optimiseCoding:true})
      : pipe.png({compressionLevel:9})).toBuffer();
  }
  const checkFile=await sharp(bytes).metadata();
  check(checkFile.width===width && checkFile.height===height && !checkFile.hasAlpha,
    'Размер или прозрачность результата отличаются от ожидаемых.');
  const thumb=preview && await sharp(bytes).resize({width:430,withoutEnlargement:true,kernel:'lanczos3'}).png().toBuffer();
  await exclusive(output,bytes);
  if(thumb) await exclusive(preview,thumb);
  const warnings=[];
  if(!fitsCenteredVerticalTrim) warnings.push('Если клиент обрежет до квадрата по центру, проверь края важной области.');
  if(width/height<0.76 || width/height>3) warnings.push('Необычные пропорции. В ленте возможны поля или мелкие детали.');
  if(width<430) warnings.push('Маленький исходник. Новых деталей при увеличении не появится.');
  if(meta.hasAlpha) warnings.push('Прозрачные участки на фоне '+matte+'. Проверь контраст.');
  return {original:[ow,oh],area,shortenedBlankStrip:gap?settings.gap:null,
    cropAfterGap:crop,quality,output:path.resolve(output),size:[width,height],bytes:bytes.length,
    originalJpegCopied:copy,preview:preview?path.resolve(preview):undefined,
    fitsCenteredVerticalTrim,warnings};
}

module.exports={run,geometry,dims,inspect};
if(require.main===module) (async()=>{
  const {positionals,values}=parseArgs({allowPositionals:true,options:{
    ...Object.fromEntries(['shape','quality','keep','area','gap','preview','matte','sides'].map(k=>[k,{type:'string'}])),
    help:{type:'boolean'},inspect:{type:'boolean'},guide:{type:'boolean'},'allow-outpaint':{type:'boolean'}
  }});
  const help='node fit.cjs INPUT OUTPUT.jpg|.png [--shape auto|square|portrait|keep] [--keep left,top,right,bottom] [--area left,top,right,bottom] [--gap top,bottom,remaining] [--quality hd|sd] [--matte #rrggbb] [--preview check.png]';
  if(values.help)return console.log('node fit.cjs --inspect INPUT\n'+help+
    '\nТолько по прямой просьбе пользователя о дорисовке этого изображения'+
    '\nnode fit.cjs INPUT STAGE.png [--area L,T,R,B] (--guide | --sides EXPANDED.png) --allow-outpaint');
  if(values.inspect) {
    check(positionals.length===1,'node fit.cjs --inspect INPUT');
    return console.log(JSON.stringify(await inspect(positionals[0]),null,2));
  }
  check(positionals.length===2,help);
  console.log(JSON.stringify(await run(...positionals,values),null,2));
})().catch(err=>{console.error(err.message); process.exitCode=1;});
