// groups.js — the small dialog for the board's task groups.
//
// Groups are boxes inside every day column ("Quick 5-min", "Long work",
// "Chem"…). Tasks get into one by being dragged there or by the Group field in
// the task form; this dialog is only for naming, colouring, ordering and
// removing them. It is opened from the board's Groups button and from a
// group's own heading, so it never needs a page in Settings.

import * as store from './store.js';
import { esc, showModal, closeModal, toast } from './ui.js';

export function openGroupManager(focusId = null) {
  const box = showModal({
    title: 'Task groups',
    sub: 'Groups show inside every day on the board. Drag a task into one, or pick it in the task form.',
    body: `
      <div class="modal-body">
        <div class="group-list" id="groupList"></div>
        <div class="group-add">
          <input id="newGroupName" class="text-input" autocomplete="off"
                 placeholder="New group — e.g. Quick (5 min), Long work, Chem" />
          <button class="btn btn--sm btn--primary" type="button" id="addGroupBtn">
            <i class="bi bi-plus-lg" aria-hidden="true"></i> Add
          </button>
        </div>
      </div>
      <div class="modal-actions">
        <span class="spacer"></span>
        <button class="btn btn--primary" type="button" data-act="done">Done</button>
      </div>`,
  });

  const list = box.querySelector('#groupList');
  const nameInput = box.querySelector('#newGroupName');
  let armedDelete = null;   // a delete button asks once before it acts

  const paint = () => {
    const groups = store.getGroups();
    const counts = new Map();
    store.getTasks().forEach(t => t.groupId && counts.set(t.groupId, (counts.get(t.groupId) || 0) + 1));

    list.innerHTML = groups.length ? groups.map((g, i) => `
      <div class="group-row" data-gid="${esc(g.id)}" style="--group-color:${esc(g.color)}">
        <span class="task-group-dot" aria-hidden="true"></span>
        <input class="text-input group-name" value="${esc(g.name)}" aria-label="Group name" autocomplete="off" />
        <div class="group-swatches" role="radiogroup" aria-label="Colour">
          ${store.GROUP_COLORS.map(c => `
            <button type="button" class="group-swatch${c === g.color ? ' active' : ''}" data-color="${c}"
                    style="--swatch:${c}" role="radio" aria-checked="${c === g.color}" aria-label="Colour ${c}"></button>`).join('')}
        </div>
        <span class="group-count">${counts.get(g.id) || 0}</span>
        <button class="icon-btn" type="button" data-move="-1" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>
          <i class="bi bi-arrow-up" aria-hidden="true"></i>
        </button>
        <button class="icon-btn" type="button" data-move="1" aria-label="Move down" ${i === groups.length - 1 ? 'disabled' : ''}>
          <i class="bi bi-arrow-down" aria-hidden="true"></i>
        </button>
        <button class="btn btn--xs ${armedDelete === g.id ? 'btn--danger' : 'btn--ghost'}" type="button" data-delete
                aria-label="Delete group">
          ${armedDelete === g.id ? 'Delete?' : '<i class="bi bi-trash3" aria-hidden="true"></i>'}
        </button>
      </div>`).join('')
      : '<p class="empty-state">No groups yet. Add one below.</p>';

    list.querySelectorAll('.group-row').forEach(row => {
      const id = row.dataset.gid;
      const input = row.querySelector('.group-name');
      const rename = () => {
        const name = input.value.trim();
        const g = store.getGroups().find(x => x.id === id);
        if (g && name && name !== g.name) store.updateGroup(id, { name });
      };
      input.addEventListener('change', rename);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); rename(); input.blur(); }
      });
      row.querySelectorAll('[data-color]').forEach(b => b.addEventListener('click', () => {
        store.updateGroup(id, { color: b.dataset.color });
        paint();
      }));
      row.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', () => {
        store.shiftGroup(id, Number(b.dataset.move));
        paint();
      }));
      row.querySelector('[data-delete]').addEventListener('click', () => {
        if (armedDelete !== id) { armedDelete = id; paint(); return; }
        armedDelete = null;
        const g = store.getGroups().find(x => x.id === id);
        store.deleteGroup(id);
        toast(`Deleted “${g?.name || 'group'}” — its tasks are still on the board`, 'info');
        paint();
      });
    });
  };

  const add = () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return; }
    store.addGroup({ name });
    nameInput.value = '';
    paint();
    nameInput.focus();
  };

  box.querySelector('#addGroupBtn').addEventListener('click', add);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); add(); }
  });
  box.querySelector('[data-act=done]').addEventListener('click', () => closeModal());

  paint();
  const focusRow = focusId && list.querySelector(`[data-gid="${CSS.escape(focusId)}"] .group-name`);
  (focusRow || nameInput).focus();
  focusRow?.select();
}
