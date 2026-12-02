let elkPromise;
export const WIDTH = 248;
export const HEIGHT = 128;
const SERPENTINE_MIN_LENGTH = 4;
const SERPENTINE_ROW_MAX = 4;

const numberCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** 比较实验编号；输入节点，输出自然顺序，空编号末置、重复编号用稳定 ID 排序。 */
export function compareExperiments(a, b) {
  const left = String(a.number ?? '').trim(), right = String(b.number ?? '').trim();
  if (!left !== !right) return left ? -1 : 1;
  const leftPrefix = /^[A-Z]+(?=-?\d)/.exec(left)?.[0];
  const rightPrefix = /^[A-Z]+(?=-?\d)/.exec(right)?.[0];
  if (leftPrefix && rightPrefix) {
    // 旧号和新号混排时按编号本身排序，连字符不参与比较。
    const trackOrder = leftPrefix.length - rightPrefix.length;
    if (trackOrder) return trackOrder;
    return numberCollator.compare(left.replace('-', ''), right.replace('-', '')) || String(a.id).localeCompare(String(b.id));
  }
  return numberCollator.compare(left, right) || String(a.id).localeCompare(String(b.id));
}

/** 校正已保存的同层顺序；复用原坐标槽位，不移动横坐标、不重置颜色或手动间距。 */
export function orderSavedPositions(graph, positions) {
  const layers = new Map(), ordered = { ...positions };
  for (const node of graph.nodes) {
    const point = positions[node.id];
    if (point) layers.set(point.x, [...layers.get(point.x) || [], node]);
  }
  for (const nodes of layers.values()) {
    const slots = nodes.map(node => positions[node.id].y).sort((a, b) => a - b);
    nodes.sort(compareExperiments).forEach((node, i) => { ordered[node.id] = { ...positions[node.id], y: slots[i] }; });
  }
  return ordered;
}

/** 按 Helix 上游追溯规则聚焦；输入节点与边，输出保留的节点和边 ID，兼容循环。 */
export function lineageFocus(id, edges) {
  const nodes = new Set([id]), links = new Set(), queue = [id];
  const incoming = new Map();
  for (const edge of edges) incoming.set(edge.target, [...incoming.get(edge.target) || [], edge]);
  for (let i = 0; i < queue.length; i++) for (const edge of incoming.get(queue[i]) || []) {
    links.add(edge.id);
    if (!nodes.has(edge.source)) { nodes.add(edge.source); queue.push(edge.source); }
  }
  return { nodes, links };
}

/** 收缩连续单链，允许尾端分叉，合流点始终独立排布。 */
function linearBlocks(component, byId, parents, outgoing) {
  const continuable = id => parents.get(id).length <= 1 && outgoing.get(id).length === 1;
  const owners = new Map();
  const blocks = [];
  for (const id of component) {
    const [parent] = parents.get(id);
    if (parents.get(id).length > 1 || (parent && continuable(parent))) continue;
    const chain = [];
    for (let current = id; ; ) {
      chain.push(current);
      const [next] = outgoing.get(current);
      if (!continuable(current) || parents.get(next).length > 1) break;
      current = next;
    }
    if (chain.length < SERPENTINE_MIN_LENGTH) continue;
    let rows = Math.max(2, Math.ceil(chain.length / SERPENTINE_ROW_MAX));
    if (outgoing.get(chain.at(-1)).length && rows % 2 === 0) rows++; // 有后续的长链从右侧接出。
    const cols = Math.ceil(chain.length / rows);
    const cells = [];
    for (let row = 0, index = 0, cursor = 0; row < rows; row++) {
      const count = Math.floor(chain.length / rows) + Number(row < chain.length % rows);
      const direction = row % 2 ? -1 : 1;
      for (let slot = 0; slot < count; slot++) {
        cells.push({ id: chain[index++], row, col: cursor + slot * direction });
      }
      cursor += (count - 1) * direction; // 下一行紧接上一行末尾，拐点垂直对齐。
    }
    const block = { head: byId.get(id), cells, cols, rows };
    blocks.push(block);
    for (const cell of cells) owners.set(cell.id, block);
  }
  if (!blocks.length) return null;
  for (const id of component) {
    if (owners.has(id)) continue;
    const block = { head: byId.get(id), cells: [{ id, row: 0, col: 0 }], cols: 1, rows: 1 };
    blocks.push(block);
    owners.set(id, block);
  }
  return { blocks, owners };
}

/** 按前置块的完整宽度分列，纵向为相交列范围预留整块的高度。 */
function placeBlocks({ blocks, owners }, queue, parents, rowStep, colStep) {
  const layers = new Map(), placed = [];
  for (const id of queue) {
    const block = owners.get(id);
    if (block?.head.id !== id) continue;
    block.parents = parents.get(id).map(parent => owners.get(parent));
    block.col = Math.max(0, ...block.parents.map(parent => parent.col + parent.cols));
    if (!layers.has(block.col)) layers.set(block.col, []);
    layers.get(block.col).push(block);
  }
  for (const [, layer] of [...layers].sort(([a], [b]) => a - b)) {
    layer.sort((a, b) => compareExperiments(a.head, b.head));
    const exits = layer.flatMap(block => block.parents.map(parent => parent.row + parent.rows - 1));
    const center = exits.length ? exits.reduce((sum, row) => sum + row, 0) / exits.length : 0;
    let row = center - (layer.reduce((sum, block) => sum + block.rows, 0) - 1) / 2;
    for (const block of layer) {
      const obstacles = placed.filter(other => other.col + other.cols > block.col).sort((a, b) => a.row - b.row);
      for (const other of obstacles) {
        if (row < other.row + other.rows && row + block.rows > other.row) row = other.row + other.rows;
      }
      block.row = row;
      row += block.rows;
      placed.push(block);
    }
  }
  const positions = {};
  for (const block of blocks) for (const cell of block.cells) {
    positions[cell.id] = { x: 12 + (block.col + cell.col) * colStep, y: (block.row + cell.row) * rowStep };
  }
  return positions;
}

/** 对 DAG 按最长来源深度分层，长链按矩形块折行，循环图退回 ELK。 */
export async function arrange(graph) {
  const sorted = [...graph.nodes].sort(compareExperiments);
  const ids = new Set(sorted.map(n => n.id));
  const edges = [...graph.edges].filter(e => ids.has(e.source) && ids.has(e.target)).sort((a,b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  const incoming = new Map(sorted.map(n => [n.id, 0])), depth = new Map(sorted.map(n => [n.id, 0]));
  const outgoing = new Map(sorted.map(n => [n.id, []]));
  for (const e of edges) { incoming.set(e.target, incoming.get(e.target) + 1); outgoing.get(e.source).push(e.target); }
  const queue = sorted.filter(n => incoming.get(n.id) === 0).map(n => n.id);
  for (let i = 0; i < queue.length; i++) for (const target of outgoing.get(queue[i])) {
    depth.set(target, Math.max(depth.get(target), depth.get(queue[i]) + 1));
    incoming.set(target, incoming.get(target) - 1);
    if (!incoming.get(target)) queue.push(target);
  }
  if (queue.length === sorted.length) {
    const byId = new Map(sorted.map(node => [node.id, node]));
    const parents = new Map(sorted.map(node => [node.id, []]));
    const neighbors = new Map(sorted.map(node => [node.id, []]));
    for (const { source, target } of edges) {
      neighbors.get(source).push(target);
      neighbors.get(target).push(source);
      parents.get(target).push(source);
    }
    const roots = sorted.filter(node => !parents.get(node.id).length).sort((a, b) =>
      (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
    // 从最早起点遍历无向连接。孤立起点与其它连通分量使用相同的块规则。
    const seen = new Set();
    const positions = {};
    const skips = edges.filter(e => depth.get(e.target) - depth.get(e.source) > 1).length;
    const rowGap = 48 + Math.min(64, skips * 6), columnGap = 96 + Math.min(144, skips * 12);
    let bottom;
    for (const root of roots) {
      if (seen.has(root.id)) continue;
      seen.add(root.id);
      const component = [root.id];
      const layers = new Map();
      for (const id of component) {
        const rank = depth.get(id);
        if (!layers.has(rank)) layers.set(rank, []);
        layers.get(rank).push(byId.get(id));
        for (const next of neighbors.get(id)) {
          if (!seen.has(next)) { seen.add(next); component.push(next); }
        }
      }
      const folded = linearBlocks(component, byId, parents, outgoing);
      if (folded) {
        const local = placeBlocks(folded, queue, parents, HEIGHT + rowGap, WIDTH + columnGap);
        const rows = Object.values(local).map(point => point.y);
        const shift = bottom === undefined ? 0 : bottom + HEIGHT + 2 * rowGap - Math.min(...rows);
        for (const [id, point] of Object.entries(local)) positions[id] = { x: point.x, y: point.y + shift };
        bottom = Math.max(...rows) + shift;
        continue;
      }
      const radius = (Math.max(...[...layers.values()].map(layer => layer.length)) - 1) * (HEIGHT + rowGap) / 2;
      const center = bottom === undefined ? 0 : bottom + HEIGHT + 2 * rowGap + radius;
      for (const [rank, layer] of layers) {
        layer.sort(compareExperiments).forEach((node, i) => {
          positions[node.id] = { x: 12 + rank * (WIDTH + columnGap), y: center + (i - (layer.length - 1) / 2) * (HEIGHT + rowGap) };
        });
      }
      bottom = center + radius;
    }
    return positions;
  }
  elkPromise ||= import('elkjs/lib/elk.bundled.js').then(module => new module.default());
  const result = await (await elkPromise).layout({id:'root',layoutOptions:{'elk.algorithm':'layered','elk.direction':'RIGHT','elk.spacing.nodeNode':'48','elk.layered.spacing.nodeNodeBetweenLayers':'96'},children:sorted.map(n=>({id:n.id,width:WIDTH,height:HEIGHT})),edges:edges.map(e=>({id:e.id,sources:[e.source],targets:[e.target]}))});
  const raw = Object.fromEntries((result.children || []).map(n => [n.id,{x:n.x,y:n.y}]));
  return orderSavedPositions(graph, raw); // 循环不强行伪造拓扑方向。
}

/** 只在缺少坐标的节点均为孤立起点时追加到底部，保留其余坐标。 */
export function appendIndependentPositions(graph, positions) {
  const missing = graph.nodes.filter(node => !positions[node.id]);
  if (!missing.length || !Object.keys(positions).length) return null;
  const connected = new Set(graph.edges.flatMap(edge => [edge.source, edge.target]));
  if (missing.some(node => connected.has(node.id) || node.sourceIds?.length)) return null;
  const result = { ...positions };
  let y = Math.max(...Object.values(positions).map(point => point.y));
  const x = Math.min(...Object.values(positions).map(point => point.x));
  for (const node of missing.sort(compareExperiments)) {
    y += HEIGHT + 96; // 与旧图留出比普通行距更大的垂直空白。
    result[node.id] = { x, y };
  }
  return result;
}

/** 首次展示时生成布局；随后只补新节点的坐标，显式自动排列另走全图布局。 */
export async function displayPositions(graph, known) {
  const appended = appendIndependentPositions(graph, known);
  if (appended) return appended;
  const missing = graph.nodes.filter(node => !known[node.id]);
  if (!missing.length) return known;
  const automatic = await arrange(graph);
  if (!Object.keys(known).length) return automatic;
  const result = { ...known };
  for (const { id } of missing.sort(compareExperiments)) {
    const { x, y: proposedY } = automatic[id];
    let y = proposedY;
    while (Object.values(result).some(point => Math.abs(point.x - x) < WIDTH && Math.abs(point.y - y) < HEIGHT + 48)) y += HEIGHT + 48;
    result[id] = { x, y };
  }
  return result;
}

/** 用水平切线连接途经点；输入通道点，输出平滑三次曲线及真实曲线采样。 */
function smoothRoute(points, restore = point => point) {
  const xy = point => { const { x, y } = restore(point); return `${x} ${y}`; };
  let path = `M ${xy(points[0])}`; const samples=[];
  for(let i=1;i<points.length;i++) {
    const a=points[i-1],b=points[i],c=(b.x-a.x)*.45;
    path+=` C ${xy({x:a.x+c,y:a.y})}, ${xy({x:b.x-c,y:b.y})}, ${xy(b)}`;
    for(let k=0;k<=128;k++){const t=k/128,u=1-t;samples.push(restore({x:u*u*u*a.x+3*u*u*t*(a.x+c)+3*u*t*t*(b.x-c)+t*t*t*b.x,y:u*u*u*a.y+3*u*u*t*a.y+3*u*t*t*b.y+t*t*t*b.y}));}
  }
  return {path,samples};
}

/** 跨层线穿过各列最近的行间通道；输入端点和卡片，输出无直角的平滑路径。 */
export function edgeRoute({sourceX:sx,sourceY:sy,targetX:tx,targetY:ty,source,target}, nodes, {width=WIDTH,height=HEIGHT,restore}={}) {
  const endpoints=[{x:sx,y:sy},{x:tx,y:ty}];
  const direct=smoothRoute(endpoints);
  const obstacles=nodes.filter(n=>n.id!==source&&n.id!==target);
  const blocked=direct.samples.some(p=>obstacles.some(n=>p.x>n.position.x-6&&p.x<n.position.x+width+6&&p.y>n.position.y-6&&p.y<n.position.y+height+6));
  if(!blocked&&tx>sx)return {...(restore?smoothRoute(endpoints,restore):direct),detour:false};
  const columns=new Map();
  for(const n of obstacles)if(n.position.x>sx&&n.position.x+width<tx)columns.set(n.position.x,[...columns.get(n.position.x)||[],n]);
  const points=[{x:sx,y:sy}];
  for(const [x,rows] of [...columns].sort(([a],[b])=>a-b)) {
    rows.sort((a,b)=>a.position.y-b.position.y);
    const ideal=sy+(ty-sy)*(x+width/2-sx)/(tx-sx);
    const slots=[rows[0].position.y-32,rows.at(-1).position.y+height+32];
    for(let i=1;i<rows.length;i++)if(rows[i].position.y-rows[i-1].position.y-height>=24)slots.push((rows[i-1].position.y+height+rows[i].position.y)/2);
    const y=slots.sort((a,b)=>Math.abs(a-ideal)-Math.abs(b-ideal)||a-b)[0];
    points.push({x:x-16,y},{x:x+width+16,y}); // 在整列宽度内保持通道高度，转弯只发生在列间。
  }
  if(!columns.size&&tx<=sx){
    const top=Math.min(...nodes.map(n=>n.position.y))-64;
    points.push({x:sx+64,y:top},{x:tx-64,y:top}); // 循环图仍保留回边，使用平滑外侧通道。
  }
  points.push({x:tx,y:ty});
  return {...smoothRoute(points,restore),detour:true};
}

/** 由当前卡片坐标选择相向边；同列优先走垂直边，有横向空隙时从两侧进出。 */
export function edgeHandles(source, target) {
  const dx = target.position.x - source.position.x, dy = target.position.y - source.position.y;
  if (Math.abs(dx) > WIDTH || Math.abs(dy) < HEIGHT && Math.abs(dx) / WIDTH >= Math.abs(dy) / HEIGHT) {
    return dx >= 0 ? { sourceHandle: 'right', targetHandle: 'left' } : { sourceHandle: 'left', targetHandle: 'right' };
  }
  return dy >= 0 ? { sourceHandle: 'bottom', targetHandle: 'top' } : { sourceHandle: 'top', targetHandle: 'bottom' };
}

/** 把四种方向转为同一种通道路由，再还原路径与采样坐标。 */
export function routeBetween(source, target, nodes) {
  const { sourceHandle } = edgeHandles(source, target);
  const vertical = sourceHandle === 'top' || sourceHandle === 'bottom';
  const reverse = sourceHandle === 'left' || sourceHandle === 'top';
  const width = vertical ? HEIGHT : WIDTH, height = vertical ? WIDTH : HEIGHT;
  const transform = ({ x, y }) => ({ x: (reverse ? -1 : 1) * (vertical ? y : x), y: vertical ? x : y });
  const normalized = node => {
    const point = transform(node.position);
    return { id: node.id, position: { x: point.x - (reverse ? width : 0), y: point.y } };
  };
  const a = normalized(source).position, b = normalized(target).position;
  const restore = ({ x, y }) => {
    const along = reverse ? -x : x;
    return vertical ? { x: y, y: along } : { x: along, y };
  };
  return edgeRoute({
    source: source.id, target: target.id, sourceX: a.x + width, sourceY: a.y + height / 2, targetX: b.x, targetY: b.y + height / 2,
  }, nodes.map(normalized), { width, height, restore: vertical || reverse ? restore : undefined });
}

/** 将绕行线纳入视口；输入节点和边，输出完整画布包围框。 */
export function canvasBounds(nodes, edges) {
  if (!nodes.length) return {x:0,y:0,width:1,height:1};
  const points=nodes.flatMap(n=>[n.position,{x:n.position.x+WIDTH,y:n.position.y+HEIGHT}]);
  const byId=new Map(nodes.map(n=>[n.id,n]));
  edges.forEach(e=>{
    const s=byId.get(e.source),t=byId.get(e.target); if(!s||!t)return;
    points.push(...routeBetween(s,t,nodes).samples);
  });
  const x=Math.min(...points.map(p=>p.x)),y=Math.min(...points.map(p=>p.y));
  return {x,y,width:Math.max(...points.map(p=>p.x))-x,height:Math.max(...points.map(p=>p.y))-y};
}
