// Check artifact integrity independently of product outcomes.
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const read=f=>JSON.parse(fs.readFileSync(path.join(__dirname,f),'utf8')).results
const widths=[320,390,768,1280,1440]
let visits=0,captures=0,restricted=0
for(let n=9;n<=47;n++){
  const rows=read(n+'.json')
  const urls=[...new Set(rows.map(r=>r.url))]
  assert.ok(urls.length)
  for(const [i,url] of urls.entries()){
    const cases=rows.filter(r=>r.url===url)
    assert.deepEqual(cases.map(r=>r.width).sort((a,b)=>a-b),widths)
    for(const r of cases){
      assert.equal(r.id,n)
      assert.ok(r.text&&r.after&&r.meta&&r.axe&&!r.issue,n+' '+url+' '+r.issue)
      assert.ok(!r.errors.some(e=>/TypeError|ReferenceError|SyntaxError/.test(e)),url)
      assert.notEqual(r.clicked,false,url)
      assert.equal(r.lang,[320,1280].includes(r.width)?'zh':'en')
      assert.equal(r.meta.theme,r.lang==='zh'?'dark':'light')
      visits++
      if([390,1440].includes(r.width)){
        const png=fs.readFileSync(path.join(__dirname,n+'-'+i+'-'+r.width+'.png'))
        assert.equal(png.readUInt32BE(16),r.width)
        captures++
      }
    }
  }
  if(![36,37,38,47].includes(n)){
    const denied=read('restricted-'+n+'.json')
    assert.deepEqual(denied.map(r=>r.url),urls)
    for(const r of denied){
      assert.ok(r.text&&r.enabled&&r.disabled&&!r.issue,'Restricted '+r.url)
      restricted++
    }
  }
}
console.log({visits,restricted,captures})
