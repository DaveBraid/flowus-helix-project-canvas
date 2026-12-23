import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createApp } from '../server/index.mjs';
import { Projects, ServiceError } from '../server/flowus.mjs';
import { richText } from '../server/experiments.mjs';
import { Headless } from '../server/headless.mjs';
import { initialize, openReceipts } from '../server/receipts.mjs';

const id = n => '00000000-1111-4111-8111-' + String(n).padStart(12, '0');
const root = id(900);
const [projectId, db, stage, start, finish, a] = [1,2,3,4,5,6].map(id);
const keys = { projectId, requestId: 'demo-request-0001' };
const input = { ...keys, title: '温度验证', template: 'stage', sourceIds: [a] };
const heading = text => ({ id: text, type: 'heading_1', heading_1: { rich_text: [richText(text)] } });
const para = text => ({ type: 'paragraph', paragraph: { rich_text: [richText(text)] } });
const ordinary = () => [heading('本阶段问题聚焦'), heading('下一阶段聚焦问题'), para('保留'), para('')];
const rel = (key, ids = []) => ({ id: key, type: 'relation', relation: ids.map(id => ({ id })) });
const title = text => ({ type: 'title', title: [richText(text)] });
const etag = page => 'W/"' + page.last_edited_time + '"';
const errorCode = code => error => error.details?.code === code;

// 仅模拟 FlowUs 网络边界。真正执行项目解析、分页字段校验、复制、协调和磁盘凭据。
function fixture(t) {
  const dir = mkdtempSync(tmpdir() + '/helix-machine-');
  const path = dir + '/requests.db';
  initialize(path);
  let journal;
  t.after(() => { journal.close(); rmSync(dir, { recursive: true }); });
  const token = randomBytes(32).toString('hex');
  const scope = { slug: 'demo', actions: ['capabilities','graph','plan','commit','status','recover'], renumber: true };
  const config = { tokenHash: createHash('sha256').update(token).digest('hex'), scopes: { [projectId]: scope },
    templates: { try_start: start, try_finish: finish } };
  const pages = new Map([projectId, stage, start, finish].map(id => [id, { id, last_edited_time: '1' }]));
  Object.assign(pages.get(projectId), { parent:{database_id:root}, properties:{'项目 URL 名':{type:'rich_text',rich_text:[richText('demo')]}} });
  const blocks = new Map([[stage, ordinary()], [start, [heading('Helix Try Start'), para('保密的整页内容')]],
    [finish, [heading('Helix Try Finish')]]]);
  const rows = [];
  const schema = { id: db, parent: { page_id: projectId }, properties: { 实验内容: { type: 'title' },
    来源实验: { ...rel('from'), relation: { database_id: db } }, 下级实验: { ...rel('to'), relation: { database_id: db } } } };
  function add(name, parents = [], body = ordinary()) {
    const key = id(6 + rows.length);
    const page = { id: key, created_time: key, last_edited_time: '1', parent: { database_id: db },
      properties: { 实验内容: title(name), 来源实验: rel('from', parents), 下级实验: rel('to') } };
    pages.set(key, page); rows.push(page); blocks.set(key, structuredClone(body));
    for (const p of parents) pages.get(p).properties.下级实验.relation.push({ id: key });
    return key;
  }
  add('1. 起点');
  const f = { rows, blocks, pages, schema, config, scope, add, writes: [], token, dir, copies: 0 };
  const api = {
    async all(method, path) {
      if (path === '/databases/' + root + '/query') return [structuredClone(pages.get(projectId))];
      if (path === '/databases/' + db + '/query') {
        if (f.delay && !--f.delay) rows[0].properties.下级实验 = rel('to', [rows[1].id]);
        return structuredClone(rows);
      }
      if (path === '/blocks/' + projectId + '/children') return [{ type: 'child_database', id: db }];
      if (path.startsWith('/blocks/')) return structuredClone(blocks.get(path.split('/')[2]));
      throw Error(path);
    },
    async request(method, path, body, revision) {
      const [, kind, key, tail] = path.split('/');
      if (path === '/databases/' + db && method === 'GET') return { data: structuredClone(schema) };
      const page = pages.get(key);
      const result = () => ({ data: structuredClone(page), etag: etag(page) });
      if (method === 'GET' && kind === 'pages') return result();
      f.writes.push({ key, method, body });
      if (tail === 'duplicate') {
        f.copies++;
        if (f.loss === 'before') throw new ServiceError(503);
        const copy = add(body.title, [], blocks.get(key));
        if (f.loss === 'after') throw new ServiceError(503);
        return { data: { id: copy, duplicated_from: key } };
      }
      assert.equal(method, 'PATCH');
      if (kind === 'blocks') {
        const list = blocks.get(key);
        const offset = list.findIndex(b => b.id === body.after);
        assert.ok(offset >= 0);
        list.splice(offset + 1, 0, ...body.children);
        if (f.loss === 'quote') throw new ServiceError(503);
        return { data: { results: body.children } };
      }
      assert.equal(revision, etag(page));
      if (f.loss === 'reverse' && body.properties.下级实验) throw new ServiceError(503);
      for (const [field, value] of Object.entries(body.properties)) Object.assign(page.properties[field], value);
      page.last_edited_time += '1';
      if (f.loss === 'properties' && body.properties.来源实验) throw new ServiceError(503);
      return result();
    },
  };
  f.restart = () => {
    journal?.close();
    journal = openReceipts(path);
    f.projects = new Projects(api, { database: root, templateId: stage });
    f.machine = new Headless(f.projects, config, journal);
  };
  f.restart();
  f.call = (action, data = input) => f.machine.handle(action, data);
  f.create = async data => f.call('commit', { ...data, approval: (await f.call('plan', data)).approval });
  f.listen = async () => {
    const server = createApp({ machine: f.machine, origin: 'http://localhost', projects: f.projects, auth: { fromRequest: () => null } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  };
  return f;
}

test('真实 CLI → HTTP → 模拟 FlowUs，预演、提交、查询、重放', async t => {
  const f = fixture(t);
  const url = await f.listen();
  const file = f.dir + '/token';
  writeFileSync(file, f.token, { mode: 0o600 });
  async function cli(action, body) {
    const child = spawn(process.execPath, ['ops/helix.mjs', action], {
      env: { HELIX_URL: url, HELIX_TOKEN_FILE: file } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.end(JSON.stringify(body));
    const [exit] = await once(child, 'close');
    assert.equal(exit, 0, out);
    assert.ok(!out.includes(f.token));
    const result = JSON.parse(out);
    t.diagnostic([action, result.state, result.number, result.nodeId, 'copies=' + f.copies].join(' '));
    return result;
  }
  assert.equal((await cli('capabilities', { projectId })).version, 1);
  assert.equal((await cli('graph', { projectId })).nodes.length, 1);
  assert.equal((await cli('status', keys)).state, 'not_submitted');
  const plan = await cli('plan', input);
  assert.equal(plan.number, '2');
  assert.equal(f.writes.length, 0);
  const approved = { ...input, approval: plan.approval };
  const result = await cli('commit', approved);
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.rows[0].properties.下级实验.relation, [{ id: result.nodeId }]);
  assert.deepEqual(await cli('status', keys), result);
  assert.deepEqual(await cli('commit', approved), result);
  assert.equal(f.copies, 1);
});

test('补第二分支必须授权精确改号，保留旧标题内容', async t => {
  const f = fixture(t);
  const b = f.add('2. Alpha 2', [a]);
  const plan = await f.call('plan');
  assert.equal(plan.number, '2·1');
  assert.equal(plan.changes[0].newTitle, '1·1. Alpha 2');
  await assert.rejects(f.call('commit'), errorCode('STALE_PLAN'));
  f.scope.renumber = false;
  await assert.rejects(f.create(input), errorCode('RENUMBER_FORBIDDEN'));
  assert.equal(f.writes.length, 0);
  f.scope.renumber = true;
  assert.equal((await f.create(input)).state, 'completed');
  assert.equal(f.pages.get(b).properties.实验内容.title.at(-1).plain_text, 'Alpha 2');
});

test('旧编号漂移不能捎带批准', async t => {
  const f = fixture(t);
  f.add('99. 旧实验', [a]);
  const plan = await f.call('plan');
  assert.equal(plan.existing.length, 1);
  assert.equal(plan.canCommit, false);
  await assert.rejects(f.create(input), errorCode('EXISTING_DRIFT'));
  assert.equal(f.writes.length, 0);
});

test('零来源新起点和跨起点合并，同线双亲合并', async t => {
  const f = fixture(t);
  const root = await f.create({ ...input, sourceIds: [] });
  assert.equal(root.number, 'B-1');
  assert.equal(root.state, 'completed');
  assert.equal((await f.create({ ...input, requestId: 'demo-request-0002', sourceIds: [a,root.nodeId] })).number, 'M-1');
  const g = fixture(t);
  const b = g.add('1·1. 左', [a]), c = g.add('2·1. 右', [a]);
  const merge = await g.create({ ...input, sourceIds: [b,c] });
  assert.equal(merge.number, '2');
  assert.equal(merge.state, 'completed');
});

test('普通 → Start → 普通，多来源 Finish 保留链接，不扩散整页', async t => {
  const f = fixture(t);
  const s = await f.create({ ...input, template: 'try_start' });
  assert.equal(s.state, 'completed');
  assert.equal(f.blocks.get(s.nodeId)[1].children.length, 1);
  const n = await f.create({ ...input, requestId: 'demo-request-0002', sourceIds: [s.nodeId] });
  assert.equal(n.state, 'completed');
  const quote = f.blocks.get(n.nodeId)[1];
  assert.equal(quote.children, undefined);
  assert.ok(quote.quote.rich_text[0].href.includes(s.nodeId));
  const end = await f.create({ ...input, template: 'try_finish', requestId: 'demo-request-0003', sourceIds: [n.nodeId,s.nodeId] });
  assert.equal(end.state, 'completed');
  assert.equal(f.blocks.get(end.nodeId).filter(b => b.type === 'quote').length, 2);
});

test('特殊模板缺失只阻断该类型，普通模板或普通来源缺栏拒绝', async t => {
  const f = fixture(t);
  f.machine.templates.try_start = undefined;
  await assert.rejects(f.call('plan', { ...input, template: 'try_start' }), errorCode('TEMPLATE_UNCONFIGURED'));
  assert.equal((await f.call('plan')).number, '2');
  for (const key of [a,stage]) {
    f.blocks.set(key, []);
    await assert.rejects(f.call('plan'), errorCode('INVALID_TEMPLATE_OR_SOURCE'));
    f.blocks.set(key, ordinary());
  }
  assert.equal(f.writes.length, 0);
});

for (const change of ['source','template','project','params','title','relation']) test('确认失效 ' + change, async t => {
  const f = fixture(t);
  const b = f.add('2. 后续', [a]);
  const { approval } = await f.call('plan');
  const data = { ...input, approval };
  if (change === 'params') data.title += '修改';
  if (change === 'title') f.rows[1].properties.实验内容 = title('2. 手改');
  if (change === 'relation') f.pages.get(b).properties.来源实验 = rel('from');
  if (['source','template','project'].includes(change)) f.pages.get({ source:a, template:stage, project:projectId }[change]).last_edited_time += '1';
  await assert.rejects(f.call('commit', data), errorCode('STALE_PLAN'));
  assert.equal(f.writes.length, 0);
});

test('同项目画布锁、并发重入和过期的另一请求', async t => {
  const f = fixture(t);
  const other = { ...input, requestId: 'demo-request-0002' };
  const commit = { ...input, approval: (await f.call('plan')).approval };
  const second = { ...other, approval: (await f.call('plan', other)).approval };
  const lock = f.projects.withMutation('demo', async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.writes.length, 0);
  });
  const [,r1,r2] = await Promise.all([lock,f.call('commit', commit), f.call('commit', commit),
    assert.rejects(f.call('commit', second), errorCode('STALE_PLAN'))]);
  assert.equal(r1.nodeId, r2.nodeId);
  assert.equal(f.copies, 1);
  f.restart();
  await assert.rejects(f.call('commit', { ...commit, title: '另一请求' }), errorCode('REQUEST_MISMATCH'));
  assert.deepEqual(await f.call('commit', commit), r1);
});

for (const loss of ['before','after','quote','properties','reverse']) test('超时和服务重启 ' + loss, async t => {
  const f = fixture(t);
  f.loss = loss;
  const result = await f.create(input);
  assert.equal(result.state, ['before','after'].includes(loss) ? 'unknown' : 'partial');
  if (result.state === 'partial') assert.equal(result.nodeId, id(7));
  f.restart();
  f.loss = null;
  assert.deepEqual(await f.call('status', keys), result);
  const recovered = await f.call('recover', keys);
  assert.equal(recovered.state, loss === 'before' ? 'unknown' : 'completed', JSON.stringify(recovered));
  if (loss !== 'before') assert.equal(f.blocks.get(recovered.nodeId).filter(b => b.type === 'quote').length, 1);
  assert.deepEqual(await f.call('commit'), recovered);
  assert.equal(f.copies, 1);
});

test('原生配对延迟仅等待和复核', async t => {
  const f = fixture(t);
  f.schema.properties.来源实验.relation.synced_property_id = 'to';
  const result = await f.create(input);
  assert.equal(result.code, 'PAIR_PENDING');
  f.delay = 3;
  assert.equal((await f.call('recover', keys)).state, 'completed');
  assert.ok(!f.writes.some(w => w.body.properties?.下级实验));
});

test('拒绝越权项目、操作、浏览器身份与外表来源', async t => {
  const f = fixture(t);
  const url = await f.listen();
  for (const headers of [{}, { authorization: 'Bearer ' + f.token, cookie: 'session=demo' },
    { authorization: 'Bearer ' + f.token, origin: url }]) {
    const res = await fetch(url + '/machine/v1/commit', { method:'POST', headers });
    assert.equal(res.status, 401);
  }
  await assert.rejects(f.call('plan', { ...input, projectId: db }), errorCode('FORBIDDEN'));
  await assert.rejects(f.call('delete'), errorCode('FORBIDDEN'));
  await assert.rejects(f.call('plan', { ...input, sourceIds: [db] }), { status:400 });
  f.scope.actions = ['graph'];
  await assert.rejects(f.call('commit'), errorCode('FORBIDDEN'));
  assert.equal(f.writes.length, 0);
});

test('协调期间人工改名不被旧确认覆盖', async t => {
  const f = fixture(t);
  f.add('2. 保留原名', [a]);
  f.loss = 'reverse';
  const result = await f.create(input);
  assert.equal(result.state, 'partial');
  const before = f.writes.length;
  f.rows[1].properties.实验内容 = title('2. 人工修改');
  f.loss = null;
  f.restart();
  const retry = await f.call('recover', keys);
  assert.equal(retry.code, 'GRAPH_CHANGED');
  assert.equal(retry.nodeId, result.nodeId);
  assert.equal(f.writes.length, before);
});

test('简写改指其他项目、账本缺失都不能继续', async t => {
  const f = fixture(t);
  f.pages.get(projectId).id = db;
  await assert.rejects(f.call('plan'), errorCode('PROJECT_CHANGED'));
  assert.equal(f.writes.length, 0);
  assert.throws(() => openReceipts(f.dir + '/missing.db'));
  assert.throws(() => initialize(f.dir + '/requests.db'));
});

test('旧计划恢复前模板已换版，不能写入已复制的页', async t => {
  const f = fixture(t);
  f.loss = 'after';
  await f.create(input);
  f.pages.get(stage).last_edited_time += '1';
  const result = await f.call('recover', keys);
  assert.equal(result.code, 'COPY_CHANGED');
  assert.equal(result.nodeId, id(7));
  assert.equal(f.writes.length, 1);
});

test('机器接口默认关闭，机器认证不通往浏览器 API', async t => {
  const f = fixture(t);
  f.machine = undefined;
  const url = await f.listen();
  const headers = { authorization: 'Bearer ' + f.token };
  const disabled = await fetch(url + '/machine/v1/plan', { method:'POST', headers });
  assert.equal(disabled.status, 404);
  const denied = await fetch(url + '/api/projects/demo/experiments', { method:'POST', headers });
  assert.equal(denied.status, 403);
});

test('已有下级不一致先停写，恢复时也不清除外部新增的下级', async t => {
  const f = fixture(t);
  f.rows[0].properties.下级实验 = rel('to', [id(99)]);
  await assert.rejects(f.call('plan'), errorCode('EXISTING_LINK_DRIFT'));
  assert.equal(f.writes.length, 0);
  f.rows[0].properties.下级实验 = rel('to');
  f.loss = 'reverse';
  await f.create(input);
  f.rows[0].properties.下级实验 = rel('to', [id(99)]);
  f.loss = null;
  const count = f.writes.length;
  assert.equal((await f.call('recover', keys)).code, 'GRAPH_CHANGED');
  assert.equal(f.writes.length, count);
});

function dynamic(f) {
  f.config.databaseScope = { actions: f.scope.actions, renumber:true };
  f.config.scopes = {};
  f.restart();
}
test('总表实时授权、新增、改名、撤销与回执重放', async t => {
  const f = fixture(t);
  const old = await f.create(input);
  dynamic(f);
  const page = f.pages.get(projectId);
  const original = f.projects.api.all;
  let present = false;
  f.projects.api.all = async (...args) => !present && args[1] === '/databases/' + root + '/query' ? [] : original(...args);
  await assert.rejects(f.call('capabilities',{projectId}),errorCode('FORBIDDEN'));
  present = true;
  assert.equal((await f.call('capabilities',{projectId})).renumber,true);
  page.properties['项目 URL 名'].rich_text = [richText('renamed')];
  assert.deepEqual(await f.call('status', keys),old);
  assert.deepEqual(await f.call('recover', keys),old);
  assert.equal((await f.call('graph',{projectId})).databaseId,db);
  await assert.rejects(f.call('graph',{projectId,slug:'demo'}),errorCode('INVALID_INPUT'));
  for (const field of ['archived','in_trash']) {
    page[field] = true;
    await assert.rejects(f.call('status', keys),errorCode('FORBIDDEN'));
    delete page[field];
  }
  page.parent.database_id = id(901);
  for (const action of f.scope.actions) {
    const data = ['graph','capabilities'].includes(action) ? {projectId} : ['status','recover'].includes(action) ? keys : input;
    await assert.rejects(f.call(action,data),errorCode('FORBIDDEN'));
  }
  assert.equal(f.copies,1);
});

test('总表授权不能绕过浏览器限制或例外，拒绝伪造归属', async t => {
  const f = fixture(t);
  dynamic(f);
  f.projects.allowed = [id(123)];
  await assert.rejects(f.call('graph',{projectId}),{status:404});
  f.projects.allowed = [];
  await assert.rejects(f.call('graph',{projectId:db}),errorCode('FORBIDDEN'));
  await assert.rejects(f.call('plan',{...input,sourceIds:[id(123)]}),{status:400});
  f.config.scopes[projectId] = {actions:[]};
  await assert.rejects(f.call('graph',{projectId}),errorCode('FORBIDDEN'));
  f.config.databaseScope.renumber = false;
  f.config.scopes[projectId] = {actions:['capabilities','graph'],renumber:true};
  assert.equal((await f.call('capabilities',{projectId})).renumber,false);
  f.rows[0].parent.database_id = id(123);
  await assert.rejects(f.call('graph',{projectId}),{status:409});
  assert.equal(f.writes.length,0);
});

test('跨项目或跨表请求回执拒绝，旧版部分成功可恢复',async t=>{
  const f=fixture(t);
  f.loss='reverse';
  const result=await f.create(input);
  dynamic(f);
  f.loss=null;
  const saved=f.machine.receipts.get(keys.requestId);
  for(const field of ['projectId','databaseId','requestId']){
    const get=f.machine.receipts.get;
    f.machine.receipts.get=()=>({...saved,[field]:id(800)});
    await assert.rejects(f.call('recover',keys),errorCode('REQUEST_MISMATCH'));
    f.machine.receipts.get=get;
  }
  f.machine.receipts.save(saved);
  const recovered=await f.call('recover',keys);
  assert.equal(recovered.state,'completed');
  assert.equal(recovered.nodeId,result.nodeId);
  assert.equal(f.copies,1);
});
