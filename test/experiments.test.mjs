import test from 'node:test';
import assert from 'node:assert/strict';
import { Projects, FlowUs, ServiceError } from '../server/flowus.mjs';
import { stageNumbers } from '../server/numbering.mjs';
import { pendingExperimentTitle, richText } from '../server/experiments.mjs';

const ids = Array.from({ length: 8 }, (_, i) => `${i + 1}`.repeat(8) + '-1111-4111-8111-' + `${i + 1}`.repeat(12));
const [projectId, dbId, templateId, a, b, c, createdId, foreignId] = ids;
const time = '2026-10-26T01:00:00.000Z'; const revision = `W/"${time}"`;
const heading = (text, n = 1) => ({ id: `heading-${text}`, type: `heading_${n}`, [`heading_${n}`]: { rich_text: [richText(text)], color: 'default' } });
const paragraph = text => ({ id: text, type: 'paragraph', paragraph: { rich_text: [richText(text)], color: 'default' } });
function fixture() {
  const calls = []; let postFailure; let appendResponseLost = false; let currentProject = projectId;
  const graph = { project: { id: projectId }, databaseId: dbId, nodes: [a, b, c].map((id, i) => ({ id, title: `实验 ${i}`, number: `${i + 1}`, revision, sourceIds: [] })), edges: [{ source: a, target: b }] };
  const db = { id: dbId, properties: { 实验内容: { type: 'title' }, 来源实验: { type: 'relation', relation: { database_id: dbId } }, 状态: { type: 'select', select: { options: [{ name: '计划中' }, { name: '进行中' }] } }, 编号: { type: 'formula' } } };
  const template = [heading('本阶段问题聚焦'), heading('计划行动'), { type: 'to_do', to_do: { rich_text: [], checked: false } }, heading('下一阶段聚焦问题')];
  const bodies = new Map([a, b].map(id => [id, [heading('记录'), paragraph('不继承的旧结果'), heading('下一阶段聚焦问题'), paragraph(`聚焦-${id}`), heading('附录'), paragraph('不继承的附录')]]));
  const pages = new Map([a, b, c].map(id => [id, { id, parent: { database_id: dbId }, last_edited_time: time }]));
  pages.set(templateId, { id: templateId, last_edited_time: time });
  function canonicalize() {
    const numbers = stageNumbers(graph);
    for (const node of graph.nodes) {
      node.number = numbers.get(node.id);
      node.title = node.number + '. 实验';
      node.sourceIds = graph.edges.filter(edge => edge.target === node.id).map(edge => edge.source);
      pages.get(node.id).properties = { 实验内容: { type:'title', title:[richText(node.title)] },
        来源实验: { type:'relation', relation:node.sourceIds.map(id => ({ id })) } };
    }
  }
  canonicalize();
  const api = {
    all: async (method, path) => {
      calls.push({ method, path });
      const id = path.match(/^\/blocks\/([^/]+)\/children$/)?.[1];
      if (id === templateId) return structuredClone(template);
      if (bodies.has(id)) return structuredClone(bodies.get(id));
      throw new Error(`Unexpected read: ${path}`);
    },
    request: async (method, path, body, etag, idempotencyKey) => {
      calls.push({ method, path, body: structuredClone(body), etag, idempotencyKey });
      if (method === 'GET' && path === `/databases/${dbId}`) return { data: structuredClone(db) };
      if (method === 'GET' && path.startsWith('/pages/')) return { data: structuredClone(pages.get(path.split('/').at(-1))), etag: revision };
      if (method === 'POST' && path === '/pages/' + templateId + '/duplicate') {
        if (postFailure === 'before') throw new ServiceError(503, 'Connection lost before receipt');
        pages.set(createdId, { id: createdId, parent: { database_id: dbId }, last_edited_time: time, created_time: time,
          properties: { 实验内容: { type: 'title', title: [richText(body.title)] } } });
        bodies.set(createdId, structuredClone(template).map((block, index) => ({ ...block, id: 'copy-' + index })));
        if (postFailure === 'after') throw new ServiceError(503, 'Duplicate response lost');
        return { data: { id: createdId, duplicated_from: templateId } };
      }
      if (method === 'PATCH' && path === '/blocks/' + createdId + '/children') {
        const blocks = bodies.get(createdId);
        const after = blocks.findIndex(block => block.id === body.after);
        assert.notEqual(after, -1);
        const added = body.children.map((block, index) => ({ ...structuredClone(block), id: 'quote-' + index }));
        blocks.splice(after + 1, 0, ...added);
        if (appendResponseLost) throw new ServiceError(503, 'Append response lost');
        return { data: { results: added } };
      }
      if (method === 'PATCH' && path === '/pages/' + createdId) {
        const page = pages.get(createdId);
        Object.assign(page.properties, structuredClone(body.properties));
        const node = { id:createdId, title:page.properties.实验内容.title[0].plain_text,
          createdTime:time, revision, sourceIds:page.properties.来源实验.relation.map(item => item.id) };
        node.number = node.title.split(' ')[0].slice(0,-1);
        graph.nodes.push(node);
        graph.edges.push(...node.sourceIds.map(source => ({ source, target:createdId })));
        return { data: structuredClone(page), etag: 'W/"updated"' };
      }
      if (method === 'PATCH' && path.startsWith('/pages/')) {
        const id = path.split('/').at(-1), page = pages.get(id), node = graph.nodes.find(item => item.id === id);
        Object.assign(page.properties, structuredClone(body.properties));
        if (body.properties.实验内容) {
          node.title = body.properties.实验内容.title.map(item => item.plain_text).join('');
          node.number = node.title.split(' ')[0].slice(0,-1);
        }
        if (body.properties.来源实验) {
          node.sourceIds = body.properties.来源实验.relation.map(item => item.id);
          graph.edges = graph.edges.filter(edge => edge.target !== id).concat(node.sourceIds.map(source => ({ source, target:id })));
        }
        return { data:structuredClone(page), etag: 'W/"updated"' };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const projects = new Projects(api, { templateId });
  projects.load = async () => ({
    ...structuredClone(graph), databaseSchema: structuredClone(db),
    pendingCopies: [...pages.values()].map(page => ({ id: page.id, title: pendingExperimentTitle(page) })).filter(copy => copy.title),
  });
  projects.resolve = async () => ({ id: currentProject });
  return { projects, calls, graph, template, bodies, pages, db, canonicalize,
    failPost: (when = 'before') => { postFailure = when; },
    loseAppendResponse: () => { appendResponseLost = true; },
    moveProject: () => { currentProject = foreignId; } };
}
const input = { title: '合并后的实验', sourceIds: [b, a], requestId: 'create-request-id-0001' };
const append = calls => calls.find(c => c.method === 'PATCH' && c.path === '/blocks/' + createdId + '/children');
const save = calls => calls.find(c => c.method === 'PATCH' && c.path === '/pages/' + createdId);

test('原生复制模板并把全部来源引述插入副本标题后，最后写关联和状态', async () => {
  const { projects, calls } = fixture();
  const result = await projects.createExperiment('test', input);
  assert.equal(result.nodeId, createdId);
  const posts = calls.filter(call => call.method === 'POST'); assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/pages/' + templateId + '/duplicate');
  assert.equal(posts[0].body.parent_id, dbId);
  assert.match(posts[0].body.title, /^Helix 新建中 [0-9a-f]{64}$/);
  const body = append(calls).body;
  assert.equal(body.after, 'copy-0');
  assert.deepEqual(body.children.map(child => child.type), ['quote', 'quote']);
  assert.equal(body.children[0].quote.rich_text[0].text.link.url.startsWith('https://flowus.cn/' + a + '#'), true);
  assert.equal(body.children[0].children[0].paragraph.rich_text[0].plain_text, '聚焦-' + a);
  assert.equal(body.children[1].children[0].paragraph.rich_text[0].plain_text, '聚焦-' + b);
  assert.equal(JSON.stringify(body).includes('不继承的旧结果'), false);
  assert.equal(JSON.stringify(body).includes('不继承的附录'), false);
  assert.deepEqual(Object.keys(save(calls).body.properties).sort(), ['实验内容', '来源实验', '状态'].sort());
  assert.equal(save(calls).etag, revision);
  assert.ok(calls.indexOf(save(calls)) > calls.indexOf(append(calls)));
});
test('分别清理每个来源的文末空段和软换行，保留中间空段、链接与上游原文', async () => {
  const f = fixture();
  const linked = richText('问题一\n问题二\r\n', 'https://example.com');
  const tail = paragraph('末段');
  tail.paragraph.rich_text = [linked, richText('\n ')];
  f.bodies.get(a).splice(4, 0, paragraph(''), tail, paragraph('  '), paragraph(''));
  f.bodies.get(b).splice(3, 1, { type: 'paragraph', paragraph: { rich_text: [] } });
  const original = structuredClone(f.bodies.get(a));
  await f.projects.createExperiment('test', input);
  const [first, second] = append(f.calls).body.children;
  assert.equal(first.children.length, 3);
  assert.equal(first.children[1].paragraph.rich_text[0].plain_text, '');
  assert.deepEqual(first.children[2].paragraph.rich_text, [richText('问题一\n问题二', 'https://example.com')]);
  assert.equal(second.type, 'quote');
  assert.equal(second.children, undefined);
  assert.deepEqual(f.bodies.get(a), original);
});

test('单来源没有尾部空行时保留原文和末尾空格', async () => {
  const f = fixture();
  f.bodies.get(b).splice(3, 1, paragraph('原文  '));
  await f.projects.createExperiment('test', { ...input, sourceIds: [b] });
  assert.deepEqual(append(f.calls).body.children[0].children[0].paragraph.rich_text, [richText('原文  ')]);
});

test('末尾空段若包含子块，保留整段和子块', async () => {
  const f = fixture();
  f.bodies.get(b).splice(4, 0, { ...paragraph(''), id: 'parent', has_children: true }, paragraph(''));
  f.bodies.set('parent', [paragraph('子块')]);
  await f.projects.createExperiment('test', { ...input, sourceIds: [b] });
  const content = append(f.calls).body.children[0].children;
  assert.equal(content.length, 2);
  assert.equal(content[1].children[0].paragraph.rich_text[0].plain_text, '子块');
});

test('新建实验继承来源附件和模板媒体，内部文件仅写入稳定引用', async () => {
  const f = fixture();
  const file = { oss_name: 'oss/test/focus.png', size: 94853 };
  const caption = [richText('聚焦问题截图')];
  f.bodies.get(a).splice(4, 0, { type: 'file', file: { type: 'file', caption,
    file: { ...file, url: 'https://example.com/temporary', expiry_time: time } } });
  const image = { type: 'external', external: { url: 'https://example.com/template.png' }, caption_align: 'center' };
  f.template.push({ type: 'image', image });

  await f.projects.createExperiment('test', input);
  assert.deepEqual(append(f.calls).body.children[0].children[1].file, { type: 'file', file, caption });
  assert.deepEqual(f.bodies.get(createdId).at(-1).image, image);
});

test('同一请求并发和成功重试不重复创建，改变内容409', async () => {
  const { projects, calls } = fixture();
  const values = await Promise.all([projects.createExperiment('test', input), projects.createExperiment('test', input)]);
  const { graphPatch, ...created } = values[0];
  assert.deepEqual(created, values[1]);
  await projects.createExperiment('test', input); assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  await assert.rejects(projects.createExperiment('test', { ...input, title: '不同内容' }), { status: 409 });
});
/** 从 409 响应取得服务器实际预览，验证确认前只读。 */
async function previewBefore(run, calls) {
  const writes = () => calls.filter(call => ['POST', 'PATCH'].includes(call.method)).length;
  const start = writes();
  let preview;
  await assert.rejects(run(), error => Boolean(preview = error.details?.numberingPreview));
  assert.equal(writes(), start);
  return preview;
}

test('新增第二个起点先确认旧标题，再原生复制并跳过空引述', async () => {
  const f = fixture();
  f.graph.edges.push({ source:a, target:c });
  f.canonicalize();
  const payload = { ...input, sourceIds:[] };
  const preview = await previewBefore(() => f.projects.createExperiment('test', payload), f.calls);
  assert.equal(preview.changes.length, 3);
  assert.deepEqual(preview.changes[0], {id:a, oldNumber:'1', oldTitle:'1. 实验', newNumber:'A-1', newTitle:'A-1. 实验'});
  const result = await f.projects.createExperiment('test', { ...payload, approval:preview.token });
  assert.equal(result.nodeId, createdId);
  assert.equal(result.needsReconcile, undefined);
  assert.equal(save(f.calls).body.properties.实验内容.title[0].plain_text, 'B-1. 合并后的实验');
  assert.equal(append(f.calls), undefined);
  assert.equal(f.bodies.get(createdId).length, f.template.length);
  assert.deepEqual(f.graph.nodes.map(node => node.number), ['A-1','A-1·1','A-2·1','B-1']);
});

test('新编号的合流可在正常创建入口保存各来源和引述', async () => {
  const f = fixture();
  f.graph.edges.push({ source: a, target: c });
  f.canonicalize();
  f.bodies.set(c, [heading('下一阶段聚焦问题'), paragraph('C 分支聚焦')]);
  await f.projects.createExperiment('test', { ...input, sourceIds: [c,b] });
  const fields = save(f.calls).body.properties;
  assert.equal(fields.实验内容.title[0].plain_text, '2. 合并后的实验');
  assert.deepEqual(fields.来源实验.relation, [{id:b},{id:c}]);
  assert.equal(append(f.calls).body.children.length, 2);
});
test('复制回执丢失后按临时标题恢复同一副本；简写复用后禁止重放', async () => {
  const { projects, calls, failPost, moveProject } = fixture(); failPost('after');
  await assert.rejects(projects.createExperiment('test', input), error => error.status === 503 && error.details.retrySameRequest === true);
  await projects.createExperiment('test', input);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  moveProject(); await assert.rejects(projects.createExperiment('test', input), { status: 409 });
});
test('找不到复制结果时不盲复制；已提交的引述回读确认后不重复追加', async () => {
  let f = fixture(); f.failPost();
  for (let i = 0; i < 2; i++) await assert.rejects(f.projects.createExperiment('test', input), { status: 503 });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);

  f = fixture(); f.loseAppendResponse();
  await assert.rejects(f.projects.createExperiment('test', input), { status: 503 });
  assert.equal((await f.projects.createExperiment('test', input)).nodeId, createdId);
  assert.equal(f.calls.filter(c => c.method === 'PATCH' && c.path === '/blocks/' + createdId + '/children').length, 1);
});
test('未确认请求重试检查实验表及来源归属', async () => {
  const f = fixture(); f.failPost(); await assert.rejects(f.projects.createExperiment('test', input), { status: 503 });
  f.graph.databaseId = foreignId;
  await assert.rejects(f.projects.createExperiment('test', input), { status: 409 });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});
test('来源跨表、缺失小节、无稳定引用的附件、未知块及失效模板均在创建前拒绝', async () => {
  let f = fixture(); await assert.rejects(f.projects.createExperiment('test', { ...input, sourceIds: [foreignId] }), { status: 400 }); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  f = fixture(); f.bodies.set(a, [paragraph('缺少小节')]); await assert.rejects(f.projects.createExperiment('test', input), { status: 409 }); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  f = fixture(); f.template.push({ type: 'file', file: { type: 'file', file: { url: 'https://example.com/temporary' } } }); await assert.rejects(f.projects.createExperiment('test', input), { status: 409 }); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  f = fixture(); f.template.push({ type: 'child_page', child_page: {} }); await assert.rejects(f.projects.createExperiment('test', input), { status: 409 }); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  f = fixture(); f.pages.get(templateId).archived = true; await assert.rejects(f.projects.createExperiment('test', input), { status: 409 });
  f = fixture(); f.pages.get(a).parent.database_id = foreignId; await assert.rejects(f.projects.createExperiment('test', input), { status: 409 });
});
test('空来源保留原模板；准备失败允许同key修正但未尝试远端写', async () => {
  const f = fixture(); f.bodies.set(a, [paragraph('没有小节')]);
  await assert.rejects(f.projects.createExperiment('test', input), { status: 409 });
  const result = await f.projects.createExperiment('test', { ...input, sourceIds: [] }); assert.equal(result.nodeId, createdId);
  assert.equal(f.bodies.get(createdId).length, f.template.length);
  assert.equal(append(f.calls), undefined);
});
test('编辑只PATCH明确提交的字段并用实验ETag，不改正文、来源或公式', async () => {
  const { projects, calls } = fixture();
  await projects.updateExperiment('test', c, { status: '进行中', revision });
  const write = calls.find(c => c.method === 'PATCH'); assert.deepEqual(write.body, { properties: { 状态: { type: 'select', select: { name: '进行中' } } } }); assert.equal(write.etag, revision);
});
test('编辑拒绝旧版、移出表、未知状态、跨表来源、自引用及循环', async () => {
  let f = fixture(); await assert.rejects(f.projects.updateExperiment('test', c, { status: '进行中', revision: 'old' }), { status: 409 });
  f = fixture(); f.pages.get(c).parent.database_id = foreignId; await assert.rejects(f.projects.updateExperiment('test', c, { status: '进行中', revision }), { status: 404 });
  for (const [patch, status] of [[{ status: '不存在' }, 400], [{ sourceIds: [foreignId] }, 400], [{ sourceIds: [a] }, 400], [{ sourceIds: [b] }, 409]]) {
    f = fixture(); await assert.rejects(f.projects.updateExperiment('test', a, { ...patch, revision }), { status }); assert.equal(f.calls.some(c => c.method === 'PATCH'), false);
  }
});
test('不可见的外部来源熔断：状态和来源均禁止写入', async () => {
  const f = fixture(); f.graph.nodes[2].sourceIds = [foreignId];
  await assert.rejects(f.projects.updateExperiment('test', c, { status: '进行中', revision }), { status: 409 });
  await assert.rejects(f.projects.updateExperiment('test', c, { sourceIds: [], revision }), { status: 409 });
  assert.ok(!f.calls.some(call => call.method === 'PATCH'));
});
test('已完成创建LRU可淘汰，未确认请求不会被丢弃', async () => {
  const f = fixture();
  for (let i = 0; i < 1000; i++) f.projects.experiments.creates.set(`old-${i}`, { result: { nodeId: createdId } });
  await f.projects.createExperiment('test', { ...input, sourceIds: [] }); assert.equal(f.projects.experiments.creates.size, 1000);
  f.projects.experiments.creates = new Map(Array.from({ length: 1000 }, (_, i) => [`unknown-${i}`, {}]));
  await assert.rejects(f.projects.createExperiment('test', { ...input, requestId: 'another-request-00001' }), { status: 503 });
});
test('写入invalidate后并发旧读不能回填，项目锁失败后继续且清理', async () => {
  const p = new Projects({}); let finish;
  p.load = () => new Promise(resolve => { finish = resolve; });
  const read = p.graph('test'); p.invalidate('test'); finish({ nodes: [] }); await read;
  assert.equal(p.preview('test'), null); assert.equal(p.pending.size, 0);
  const order = [];
  await Promise.allSettled([p.withMutation('test', async () => { order.push(1); throw new Error('failure'); }), p.withMutation('test', async () => { order.push(2); })]);
  assert.deepEqual(order, [1, 2]); assert.equal(p.mutations.size, 0);
});
test('FlowUs重试401/429保留官方幂等键', async () => {
  const headers = []; let calls = 0;
  const api = new FlowUs({ interval: 0, token: 'test-only', fetchImpl: async (url, options) => { headers.push(options.headers); return ++calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '0.001' } }) : new Response('{"id":"created"}'); } });
  await api.request('POST', '/pages', { children: [] }, undefined, 'stable-key'); assert.equal(headers.length, 2); assert.equal(headers.every(h => h['Idempotency-Key'] === 'stable-key'), true);
});

test('保存新实验时写入预计连续编号，不重复读取实验表结构', async () => {
  const { projects, calls, graph } = fixture();
  graph.nodes.forEach((node,i)=>{node.createdTime=`2026-01-0${i+1}T00:00:00.000Z`;});
  await projects.createExperiment('test', { ...input, sourceIds: [b] });
  assert.equal(save(calls).body.properties.实验内容.title[0].text.content,'A-3. 合并后的实验');
  assert(!calls.some(c=>c.path===`/databases/${dbId}`));
});

test('完整创建响应直接返回真实图；编号变化或响应不完整时回退协调', async () => {
  for (const mode of ['append', 'branch', 'incomplete', 'child-index']) {
    const f = fixture();
    if (mode === 'child-index') f.graph.syncChildren = true;
    f.graph.nodes = f.graph.nodes.slice(0, 2).map((n, i) => ({ ...n, title: `${i + 1}. 实验`, number: String(i + 1), createdTime: `2026-01-0${i + 1}T00:00:00Z` }));
    const original = f.projects.api.request;
    f.projects.api.request = async (method, path, body, ...rest) => {
      const result = await original(method, path, body, ...rest);
      if (method === 'PATCH' && path === '/pages/' + createdId && mode === 'incomplete') delete result.data.created_time;
      return result;
    };
    const payload = { ...input, sourceIds: [mode === 'branch' ? a : b] };
    if (mode === 'branch') payload.approval = (await previewBefore(() => f.projects.createExperiment('test', payload), f.calls)).token;
    const result = await f.projects.createExperiment('test', payload);
    if (mode === 'append') {
      assert.equal(result.graphPatch.nodes.at(-1).id, createdId);
      assert.equal(result.graphPatch.nodes.at(-1).title, '3. 合并后的实验');
      assert.equal(result.graphPatch.edges.at(-1).source, b);
      assert.equal(f.calls.filter(c => c.path === `/pages/${b}`).length, 1);
    } else assert.equal(result.graphPatch, undefined);
  }
});

test('来源版本不一致时拒绝创建', async () => {
  const f = fixture();
  f.graph.nodes.find(n => n.id === b).revision = 'old';
  await assert.rejects(f.projects.createExperiment('test', { ...input, sourceIds: [b] }), { status: 409 });
  assert.equal(f.calls.some(c => c.method === 'POST'), false);
});

test('模板缓存每次核对版本、返回独立副本，改版和归档不复用旧正文', async () => {
 const f=fixture(); const exp=f.projects.experiments;
 const first=await exp.template();first.children.length=0;
 const count=f.calls.length;assert.equal((await exp.template()).children.length,f.template.length);
 assert.equal(f.calls.length-count,1);
 const original=f.projects.api.request;
 f.projects.api.request=async (...args)=>{const r=await original(...args);if(args[1]===`/pages/${templateId}`)r.etag='W/"new"';return r;};
 f.template.push(paragraph('新版模板'));
 assert.equal((await exp.template()).children.at(-1).paragraph.rich_text[0].plain_text,'新版模板');
 f.pages.get(templateId).archived=true;
 await assert.rejects(exp.template(),{status:409});assert.equal(exp.templateCache,null);
});
test('缓存模板和来源内容合计仍执行块数上限',async()=>{
 const f=fixture();await f.projects.experiments.template();f.projects.experiments.templateCache.count=2000;
 await assert.rejects(f.projects.createExperiment('test',{...input,sourceIds:[b]}),{status:413});
 assert.equal(f.calls.some(c=>c.method==='POST'),false);
});


test('全部取消来源需要先确认新起点改号，再只改关系和获批标题', async () => {
  const f = fixture();
  const payload = { sourceIds:[], revision };
  const preview = await previewBefore(() => f.projects.updateExperiment('test', b, payload), f.calls);
  assert.deepEqual(preview.changes.map(c => [c.oldNumber,c.newNumber]), [['A-2','B-1'],['B-1','C-1']]);
  const result = await f.projects.updateExperiment('test', b, { ...payload, approval:preview.token });
  assert.equal(result.needsReconcile, undefined);
  assert.deepEqual(f.graph.nodes.find(node => node.id === b).sourceIds, []);
  assert.ok(f.calls.filter(call => call.method === 'PATCH').every(call => call.path.startsWith('/pages/')));
});

test('删除前一键为两个下游重选与清空来源，R1 确认后保留正文', async () => {
  const f = fixture();
  f.graph.edges.push({ source:a, target:c });
  f.canonicalize();
  const before = structuredClone(f.bodies);
  const bindings = [{ id:b, revision, sourceIds:[] }, { id:c, revision, sourceIds:[b] }];
  const run = approval => f.projects.experiments.rebindBeforeDelete('test', a, { bindings, approval });
  const preview = await previewBefore(run, f.calls);
  assert.deepEqual(preview.changes.map(c => c.newNumber), ['A-1','B-1','B-2']);
  const result = await run(preview.token);
  assert.deepEqual(result, { applied:2 });
  assert.deepEqual(f.bodies, before);
  assert.deepEqual(f.graph.edges, [{source:b,target:c}]);
  assert.ok(f.pages.has(a));
  const writes = f.calls.filter(call => call.method === 'PATCH');
  assert.ok(writes.every(call => call.path.startsWith('/pages/') && !call.body.children));
  assert.deepEqual(writes.slice(0,2).map(call => Object.keys(call.body.properties)), [['来源实验'],['来源实验']]);
});

test('删除前重绑拒绝陈旧清单、选中删除目标与成环，写入前失败', async () => {
  const f = fixture();
  f.graph.edges.push({source:a,target:c});
  f.canonicalize();
  for (const bindings of [
    [{id:b,revision,sourceIds:[]}],
    [{id:b,revision,sourceIds:[a]},{id:c,revision,sourceIds:[]}],
    [{id:b,revision,sourceIds:[c]},{id:c,revision,sourceIds:[b]}],
  ]) await assert.rejects(f.projects.experiments.rebindBeforeDelete('test', a, {bindings}));
  assert.ok(f.calls.every(call => call.method !== 'PATCH'));
});

test('HTTP 刷新迁入旧编号及删除重绑入口必须往返 R1 确认', async t => {
  const {createApp} = await import('../server/index.mjs');
  const f = fixture();
  f.graph.legacyNumbering = true; // 历史标记也按 N2 迁入。
  for (const [i, node] of f.graph.nodes.entries()) {
    node.number = String(i + 1);
    node.title = node.number + '. 旧标题';
    f.pages.get(node.id).properties.实验内容.title = [richText(node.title)];
  }
  const origin = 'http://localhost';
  const app = createApp({ auth:{fromRequest:()=>({}), csrf:(_,token)=>token === 'test'}, projects:f.projects, origin });
  t.after(() => app.close());
  await new Promise((resolve,reject) => {
    app.once('error',reject);
    app.listen(0,'127.0.0.1',resolve);
  });
  const endpoint = 'http://127.0.0.1:' + app.address().port + '/api/projects/test';
  const submit = async (path,payload) => {
    const reply=await fetch(endpoint+path,{method:'POST',headers:{Origin:origin,'X-CSRF-Token':'test','Content-Type':'application/json'},body:JSON.stringify(payload)});
    return [reply.status,await reply.json()];
  };
  let [status, data] = await submit('/reconcile', {});
  assert.equal(status,409);
  assert.equal(data.numberingPreview.changes.length,3);
  assert.equal(f.calls.filter(call=>call.method==='PATCH').length,0);
  [status, data] = await submit('/reconcile', {approval:data.numberingPreview.token});
  assert.equal(status,200); assert.equal(data.changed,3);
  assert.deepEqual(data.graph.nodes.map(node=>node.number),['A-1','A-2','B-1']);
  const bindings = [{id:b,revision,sourceIds:[]}];
  const api = '/experiments/' + a + '/rebind';
  const before = f.calls.filter(call=>call.method==='PATCH').length;
  [status,data] = await submit(api,{bindings});
  assert.equal(status,409);
  assert.equal(f.calls.filter(call=>call.method==='PATCH').length,before);
  [status,data] = await submit(api,{bindings,approval:data.numberingPreview.token});
  assert.equal(status,200);
  assert.deepEqual(data,{applied:1});
  assert.deepEqual(f.graph.nodes.find(node=>node.id===b).sourceIds,[]);
  assert.ok(f.pages.has(a));
});

test('批准后的来源竞态不能顺带写入预览之外的标题', async () => {
  const f=fixture();
  const payload={sourceIds:[],revision};
  const preview=await previewBefore(()=>f.projects.updateExperiment('test',b,payload),f.calls);
  const request=f.projects.api.request;
  f.projects.api.request=async (method,path,body,...args)=>{
    const result=await request(method,path,body,...args);
    if(method==='PATCH' && body.properties.来源实验) {
      const node=f.graph.nodes.find(node=>node.id===c);
      node.title='1. 外部刚改的标题';
      f.pages.get(c).properties.实验内容.title=[richText(node.title)];
    }
    return result;
  };
  const result=await f.projects.updateExperiment('test',b,{...payload,approval:preview.token});
  assert.equal(result.needsReconcile,true);
  assert.equal(f.calls.filter(call=>call.method==='PATCH').length,1);
});
