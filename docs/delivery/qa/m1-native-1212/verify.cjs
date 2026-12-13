const fs=require('node:fs'),assert=require('node:assert/strict');
const names='persona allergens basket towson submitted countdown stale confirmed returned declined soldout price newprice peanut peanut-review recheck contradiction canceled isolation outage recovered before check anyway after checked arabic choice settled earn buyer history2 edit prompt removed fresh only'.split(' ');
const read=n=>fs.readFileSync(__dirname+'/'+n,'utf8');
const ui=n=>JSON.parse(read('native/'+n+'.json')).map(x=>x.text).join(' ').replace(/[\u2068\u2069]/g,'');
for(const n of names){
 assert.ok(ui(n).includes('auto12-825fca9b'),n);
 assert.ok(fs.statSync(__dirname+'/native/'+n+'.png').size>1000);
}
for(const [n,expected] of Object.entries({confirmed:'Charged $21.20',returned:'refunds: $0.00',declined:'Declined by the maker',peanut:'now lists: peanut',fresh:'egg, peanut',outage:'Send anyway',buyer:'Refunded · $21.20',settled:'You receive $16.80',earn:'You receive $0.00',only:'$23.32'}))assert.ok(ui(n).includes(expected),n);
for(const n of ['peanut-review','recheck'])assert.ok(!ui(n).includes('peanut'));
assert.ok(!ui('removed').includes('Ghorayeba'));
const rows=read('final-db.txt').trim().split(/\r?\n/);
assert.equal(rows.length,20);
assert.ok(rows[15].endsWith('|succeeded|2120')&&rows[16].endsWith('|settled|2120'));
assert.equal(rows.filter(x=>x.endsWith('|held|none')).length,3);
console.log(names.length+' native pairs, observed mismatches and final fixture counts verified');
