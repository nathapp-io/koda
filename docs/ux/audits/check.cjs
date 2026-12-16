// Run with Node 22+ from any directory. Check the index against individual feature trackers.
const fs = require('node:fs')
const path = require('node:path')
const local = name => path.resolve(__dirname, name)
const plan = fs.readFileSync(local('MASTER-PLAN.md'), 'utf8')
const rows = plan.split('\n').filter(line => /^\| \d+ \|/.test(line))
const pages = new Set(fs.globSync('**/*.vue', {cwd:local('../../../apps/web/pages')}))
const ids = new Set()
const states = {Queued:0,Active:0,Reviewed:0,Fixing:0,Retest:0,Verified:0,Blocked:0}
const errors = []
const totals = [0,0,0,0,0]
for (const line of rows) {
  const fields = line.split('|').slice(1,-1).map(s=>s.trim())
  const [id,feature,files,,state,open,score] = fields
  if (fields.length!==7 || ids.has(id)) errors.push('Invalid or duplicate row '+id)
  ids.add(id)
  if (!Object.hasOwn(states,state)) errors.push('Invalid state '+id)
  else states[state]++
  if (state!=='Queued') {
    const report = feature.match(/\]\(([^)]+\/AUDIT\.md)\)/)?.[1]
    if (!report?.startsWith(id+'-') || !fs.existsSync(local(report))) errors.push('Missing or mismatched tracker '+id)
    else {
      const body = fs.readFileSync(local(report),'utf8')
      const seen = new Set(), counts = [0,0,0,0,0]
      for (const heading of body.split('\n').filter(line=>/^### \d+-/.test(line))) {
        const match = heading.match(/^### (\d+-\d+) · P([0-4])\b/)
        if (!match || !match[1].startsWith(id+'-') || seen.has(match[1])) {
          errors.push('Check finding '+heading)
          continue
        }
        seen.add(match[1])
        if (!heading.endsWith(' · Closed')) counts[Number(match[2])]++
      }
      if (open!==counts.join('/')) errors.push(id+' expected open counts '+counts.join('/'))
      counts.forEach((n,i)=>totals[i]+=n)
    }
  }
  if (state==='Verified' && (!/^0\/0\/\d+\/\d+\/\d+$/.test(open) || !(+score>=90 && +score<=100))) errors.push('Verification gate failed '+id)
  if (files!=='—') for (const stem of files.split(/\s+/)) {
    const file = stem.replace(/^P\//,'[project]/')+'.vue'
    if (!pages.delete(file)) errors.push('Duplicate or unknown page '+file)
  }
}
if (states.Active>1 || !rows.length) errors.push('Check active feature count or table format')
for (const page of pages) errors.push('Unassigned page '+page)
console.log(rows.length,'features',states)
console.log('Open findings P0–P4',totals.join('/'))
if (errors.length) { console.error(errors.join('\n')); process.exitCode=1 }
else console.log('All page files assigned exactly once.')
