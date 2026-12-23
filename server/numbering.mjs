import { createHash } from 'node:crypto';
import { ServiceError, plain, alive } from './flowus.mjs';

// 只识别标题首部完整编号，兼容旧字母前缀和省略终止点的标题。
export const prefix = /^(?:[A-Z]+-?\d+(?:\.\d+)*(?:[ \t]*·[ \t]*\d+)?\.?\s+|\d+(?:\.\d+)*(?:[ \t]*·[ \t]*\d+|[a-zA-Z])?\.?\s+)/;

/** 合流回到各来源共有的最深分支，按路径段比较，避免把 2.1 和 2.10 当成同一分支。 */
function commonBranch(branches) {
  const shared = branches[0].split('.');
  for (const branch of branches.slice(1)) {
    const parts = branch.split('.');
    const difference = shared.findIndex((part, index) => part !== parts[index]);
    if (difference !== -1) shared.length = difference;
  }
  return shared.join('.');
}

/** 生成 A…Z、AA… 的前缀，保留 M 给跨起点合流。 */
function rootPrefix(index) {
  let value = index + (index >= 12 ? 2 : 1);
  let result = '';
  while (value) {
    value--;
    result = String.fromCharCode(65 + value % 26) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

/** 按完整来源关系计算编号；单起点沿用旧格式，多起点按各自前缀计数。 */
export function stageNumbers({ nodes, edges, missingRelations }) {
  if (missingRelations) throw new ServiceError(409, '来源关系不完整或含表外来源，已停止编号及编辑');
  // 用创建时间和页面 ID 固定同级次序，重编后的标题不参与排序。
  const known = new Set(nodes.map(node => node.id));
  if (nodes.some(node => node.sourceIds?.some(id => !known.has(id)))) throw new ServiceError(409, '来源关系不完整或含表外来源，已停止编号及编辑');
  const ordered = [...nodes].sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
  const rank = new Map(ordered.map((n, i) => [n.id, i]));
  const incoming = new Map(ordered.map(n => [n.id, []]));
  const outgoing = new Map(ordered.map(n => [n.id, []]));
  for (const e of edges) {
    if (!incoming.has(e.target) || !outgoing.has(e.source)) throw new ServiceError(409, '来源关系不完整或含表外来源，已停止编号及编辑');
    if (!incoming.get(e.target).includes(e.source)) {
      incoming.get(e.target).push(e.source); outgoing.get(e.source).push(e.target);
    }
  }
  const compare = (a, b) => rank.get(a) - rank.get(b);
  const degree = new Map([...incoming].map(([id, sources]) => [id, sources.length]));
  const roots = ordered.filter(n => !degree.get(n.id)).map(n => n.id);
  const queue = [...roots], topo = [];
  while (queue.length) {
    const id = queue.shift(); topo.push(id);
    for (const target of outgoing.get(id)) {
      degree.set(target, degree.get(target) - 1);
      if (!degree.get(target)) { queue.push(target); queue.sort(compare); }
    }
  }
  if (topo.length !== nodes.length) throw new ServiceError(409, '实验关系存在循环，未自动重编编号');
  const prefixes = new Map(roots.map((id, index) => [id, roots.length > 1 ? rootPrefix(index) : '']));
  const tracks = new Map();

  const numbers = new Map();
  const paths = new Map();
  const stages = new Map();
  const starts = new Map();
  const branchCounts = new Map();
  for (const id of topo) {
    const sources = incoming.get(id);
    const sourceTracks = new Set(sources.map(source => tracks.get(source)));
    const track = sources.length === 0 ? prefixes.get(id) : sourceTracks.size === 1 ? tracks.get(sources[0]) : 'M';
    tracks.set(id, track);
    let branch = '';
    if (sources.length === 1) branch = starts.get(id) ?? paths.get(sources[0]);
    if (sources.length > 1 && sourceTracks.size === 1) branch = commonBranch(sources.map(source => paths.get(source)));
    const scope = track + branch;
    const stage = (stages.get(scope) || 0) + 1;
    stages.set(scope, stage);
    paths.set(id, branch);
    const body = branch ? branch + '·' + stage : String(stage);
    numbers.set(id, track ? track + '-' + body : body);

    // 流入合流节点的边不占分支号。同一分支先合流再分叉时，子分支号接着分配。
    const children = outgoing.get(id).filter(target => incoming.get(target).length === 1);
    if (children.length < 2) continue;
    const used = branchCounts.get(scope) || 0;
    children.sort(compare).forEach((target, index) => {
      const suffix = String(used + index + 1);
      starts.set(target, branch ? branch + '.' + suffix : suffix);
    });
    branchCounts.set(scope, used + children.length);
  }
  return numbers;
}

/** 只替换标题首部编号；保留标题富文本、正文和其余属性。 */
export function numberedTitle(title, number) {
  let remaining = prefix.exec(plain(title))?.[0].length || 0;
  const rest = structuredClone(title);
  for (const item of rest) if (item.annotations) {
    const { color, ...annotations } = item.annotations;
    item.annotations = { ...annotations, text_color: annotations.text_color || color || 'default', background_color: annotations.background_color || 'default' };
  }
  while (remaining && rest.length) {
    const item = rest[0], value = item.text?.content ?? item.plain_text ?? '';
    if (remaining >= value.length) { remaining -= value.length; rest.shift(); }
    else {
      if (!item.text) throw new ServiceError(409, '标题编号不在文本片段中，请先在 FlowUs 修正');
      item.text.content = value.slice(remaining); item.plain_text = item.text.content; remaining = 0;
    }
  }
  const text = `${number}. `;
  return [{ type: 'text', text: { content: text, link: null }, plain_text: text, href: null,
    annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, text_color: 'default', background_color: 'default' } }, ...rest];
}

/** 由来源边反查每条实验的直接下级，只列出需要写回的记录。 */
export function childLinkChanges(graph, scope) {
  const changes = new Map();
  if (!graph.childLinks) return changes;
  const desired = new Map(graph.nodes.map(node => [node.id, []]));
  for (const { source, target } of graph.edges) desired.get(source).push(target);
  for (const [id, children] of desired) {
    if (scope && !scope.has(id)) continue;
    const actual = new Set(graph.childLinks.records[id]);
    if (actual.size !== children.length || children.some(id => !actual.has(id))) changes.set(id, children);
  }
  return changes;
}

/** 对已有页面生成明确的改号清单，预览和写回使用同一标题算法。 */
export function numberingChanges(graph, numbers, titles = new Map()) {
  return graph.nodes.flatMap(node => {
    const newNumber = numbers.get(node.id);
    const newTitle = `${newNumber}. ${(titles.get(node.id) ?? node.title).replace(prefix, '')}`;
    if (node.title === newTitle) return [];
    return [{ id: node.id, oldNumber: node.number, oldTitle: node.title, newNumber, newTitle }];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** 确认绑定当前项目、版本、来源与具体操作。状态漂移时重新发出预览。 */
export function confirmNumbering(graph, changes, operation, approval) {
  const snapshot = graph.nodes.map(node => [node.id, node.revision, node.title, [...(node.sourceIds || [])].sort()]).sort(([a], [b]) => a.localeCompare(b));
  const token = createHash('sha256').update(JSON.stringify([graph.project?.id, graph.databaseId, snapshot, operation, changes])).digest('hex');
  if ((changes.length || approval) && token !== approval) {
    throw new ServiceError(409, changes.length ? '请确认已有实验的改号清单' : '实验数据已更新，请刷新后重试', changes.length ? { numberingPreview: { token, changes } } : undefined);
  }
}

/** 刷新时复核编号与下级导航；操作写入后的协调只接受已预览的同一批改号。 */
export async function reconcileNumbers(projects, slug, { approval, allowedChanges, load, childScope } = {}) {
  const read = load ?? (() => projects.load(slug));
  const graph = await read();
  const numbers = stageNumbers(graph);
  const changes = numberingChanges(graph, numbers);
  if (allowedChanges) {
    const allowed = new Map(allowedChanges.map(change => [change.id, change]));
    if (changes.some(change => {
      const previous = allowed.get(change.id);
      return previous?.oldTitle !== change.oldTitle || previous?.newTitle !== change.newTitle;
    })) throw new ServiceError(409, '写入后出现新的改号，请刷新并确认');
  } else confirmNumbering(graph, changes, 'reconcile', approval);
  const changedIds = new Set(changes.map(change => change.id));
  const childChanges = childLinkChanges(graph, childScope);
  // 原生配对只核验，不写反向字段。
  if (graph.childLinks?.paired && childChanges.size) throw new ServiceError(409, '等待原生关联同步');
  let changed = 0, changedChildren = 0, confirmed;
  try {
    for (const node of graph.nodes) {
      const number = numbers.get(node.id);
      const changeTitle = changedIds.has(node.id);
      const changeChildren = childChanges.has(node.id);
      if (!changeTitle && !changeChildren) continue;
      const { data: page, etag } = await projects.api.request('GET', `/pages/${node.id}`);
      const title = Object.entries(page.properties || {}).find(([, p]) => p.type === 'title');
      if (!alive(page) || page.parent?.database_id !== graph.databaseId || !title || plain(title[1].title) !== node.title || !etag) {
        throw new ServiceError(409, '实验在重编期间已变化，请刷新后重试');
      }
      // 关系变化会改变整个编号计划；不能用最新版本掩盖旧计划。
      if (node.revision && page.last_edited_time !== node.revision && etag !== node.revision) throw new ServiceError(409, '实验在重编期间已变化，请刷新后重试');
      const properties = {};
      if (changeTitle) properties[title[0]] = { type: 'title', title: numberedTitle(title[1].title, number) };
      if (changeChildren) {
        const field = page.properties['下级实验'];
        if (field?.type !== 'relation' || field.id !== graph.childLinks.propertyId) throw new ServiceError(409, '下级实验属性已变化，请刷新后重试');
        properties.下级实验 = { type: 'relation', relation: childChanges.get(node.id).map(id => ({ id })) };
      }
      await projects.api.request('PATCH', `/pages/${node.id}`, { properties }, etag);
      if (changeTitle) changed++;
      if (changeChildren) changedChildren++;
    }
    confirmed = changed || changedChildren ? await read() : graph;
    // 多页更新无事务：若期间关系变化，报告需重试，不误报整图已完成。
    const finalNumbers = stageNumbers(confirmed);
    if (graph.childLinks && confirmed.childLinks?.propertyId !== graph.childLinks.propertyId) {
      confirmed = undefined;
      throw new ServiceError(409, '下级实验属性已变化，请刷新后重试');
    }
    if (childLinkChanges(confirmed, childScope).size || confirmed.nodes.some(n => n.title !== `${finalNumbers.get(n.id)}. ${n.title.replace(prefix, '')}`)) {
      confirmed = undefined;
      throw new ServiceError(409, '关系在重编期间变化，请刷新后继续');
    }
    return { changed, ...(changedChildren ? { changedChildren } : {}), graph: confirmed };
  } catch (error) {
    if (changed || changedChildren) throw new ServiceError(error.status || 503, `已重编 ${changed} 条，更新 ${changedChildren} 条下级实验。${error.message}。再次刷新可继续完成`);
    throw error;
  } finally {
    projects.invalidate(slug);
    if (confirmed && !load) {
      projects.cache.set(slug, { value: confirmed, until: Date.now() + projects.ttl });
      if (projects.cache.size > 100) projects.cache.delete(projects.cache.keys().next().value);
    }
  }
}
