const monitorToken =
  document.querySelector('meta[name="monitor-token"]')?.getAttribute('content') ?? '';

const state = {
  batches: [],
  summary: { active: 0, completed: 0, ingested: 0, failed: 0 },
  scope: 'all',
  statusFilter: 'all',
  search: '',
  autoPollTimer: null,
  selectedId: null,
  pollingAll: false,
  pollingIds: new Set(),
};

const els = {
  lastScan: document.getElementById('last-scan'),
  autoPollSelect: document.getElementById('auto-poll-select'),
  btnThemeToggle: document.getElementById('btn-theme-toggle'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnPollActive: document.getElementById('btn-poll-active'),
  toast: document.getElementById('toast-banner'),
  statActive: document.getElementById('stat-active'),
  statCompleted: document.getElementById('stat-completed'),
  statIngested: document.getElementById('stat-ingested'),
  statFailed: document.getElementById('stat-failed'),
  scopeButtons: Array.from(document.querySelectorAll('.seg-btn[data-scope]')),
  statusFilter: document.getElementById('status-filter'),
  searchInput: document.getElementById('search-input'),
  tbody: document.getElementById('batch-tbody'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  drawer: document.getElementById('detail-drawer'),
  drawerTitle: document.getElementById('drawer-title'),
  drawerSubtitle: document.getElementById('drawer-subtitle'),
  drawerBody: document.getElementById('drawer-body'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
};

function showToast(message, type = 'ok') {
  els.toast.textContent = message;
  els.toast.className = `toast-banner ${type}`;
}

function clearToast() {
  els.toast.textContent = '';
  els.toast.className = 'toast-banner hidden';
}

function statusPillClass(status) {
  if (status === 'submitted' || status === 'in_progress') return 'pill pill-active';
  if (status === 'completed' || status === 'ingested') return 'pill pill-ok';
  if (status === 'failed' || status === 'expired' || status === 'invalid') return 'pill pill-err';
  return 'pill pill-muted';
}

function formatRelativeTime(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function filteredBatches() {
  const q = state.search.trim().toLowerCase();
  return state.batches.filter((b) => {
    if (state.scope !== 'all' && b.scope !== state.scope) return false;
    if (state.statusFilter !== 'all' && b.status !== state.statusFilter) return false;
    if (q) {
      const hay = [b.localBatchId, b.providerBatchId, b.providerId, b.modelId, b.status]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderSummary() {
  els.statActive.textContent = String(state.summary.active ?? 0);
  els.statCompleted.textContent = String(state.summary.completed ?? 0);
  els.statIngested.textContent = String(state.summary.ingested ?? 0);
  els.statFailed.textContent = String(state.summary.failed ?? 0);
}

function renderTable() {
  const rows = filteredBatches();
  els.tbody.textContent = '';

  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = el('td', 'empty-cell', 'No matching batch manifests found.');
    td.colSpan = 8;
    tr.appendChild(td);
    els.tbody.appendChild(tr);
    return;
  }

  for (const b of rows) {
    const tr = document.createElement('tr');
    tr.className = 'clickable-row';
    tr.addEventListener('click', () => openDrawer(b.id));

    const tdBatch = document.createElement('td');
    tdBatch.appendChild(el('div', 'primary-cell mono', b.localBatchId));
    tdBatch.appendChild(
      el('div', 'sub-cell mono', b.providerBatchId || (b.parseError ? 'manifest parse error' : 'no providerBatchId'))
    );
    tr.appendChild(tdBatch);

    const tdScope = document.createElement('td');
    tdScope.appendChild(el('span', 'scope-tag', b.scope === 'production' ? 'production' : 'smoke-test'));
    tr.appendChild(tdScope);

    const tdProv = document.createElement('td');
    tdProv.appendChild(el('div', 'primary-cell', b.providerId || '—'));
    tdProv.appendChild(el('div', 'sub-cell mono', b.modelId || '—'));
    tr.appendChild(tdProv);

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(el('span', statusPillClass(b.status), b.status));
    tr.appendChild(tdStatus);

    const tdPkg = document.createElement('td');
    tdPkg.appendChild(
      el('div', 'mono', `${b.ingestedCount} / ${b.packageCount} (${b.itemCount} items)`)
    );
    if (b.failedCount > 0) {
      tdPkg.appendChild(el('div', 'sub-cell', `${b.failedCount} failed`));
    }
    tr.appendChild(tdPkg);

    const tdUpdated = document.createElement('td');
    const ts = b.updatedAt || b.createdAt;
    tdUpdated.appendChild(el('div', null, formatRelativeTime(ts)));
    tdUpdated.appendChild(el('div', 'sub-cell mono', ts ? ts.replace('T', ' ').slice(0, 19) + 'Z' : '—'));
    tr.appendChild(tdUpdated);

    const tdKey = document.createElement('td');
    const keyWrap = el('span', 'key-dot');
    const dot = el('span', `dot ${b.apiKeyPresent ? 'dot-ok' : 'dot-missing'}`);
    keyWrap.appendChild(dot);
    keyWrap.appendChild(document.createTextNode(b.apiKeyPresent ? 'Ready' : b.apiKeyEnvVar || 'Missing'));
    tdKey.appendChild(keyWrap);
    tr.appendChild(tdKey);

    const tdAct = document.createElement('td');
    tdAct.className = 'col-actions';
    const pollBtn = el('button', 'btn btn-secondary btn-sm', state.pollingIds.has(b.id) ? 'Polling…' : 'Poll');
    pollBtn.type = 'button';
    pollBtn.disabled = !b.canPoll || state.pollingIds.has(b.id) || state.pollingAll;
    pollBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pollSingleBatch(b.id);
    });
    tdAct.appendChild(pollBtn);
    tr.appendChild(tdAct);

    els.tbody.appendChild(tr);
  }
}

async function fetchBatches() {
  const res = await fetch('/api/batches');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load batches');
  state.batches = data.batches ?? [];
  state.summary = data.summary ?? state.summary;
  els.lastScan.textContent = `Last scan: ${formatRelativeTime(data.scannedAt)} (${data.scannedAt.slice(11, 19)}Z)`;
  renderSummary();
  renderTable();
}

async function pollSingleBatch(id) {
  state.pollingIds.add(id);
  renderTable();
  try {
    const res = await fetch(`/api/batches/${encodeURIComponent(id)}/poll`, {
      method: 'POST',
      headers: { 'X-Monitor-Token': monitorToken },
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || `Poll failed (${res.status})`, 'err');
    } else {
      showToast(`Polled ${data.batch.localBatchId}: status = ${data.batch.status}`, 'ok');
      await fetchBatches();
      if (state.selectedId === id && data.detail) {
        renderDrawerDetail(data.detail);
      }
    }
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    state.pollingIds.delete(id);
    renderTable();
  }
}

async function pollActiveBatches() {
  if (state.pollingAll) return;
  state.pollingAll = true;
  els.btnPollActive.disabled = true;
  els.btnPollActive.textContent = 'Polling…';
  renderTable();
  try {
    const res = await fetch('/api/batches/poll-active', {
      method: 'POST',
      headers: { 'X-Monitor-Token': monitorToken },
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Poll active failed', 'err');
    } else {
      state.batches = data.batches ?? state.batches;
      state.summary = data.summary ?? state.summary;
      renderSummary();
      const failures = (data.results ?? []).filter((r) => !r.ok);
      if (data.polled === 0) {
        showToast('No pollable active batches (submitted / in_progress with API key ready).', 'ok');
      } else if (failures.length > 0) {
        showToast(
          `Polled ${data.polled} active batch(es), ${failures.length} failed: ${failures[0].error}`,
          'err'
        );
      } else {
        showToast(`Polled ${data.polled} active batch(es) successfully.`, 'ok');
      }
      if (state.selectedId) {
        openDrawer(state.selectedId);
      }
    }
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    state.pollingAll = false;
    els.btnPollActive.disabled = false;
    els.btnPollActive.textContent = 'Poll Active';
    renderTable();
  }
}

function appendKvRow(grid, label, value, isMono = false) {
  grid.appendChild(el('div', 'kv-label', label));
  grid.appendChild(el('div', isMono ? 'kv-val mono' : 'kv-val', value ?? '—'));
}

function createCmdBox(label, cmd) {
  const wrap = document.createElement('div');
  wrap.appendChild(el('div', 'sub-cell', label));
  const box = el('div', 'cmd-box');
  box.appendChild(el('code', null, cmd));
  const copyBtn = el('button', 'btn btn-secondary btn-sm', 'Copy');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    } catch {
      showToast('Clipboard permission denied; copy manually from box.', 'err');
    }
  });
  box.appendChild(copyBtn);
  wrap.appendChild(box);
  return wrap;
}

function renderDrawerDetail(detail) {
  els.drawerTitle.textContent = detail.localBatchId;
  els.drawerSubtitle.textContent = `${detail.scope} · ${detail.relativeManifestPath}`;
  els.drawerBody.textContent = '';

  const metaSec = el('div', 'detail-section');
  metaSec.appendChild(el('h3', null, 'Metadata'));
  const grid = el('div', 'kv-grid');
  appendKvRow(grid, 'Status', detail.status, true);
  appendKvRow(grid, 'Provider / Protocol', `${detail.providerId ?? '—'} (${detail.protocol ?? '—'})`);
  appendKvRow(grid, 'Model', detail.modelId, true);
  appendKvRow(grid, 'Provider Batch ID', detail.providerBatchId, true);
  appendKvRow(grid, 'Input File ID', detail.inputFileId, true);
  appendKvRow(grid, 'Output File ID', detail.outputFileId, true);
  appendKvRow(grid, 'Results URL', detail.resultsUrl, true);
  appendKvRow(grid, 'Local results.jsonl', detail.hasLocalResults ? 'Present' : 'Not downloaded yet');
  appendKvRow(grid, 'API Key Env', `${detail.apiKeyEnvVar ?? '—'} (${detail.apiKeyPresent ? 'ready' : 'missing'})`);
  appendKvRow(grid, 'Created At', detail.createdAt, true);
  appendKvRow(grid, 'Updated At', detail.updatedAt, true);
  if (detail.parseError) {
    appendKvRow(grid, 'Parse Error', detail.parseError);
  }
  metaSec.appendChild(grid);
  els.drawerBody.appendChild(metaSec);

  const cliSec = el('div', 'detail-section');
  cliSec.appendChild(el('h3', null, 'CLI Commands'));
  cliSec.appendChild(createCmdBox('Check status via CLI', detail.cliCommands.status));
  cliSec.appendChild(createCmdBox('Ingest completed results via CLI', detail.cliCommands.ingest));
  els.drawerBody.appendChild(cliSec);

  const pkgSec = el('div', 'detail-section');
  pkgSec.appendChild(el('h3', null, `Packages (${detail.packages.length})`));
  const ul = el('ul', 'pkg-list');
  if (detail.packages.length === 0) {
    ul.appendChild(el('li', 'pkg-item', 'No packages recorded.'));
  } else {
    for (const pkg of detail.packages) {
      const li = el('li', 'pkg-item');
      const head = el('div', 'pkg-item-head');
      head.appendChild(el('span', 'mono', pkg.packageId));
      const stateText = pkg.ingested ? 'ingested' : pkg.failedError ? 'failed' : 'pending';
      head.appendChild(el('span', 'mono', `${pkg.itemCount} items · ${stateText}`));
      li.appendChild(head);
      li.appendChild(el('div', 'sub-cell mono', pkg.shardName || '—'));
      if (pkg.failedError) {
        li.appendChild(el('div', 'pkg-err mono', pkg.failedError));
      }
      ul.appendChild(li);
    }
  }
  pkgSec.appendChild(ul);
  els.drawerBody.appendChild(pkgSec);
}

async function openDrawer(id) {
  state.selectedId = id;
  els.drawerBackdrop.classList.remove('hidden');
  els.drawer.classList.remove('hidden');
  els.drawerBody.textContent = 'Loading…';
  try {
    const res = await fetch(`/api/batches/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load batch detail');
    renderDrawerDetail(data.batch);
  } catch (err) {
    els.drawerBody.textContent = err.message;
  }
}

function closeDrawer() {
  state.selectedId = null;
  els.drawerBackdrop.classList.add('hidden');
  els.drawer.classList.add('hidden');
}

function syncThemeButton() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  if (els.btnThemeToggle) {
    els.btnThemeToggle.textContent = isDark ? 'Light mode' : 'Dark mode';
    els.btnThemeToggle.setAttribute('aria-pressed', String(isDark));
  }
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('batch-monitor-theme', next);
  } catch {
    // ignore storage errors in restricted contexts
  }
  syncThemeButton();
}

if (els.btnThemeToggle) {
  els.btnThemeToggle.addEventListener('click', toggleTheme);
  syncThemeButton();
}

els.btnRefresh.addEventListener('click', () => {
  clearToast();
  fetchBatches().catch((err) => showToast(err.message, 'err'));
});

els.btnPollActive.addEventListener('click', () => {
  pollActiveBatches();
});

els.autoPollSelect.addEventListener('change', () => {
  if (state.autoPollTimer) {
    clearInterval(state.autoPollTimer);
    state.autoPollTimer = null;
  }
  const ms = Number(els.autoPollSelect.value);
  if (ms > 0) {
    state.autoPollTimer = setInterval(() => {
      pollActiveBatches();
    }, ms);
  }
});

for (const btn of els.scopeButtons) {
  btn.addEventListener('click', () => {
    for (const b of els.scopeButtons) b.classList.remove('active');
    btn.classList.add('active');
    state.scope = btn.dataset.scope;
    renderTable();
  });
}

els.statusFilter.addEventListener('change', () => {
  state.statusFilter = els.statusFilter.value;
  renderTable();
});

els.searchInput.addEventListener('input', () => {
  state.search = els.searchInput.value;
  renderTable();
});

els.btnCloseDrawer.addEventListener('click', closeDrawer);
els.drawerBackdrop.addEventListener('click', closeDrawer);

fetchBatches().catch((err) => showToast(err.message, 'err'));
