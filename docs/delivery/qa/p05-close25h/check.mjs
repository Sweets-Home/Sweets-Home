import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url)))
const build = 'fe5c66971c74c4736129e1bcf10536d684d9eab4'
const tree = 'add159f236e5222ac7d0377cbe2f533a96b90dd4'
function verify(r, extra) {
  for (const check of [r.baseline,r.candidate]) assert.equal(check.passed,22)
  assert.equal(r.candidate.tree,tree)
  assert.deepEqual(r.economics.map(x=>x.id).sort(),['A-basic','A-premium','B-basic','B-premium'])
  assert.deepEqual(extra.map(x=>x.plan).sort(),['basic','premium'])
  assert.equal(r.trust.length,4)
  assert.equal(r.samples.length,4)
  const records = r.economics.map(x=>{
    const t = r.trust.find(v=>v.id===x.id)
    for (const row of [x,t]) {
      assert.equal(row.build,build)
      assert.equal(row.tree,tree)
      assert.equal(row.status,'PASS')
    }
    const {orders,points,count,sum,recommended,scoreMembers,reviews} = t.observed
    const metrics = {orders,points,count,sum,recommended}
    assert.deepEqual(metrics,{orders:20,points:190000,count:10,sum:48,recommended:true})
    const checksums = r.samples.find(v=>v.id===x.id).checksums
    return {build,tree,environment:x.environment,...x.observed,metrics,scoreMembers,reviews,checksums}
  }).concat(extra)
  assert.equal(new Set(records.map(r=>r.environment.db)).size,6)
  for(const item of records){
    assert.equal(item.build,build)
    assert.equal(item.tree,tree)
    assert.equal(item.counts.sends,0)
    assert.equal(item.counts.allocations,3)
    const basic=item.plan==='basic'
    assert.equal(item.netMinor,basic?8500:8600)
    assert.deepEqual(item.adjustments.map(a=>[a.delta,a.bps,a.balance]),basic?[[200,1400,0],[-100,1500,0]]:[[400,1200,0],[-200,1400,0]])
    const fields=Object.keys(item)
    const facts=Object.fromEntries(fields.slice(fields.indexOf('pair'),fields.indexOf('checksums')).map(k=>[k,item[k]]))
    const digest=createHash('sha256').update(JSON.stringify(facts)).digest('hex')
    assert.deepEqual(item.checksums,[digest,digest,digest])
  }
}
const r=read('observations.json'),extra=read('concurrent.json')
verify(r,extra)
const negative=structuredClone(extra)
negative[0].adjustments.push(negative[0].adjustments[1])
assert.throws(()=>verify(r,negative),assert.AssertionError)
console.log('Checked 44 reported finance tests, 6 histories, 18 digest comparisons and rejection of a duplicate debit.')

const lines = name => readFileSync(new URL(name, import.meta.url), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
assert.equal(read('selected.json').flatMap(item => item.passed).length, 113)
const history = lines('founders/status.jsonl')
assert.deepEqual(history.filter(x => x.verb === 'POST').map(x => [x.http, x.drop, x.total, x.stars]),
  [[201,true,1,3],[201,false,1,3]])
assert(history.slice(1).every(x => x.total === 1 && x.stars === 3))
for (const name of ['founders/f25-first','founders/f25-restart','supplement/g25-first','supplement/g25-cold']) {
  const labels = read(name + '.json')
  for (const label of ['Verified purchase','★★★★★','Edit review']) assert(labels.includes(label))
}
const auth = lines('supplement/ref.jsonl').filter(row => row.path.startsWith('/v1/auth/'))
assert.deepEqual(auth.map(x => [x.path,x.status,x.count,x.A,x.B]),
  [['/v1/auth/signup',201,1,true,false],['/v1/auth/login',200,1,true,false]])
console.log('Verified 113 selected test names, one saved review after replay, cold restart labels and preserved signup attribution.')
