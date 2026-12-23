import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { ServiceError, validSlug, alive, plain } from './flowus.mjs';
import { Experiments, sourceValues, titleValue, uuid } from './experiments.mjs';
import { childLinkChanges, numberingChanges, prefix, reconcileNumbers, stageNumbers } from './numbering.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
const ordered = nodes => [...nodes].sort((a, b) => a.id.localeCompare(b.id));
const validRequest = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(id);
const fail = (code, status = 409) => { throw new ServiceError(status, code, { code }); };
const actions = ['capabilities', 'graph', 'plan', 'commit', 'status', 'recover'];

function receiptView(entry) {
  const { projectId, databaseId, requestId, number, title, sourceIds, template, changes, copyId, state } = entry;
  return { projectId, databaseId, requestId, number, title, sourceIds, template, changes, nodeId: copyId ?? null,
    state, reconciled: state === 'completed', ...(entry.code && { code: entry.code }) };
}

// 只持久化原图指纹。恢复时允许已批准的改号部分成功，不接受关系漂移。
function topology(graph, entry) {
  const changes = new Map(entry.changes.map(c => [c.id, c]));
  return digest([graph.databaseId, graph.childLinks.propertyId, graph.childLinks.paired,
    ordered(graph.nodes).filter(n => n.id !== entry.copyId).map(n => {
      const change = changes.get(n.id);
      return [n.id, n.createdTime, [...n.sourceIds].sort(), change?.newTitle === n.title ? change.oldTitle : n.title];
    })]);
}

export class Headless {
  constructor(projects, config, receipts) {
    const { tokenHash, scopes = {}, databaseScope, templates = {} } = config;
    const valid = rule => Array.isArray(rule?.actions) && rule.actions.every(a => actions.includes(a))
      && (rule.renumber === undefined || typeof rule.renumber === 'boolean');
    if (!/^[a-f0-9]{64}$/.test(tokenHash) ||
        (databaseScope ? !uuid(projects.database) || !valid(databaseScope) : !Object.keys(scopes).length) ||
        Object.entries(scopes).some(([id, rule]) => !uuid(id) || !valid(rule) ||
          (databaseScope ? rule.slug !== undefined : !validSlug(rule.slug)))) throw new Error('Invalid machine configuration');
    this.databaseScope = databaseScope;
    this.projects = projects;
    this.scopes = scopes;
    this.tokenHash = Buffer.from(tokenHash, 'hex');
    this.templates = { stage: projects.experiments.templateId, try_start: templates.try_start, try_finish: templates.try_finish };
    this.receipts = receipts;
  }

  authorize(headers) {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(headers.authorization ?? '')?.[1];
    if (!token || headers.origin !== undefined || headers.cookie !== undefined || headers['sec-fetch-site'] !== undefined
      || !timingSafeEqual(Buffer.from(hash(token), 'hex'), this.tokenHash)) fail('UNAUTHORIZED', 401);
  }

  async handle(action, body) {
    const { projectId, requestId } = body ?? {};
    if (!uuid(projectId)) fail('FORBIDDEN', 403);
    const rule = this.scopes[projectId];
    const base = this.databaseScope;
    // 总表模式下例外只能收窄权限，空动作列表表示禁用。
    const scope = base && rule ? { actions: base.actions.filter(a => rule.actions.includes(a)),
      renumber: base.renumber && rule.renumber } : base || rule;
    if (!scope || !actions.includes(action) || !scope.actions.includes(action)) fail('FORBIDDEN', 403);
    const create = action === 'plan' || action === 'commit';
    const keys = ['projectId'];
    if (!['capabilities', 'graph'].includes(action)) {
      if (!validRequest(requestId)) fail('INVALID_INPUT', 400);
      keys.push('requestId');
    }
    if (create) keys.push('sourceIds', 'title', 'template');
    if (action === 'commit') keys.push('approval');
    if (Object.keys(body).some(key => !keys.includes(key))) fail('INVALID_INPUT', 400);
    const slug = base ? await this.currentSlug(projectId) : scope.slug;
    return this.projects.withMutation(slug, async () => {
      // 排队后重新核实简写、项目和直属实验表，已完成的回执也不能绕过授权。
      const graph = await this.load(slug, projectId);
      if (action === 'capabilities') return { version: 1, projectId, actions: scope.actions,
        renumber: scope.renumber === true, templates: Object.keys(this.templates).filter(k => uuid(this.templates[k])) };
      const previous = requestId && this.receipts.get(requestId);
      if (previous && (previous.projectId !== projectId || previous.databaseId !== graph.databaseId ||
          previous.requestId !== requestId)) fail('REQUEST_MISMATCH');
      if (action === 'status' || action === 'recover') {
        if (!previous) return { projectId, requestId, state: 'not_submitted' };
        if (action === 'status' || previous.state === 'completed') return receiptView(previous);
        if (previous.changes.length && scope.renumber !== true) fail('RENUMBER_FORBIDDEN', 403);
        return this.resume(slug, previous);
      }
      if (action === 'graph') {
        return { projectId, databaseId: graph.databaseId, nodes: graph.nodes, changes: numberingChanges(graph, stageNumbers(graph)),
          pendingCopies: graph.pendingCopies.length, paired: graph.childLinks.paired };
      }
      const title = titleValue(body.title);
      const sourceIds = sourceValues(body.sourceIds);
      const template = body.template;
      if (prefix.test(title) || typeof template !== 'string' || !Object.hasOwn(this.templates, template)) fail('INVALID_INPUT', 400);
      const input = { projectId, requestId, title, sourceIds, template };
      if (previous) {
        if (previous.fingerprint !== digest(input)) fail('REQUEST_MISMATCH');
        return receiptView(previous);
      }
      if (graph.pendingCopies.length) fail('PENDING_COPY');
      // 机器只增加本次边，不借创建请求修复其他历史链接。
      if (childLinkChanges(graph, new Set(sourceIds)).size) fail(action === 'plan' ? 'EXISTING_LINK_DRIFT' : 'STALE_PLAN');
      const { entry, plan, worker, existing } = await this.prepare(graph, input);
      const approval = digest([1, input, entry.snapshot, graph.projectRevision, entry.changes, existing]);
      if (action === 'plan') return { ...receiptView(entry), existing, approval,
        templateRevision: plan.templateRevision, canCommit: !existing.length && (!entry.changes.length || scope.renumber === true) };
      if (body.approval !== approval) fail('STALE_PLAN');
      if (existing.length) fail('EXISTING_DRIFT');
      if (entry.changes.length && scope.renumber !== true) fail('RENUMBER_FORBIDDEN', 403);
      // 读取正文可能很慢，复制前再核对项目、来源和所有旧页版本。
      const latest = await this.load(slug, projectId);
      if (snapshot(latest) !== snapshot(graph) || latest.projectRevision !== graph.projectRevision || latest.pendingCopies.length) fail('STALE_PLAN');
      const current = await this.projects.api.request('GET', '/pages/' + worker.templateId);
      if (!alive(current.data) || current.etag !== plan.templateRevision) fail('STALE_PLAN');
      entry.marker = 'Helix 新建中 ' + randomBytes(32).toString('hex');
      entry.state = 'unknown';
      entry.code = 'COPY_UNKNOWN';
      this.receipts.reserve(entry); // 在唯一一次 duplicate 前落盘，崩溃也不自动重发。
      return this.resume(slug, entry, { plan, worker });
    });
  }

  /** 仅在指定总表内查找，不用调用者给出的 UUID 探测任意页面。 */
  async currentSlug(projectId) {
    const { api, database, slugField } = this.projects;
    const rows = await api.all('POST', '/databases/' + database + '/query');
    const matches = rows.filter(row => row.id === projectId && alive(row) && row.parent?.database_id === database);
    if (matches.length !== 1) fail('FORBIDDEN', 403);
    const field = matches[0].properties?.[slugField];
    const slug = plain(field?.rich_text);
    if (field?.type !== 'rich_text' || field.has_more || field.next_cursor || !validSlug(slug)) fail('PROJECT_CHANGED');
    return slug;
  }

  async load(slug, projectId) {
    const graph = await this.projects.load(slug, { forCreate: true, machineProjectId: projectId });
    if (!graph.projectRevision || graph.nodes.some(n => !n.revision || !n.createdTime)) fail('MISSING_REVISION');
    stageNumbers(graph);
    return graph;
  }

  async prepare(graph, input) {
    const { projectId, requestId, title, sourceIds, template } = input;
    const templateId = this.templates[template];
    if (!uuid(templateId)) fail('TEMPLATE_UNCONFIGURED');
    const worker = new Experiments(this.projects, templateId, template);
    const existing = numberingChanges(graph, stageNumbers(graph));
    const { number, renames: changes } = worker.planNumbers(graph, sourceIds, requestId);
    let plan;
    try { plan = await worker.prepareCopy(graph, sourceIds, title, number); }
    catch (error) {
      if ([403, 404, 409, 413].includes(error.status)) fail('INVALID_TEMPLATE_OR_SOURCE');
      throw error;
    }
    const entry = { projectId, databaseId: graph.databaseId, requestId, template, sourceIds, number,
      title: number + '. ' + title, changes, state: 'planned', fingerprint: digest(input),
      snapshot: digest([snapshot(graph), templateId, plan]) };
    entry.topology = topology(graph, entry);
    return { entry, existing, plan, worker };
  }

  /** 只允许首次提交复制。重启后按随机标记找回副本，或只做协调。 */
  async resume(slug, entry, initial) {
    const save = () => this.receipts.save(entry);
    try {
      let pending = initial;
      if (!initial) {
        const graph = await this.load(slug, entry.projectId);
        if (graph.databaseId !== entry.databaseId) fail('PROJECT_CHANGED');
        const matches = graph.pendingCopies.filter(c => c.title === entry.marker);
        if (!entry.copyId && matches.length === 1) entry.copyId = matches[0].id;
        if (!entry.copyId) fail('COPY_UNKNOWN');
        const visible = graph.nodes.some(n => n.id === entry.copyId);
        if (visible && entry.sourceIds.length && !entry.quotesApplied) fail('COPY_CHANGED');
        if (!visible) {
          if (matches.length !== 1 || matches[0].id !== entry.copyId) fail('COPY_CHANGED');
          const input = { projectId: entry.projectId, requestId: entry.requestId, title: entry.title.slice(entry.number.length + 2),
            sourceIds: entry.sourceIds, template: entry.template };
          pending = await this.prepare(graph, input);
          if (pending.entry.snapshot !== entry.snapshot) fail('COPY_CHANGED');
        }
      }
      if (pending) {
        const copy = { ...entry, attempted: !initial, recoveredCopy: !initial, plan: pending.plan };
        copy.checkpoint = () => {
          entry.copyId = copy.copyId;
          entry.quoteAttempt = copy.quoteAttempt;
          entry.quotesApplied = copy.quotesApplied;
          entry.state = 'partial';
          entry.code = 'COPY_PENDING';
          save();
        };
        await pending.worker.finishCopy(copy, []);
      }
      entry.state = 'partial';
      entry.code = 'RECONCILE_PENDING';
      save();
      await this.verify(slug, entry);
      entry.state = 'completed';
      delete entry.code;
    } catch (error) {
      entry.state = entry.copyId ? 'partial' : 'unknown';
      if (!entry.copyId) entry.code = 'COPY_UNKNOWN';
      else if (error.details?.code) entry.code = error.details.code;
      else if (entry.code === 'COPY_UNKNOWN') entry.code = 'COPY_PENDING';
    } finally { this.projects.invalidate(slug); }
    save();
    return receiptView(entry);
  }

  async verify(slug, entry) {
    const childScope = new Set([...entry.sourceIds, entry.copyId]);
    const load = async () => {
      const graph = await this.load(slug, entry.projectId);
      const node = graph.nodes.find(n => n.id === entry.copyId);
      if (!node || node.title !== entry.title || digest([...node.sourceIds].sort()) !== digest(entry.sourceIds)
          || topology(graph, entry) !== entry.topology || stageNumbers(graph).get(node.id) !== entry.number) fail('GRAPH_CHANGED');
      if (!graph.childLinks.paired) {
        // 反向写入以整列替换，只允许缺少本次新增的子页。
        for (const [id, expected] of childLinkChanges(graph, childScope)) {
          const before = expected.filter(child => child !== entry.copyId).sort();
          if (digest(before) !== digest(graph.childLinks.records[id])) fail('GRAPH_CHANGED');
        }
      }
      return graph;
    };
    // 独立字段由同一个协调器写入。原生双向字段只等待 FlowUs。
    const read = async () => {
      for (let i = 0; ; i++) {
        const graph = await load();
        if (!graph.childLinks.paired || !childLinkChanges(graph, childScope).size) return graph;
        if (i === 2) fail('PAIR_PENDING');
        await wait(500);
      }
    };
    await reconcileNumbers(this.projects, slug, { load: read, childScope, allowedChanges: entry.changes });
  }
}

function snapshot(graph) {
  return digest([graph.project.id, graph.databaseId, graph.databaseSchema.properties, graph.childLinks,
    ordered(graph.nodes).map(n => [n.id, n.title, n.revision, n.createdTime, [...n.sourceIds].sort()])]);
}
