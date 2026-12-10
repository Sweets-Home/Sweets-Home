// Pure layout and data rules for the VR office. No DOM, no Three.js, so it can be tested with `node --test`.
// The rules mirror the HQ dashboard (docs/hq/virtual-hq.md): founders sit in the Founders room,
// people with no task in Ready, In progress or In review wait in the break room.

export const OPEN = ['ready', 'progress', 'review'];
export const STATUS_LABEL = {
  waiting: 'Waiting', ready: 'Ready', progress: 'In progress',
  review: 'In review', merged: 'Merged', verified: 'Verified',
};
const STATUS_ORDER = ['progress', 'review', 'ready', 'waiting', 'merged', 'verified'];

export const isOpen = (task) => OPEN.includes(task.status);

export function openTasks(tasks, memberId) {
  return tasks.filter((t) => t.assignee === memberId && isOpen(t));
}

/** Every task assigned to a member, open work first. */
export function tasksFor(tasks, memberId) {
  const rank = (t) => {
    const i = STATUS_ORDER.indexOf(t.status);
    return i === -1 ? STATUS_ORDER.length : i;
  };
  return tasks.filter((t) => t.assignee === memberId).sort((a, b) => rank(a) - rank(b));
}

/** Which room a member stands in: 'fd' for founders, 'br' when idle, otherwise their department. */
export function roomOf(member, tasks, roomIds) {
  if (member.kind === 'founder') return 'fd';
  if (openTasks(tasks, member.id).length === 0) return 'br';
  return roomIds.includes(member.dept) ? member.dept : 'eng';
}

/** World offset that centres the whole office on the origin. Grid units come from office.json. */
export function officeOrigin(office) {
  let w = 0, h = 0;
  for (const d of office.departments) {
    w = Math.max(w, d.room.x + d.room.w);
    h = Math.max(h, d.room.y + d.room.h);
  }
  return { x: -(w * office.unit) / 2, z: -(h * office.unit) / 2, width: w * office.unit, depth: h * office.unit };
}

/** A room's rectangle in metres. Grid x maps to world x, grid y maps to world z. */
export function roomRect(room, unit, origin) {
  const x0 = origin.x + room.x * unit, z0 = origin.z + room.y * unit;
  const x1 = x0 + room.w * unit, z1 = z0 + room.h * unit;
  return { x0, z0, x1, z1, cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, w: x1 - x0, d: z1 - z0 };
}

/** n seat positions in a centred grid inside the rectangle, keeping a margin from the walls. */
export function seatPositions(rect, n, spacing = 1.8, margin = 1.2) {
  if (n <= 0) return [];
  const cols = Math.max(1, Math.min(n, Math.floor((rect.w - 2 * margin) / spacing) + 1));
  const rows = Math.ceil(n / cols);
  const seats = [];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / cols), col = i % cols;
    const inRow = Math.min(cols, n - row * cols);
    const x = rect.cx - ((inRow - 1) * spacing) / 2 + col * spacing;
    const z = rect.cz - ((rows - 1) * spacing) / 2 + row * spacing;
    seats.push({ x, z });
  }
  return seats;
}

/** Problems that would make the scene wrong. Empty array means the data is usable. */
export function validateData(office, tasks) {
  const errors = [];
  const roomIds = office.departments.map((d) => d.id);
  for (const need of ['eng', 'pd', 'mo', 'rl', 'sc', 'fd', 'br']) {
    if (!roomIds.includes(need)) errors.push(`missing room ${need}`);
  }
  const ids = new Set();
  for (const m of office.members) {
    if (ids.has(m.id)) errors.push(`duplicate member ${m.id}`);
    ids.add(m.id);
    if (!['agent', 'founder'].includes(m.kind)) errors.push(`${m.id}: kind must be agent or founder`);
    if (!roomIds.includes(m.dept) || m.dept === 'br') errors.push(`${m.id}: unknown dept ${m.dept}`);
  }
  for (const t of tasks) {
    if (t.assignee && !ids.has(t.assignee)) errors.push(`${t.code}: unknown assignee ${t.assignee}`);
    if (!STATUS_LABEL[t.status]) errors.push(`${t.code}: unknown status ${t.status}`);
  }
  return errors;
}
