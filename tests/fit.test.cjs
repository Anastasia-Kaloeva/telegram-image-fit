'use strict';
// node --test tests/fit.test.cjs
// Only the included demo and reference images are read. No Telegram account or image model.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {run,inspect}=require('../telegram-image-fit/scripts/fit.cjs');
const source=path.join(__dirname,'../examples/source.png');

async function destination(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tg-fit-check-'));
  const out=path.join(dir,'sample.png');
  t.after(async()=>{
    await fs.unlink(out).catch(e=>{if(e.code!=='ENOENT')throw e});
    await fs.rmdir(dir);
  });
  return out;
}
test('Prepare the original demo card without drawing, stretching or replacing the input',async t=>{
  const out=await destination(t);
  const bytes=await fs.readFile(source);
  const result=await run(source,out,{shape:'portrait',keep:'42,320,758,1180'});
  assert.deepEqual(result.cropAfterGap,{left:0,top:250,width:800,height:1000});
  assert.equal(result.shortenedBlankStrip,null);
  assert.deepEqual((await inspect(out)).size,[800,1000]);
  assert.deepEqual(await fs.readFile(source),bytes);
  await assert.rejects(run(source,out,{shape:'keep'}),/уже есть/);
});
test('Preserve the full image when the entire scene matters',async t=>{
  const out=await destination(t);
  await assert.rejects(run(source,out,{shape:'portrait'}),/не помещается/);
  const result=await run(source,out,{shape:'keep'});
  assert.deepEqual(result.size,[800,1500]);
  assert.ok(result.warnings.some(w=>w.includes('поля')));
});
test('Neither outpainting step is available by default',async t=>{
  const out=await destination(t);
  for (const settings of [{guide:true},{sides:'unused.png'}]) {
    await assert.rejects(run(source,out,settings),/Дорисовка отключена/);
    await assert.rejects(fs.stat(out),{code:'ENOENT'});
  }
});
test('A requested square keeps the selected region and requires no drawing',async t=>{
  const out=await destination(t);
  const result=await run(source,out,{shape:'square',keep:'42,400,758,1100'});
  assert.deepEqual(result.size,[800,800]);
  assert.deepEqual(result.cropAfterGap,{left:0,top:350,width:800,height:800});
});
test('Auto fits a slightly taller protected region without cutting it to 4:5',async t=>{
  const out=await destination(t);
  const result=await run(source,out,{shape:'auto',keep:'20,240,780,1260'});
  assert.deepEqual(result.size,[800,1020]);
  assert.equal(result.cropAfterGap.top,240);
});
test('Auto keeps a suitable landscape image in its original proportions',async t=>{
  const out=await destination(t);
  const input=path.resolve(__dirname,'../examples/telegram.png');
  const before=await inspect(input);
  assert.ok(before.size[0]>before.size[1]);
  const result=await run(input,out,{shape:'auto'});
  assert.deepEqual(result.size,before.size);
  assert.equal(result.cropAfterGap.left,0);
  assert.equal(result.cropAfterGap.top,0);
});
