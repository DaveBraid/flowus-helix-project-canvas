import { confirmNumbering, numberingChanges, reconcileNumbers, stageNumbers } from './numbering.mjs';
import { createHash } from 'node:crypto';
import { ServiceError, plain, alive, graphRecords } from './flowus.mjs';

export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const textFields = ['rich_text', 'text_color', 'background_color', 'text_align'];
const blockFields = Object.fromEntries(['paragraph', 'quote', 'toggle', 'bulleted_list_item', 'numbered_list_item'].map(type => [type, textFields]));
for (const type of ['heading_1', 'heading_2', 'heading_3']) blockFields[type] = [...textFields, 'is_toggleable'];
Object.assign(blockFields, { to_do: [...textFields, 'checked'], code: ['rich_text', 'language', 'display_mode', 'text_align'], equation: ['expression'], divider: [], callout: [...textFields, 'icon'], table: ['table_width', 'has_column_header', 'has_row_header', 'width_mode'], table_row: ['cells'], column_list: [], column: ['width_ratio'] });
const mediaTypes = new Set(['file', 'image', 'audio', 'video']);
for (const type of mediaTypes) blockFields[type] = ['caption', 'caption_align', 'text_align'];

/** 构造完整原生富文本；不把 API 输出专用的颜色别名带回写入。 */
export function richText(content, url = null) {
  return { type: 'text', annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, text_color: 'default', background_color: 'default' }, plain_text: content, href: url, text: { content, link: url ? { url } : null } };
}
function copyRichText(items) {
  if (!Array.isArray(items)) throw new ServiceError(409, '正文富文本结构异常，未创建实验');
  return items.map(item => {
    if (!['text', 'equation', 'mention'].includes(item?.type)) throw new ServiceError(409, '正文包含不支持的富文本，未创建实验');
    const out = { type: item.type, annotations: { ...richText('').annotations }, plain_text: item.plain_text ?? item.text?.content ?? '', href: item.href ?? null };
    for (const key of Object.keys(out.annotations)) if (item.annotations?.[key] !== undefined) out.annotations[key] = item.annotations[key];
    if (item.type === 'text') out.text = { content: item.text?.content ?? '', link: item.text?.link ? { url: item.text.link.url } : null };
    if (item.type === 'equation') out.equation = { expression: item.equation?.expression ?? '' };
    if (item.type === 'mention') {
      const type = item.mention?.type;
      if (type === 'page' || type === 'user') out.mention = { type, [type]: { id: item.mention[type]?.id } };
      else if (type === 'date') out.mention = { type, date: { ...item.mention.date } };
      else throw new ServiceError(409, '正文引用类型暂不支持，未创建实验');
    }
    return out;
  });
}

/** 复制可写入的附件引用，内部文件沿用对象键，不保存会过期的下载地址。 */
function copyMediaSource(payload) {
  if (payload.type === 'file') {
    const { oss_name, size, content_type } = payload.file ?? {};
    if (typeof oss_name === 'string' && oss_name.trim() && Number.isSafeInteger(size) && size >= 0) {
      const file = { oss_name, size };
      if (typeof content_type === 'string' && content_type) file.content_type = content_type;
      return { type: 'file', file };
    }
  } else if (payload.type === 'external' && typeof payload.external?.url === 'string' && payload.external.url.trim()) {
    const source = { type: 'external', external: { url: payload.external.url } };
    if (payload.display !== undefined) source.display = payload.display;
    return source;
  }
  throw new ServiceError(409, '附件缺少可继承的文件引用，未创建实验');
}

/** 读取并复制支持的原生块；未知块在创建前报错，避免静默丢失正文。 */
async function copyBlocks(api, blocks, budget = { count: 0 }, depth = 0) {
  if (depth > 24 || blocks.length > 100) throw new ServiceError(413, '模板或引用正文层级过深或单层超过 100 块，未创建实验');
  const result = [];
  for (const block of blocks.filter(alive)) {
    if (++budget.count > 2000) throw new ServiceError(413, '模板及引用正文超过 2000 块，未创建实验');
    const fields = blockFields[block.type];
    if (!fields) throw new ServiceError(409, `模板或引用正文包含暂不支持的 ${block.type} 块，未创建实验`);
    const payload = block[block.type];
    if (!payload || typeof payload !== 'object') throw new ServiceError(409, '正文块结构异常，未创建实验');
    const value = mediaTypes.has(block.type) ? copyMediaSource(payload) : {};
    for (const key of fields) if (payload[key] !== undefined) {
      if (key === 'rich_text' || key === 'caption') value[key] = copyRichText(payload[key]);
      else if (key === 'cells') value.cells = payload.cells.map(copyRichText);
      else if (key === 'icon') {
        if (payload.icon === null) value.icon = null;
        else if (payload.icon.type === 'emoji') value.icon = { type: 'emoji', emoji: payload.icon.emoji };
        else throw new ServiceError(409, '模板图标类型暂不支持，未创建实验');
      } else value[key] = payload[key];
    }
    const out = { object: 'block', type: block.type, [block.type]: value };
    if (block.has_children) out.children = await copyBlocks(api, await api.all('GET', `/blocks/${block.id}/children`), budget, depth + 1);
    result.push(out);
  }
  return result;
}
/** 仅清理引述副本尾部的空段和软换行，保留正文内部排版及嵌套内容。 */
function trimFocusEnd(blocks) {
  while (blocks.length) {
    const last = blocks.at(-1);
    if (last.type !== 'paragraph' || last.children?.length) return;
    const runs = last.paragraph.rich_text ?? [];
    if (runs.every(run => run.type === 'text' && !run.text.content.trim())) {
      blocks.pop();
      continue;
    }
    // 换行与后面的空白可能分属不同格式的文本片段。
    for (let i = runs.length - 1; i >= 0 && runs[i].type === 'text'; i--) {
      const run = runs[i];
      const text = run.text.content;
      const newline = text.search(/[\r\n]\s*$/);
      if (newline >= 0) {
        runs.length = newline ? i + 1 : i;
        if (newline) {
          run.text.content = text.slice(0, newline);
          run.plain_text = run.text.content;
        }
      }
      if (text.trim()) break;
    }
    return;
  }
}

function headingLevel(block) { return /^heading_[123]$/.test(block.type) ? Number(block.type.at(-1)) : 0; }
function section(blocks, names) {
  const matches = blocks.map((block, i) => names.includes(plain(block[block.type]?.rich_text).trim()) && headingLevel(block) ? i : -1).filter(i => i >= 0);
  if (matches.length !== 1) throw new ServiceError(409, `无法唯一定位“${names[0]}”小节，未创建实验`);
  const start = matches[0]; const level = headingLevel(blocks[start]); let end = start + 1;
  while (end < blocks.length && !(headingLevel(blocks[end]) && headingLevel(blocks[end]) <= level)) end++;
  return { start, end, blocks: blocks.slice(start + 1, end) };
}
// 特殊页用唯一的原生标题声明类型，普通页缺栏仍报错。
const special = { try_start: 'Helix Try Start', try_finish: 'Helix Try Finish' };
const focusNames = ['本阶段问题聚焦', '本轮聚焦问题'];
function hasHeading(blocks, names) {
  return blocks.some(b => headingLevel(b) && names.includes(plain(b[b.type]?.rich_text).trim()));
}
function quoteAnchor(blocks, kind) {
  if (!Object.hasOwn(special, kind)) return section(blocks, focusNames);
  const marker = section(blocks, [special[kind]]);
  return hasHeading(blocks, focusNames) ? section(blocks, focusNames) : marker;
}
function sourceFocus(blocks) {
  const names = ['下一阶段聚焦问题'];
  if (hasHeading(blocks, names) || !hasHeading(blocks, Object.values(special))) return section(blocks, names);
  // 没有下一阶段栏的特殊页只引用标记，绝不复制整页。
  return { start: section(blocks, Object.values(special)).start, blocks: [] };
}
export function titleValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\r\n\u0000-\u001f]/.test(value)) throw new ServiceError(400, '实验名称须为 1–300 字符的单行文本');
  return value.trim();
}
export function sourceValues(values) {
  if (!Array.isArray(values) || values.length > 100 || values.some(id => !uuid(id)) || new Set(values.map(id => id.toLowerCase())).size !== values.length) throw new ServiceError(400, '来源须为最多 100 个不同的实验页面 ID');
  return values.map(id => id.toLowerCase()).sort();
}
function validateSources(graph, ids, target) {
  const known = new Set(graph.nodes.map(node => node.id));
  if (ids.some(id => !known.has(id) || id === target)) throw new ServiceError(400, '来源必须是当前实验表内其他有效实验');
  const edges = graph.edges.filter(edge => edge.target !== target).concat(ids.map(source => ({ source, target })));
  const visiting = new Set(); const visited = new Set(); const next = new Map(graph.nodes.map(node => [node.id, []]));
  for (const edge of edges) if (next.has(edge.source) && next.has(edge.target)) next.get(edge.source).push(edge.target);
  const visit = id => {
    if (visiting.has(id)) throw new ServiceError(409, '来源关系形成循环，未保存');
    if (visited.has(id)) return;
    visiting.add(id); for (const child of next.get(id) || []) visit(child); visiting.delete(id); visited.add(id);
  };
  for (const id of next.keys()) visit(id);
  return edges;
}
function titleField(db) {
  const fields = Object.entries(db.properties || {}).filter(([, value]) => value.type === 'title');
  if (fields.length !== 1) throw new ServiceError(409, '实验表标题属性不唯一');
  return fields[0][0];
}
export const pageRevision = page => typeof page?.last_edited_time === 'string' ? `W/"${page.last_edited_time}"` : null; // 官方弱 ETag 以 last_edited_time 生成。

const pageTitle = page => plain(Object.values(page.properties ?? {}).find(p => p.type === 'title')?.title);

/** 仅识别 Helix 尚未写完的原生模板副本，避免临时记录参与编号。 */
export function pendingExperimentTitle(page) {
  const title = pageTitle(page);
  return /^Helix 新建中 [0-9a-f]{64}$/.test(title) ? title : '';
}

/** 确认写回后的标题、关联与状态，避免把不完整回执当成完成。 */
function matchesProperties(page, properties) {
  return Object.entries(properties).every(([name, expected]) => {
    const actual = page.properties?.[name];
    if (actual?.type !== expected.type) return false;
    if (expected.type === 'title') return plain(actual.title) === plain(expected.title);
    if (expected.type === 'select') return actual.select?.name === expected.select?.name;
    return Array.isArray(actual.relation) && !actual.has_more && !actual.next_cursor
      && JSON.stringify(actual.relation.map(item => item.id).sort()) === JSON.stringify(expected.relation.map(item => item.id).sort());
  });
}

/** 比较生成的来源标签和链接，识别已写入的引述批次。 */
function matchesQuotes(blocks, quotes) {
  return Array.isArray(blocks) && blocks.length === quotes.length && quotes.every((quote, index) => {
    const actual = blocks[index];
    const expected = quote.quote.rich_text[0];
    return actual?.type === 'quote' && alive(actual) && plain(actual.quote?.rich_text) === expected.plain_text
      && actual.quote?.rich_text?.[0]?.text?.link?.url === expected.href;
  });
}

/** 实验写入只操作当前项目实验表；原生复制保留 FlowUs 页面显示设置。 */
export class Experiments {
  constructor(projects, templateId, kind) {
    this.requireNext = kind === 'stage'; // 机器创建前验证普通模板可继续用作上游。
    this.kind = kind ?? 'stage'; this.projects = projects; this.templateId = templateId; this.creates = new Map();
  }
  /** 按模板版本复用原生正文；输入无，输出独立副本，修改模板后自动重读。 */
  async template() {
    if (this.templatePending) return structuredClone(await this.templatePending);
    const pending = (async () => {
      if (!uuid(this.templateId)) throw new ServiceError(503, '服务尚未配置实验记录模板');
      const api = this.projects.api;
      const { data: page, etag } = await api.request('GET', `/pages/${this.templateId}`);
      if (!alive(page) || !etag) { this.templateCache = null; throw new ServiceError(409, '模板无效或缺少版本，未创建实验'); }
      if (this.templateCache?.revision === etag) return this.templateCache;
      this.templateCache = null;
      const blocks = await api.all('GET', `/blocks/${this.templateId}/children`);
      const target = quoteAnchor(blocks, this.kind);
      if (this.requireNext) section(blocks, ['下一阶段聚焦问题']);
      const budget = { count: 0 }; const children = await copyBlocks(api, blocks, budget);
      const { data: confirmed, etag: revision } = await api.request('GET', `/pages/${this.templateId}`);
      if (!alive(confirmed) || revision !== etag) throw new ServiceError(409, '准备期间模板已变化，未创建实验');
      return this.templateCache = { revision, children, start: target.start, count: budget.count };
    })();
    this.templatePending = pending;
    try { return structuredClone(await pending); } finally { if (this.templatePending === pending) this.templatePending = null; }
  }

  /** 读取已复制的记录并核对表归属和当前版本，防止写到错误页面。 */
  async readCopy(entry) {
    const result = await this.projects.api.request('GET', '/pages/' + entry.copyId);
    if (result.data?.id !== entry.copyId || !alive(result.data) || result.data.parent?.database_id !== entry.databaseId || !result.etag) {
      throw new ServiceError(503, '无法确认模板副本的位置和版本，请在 FlowUs 检查该记录。');
    }
    return result;
  }

  /** 在副本的聚焦标题后一次插入全部来源；响应丢失时只认回读结果。 */
  async appendQuotes(entry) {
    const { quotes } = entry.plan;
    const api = this.projects.api;
    const path = '/blocks/' + entry.copyId + '/children';
    const blocks = (await api.all('GET', path)).filter(alive);
    const { start } = quoteAnchor(blocks, this.kind);
    const after = blocks[start].id;
    const until = start + 1 + quotes.length;
    const visible = blocks.slice(start + 1, until);
    if (entry.quoteAttempt) {
      if (entry.quoteAttempt.after !== after || (blocks[until]?.id ?? null) !== entry.quoteAttempt.next
          || !matchesQuotes(visible, quotes)) {
        throw new ServiceError(503, '来源引述的写入结果未确认。请在 FlowUs 核对该副本。');
      }
    } else if (!entry.recoveredCopy || !matchesQuotes(visible, quotes)) {
      entry.quoteAttempt = { after, next: blocks[start + 1]?.id ?? null };
      entry.checkpoint?.(); // 追加引述无幂等键，先记录插入位置。
      const { data } = await api.request('PATCH', path, { after, children: quotes });
      if (!matchesQuotes(data?.results, quotes)) {
        throw new ServiceError(503, '来源引述尚未确认。请在本窗口重试核对。');
      }
    }
    entry.quotesApplied = true;
  }

  /** 按同一请求续接已建副本；确认属性和引述后才交付可见实验。 */
  async finishCopy(entry, copies) {
    const api = this.projects.api;
    const { properties, quotes } = entry.plan;
    if (!entry.copyId) {
      const matched = copies.filter(copy => copy.title === entry.marker);
      if (matched.length === 1) {
        entry.attempted = true;
        entry.copyId = matched[0].id;
        entry.recoveredCopy = true;
      } else if (entry.attempted || matched.length > 1) {
        throw new ServiceError(503, '请在 FlowUs 检查实验表。保留此窗口重试可再次核对。');
      } else {
        entry.attempted = true; // 原生复制没有幂等键，未确认时不得再次复制。
        const { data } = await api.request('POST', '/pages/' + this.templateId + '/duplicate',
          { parent_id: entry.databaseId, title: entry.marker });
        if (!uuid(data?.id) || data.id === this.templateId || data.duplicated_from !== this.templateId) {
          throw new ServiceError(503, '复制回执不完整，重试时将核对实验表。');
        }
        entry.copyId = data.id;
      }
    }

    entry.checkpoint?.();
    let current = await this.readCopy(entry);
    if (pageTitle(current.data) !== entry.marker) {
      if ((entry.quotesApplied || !quotes.length) && matchesProperties(current.data, properties)) return current;
      throw new ServiceError(503, '副本的标题已经变化，请在 FlowUs 确认该记录。');
    }
    if (quotes.length && !entry.quotesApplied) {
      await this.appendQuotes(entry);
      entry.checkpoint?.();
      current = await this.readCopy(entry); // 追加正文后重新取得页面版本，避免覆盖外部修改。
      if (pageTitle(current.data) !== entry.marker) throw new ServiceError(503, '副本在写入引述期间已改名，请在 FlowUs 检查。');
    }
    const result = await api.request('PATCH', '/pages/' + entry.copyId, { properties }, current.etag);
    if (result.data?.id !== entry.copyId || result.data.parent?.database_id !== entry.databaseId || !matchesProperties(result.data, properties)) {
      throw new ServiceError(503, '实验属性的保存结果尚未确认。请在本窗口重试核对。');
    }
    return result;
  }

  /** 预演与画布共用待建节点和编号计划，不执行写入。 */
  planNumbers(graph, ids, requestId) {
    const pendingId = 'pending:' + requestId;
    const edges = validateSources(graph, ids, pendingId);
    // 预览早于模板复制；待建页面按最新创建排在已有记录之后。
    const numbers = stageNumbers({ ...graph, nodes: [...graph.nodes, { id: pendingId, createdTime: '\uffff' }], edges });
    const renames = numberingChanges(graph, numbers);
    return { number: numbers.get(pendingId), renames };
  }

  /** 按来源快照生成原生引述并校验模板，写入留给 finishCopy。 */
  async prepareCopy(graph, ids, title, number) {
    const api = this.projects.api;
    const db = graph.databaseSchema;
    const budget = { count: 0 };
    const quotes = [];
    const sources = graph.nodes.filter(node => ids.includes(node.id)).sort((a, b) => a.number.localeCompare(b.number, 'zh-CN', { numeric: true }) || a.id.localeCompare(b.id));
    for (const source of sources) {
      const sourceRevision = source.revision || (await api.request('GET', `/pages/${source.id}`)).etag; // 刚查询的记录版本充当读取前快照。
      const blocks = await api.all('GET', `/blocks/${source.id}/children`);
      const focus = sourceFocus(blocks);
      const content = await copyBlocks(api, focus.blocks, budget);
      trimFocusEnd(content);
      const url = `https://flowus.cn/${source.id}#${blocks[focus.start].id}`;
      const { data: sourcePage, etag: confirmedSource } = await api.request('GET', `/pages/${source.id}`);
      if (!sourceRevision || confirmedSource !== sourceRevision || !alive(sourcePage) || sourcePage.parent?.database_id !== graph.databaseId) throw new ServiceError(409, '继承期间来源已变化，未创建实验');
      quotes.push({ object: 'block', type: 'quote', quote: { rich_text: [richText(`来源：${source.title}`, url)] }, ...(content.length ? { children: content } : {}) });
    }
    const template = await this.template(); // 提交时仍向 FlowUs 核对版本；命中缓存只需一次请求。
    if (budget.count + template.count > 2000) throw new ServiceError(413, '模板及引用正文超过 2000 块，未创建实验');
    if (template.children.length + quotes.length > 100) throw new ServiceError(413, '模板与来源引用合计超过 100 个顶层块，未创建实验');
    const properties = { [titleField(db)]: { type: 'title', title: [richText(`${number}. ${title}`)] }, 来源实验: { type: 'relation', relation: ids.map(id => ({ id })) } };
    if (db.properties?.状态?.select?.options?.some(option => option.name === '计划中')) properties.状态 = { type: 'select', select: { name: '计划中' } };
    if (Buffer.byteLength(JSON.stringify({ properties, children: [...template.children, ...quotes] })) > 1024 * 1024) {
      throw new ServiceError(413, '新实验正文超过 1 MB，未创建实验');
    }
    return { properties, quotes, templateRevision: template.revision };
  }

  async create(slug, input) {
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['title', 'sourceIds', 'requestId', 'approval'].includes(key))) throw new ServiceError(400, '新增实验参数无效');
    const title = titleValue(input.title); const ids = sourceValues(input.sourceIds);
    if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(input.requestId)) throw new ServiceError(400, '缺少有效的创建请求 ID');
    if (!uuid(this.templateId)) throw new ServiceError(503, '服务尚未配置实验记录模板');
    const fingerprint = JSON.stringify({ slug, title, ids }); const key = `${slug}:${input.requestId}`;
    let entry = this.creates.get(key);
    if (entry && entry.fingerprint !== fingerprint) throw new ServiceError(409, '同一创建请求不能更改内容，请先确认原请求结果');
    if (!entry) {
      if (this.creates.size >= 1000) {
        const done = [...this.creates].find(([, item]) => item.result);
        if (done) this.creates.delete(done[0]); // 已完成请求有界保留；未确认请求不能被静默淘汰。
      }
      if (this.creates.size >= 1000) throw new ServiceError(503, '创建请求缓存已满，请联系管理员确认待处理请求');
      entry = { fingerprint }; this.creates.set(key, entry);
    }
    this.creates.delete(key); this.creates.set(key, entry);
    return this.projects.withMutation(slug, async () => {
      if (entry.projectId) {
        const project = await this.projects.resolve(slug);
        if (project.id !== entry.projectId) throw new ServiceError(409, '项目简写已指向其他项目，禁止重放原创建请求');
      }
      if (entry.result) { const { graphPatch, ...result } = entry.result; return result; } // 重放不能返回旧图快照。
      if (!entry.plan) {
        const graph = await this.projects.load(slug, { forCreate: true });
        const { number, renames } = this.planNumbers(graph, ids, input.requestId);
        const operation = ['create', input.requestId, title, ids];
        confirmNumbering(graph, renames, operation, input.approval);
        const plan = await this.prepareCopy(graph, ids, title, number);
        if (renames.length) confirmNumbering(await this.projects.load(slug, { forCreate: true }), renames, operation, input.approval);
        entry.renames = renames;
        entry.graph = graph;
        entry.projectId = graph.project.id; entry.databaseId = graph.databaseId;
        entry.plan = plan;
        entry.marker = 'Helix 新建中 ' + createHash('sha256')
          .update(['helix-create', graph.project.id, input.requestId].join(':')).digest('hex');
      }
      let copies = entry.graph?.pendingCopies ?? [];
      if (entry.attempted) {
        const latest = await this.projects.load(slug, { forCreate: true });
        if (latest.project.id !== entry.projectId || latest.databaseId !== entry.databaseId) throw new ServiceError(409, '项目或实验表已变化，禁止重放原创建请求');
        stageNumbers(latest);
        validateSources(latest, ids);
        copies = latest.pendingCopies ?? [];
        delete entry.graph; // 未确认重试不复用旧图，交由完整协调确认。
      }
      try {
        const { data, etag } = await this.finishCopy(entry, copies);
        entry.result = { nodeId: data.id, revision: etag || pageRevision(data) };
        // 仅完整真实响应且全图编号无需改写时，省去重复整图读取。
        const props = data.properties;
        // 有新的来源时让创建后的常规刷新同时确认下级链接。
        if (entry.graph && !(entry.graph.syncChildren && ids.length) && !entry.graph.missingRelations && alive(data) && data.parent?.database_id === entry.databaseId && data.created_time && pageRevision(data)
          && Object.values(props || {}).some(p => p.type === 'title') && Array.isArray(props?.来源实验?.relation) && !props.来源实验.has_more && !props.来源实验.next_cursor) {
          const node = graphRecords([data]).nodes[0];
          const expectedSources = [...node.sourceIds].sort();
          const patch = { projectId: entry.projectId, databaseId: entry.databaseId, nodes: [...entry.graph.nodes, node],
            edges: [...entry.graph.edges, ...ids.map(source => ({ id: `${source}:${data.id}`, source, target: data.id }))], missingRelations: 0 };
          const numbers = stageNumbers(patch);
          if (JSON.stringify(expectedSources) === JSON.stringify(ids) && patch.nodes.every(n => n.title.startsWith(`${numbers.get(n.id)}. `) && n.number === numbers.get(n.id))) entry.result.graphPatch = patch;
        }
        delete entry.graph; delete entry.plan;
        this.projects.invalidate(slug);
      } catch (error) {
        this.projects.invalidate(slug);
        const message = entry.copyId
          ? '实验页面已复制。' + (error instanceof ServiceError ? error.message : '请保留此窗口重试确认保存。')
          : '模板复制尚未确认。' + (error instanceof ServiceError ? error.message : '请保留此窗口重试核对。');
        throw new ServiceError(503, message, { retrySameRequest: true, requestId: input.requestId });
      }
      if (entry.renames.length) await this.finishRenumbering(slug, entry.result, entry.renames);
      delete entry.renames;
      return entry.result;
    }).catch(error => { if (!entry.attempted && this.creates.get(key) === entry) this.creates.delete(key); throw error; });
  }
  /** 已提交的创建或关系变更不能因后续协调失败而被当成未提交。 */
  async finishRenumbering(slug, result, changes) {
    try { await reconcileNumbers(this.projects, slug, { allowedChanges: changes }); }
    catch (error) { Object.assign(result, { needsReconcile: true, warning: error.message }); }
    return result;
  }

  async update(slug, id, input) {
    if (!uuid(id)) throw new ServiceError(404, '实验不存在');
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['title', 'sourceIds', 'status', 'revision', 'approval'].includes(key)) || !['title', 'sourceIds', 'status'].some(key => Object.hasOwn(input, key))) throw new ServiceError(400, '实验修改参数无效');
    if (typeof input.revision !== 'string' || !input.revision || input.revision.length > 200) throw new ServiceError(409, '缺少实验页面版本，请刷新重试');
    return this.projects.withMutation(slug, async () => {
      const graph = await this.projects.load(slug); const node = graph.nodes.find(node => node.id === id);
      if (!node) throw new ServiceError(404, '实验不属于当前项目或已归档');
      stageNumbers(graph);
      const changesGraph = Object.hasOwn(input, 'sourceIds') || Object.hasOwn(input, 'title');
      const ids = Object.hasOwn(input, 'sourceIds') ? sourceValues(input.sourceIds) : null;
      const title = Object.hasOwn(input, 'title') ? titleValue(input.title) : null;
      const numbers = changesGraph ? stageNumbers({ ...graph, edges: ids ? validateSources(graph, ids, id) : graph.edges }) : null;
      const renames = changesGraph ? numberingChanges(graph, numbers, title ? new Map([[id, title]]) : undefined) : [];
      if (changesGraph) confirmNumbering(graph, renames, ['update', id, ids, title, input.status, input.revision], input.approval);
      const api = this.projects.api; const { data: current, etag } = await api.request('GET', `/pages/${id}`);
      if (!alive(current) || current.parent?.database_id !== graph.databaseId) throw new ServiceError(404, '实验不属于当前实验表');
      if (!etag || etag !== input.revision) throw new ServiceError(409, '实验已被其他窗口修改，请刷新重试');
      const { data: db } = await api.request('GET', `/databases/${graph.databaseId}`); const properties = {};
      if (title) properties[titleField(db)] = { type: 'title', title: [richText(renames.find(change => change.id === id)?.newTitle ?? node.title)] };
      if (Object.hasOwn(input, 'status')) {
        if (typeof input.status !== 'string' || !db.properties?.状态?.select?.options?.some(option => option.name === input.status)) throw new ServiceError(400, '状态不在当前实验表选项中');
        properties.状态 = { type: 'select', select: { name: input.status } };
      }
      if (ids) {
        for (const sourceId of ids) {
          const { data: source } = await api.request('GET', `/pages/${sourceId}`);
          if (!alive(source) || source.parent?.database_id !== graph.databaseId) throw new ServiceError(409, '来源已移出当前实验表，未保存');
        }
        properties.来源实验 = { type: 'relation', relation: ids.map(source => ({ id: source })) };
      }
      const { data, etag: updated } = await api.request('PATCH', `/pages/${id}`, { properties }, etag);
      this.projects.invalidate(slug);
      const result = { nodeId: id, revision: updated || pageRevision(data) };
      return changesGraph && renames.length ? this.finishRenumbering(slug, result, renames) : result;
    });
  }

  /** 在 FlowUs 手动删除前，批量重绑该节点的所有直接下游，留空表示新起点。 */
  async rebindBeforeDelete(slug, target, input) {
    const { bindings, approval } = input ?? {};
    if (!uuid(target) || !Array.isArray(bindings) || !bindings.length) throw new ServiceError(400, '缺少删除目标或下游实验');
    return this.projects.withMutation(slug, async () => {
      const graph = await this.projects.load(slug);
      stageNumbers(graph);
      const known = new Set(graph.nodes.map(node => node.id));
      if (!known.has(target)) throw new ServiceError(404, '目标实验不存在');
      const downstream = new Set(graph.edges.filter(edge => edge.source === target).map(edge => edge.target));
      const byId = new Map();
      for (const binding of bindings) {
        if (!binding || !downstream.has(binding.id) || byId.has(binding.id) || typeof binding.revision !== 'string') throw new ServiceError(409, '直接下游已变化，请刷新');
        const ids = sourceValues(binding.sourceIds);
        if (ids.some(id => id === target || id === binding.id || !known.has(id))) throw new ServiceError(400, '请选择同表内其他可用来源');
        byId.set(binding.id, { ids, revision: binding.revision });
      }
      if (byId.size !== downstream.size) throw new ServiceError(409, '直接下游清单不完整，请刷新');
      const edges = graph.edges.filter(edge => !byId.has(edge.target));
      for (const [id, { ids }] of byId) edges.push(...ids.map(source => ({ source, target: id })));
      const numbers = stageNumbers({ ...graph, edges });
      const renames = numberingChanges(graph, numbers);
      confirmNumbering(graph, renames, ['rebind', target, [...byId].sort(([a], [b]) => a.localeCompare(b))], approval);

      // 先检查所有待写页的版本，再按新图的拓扑顺序修改关系。
      const api = this.projects.api;
      for (const [id, binding] of byId) {
        const { data, etag } = await api.request('GET', `/pages/${id}`);
        if (!etag || etag !== binding.revision || !alive(data) || data.parent?.database_id !== graph.databaseId || data.properties?.来源实验?.type !== 'relation') throw new ServiceError(409, '下游实验已变化，未提交，请刷新');
      }
      let applied = 0;
      try {
        for (const id of numbers.keys()) {
          const binding = byId.get(id);
          if (!binding) continue;
          await api.request('PATCH', `/pages/${id}`, { properties: { 来源实验: { type: 'relation', relation: binding.ids.map(id => ({ id })) } } }, binding.revision);
          applied++;
        }
      } catch (error) {
        if (applied) throw new ServiceError(503, `已重绑 ${applied} 条，剩余操作未确认，请刷新核对后再删除`);
        throw error;
      } finally { this.projects.invalidate(slug); }
      return this.finishRenumbering(slug, { applied }, renames);
    });
  }
}
