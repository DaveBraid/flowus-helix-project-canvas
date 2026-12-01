import test from 'node:test';
import assert from 'node:assert/strict';
import { stageNumbers, numberedTitle, reconcileNumbers } from '../server/numbering.mjs';
const graph = (ids, pairs) => ({ nodes: ids.map(([id, number]) => ({id,number,createdTime:number.padStart(12,'0')})), edges:pairs.map(([source,target])=>({source,target})) });
test('旧项目标记不再豁免，分支与合流使用当前编号规则',()=>{
 const g=graph([['a','1'],['b','2'],['c','3'],['d','4']],[['a','b'],['a','c'],['b','d'],['c','d']]);
 g.legacyNumbering=true;
 assert.deepEqual([...stageNumbers(g)], [['a','1'],['b','1·1'],['c','2·1'],['d','2']]);
 g.nodes=g.nodes.filter(n=>n.id!=='c');g.edges=g.edges.filter(e=>e.source!=='c'&&e.target!=='c');
 assert.deepEqual([...stageNumbers(g)], [['a','1'],['b','2'],['d','3']]);
});
test('固定创建顺序重编，再次计算不变化，循环拒绝',()=>{
 const g=graph([['a','1'],['b','2.2'],['c','2.1'],['d','6']],[['a','b'],['a','c'],['b','d'],['c','d']]);
 g.legacyNumbering=true;
 const n=stageNumbers(g);assert.equal(n.get('c'),'1·1');assert.equal(n.get('b'),'2·1');
 g.nodes.forEach(x=>x.number=n.get(x.id));assert.deepEqual(stageNumbers(g),n);
 g.edges.push({source:'d',target:'a'});assert.throws(()=>stageNumbers(g),/循环/);
});
test('主干单独编号，分支推进保留路径，子分岔新增层级并重置阶段',()=>{
 const g=graph(
  [['a','1'],['b','2'],['c','3'],['d','4'],['e','5'],['f','6'],['g','7'],['h','8'],['i','9'],['j','10']],
  [['a','b'],['b','d'],['b','c'],['c','e'],['d','g'],['d','f'],['g','h'],['h','j'],['h','i']]
 );
 const numbers=stageNumbers(g);
 assert.deepEqual(Object.fromEntries(numbers), {
  a:'1', b:'2', c:'1·1', d:'2·1', e:'1·2', f:'2.1·1', g:'2.2·1', h:'2.2·2', i:'2.2.1·1', j:'2.2.2·1'
 });
 g.nodes.reverse().forEach(node=>{node.number=numbers.get(node.id)});
 assert.deepEqual(stageNumbers(g),numbers);
});
test('多起点推进、主线嵌套分叉与合流，跨主线来源进入统一 M', () => {
 const names = ['a','b','c','a2','a3','a4','a31','a32','a33','a5','b2','m','m2','mf1','mf2','m3','m4'];
 const g = graph(names.map((id,i) => [id,String(i+1)]), [
   ['a','a2'],['a2','a3'],['a2','a4'],['a3','a31'],['a3','a32'],['a31','a33'],['a32','a33'],
   ['a33','a5'],['a4','a5'],['b','b2'],['a5','m'],['b2','m'],['m','m2'],['m2','mf1'],['m2','mf2'],
   ['mf1','m3'],['mf2','m3'],['m3','m4'],['c','m4'],
 ]);
 const expected = {a:'A1',b:'B1',c:'C1',a2:'A2',a3:'A1·1',a4:'A2·1',a31:'A1.1·1',a32:'A1.2·1',a33:'A1·2',a5:'A3',
   b2:'B2',m:'M1',m2:'M2',mf1:'M1·1',mf2:'M2·1',m3:'M3',m4:'M4'};
 assert.deepEqual(Object.fromEntries(stageNumbers(g)),expected);
 g.nodes.reverse(); g.edges.reverse();
 assert.deepEqual(Object.fromEntries(stageNumbers(g)),expected);
});
test('起点按时间与 ID 排序，跳过 M 并在 Z 后分配 AA、AB', () => {
 const g=graph(Array.from({length:28}, (_,i)=>[String(i).padStart(2,'0'),'1']).reverse(),[]);
 const values=[...stageNumbers(g).values()];
 assert.deepEqual(values.slice(11,14), ['L1','N1','O1']);
 assert.deepEqual(values.slice(24,28), ['Z1','AA1','AB1','AC1']);
});
test('连贯的 N2 前缀可替换，编号公式保留字母和分支点', () => {
 for (const code of ['A1','A1·1','AA2.1·3','M1']) {
   const title = code + '. 实验';
   assert.equal(title.replace(/ .*/, '').replace(/[.]$/, ''),code);
   assert.equal(numberedTitle([{text:{content:title}}], 'B2').map(part=>part.text.content).join(''),'B2. 实验');
 }
});
test('四条子分支合流回到共同分支，后续分叉沿用下一组编号',()=>{
 const names = ['root','other','online','design','a','b','c','d','review','next1','next2','wrap'];
 const g = graph(names.map((id, i) => [id, String(i+1)]), [
  ['root','other'], ['root','online'], ['online','design'],
  ...['a','b','c','d'].flatMap(id=>[['design',id],[id,'review']]),
  ['review','next1'], ['review','next2'], ['next1','wrap'], ['next2','wrap'], ['other','wrap']
 ]);
 const expected = {
  root:'1', other:'1·1', online:'2·1', design:'2·2', a:'2.1·1', b:'2.2·1', c:'2.3·1', d:'2.4·1',
  review:'2·3', next1:'2.5·1', next2:'2.6·1', wrap:'2'
 };
 const numbers = stageNumbers(g);
 assert.deepEqual(Object.fromEntries(numbers), expected);
 assert.equal(new Set(numbers.values()).size, names.length);
 g.nodes.reverse();
 g.edges.reverse();
 assert.deepEqual(stageNumbers(g), numbers);
});
test('合流的直接依赖没有把同一条推进线误判为分支',()=>{
 const g = graph([['a','1'],['b','2'],['c','3']],[['a','b'],['a','c'],['b','c']]);
 assert.deepEqual(Object.fromEntries(stageNumbers(g)), {a:'1',b:'2',c:'3'});
});
test('刷新根据多来源关系同步直接下级，只写变更并保留原来源', async () => {
  const graphState = {
    ...graph([['a','1'],['b','2'],['c','3'],['d','4']], [['a','b'],['a','c'],['b','d'],['c','d']]),
    databaseId: 'db',
    childLinks: { propertyId:'child-field', records:{a:['c'],b:[],c:['d'],d:['a']} },
  };
  const titles = stageNumbers(graphState);
  for (const node of graphState.nodes) node.title = titles.get(node.id) + '. 实验';
  const writes = [];
  const projects = { cache:new Map(), ttl:1000, invalidate() {}, load:async()=>structuredClone(graphState),
    api:{request:async(method, path, body, revision)=>{
      const id = path.split('/').at(-1);
      if (method === 'GET') return { etag:'current-version',data:{parent:{database_id:'db'},properties:{
        标题:{type:'title',title:[{text:{content:graphState.nodes.find(node=>node.id===id).title}}]},
        下级实验:{id:'child-field',type:'relation',relation:graphState.childLinks.records[id].map(id=>({id}))},
      }} };
      assert.equal(revision,'current-version');
      assert.deepEqual(Object.keys(body.properties),['下级实验']);
      writes.push(id);
      graphState.childLinks.records[id] = body.properties.下级实验.relation.map(item=>item.id);
    }}
  };
  const first = await reconcileNumbers(projects,'example');
  assert.equal(first.changed,0);
  assert.equal(first.changedChildren,3);
  assert.deepEqual(first.graph.childLinks.records,{a:['b','c'],b:['d'],c:['d'],d:[]});
  assert.deepEqual(writes,['a','b','d']);
  assert.equal((await reconcileNumbers(projects,'example')).graph.edges.length,4);
  assert.deepEqual(writes,['a','b','d']);
});
test('标题前缀分片、1a和无编号标题；正文格式保留',()=>{
 const title=[{type:'text',text:{content:'1'},plain_text:'1'},{type:'text',text:{content:'a. 实验'},plain_text:'a. 实验',annotations:{bold:true}}];
 const result=numberedTitle(title,'2.1');assert.equal(result.map(x=>x.text.content).join(''),'2.1. 实验');assert.equal(result[1].annotations.bold,true);assert.equal(title[1].text.content,'a. 实验');
 assert.equal(numberedTitle([{text:{content:'实验'}}],'1').map(x=>x.text.content).join(''),'1. 实验');
 for(const title of ['3.1·2. 实验','3.1 · 2. 实验']) {
  assert.equal(numberedTitle([{text:{content:title}}],'3.1·3').map(x=>x.text.content).join(''),'3.1·3. 实验');
 }
});
test('重编遇并发标题变化不写；只用当前页面ETag写标题',async()=>{
 let storedTitle='9. 实验';const writes=[];const p={load:async()=>({databaseId:'db',...graph([['a','9']],[]),nodes:[{id:'a',number:'9',title:storedTitle}]}),cache:new Map(),invalidate:()=>{},api:{request:async(method,path,body,rev)=>{
 if(method==='GET')return {data:{parent:{database_id:'db'},properties:{Name:{id:'title',type:'title',title:[{text:{content:'9. 实验'}}]}}},etag:'v1'};
 writes.push({body,rev});storedTitle=body.properties.Name.title.map(x=>x.text.content).join('');return {};
 }}};
 let approval;
 await assert.rejects(reconcileNumbers(p,'test'),error => Boolean(approval = error.details?.numberingPreview?.token));
 assert.equal(writes.length,0);
 assert.equal((await reconcileNumbers(p,'test',{approval})).changed,1);assert.equal(writes[0].rev,'v1');assert.deepEqual(Object.keys(writes[0].body.properties),['Name']);
 storedTitle='8. 实验';p.api.request=async()=>({data:{parent:{database_id:'db'},properties:{Name:{type:'title',title:[{text:{content:'用户改名'}}]}}},etag:'v2'});
 let latest;
 await assert.rejects(reconcileNumbers(p,'test',{approval}),error => Boolean(latest = error.details?.numberingPreview?.token));
 await assert.rejects(reconcileNumbers(p,'test',{approval:latest}),/已变化/);
 assert.equal(writes.length,1);
});

test('部分写入失败不改变后续顺序；多组并行分支编号不重复',()=>{
 const g=graph([['a','9'],['b','2'],['c','5']],[['a','b'],['b','c']]);const before=stageNumbers(g);
 g.nodes[0].number=before.get('a');assert.deepEqual(stageNumbers(g),before);
 const nested=graph([['a','1'],['b','2'],['c','3'],['d','4'],['e','5'],['f','6'],['g','7']],[['a','b'],['a','c'],['b','d'],['b','e'],['c','f'],['c','g']]);
 const codes=[...stageNumbers(nested).values()];assert.equal(new Set(codes).size,codes.length);
});
test('原始来源在图外时失败关闭，包括目标在回收站的旧关联',async()=>{
 const p={load:async()=>({databaseId:'db',nodes:[{id:'a',title:'1. 实验',number:'1',sourceIds:['deleted']}],edges:[],missingRelations:1}),
   api:{request:async()=>assert.fail('熔断前不执行页面访问或写入')}};
 await assert.rejects(reconcileNumbers(p,'test'),/表外/);
});
