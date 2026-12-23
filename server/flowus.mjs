import { readFileSync } from 'node:fs';
import { stageNumbers } from './numbering.mjs';
import { Experiments, pageRevision, pendingExperimentTitle } from './experiments.mjs';

export class ServiceError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}
export const plain = value => (value || []).map(x => x.plain_text ?? x.text?.content ?? '').join('');
export const property = (page, name) => page.properties?.[name];
export const alive = page => !page.in_trash && !page.archived;
export const validSlug = slug => typeof slug === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(slug);

/** 读取运行时秘密；输入环境变量名称，输出秘密值，不写日志。 */
export function secret(name) {
  return process.env[`${name}_FILE`] ? readFileSync(process.env[`${name}_FILE`], 'utf8').trim() : (process.env[name] || '');
}

const transientReadErrors = new Set([
  'TimeoutError', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE',
]);

/** 全实例串行限速；输入请求函数，输出限速后的响应。 */
export class FlowUs {
  constructor({ token, tokenProvider, fetchImpl = fetch, interval = 600, base = 'https://api.flowus.cn' }) {
    this.token = token; this.fetch = fetchImpl; this.interval = interval; this.base = base;
    this.tokenProvider = tokenProvider;
    this.queue = Promise.resolve(); this.next = 0;
  }
  /** 调用 FlowUs 并保留页面版本。只对读取的临时网络错误补发一次。 */
  async request(method, path, body, revision, idempotencyKey) {
    const readOnly = method === 'GET' || (method === 'POST' && /^\/databases\/[^/]+\/query$/.test(path));
    const task = async () => {
      let token = this.tokenProvider ? await this.tokenProvider.getToken() : this.token;
      let refreshed = false, retriedRead = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise(r => setTimeout(r, Math.max(0, this.next - Date.now())));
        this.next = Date.now() + this.interval; // 最多约 100 次/分钟，保留 20 次余量；429 仍退避。
        const signal = AbortSignal.timeout(retriedRead ? 10000 : 20000);
        let response, data;
        try {
          response = await this.fetch(`${this.base}/v2${path}`, {
            method, signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(revision ? { 'If-Match': revision } : {}), ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          if (response.ok) data = await response.json();
        } catch (error) {
          if (error instanceof SyntaxError) throw error;
          const cause = signal.aborted ? signal.reason.name : error.cause?.code || error.name;
          const retry = readOnly && !retriedRead && attempt < 2 && transientReadErrors.has(cause);
          // 记录接口和异常类型，便于定位慢请求，不记录查询内容或凭据。
          console.warn('FlowUs request failed', { method, path: path.split('?')[0], cause, retry });
          if (!retry) throw new ServiceError(503, 'FlowUs 暂时无法连接，请稍后重试');
          retriedRead = true;
          continue;
        }
        if (response.status === 401 && this.tokenProvider && !refreshed && attempt < 2) {
          token = await this.tokenProvider.getToken(true); refreshed = true;
          continue; // 只让官方 CLI 重验一次，避免两个刷新实现竞争。
        }
        if (response.status === 429 && attempt < 2) {
          const seconds = Number(response.headers.get('retry-after'));
          this.next = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : 2000 * 2 ** attempt);
          continue;
        }
        if (!response.ok) {
          const status = [403, 404, 409].includes(response.status) ? response.status : 503;
          throw new ServiceError(status, status === 409 ? '数据已被其他窗口修改，请刷新后重试' : [403, 404].includes(status) ? 'FlowUs 内容不存在或无权访问' : 'FlowUs 请求失败，请检查授权或稍后重试');
        }
        return { data, etag: response.headers.get('etag') };
      }
      throw new ServiceError(503, 'FlowUs 请求过于频繁，请稍后重试');
    };
    const pending = this.queue.then(task, task);
    this.queue = pending.catch(() => {});
    return pending;
  }
  /** 完整读取游标分页；输入接口参数，输出全部记录，拒绝不完整数据。 */
  async all(method, path, body = {}) {
    const values = []; let cursor; const seen = new Set();
    do {
      const params = { ...body, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) };
      const url = method === 'GET' ? `${path}?${new URLSearchParams(params)}` : path;
      const { data } = await this.request(method, url, method === 'GET' ? undefined : params);
      if (!Array.isArray(data.results) || typeof data.has_more !== 'boolean' || (!data.has_more && data.next_cursor)) throw new ServiceError(503, 'FlowUs 分页响应不完整');
      values.push(...data.results);
      if (!data.has_more) break;
      cursor = data.next_cursor;
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor) || values.length > 10000) throw new ServiceError(503, 'FlowUs 分页异常');
      seen.add(cursor);
    } while (true);
    return values;
  }
}

/** 将实验关系转换成图；输入完整记录，输出节点与边，不推测编号关系。 */
export function graphRecords(records) {
  const current = records.filter(record => alive(record) && !pendingExperimentTitle(record));
  const ids = new Set(current.map(r => r.id));
  const nodes = current.map(record => {
    const props = record.properties || {};
    const title = plain(Object.values(props).find(p => p.type === 'title')?.title) || '未命名实验';
    const formula = props['编号']?.formula;
    const number = formula?.string ?? formula?.number ?? title.split(/\s/)[0].replace(/\.$/, '');
    return { id: record.id, title, number: String(number ?? ''), status: props['状态']?.select?.name || '', createdTime: record.created_time, revision: pageRevision(record), sourceIds: (props['来源实验']?.relation || []).map(source => source.id), url: `https://flowus.cn/${record.id}` };
  });
  const edges = []; const seen = new Set(); let missingRelations = 0;
  for (const record of current) for (const source of record.properties?.['来源实验']?.relation || []) {
    if (!ids.has(source.id)) { missingRelations++; continue; }
    const id = `${source.id}:${record.id}`;
    if (!seen.has(id)) { edges.push({ id, source: source.id, target: record.id }); seen.add(id); }
  }
  return { nodes, edges, missingRelations };
}

/** 项目服务只将业务状态写回 FlowUs；缓存可随时丢弃。 */
export class Projects {
  constructor(api, options = {}) {
    this.api = api;
    this.database = options.database || 'example-projects-database';
    this.slugField = options.slugField || '项目 URL 名'; this.layoutField = options.layoutField || 'Canvas 状态';
    this.cache = new Map(); this.pending = new Map(); this.ttl = options.ttl ?? 30000;
    this.allowed = options.allowed || []; this.publicOrigin = options.publicOrigin || '';
    this.mutations = new Map(); this.cacheVersions = new Map();
    this.experiments = new Experiments(this, options.templateId ?? process.env.FLOWUS_EXPERIMENT_TEMPLATE_ID ?? '');
  }
  /** 项目内写操作串行；失败仍释放队列，编号维护共用此入口。 */
  async withMutation(slug, operation) {
    const previous = this.mutations.get(slug) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation); this.mutations.set(slug, pending);
    try { return await pending; } finally { if (this.mutations.get(slug) === pending) this.mutations.delete(slug); }
  }
  /** 写入后丢弃旧快照；先前并发读取不能回填过期图。 */
  invalidate(slug) {
    this.cache.delete(slug); this.pending.delete(slug);
    this.cacheVersions.set(slug, (this.cacheVersions.get(slug) || 0) + 1);
  }
  createExperiment(slug, input) { return this.experiments.create(slug, input); }
  updateExperiment(slug, id, input) { return this.experiments.update(slug, id, input); }
  async resolve(slug) {
    if (!validSlug(slug)) throw new ServiceError(404, '项目不存在');
    const matches = (await this.api.all('POST', `/databases/${this.database}/query`, { filter: { property: this.slugField, rich_text: { equals: slug } } })).filter(alive);
    if (!matches.length) throw new ServiceError(404, '项目不存在');
    if (matches.length !== 1) throw new ServiceError(409, '项目 URL 名重复，请在 FlowUs 中修正');
    if (this.allowed.length && !this.allowed.includes(matches[0].id)) throw new ServiceError(404, '项目尚未启用');
    return matches[0];
  }
  /** 返回最多五分钟的内存快照，仅用于加载预览，不参与保存校验。 */
  preview(slug) {
    const cached=this.cache.get(slug);
    return cached && cached.until + 270000 > Date.now() ? cached.value : null;
  }
  async graph(slug, fresh = false) {
    if (!fresh && this.cache.get(slug)?.until > Date.now()) return this.cache.get(slug).value;
    if (this.pending.has(slug)) return this.pending.get(slug);
    const version = this.cacheVersions.get(slug) || 0;
    const pending = this.load(slug).then(value => { if ((this.cacheVersions.get(slug) || 0) === version) this.cache.set(slug, { value, until: Date.now() + this.ttl }); if(this.cache.size>100)this.cache.delete(this.cache.keys().next().value); return value; });
    this.pending.set(slug, pending);
    try { return await pending; } finally { if (this.pending.get(slug) === pending) this.pending.delete(slug); }
  }
  async load(slug, { relations = true, forCreate = false, machineProjectId } = {}) {
    const match = await this.resolve(slug);
    const machine = machineProjectId !== undefined;
    if (machine && (match.id !== machineProjectId || match.parent?.database_id !== this.database
        || plain(match.properties?.[this.slugField]?.rich_text) !== slug)) throw new ServiceError(409, '项目简写已变更', { code: 'PROJECT_CHANGED' });
    const { data: page, etag } = forCreate ? { data: match } : await this.api.request('GET', `/pages/${match.id}`); // 创建复用刚查询的项目记录。
    if (!alive(page)) throw new ServiceError(404, '项目不存在');
    const blocks = await this.api.all('GET', `/blocks/${page.id}/children`);
    const candidates = [];
    for (const block of blocks.filter(b => b.type === 'child_database' && alive(b))) {
      const { data: db } = await this.api.request('GET', `/databases/${block.id}`);
      if (machine && (!alive(db) || db.id !== block.id)) continue;
      if (db.parent?.page_id === page.id && db.properties?.['来源实验']?.relation?.database_id === db.id) candidates.push(db);
    }
    if (candidates.length !== 1) throw new ServiceError(409, '请保留一个属于本项目、含来源实验自关联的实验表');
    const db = candidates[0];
    const children = db.properties?.['下级实验'];
    const sources = db.properties?.['来源实验'];
    // 原生已配对的字段由 FlowUs 维护。独立的同表字段才由 Helix 反向填充。
    const syncChildren = children?.type === 'relation' && children.relation?.database_id === db.id
      && children.id && sources.relation.synced_property_id !== children.id && !children.relation.synced_property_id;
    const sourcePeer = sources.relation.synced_property_id;
    const childPeer = children?.relation?.synced_property_id;
    const paired = children?.type === 'relation' && children.relation?.database_id === db.id && children.id
      && (sourcePeer || childPeer) && (!sourcePeer || sourcePeer === children.id) && (!childPeer || childPeer === sources.id);
    if (machine && !paired && (!syncChildren || sourcePeer)) throw new ServiceError(409, '无法核验下级实验关联');
    const records = await this.api.all('POST', `/databases/${db.id}/query`);
    if (records.some(record => typeof record?.id !== 'string' || !record.id) || new Set(records.map(record => record.id)).size !== records.length) {
      throw new ServiceError(409, '实验记录分页不完整，已停止编号及编辑');
    }
    if (machine && records.some(r => alive(r) && r.parent?.database_id !== db.id)) throw new ServiceError(409, '实验不属于当前表');
    const relationFields = (machine || (syncChildren && !forCreate)) ? ['来源实验', '下级实验'] : ['来源实验'];
    for (const record of relations ? records.filter(record => alive(record) && !pendingExperimentTitle(record)) : []) for (const field of relationFields) {
      const relation = record.properties?.[field];
      const raw = relation?.relation;
      const validIds = values => Array.isArray(values) && values.every(item => typeof item?.id === 'string' && item.id.length > 0);
      if (!relation?.id || relation.type !== 'relation' || !validIds(raw) || (relation.has_more !== undefined && typeof relation.has_more !== 'boolean')) throw new ServiceError(409, '实验来源或下级关系读取残缺，已停止编号及编辑');
      // 公开接口对短列表可能省略分页标记；长列表或显式截断必须补读完整属性。
      if (raw.length < 20 && relation.has_more !== true && !relation.next_cursor) continue;
      const items = await this.api.all('GET', `/pages/${record.id}/properties/${encodeURIComponent(relation.id)}`);
      const complete = items.flatMap(item => item?.relation ?? [item]);
      const ids = new Set(complete.map(item => item?.id));
      if (!validIds(complete) || (relation.has_more === true && complete.length <= raw.length) || raw.some(item => !ids.has(item.id))) {
        throw new ServiceError(409, '实验关联分页不完整，已停止编号及编辑');
      }
      relation.relation = complete;
    }
    const { nodes, edges, missingRelations } = graphRecords(records);
    // 创建只需真实归属、关系和表结构，不读取无关的画布布局属性。
    if (forCreate) {
      const pendingCopies = records.filter(alive).map(record => ({ id: record.id, title: pendingExperimentTitle(record) })).filter(record => record.title);
      const verification = machine ? {
        projectRevision: pageRevision(page),
        childLinks: { paired: Boolean(paired), propertyId: children.id,
          records: Object.fromEntries(records.filter(r => alive(r) && !pendingExperimentTitle(r))
            .map(r => [r.id, r.properties.下级实验.relation.map(item => item.id).sort()])) },
      } : {};
      return { ...verification, project: { id: page.id }, databaseId: db.id, databaseSchema: db, nodes, edges, missingRelations, pendingCopies, syncChildren };
    }
    const childLinks = relations && syncChildren ? {
      propertyId: children.id,
      records: Object.fromEntries(records.map(record =>
        [record.id, (record.properties?.['下级实验']?.relation || []).map(item => item.id)]))
    } : undefined;
    let layoutProperty = property(page, this.layoutField);
    if (!layoutProperty || layoutProperty.type !== 'rich_text') throw new ServiceError(409, '项目缺少文本类型的 Canvas 状态属性');
    if (layoutProperty.rich_text?.length || layoutProperty.has_more) {
      if (!layoutProperty.id) throw new ServiceError(503, '画布状态缺少属性标识，无法确认布局完整性');
      const items = await this.api.all('GET', `/pages/${page.id}/properties/${encodeURIComponent(layoutProperty.id)}`);
      layoutProperty = { ...layoutProperty, rich_text: items.flatMap(item => item.rich_text ? (Array.isArray(item.rich_text) ? item.rich_text : [item.rich_text]) : [item]) }; // 分页结果直接返回 RichText，兼容旧版包装。
      if (!layoutProperty.rich_text.length || layoutProperty.rich_text.some(item => !item || (typeof item.plain_text !== 'string' && typeof item.text?.content !== 'string'))) throw new ServiceError(503, '画布状态分页响应不完整，未覆盖原数据');
    }
    const raw = plain(layoutProperty.rich_text);
    let layout = null; let layoutWarning;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.schemaVersion !== 1) layoutWarning = '画布状态版本暂不支持，未覆盖原数据';
        else if (parsed.ownerProjectId === page.id && parsed.experimentDatabaseId === db.id) {
          const ids = new Set(nodes.map(n => n.id));
          if (parsed.cardColor !== undefined && (typeof parsed.cardColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(parsed.cardColor))) layoutWarning = '画布颜色格式有误，未覆盖原数据';
          else if (!parsed.nodes || typeof parsed.nodes !== 'object' || Array.isArray(parsed.nodes) || Object.entries(parsed.nodes).some(([id, p]) => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || Math.abs(p.x) > 1e6 || Math.abs(p.y) > 1e6)) layoutWarning = '画布坐标格式有误，未覆盖原数据';
          else layout = { ...parsed, nodes: Object.fromEntries(Object.entries(parsed.nodes).filter(([id]) => ids.has(id))) };
        } else layoutWarning = '画布所属项目或实验表不匹配，未覆盖原数据';
      } catch { layoutWarning = '画布状态格式有误，未覆盖原数据'; }
    }
    return { project: { id: page.id, title: plain(Object.values(page.properties).find(p => p.type === 'title')?.title), slug }, nodes, edges, statusOptions: (db.properties?.['状态']?.select?.options || []).map(option => option.name), layout, revision: etag, databaseId: db.id, layoutWarning, missingRelations, childLinks };
  }
  /** 原位更新同一画布属性；输入坐标和旧版本，输出确认后的持久状态。 */
  async save(slug, { revision, positions, cardColor }) {
    if (typeof revision !== 'string' || !revision) throw new ServiceError(409, '缺少页面版本，请刷新后重试');
    if (cardColor !== undefined && (typeof cardColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(cardColor))) throw new ServiceError(400, '卡片颜色必须是 RGB 十六进制颜色');
    const graph = await this.load(slug);
    stageNumbers(graph); // 来源不完整时，布局编辑也保持只读。
    if (graph.layoutWarning) throw new ServiceError(409, graph.layoutWarning);
    if (revision !== graph.revision) throw new ServiceError(409, '项目已更新，请刷新后重试');
    if (!positions || typeof positions !== 'object' || Array.isArray(positions)) throw new ServiceError(400, '坐标格式错误');
    const ids = new Set(graph.nodes.map(n => n.id)); const normalized = {};
    if (Object.keys(positions).length > 1000) throw new ServiceError(400, '单项目节点数量超出当前画布容量');
    for (const [id, point] of Object.entries(positions).sort(([a], [b]) => a.localeCompare(b))) {
      if (!ids.has(id) || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || Math.abs(point.x) > 1e6 || Math.abs(point.y) > 1e6) throw new ServiceError(400, '坐标含无效或不属于本项目的节点');
      normalized[id] = { x: Math.round(point.x), y: Math.round(point.y) };
    }
    // urlSlug 只记录已完成同步的地址；颜色保存不能抢先确认嵌入已迁移。
    const layout = { schemaVersion: 1, ownerProjectId: graph.project.id, experimentDatabaseId: graph.databaseId, urlSlug: validSlug(graph.layout?.urlSlug) ? graph.layout.urlSlug : slug, nodes: normalized };
    const savedColor = cardColor ?? graph.layout?.cardColor; // 老客户端保存坐标时保留已有颜色。
    if (savedColor !== undefined) layout.cardColor = savedColor.toLowerCase();
    const content = JSON.stringify(layout);
    if (Buffer.byteLength(content) > 64000) throw new ServiceError(400, '布局超过当前安全容量，未保存');
    if (JSON.stringify(graph.layout) === content) return { revision: graph.revision, layout };
    // 分段承载文本，更新仍为单次页面 PATCH，不上传附件。
    const richText = Array.from({ length: Math.ceil(content.length / 1800) }, (_, i) => ({ type: 'text', text: { content: content.slice(i * 1800, (i + 1) * 1800) } }));
    await this.api.request('PATCH', `/pages/${graph.project.id}`, { properties: { [this.layoutField]: { type: 'rich_text', rich_text: richText } } }, revision);
    this.invalidate(slug);
    const { data: saved, etag } = await this.api.request('GET', `/pages/${graph.project.id}`);
    const savedProperty = property(saved, this.layoutField);
    let confirmed = plain(savedProperty?.rich_text);
    if (savedProperty?.id) {
      const items = await this.api.all('GET', `/pages/${graph.project.id}/properties/${encodeURIComponent(savedProperty.id)}`);
      confirmed = plain(items.flatMap(item => item.rich_text ? (Array.isArray(item.rich_text) ? item.rich_text : [item.rich_text]) : [item]));
    }
    if (confirmed !== content) throw new ServiceError(409, '保存结果已变化，请刷新确认');
    return { revision: etag, layout };
  }
}
