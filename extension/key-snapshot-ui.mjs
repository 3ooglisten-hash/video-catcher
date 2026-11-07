import {icon, setIcon} from './ui/icon.mjs';
import {
  formatSnapshotTime,
  snapshotUnsupportedNote,
  keySnapshotCheckingView,
  keySnapshotView,
  keySnapshotSteps
} from './key-snapshot-view.mjs';

export {
  formatSnapshotTime,
  snapshotUnsupportedNote,
  keySnapshotCheckingView,
  keySnapshotView,
  keySnapshotSteps
};

function make(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function applyKeySnapshotView(view) {
  const panel = document.getElementById('key-snapshot');
  if (!panel) return;
  panel.dataset.tone = view.tone;
  const iconNode = document.getElementById('key-snapshot-icon');
  if (iconNode) {
    setIcon(iconNode, view.icon);
    iconNode.classList.toggle('spin', view.spin);
  }
  const lead = document.getElementById('key-snapshot-summary');
  if (lead) lead.textContent = view.lead;
  const hint = document.getElementById('key-snapshot-hint');
  hint.textContent = view.hint;
  hint.hidden = !view.hint;
  document.getElementById('key-snapshot-scan').hidden = !view.scan;

  const chips = document.getElementById('key-snapshot-chips');
  chips.replaceChildren(...view.chips.map(chip => make('span', `chip ${chip.kind}`, chip.text)));
  chips.hidden = !view.chips.length;

  const body = document.getElementById('key-snapshot-body');
  body.textContent = view.body;
  body.hidden = !view.body;
  const note = document.getElementById('key-snapshot-note');
  note.textContent = view.note;
  note.hidden = !view.note;

  const list = document.getElementById('key-snapshot-list');
  if (view.list) {
    document.getElementById('key-snapshot-list-title').textContent = view.list.title;
    document.getElementById('key-snapshot-rows').replaceChildren(...view.list.rows.map(row => {
      const item = make('li', 'key-row');
      item.dataset.status = row.status;
      const name = make('span', 'key-name', row.name);
      const where = make('span', 'key-where', row.where);
      const state = make('span', 'key-state', row.label);
      item.append(icon(row.icon), name, where, state);
      return item;
    }));
    list.open = view.list.open;
    list.hidden = false;
  } else {
    list.hidden = true;
    list.open = false;
    document.getElementById('key-snapshot-rows').replaceChildren();
  }

  document.getElementById('key-snapshot-steps').hidden = true;
  document.getElementById('key-snapshot-steps-list').replaceChildren();
  document.getElementById('key-snapshot-prepare').hidden = !view.prepare;
  document.getElementById('key-snapshot-recheck').hidden = !view.recheck;
  document.getElementById('key-snapshot-cancel').hidden = !view.cancel;
  const proceed = document.getElementById('key-snapshot-continue');
  if (view.proceed) {
    proceed.querySelector('span').textContent = view.proceed.label;
    proceed.className = view.proceed.kind;
    proceed.hidden = false;
  } else proceed.hidden = true;
}

export function applyKeySnapshotSteps(steps) {
  const box = document.getElementById('key-snapshot-steps');
  if (!box) return;
  document.getElementById('key-snapshot-steps-title').textContent = steps.title;
  document.getElementById('key-snapshot-steps-list').replaceChildren(...steps.items.map(text => make('li', '', text)));
  box.hidden = false;
}

export function toggleKeySnapshotSteps(steps) {
  const box = document.getElementById('key-snapshot-steps');
  if (!box) return false;
  if (box.hidden) { applyKeySnapshotSteps(steps); return true; }
  box.hidden = true;
  return false;
}
