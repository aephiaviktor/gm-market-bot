const fields = [
  'AEPHIA_API_KEY',
  'RPC_URL',
  'HOT_WALLET_SECRET',
  'RPC_REQUESTS_PER_SECOND',
  'RPC_TX_SEND_RATE_LIMIT_PER_SECOND',
  'USE_RPC_LIMITER',
  'CHAIN_STATUS_REFRESH_INTERVAL_MINUTES',
  'CHECK_INTERVAL_MINUTES',
  'RELEVANT_BUY_ORDER_PCT',
  'RELEVANT_SELL_ORDER_PCT',
];
const secureFieldNames = new Set(['AEPHIA_API_KEY', 'RPC_URL', 'RPC_URL_FALLBACK', 'HOT_WALLET_SECRET']);

const STATUS_POLL_MS = 60000;
const AUTO_RERUN_COOLDOWN_MS = 120000;
const APP_VERSION = window.botApi?.appVersion || 'unknown';
const FULL_RESTART_CONFIG_KEYS = new Set([
  'AEPHIA_API_KEY',
  'RPC_URL',
  'RPC_URL_FALLBACK',
  'USE_RPC_LIMITER',
  'HOT_WALLET_SECRET',
  'RESOURCE_LIST',
]);
const RERUN_ALL_ASSETS_CONFIG_KEYS = new Set([
  'MIN_SELL_QUANTITY',
  'MIN_PRICE',
  'RELEVANT_SELL_ORDER_PCT',
  'RELEVANT_BUY_ORDER_PCT',
]);

const form = document.getElementById('config-form');
const logsEl = document.getElementById('logs');
const saveBtn = document.getElementById('save-btn');
const startBtn = document.getElementById('start-btn');
const stopBtn = document.getElementById('stop-btn');
const updateBtn = document.getElementById('update-btn');
const updateModal = document.getElementById('update-modal');
const updateCurrentVersionEl = document.getElementById('update-current-version');
const updateLatestVersionEl = document.getElementById('update-latest-version');
const updateMessageEl = document.getElementById('update-message');
const updateConfirmBtn = document.getElementById('update-confirm-btn');
const updateCancelBtn = document.getElementById('update-cancel-btn');
const addRuleRowBtn = document.getElementById('add-rule-row-btn');
const toggleSensitiveBtn = document.getElementById('toggle-sensitive-btn');
const sendRpcLimiterBtn = document.getElementById('send-rpc-limiter-btn');
const rpcLimiterMainUrlEl = document.getElementById('rpc-limiter-main-url');
const rpcLimiterFallbackUrlEl = document.getElementById('rpc-limiter-fallback-url');
const rpcLimiterFallback2UrlEl = document.getElementById('rpc-limiter-fallback2-url');
const rpcRoles = { main: 'Main', fallback: 'Fallback 1', fallback2: 'Fallback 2' };
const rpcLimiterStatePathEl = document.getElementById('rpc-limiter-state-path');
const rpcLimiterActiveEl = document.getElementById('rpc-limiter-active');
const rpcLimiterUpdatedEl = document.getElementById('rpc-limiter-updated');
const assetRulesBody = document.getElementById('asset-rules-body');
const rulePriceUnitLabels = document.querySelectorAll('[data-rule-price-unit]');
let assetRegistryResourceList = '';
const tabButtons = Array.from(document.querySelectorAll('.tab-button'));
const tabPanels = Array.from(document.querySelectorAll('.tab-panel'));
const assetRuleTabButtons = Array.from(document.querySelectorAll('.asset-rule-tab'));

const runningPillEl = document.getElementById('running-pill');
const walletAddressEl = document.getElementById('wallet-address');
const solBalanceEl = document.getElementById('sol-balance');
const atlasBalanceEl = document.getElementById('atlas-balance');
const usdcBalanceEl = document.getElementById('usdc-balance');
const botRuntimeEl = document.getElementById('bot-runtime');
const lastCycleAtEl = document.getElementById('last-cycle-at');
const nextCycleInEl = document.getElementById('next-cycle-in');

const openOrdersCountEl = document.getElementById('open-orders-count');
const openOrdersListEl = document.getElementById('open-orders-list');
const inventoryCountEl = document.getElementById('inventory-count');
const inventoryListEl = document.getElementById('inventory-list');
const recentActivityCountEl = document.getElementById('recent-activity-count');
const recentActivityListEl = document.getElementById('recent-activity-list');
const recentActivityFilledOnlyEl = document.getElementById('recent-activity-filled-only');
let recentActivityItems = [];

let sensitiveVisible = false;
let assetRuleRows = [];
let statusPollHandle = null;
let lastSavedConfig = null;
let lastSavedAssetRules = [];
let lastUiRefreshAtMs = null;
let lastUpdateCheckCycleCompletedAt = null;
let previousAssetSignals = new Map();
const assetLastRerunAtMs = new Map();
let rerunInFlight = false;
let activeAssetRuleGroup = 'raw';
let availableUpdate = null;
let updateCheckInFlight = false;
let updateCheckPromise = null;

const RAW_MATERIAL_START = 'Arco';
const RAW_MATERIAL_END = 'Titanium Ore';
const COMPONENT_START = 'Ammo';
const COMPONENT_END = 'Toolkits';
const CREW_PACK_START = 'Silver 1 Card Pack';
const CREW_PACK_END = 'Platinum 5 Card Pack';
const SHIP_START = 'Busan Pulse';
const SHIP_END = 'Rainbow Phi';
const SHIP_PARTS_START = 'Fimbul Airbike (ship parts)';
const SHIP_PARTS_END = 'Rainbow Phi (ship parts)';
const ASSET_RULE_GROUP_ORDER = ['raw', 'components', 'crew-packs', 'ships', 'ship-parts', 'structures'];
const ASSET_RULE_GROUPS = new Set(ASSET_RULE_GROUP_ORDER);
const ASSET_RULE_GROUP_LABELS = {
  raw: 'raw material',
  components: 'component',
  'crew-packs': 'crew pack',
  ships: 'ship',
  'ship-parts': 'ship part',
  structures: 'structure',
};

function setRunning(running) {
  startBtn.disabled = running;
  stopBtn.disabled = !running;

  runningPillEl.textContent = running ? 'Running' : 'Stopped';
  runningPillEl.classList.toggle('running', running);
  runningPillEl.classList.toggle('stopped', !running);
}

function setUpdateModalOpen(open) {
  updateModal.hidden = !open;
}

function renderUpdateButtonState(result, error = null) {
  const updateAvailable = Boolean(result?.updateAvailable);
  updateBtn.classList.toggle('update-available', updateAvailable);
  updateBtn.title = updateAvailable
    ? result?.restoreOfficial
      ? `Restore official version: v${result.latestVersion}`
      : `Update available: v${result.latestVersion}`
    : error
      ? 'Update check failed'
      : 'Check for updates';
}

function renderUpdateModalState(result, error = null) {
  updateCurrentVersionEl.textContent = `v${result?.currentVersion || APP_VERSION}`;
  updateLatestVersionEl.textContent = result?.latestVersion ? `v${result.latestVersion}` : 'Unknown';
  updateConfirmBtn.disabled = !result?.updateAvailable;

  if (error) {
    updateLatestVersionEl.textContent = 'Unavailable';
    updateMessageEl.textContent = `Update check failed: ${error?.message || String(error)}`;
    return;
  }

  if (result?.updateAvailable) {
    updateMessageEl.textContent = result.restoreOfficial
      ? `This local build is newer than the latest official Release. Restore official v${result.latestVersion}?`
      : `A newer official GM Market Bot Release is available.`;
    updateConfirmBtn.textContent = result.restoreOfficial
      ? `Restore official v${result.latestVersion}`
      : `Update to v${result.latestVersion}`;
    return;
  }

  updateMessageEl.textContent = 'GM Market Bot is already up to date.';
  updateConfirmBtn.textContent = 'Update';
}

async function openUpdateDialog() {
  const cachedUpdate = availableUpdate;
  if (!cachedUpdate?.updateAvailable) {
    availableUpdate = null;
  }
  updateCurrentVersionEl.textContent = `v${APP_VERSION}`;
  updateLatestVersionEl.textContent = cachedUpdate?.latestVersion ? `v${cachedUpdate.latestVersion}` : 'Checking...';
  updateMessageEl.textContent = cachedUpdate?.updateAvailable
    ? cachedUpdate.restoreOfficial
      ? `Restore official GM Market Bot v${cachedUpdate.latestVersion}?`
      : 'A newer official GM Market Bot Release is available.'
    : 'Checking GitHub Releases for the latest official version...';
  updateConfirmBtn.textContent = 'Update';
  updateConfirmBtn.disabled = true;
  updateCancelBtn.disabled = false;
  setUpdateModalOpen(true);

  try {
    availableUpdate = await checkForUpdatesAndRenderButton();
    renderUpdateModalState(availableUpdate);
  } catch (err) {
    availableUpdate = null;
    renderUpdateModalState(null, err);
    appendLog(`[${new Date().toISOString()}] [ERROR] Update check failed: ${err?.message || String(err)}`);
  }
}

async function checkForUpdatesAndRenderButton() {
  if (updateCheckInFlight) {
    return updateCheckPromise || availableUpdate;
  }

  updateCheckInFlight = true;
  updateCheckPromise = window.botApi.checkForUpdates();
  try {
    const result = await updateCheckPromise;
    availableUpdate = result;
    renderUpdateButtonState(result);
    return result;
  } catch (err) {
    renderUpdateButtonState(null, err);
    throw err;
  } finally {
    updateCheckInFlight = false;
    updateCheckPromise = null;
  }
}

function maybeCheckForUpdatesAfterCycle(snapshot) {
  const completedAt = snapshot?.lastCycleCompletedAt || null;
  if (!completedAt || completedAt === lastUpdateCheckCycleCompletedAt) {
    return;
  }

  lastUpdateCheckCycleCompletedAt = completedAt;
  void checkForUpdatesAndRenderButton().catch((err) => {
    appendLog(`[${new Date().toISOString()}] [WARN] Update check failed: ${err?.message || String(err)}`);
  });
}

function setSensitiveVisible(visible) {
  sensitiveVisible = visible;
  form.classList.toggle('sensitive-hidden', !visible);
  toggleSensitiveBtn.textContent = visible ? 'Hide RPC URL' : 'Show RPC URL';
}

let rpcStatusTimer;
function setActiveTab(tabName) {
  clearInterval(rpcStatusTimer);
  if (tabName === 'setup') {
    const refresh = () => window.botApi.getRpcLimiterStatus().then(renderRpcLimiterStatus)
      .catch(() => { rpcLimiterActiveEl.textContent = 'Shared status unavailable'; });
    refresh();
    rpcStatusTimer = setInterval(refresh, 5000);
  }
  const nextTab = tabName === 'setup' ? 'setup' : 'asset-rules';
  if (nextTab === 'setup') {
    setSensitiveVisible(false);
  }
  for (const button of tabButtons) {
    button.classList.toggle('active', nextTab === 'setup');
    button.setAttribute('aria-selected', String(nextTab === 'setup'));
    if (button.id === 'tab-setup') {
      button.textContent = nextTab === 'setup' ? 'Asset Rules' : 'Settings';
      button.dataset.tab = nextTab === 'setup' ? 'asset-rules' : 'setup';
    }
  }

  for (const panel of tabPanels) {
    panel.classList.toggle('active', panel.dataset.panel === nextTab);
  }
}

function parseResources(rawValue) {
  return String(rawValue ?? '')
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, mint, group] = entry.split(':').map((part) => part.trim());
      return {
        value: name ? `${name}:${mint ?? ''}` : entry,
        label: name || entry,
        group,
      };
    })
    .filter((entry) => entry.value && entry.label);
}

function getAllResourceOptions() {
  return parseResources(assetRegistryResourceList);
}

function getAssetLabel(asset) {
  return getAllResourceOptions().find((option) => option.value === asset)?.label ?? '';
}

function sliceOptionsByNameRange(options, startName, endName) {
  const startIndex = options.findIndex((option) => option.label === startName);
  const endIndex = options.findIndex((option) => option.label === endName);
  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    return [];
  }
  return options.slice(startIndex, endIndex + 1);
}

function getResourceOptions(group = activeAssetRuleGroup) {
  const options = getAllResourceOptions();
  if (group === 'ships') {
    return sliceOptionsByNameRange(options, SHIP_START, SHIP_END);
  }
  if (group === 'ship-parts') {
    return sliceOptionsByNameRange(options, SHIP_PARTS_START, SHIP_PARTS_END);
  }
  if (group === 'components') {
    return sliceOptionsByNameRange(options, COMPONENT_START, COMPONENT_END);
  }
  if (group === 'crew-packs') {
    return sliceOptionsByNameRange(options, CREW_PACK_START, CREW_PACK_END);
  }
  if (group === 'structures') {
    return options.filter((option) => option.group === group);
  }
  return sliceOptionsByNameRange(options, RAW_MATERIAL_START, RAW_MATERIAL_END);
}

function getAssetRuleGroupForAsset(asset) {
  const shipParts = new Set(getResourceOptions('ship-parts').map((option) => option.value));
  if (shipParts.has(asset)) {
    return 'ship-parts';
  }
  const ships = new Set(getResourceOptions('ships').map((option) => option.value));
  if (ships.has(asset)) {
    return 'ships';
  }
  const components = new Set(getResourceOptions('components').map((option) => option.value));
  if (components.has(asset)) {
    return 'components';
  }
  const crewPacks = new Set(getResourceOptions('crew-packs').map((option) => option.value));
  if (crewPacks.has(asset)) {
    return 'crew-packs';
  }
  if (getResourceOptions('structures').some((option) => option.value === asset)) {
    return 'structures';
  }
  return 'raw';
}

function getAssetRuleGroupForRow(row) {
  const group = String(row?.group ?? '').trim();
  if (ASSET_RULE_GROUPS.has(group)) {
    return group;
  }
  return getAssetRuleGroupForAsset(row?.asset);
}

function buildDefaultAssetRuleRows(group = null) {
  return [];
}

function ensureAssetRuleRows() {
  assetRuleRows = normalizeAssetRuleRows(assetRuleRows);
}

function syncRowsWithResources() {
  assetRuleRows = normalizeAssetRuleRows(assetRuleRows);
}

function normalizeAssetRuleRows(rows) {
  const normalizedRows = (Array.isArray(rows) ? rows : []).map((row) => {
    const group = getAssetRuleGroupForRow(row);
    const groupOptions = getResourceOptions(group);
    const validValues = new Set(groupOptions.map((option) => option.value));
    const asset = String(row?.asset ?? '').trim();
    const isStrategyRow = ['minQuantity', 'maxQuantity', 'minBuyPrice', 'maxBuyPrice', 'minSellPrice', 'maxSellPrice']
      .some((field) => Object.prototype.hasOwnProperty.call(row || {}, field));
    const legacySide = row?.side === 'buy' ? 'buy' : 'sell';
    const legacyQuantity = String(row?.quantity ?? '').trim();
    const legacyLimit = String(row?.limit ?? '').trim();
    const legacyPrice = String(row?.price ?? '').trim();

    return {
      group,
      asset: validValues.has(asset) ? asset : '',
      enabled: row?.enabled !== undefined
        ? row.enabled !== false && row.enabled !== 'false'
        : row?.refill !== false && row?.refill !== 'false',
      minQuantity: String(row?.minQuantity ?? (isStrategyRow ? '' : legacySide === 'sell' ? legacyQuantity : '1')).trim(),
      maxQuantity: String(row?.maxQuantity ?? (isStrategyRow ? '' : legacyLimit || legacyQuantity)).trim(),
      minBuyPrice: String(row?.minBuyPrice ?? '').trim(),
      maxBuyPrice: String(row?.maxBuyPrice ?? (isStrategyRow ? '' : legacySide === 'buy' ? legacyPrice : '')).trim(),
      minSellPrice: String(row?.minSellPrice ?? (isStrategyRow ? '' : legacySide === 'sell' ? legacyPrice : '')).trim(),
      maxSellPrice: String(row?.maxSellPrice ?? '').trim(),
    };
  });

  const combinedRows = [];
  const rowByKey = new Map();

  for (const row of normalizedRows) {
    if (!row.asset) {
      combinedRows.push(row);
      continue;
    }

    const key = `${row.group}|${row.asset}`;
    const existing = rowByKey.get(key);
    if (!existing) {
      rowByKey.set(key, row);
      combinedRows.push(row);
      continue;
    }

    existing.enabled = existing.enabled !== false && row.enabled !== false;
    if (row.minSellPrice) {
      existing.minQuantity = row.minQuantity || existing.minQuantity;
    } else if (!existing.minQuantity) {
      existing.minQuantity = row.minQuantity;
    }

    const existingMax = Number.parseInt(stripIntegerSeparators(existing.maxQuantity), 10);
    const rowMax = Number.parseInt(stripIntegerSeparators(row.maxQuantity), 10);
    if (Number.isFinite(rowMax) && (!Number.isFinite(existingMax) || rowMax > existingMax)) {
      existing.maxQuantity = row.maxQuantity;
    }

    for (const field of ['minBuyPrice', 'maxBuyPrice', 'minSellPrice', 'maxSellPrice']) {
      if (row[field]) {
        existing[field] = row[field];
      }
    }
  }

  return combinedRows;
}

function createNode(tagName, className = '', text = null) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== null) node.textContent = String(text);
  return node;
}

function appendEmptyState(container, message, colspan = null) {
  if (colspan === null) {
    container.appendChild(createNode('div', 'empty-state', message));
    return;
  }
  const row = document.createElement('tr');
  const cell = createNode('td', 'empty-state', message);
  cell.colSpan = colspan;
  row.appendChild(cell);
  container.appendChild(row);
}

function createRuleInputCell(index, field, options = {}) {
  const cell = document.createElement('td');
  const stack = createNode('div', `cell-stack ${options.stackClass || ''}`.trim());
  const input = document.createElement('input');
  input.dataset.index = String(index);
  input.dataset.field = field;
  input.type = options.type || 'text';
  if (options.inputMode) input.inputMode = options.inputMode;
  if (options.min !== undefined) input.min = String(options.min);
  if (options.step !== undefined) input.step = String(options.step);
  if (options.autocomplete) input.autocomplete = options.autocomplete;
  if (options.spellcheck !== undefined) input.spellcheck = options.spellcheck;
  stack.appendChild(input);
  cell.appendChild(stack);
  return cell;
}

function createAssetRuleRowElement(index) {
  const row = document.createElement('tr');
  const enableCell = createNode('td', 'enable-cell');
  const enabledInput = document.createElement('input');
  enabledInput.dataset.index = String(index);
  enabledInput.dataset.field = 'enabled';
  enabledInput.type = 'checkbox';
  enableCell.appendChild(enabledInput);
  row.appendChild(enableCell);

  const assetCell = document.createElement('td');
  const assetSelect = document.createElement('select');
  assetSelect.dataset.index = String(index);
  assetSelect.dataset.field = 'asset';
  assetCell.appendChild(assetSelect);
  row.appendChild(assetCell);

  row.appendChild(createRuleInputCell(index, 'minQuantity', { stackClass: 'compact-cell', inputMode: 'numeric', autocomplete: 'off', spellcheck: false }));
  row.appendChild(createRuleInputCell(index, 'maxQuantity', { stackClass: 'compact-cell', inputMode: 'numeric', autocomplete: 'off', spellcheck: false }));
  for (const field of ['minBuyPrice', 'maxBuyPrice', 'minSellPrice', 'maxSellPrice']) {
    row.appendChild(createRuleInputCell(index, field, { stackClass: 'price-cell', type: 'number', min: 0, step: '0.000001', inputMode: 'decimal' }));
  }

  const actionsCell = createNode('td', 'remove-cell');
  const actions = createNode('div', 'cell-stack');
  const cancelButton = createNode('button', 'cancel-order-btn', 'Cancel Order');
  cancelButton.type = 'button';
  cancelButton.dataset.index = String(index);
  const removeButton = createNode('button', 'remove-row-btn', 'Remove');
  removeButton.type = 'button';
  removeButton.dataset.index = String(index);
  actions.append(cancelButton, removeButton);
  actionsCell.appendChild(actions);
  row.appendChild(actionsCell);
  return row;
}

function renderAssetRuleRows() {
  syncRowsWithResources();
  const usesUsdc = activeAssetRuleGroup === 'ships' || activeAssetRuleGroup === 'ship-parts' ||
    activeAssetRuleGroup === 'structures';
  const priceUnit = usesUsdc ? 'USDC' : 'ATLAS';
  for (const label of rulePriceUnitLabels) {
    label.textContent = priceUnit;
  }
  const allOptions = getAllResourceOptions();
  const options = getResourceOptions(activeAssetRuleGroup);
  const visibleRows = assetRuleRows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => getAssetRuleGroupForRow(row) === activeAssetRuleGroup)
    .sort((a, b) => {
      const assetA = getAssetLabel(a.row.asset) || a.row.asset || '';
      const assetB = getAssetLabel(b.row.asset) || b.row.asset || '';
      return assetA.localeCompare(assetB, undefined, { numeric: true });
    });

  assetRulesBody.replaceChildren();
  addRuleRowBtn.disabled = options.length === 0;
  const emptyColspan = 9;

  if (!allOptions.length) {
    appendEmptyState(assetRulesBody, 'Asset registry unavailable. Save a valid Aephia API Key in Settings to load the managed asset list.', emptyColspan);
    return;
  }

  if (!options.length) {
    appendEmptyState(assetRulesBody, 'No assets available for this group.', emptyColspan);
    return;
  }

  if (!visibleRows.length) {
    const groupLabel = ASSET_RULE_GROUP_LABELS[activeAssetRuleGroup];
    appendEmptyState(assetRulesBody, `No ${groupLabel} rules yet. Use + Add Row.`, emptyColspan);
    return;
  }

  visibleRows.forEach(({ row, index }) => {
    const tr = createAssetRuleRowElement(index);

    const assetSelect = tr.querySelector('[data-field="asset"]');
    const enabledInput = tr.querySelector('[data-field="enabled"]');
    const fieldsByName = {
      minQuantity: tr.querySelector('[data-field="minQuantity"]'),
      maxQuantity: tr.querySelector('[data-field="maxQuantity"]'),
      minBuyPrice: tr.querySelector('[data-field="minBuyPrice"]'),
      maxBuyPrice: tr.querySelector('[data-field="maxBuyPrice"]'),
      minSellPrice: tr.querySelector('[data-field="minSellPrice"]'),
      maxSellPrice: tr.querySelector('[data-field="maxSellPrice"]'),
    };
    const cancelOrderBtn = tr.querySelector('.cancel-order-btn');

    const emptyAssetOption = document.createElement('option');
    emptyAssetOption.value = '';
    emptyAssetOption.textContent = 'Select asset...';
    assetSelect.appendChild(emptyAssetOption);

    for (const option of options) {
      const opt = document.createElement('option');
      opt.value = option.value;
      opt.textContent = option.label;
      assetSelect.appendChild(opt);
    }

    assetSelect.value = options.some((option) => option.value === row.asset) ? row.asset : '';
    enabledInput.checked = row.enabled !== false;
    const formattedIntegerFields = new Set(['minQuantity', 'maxQuantity']);
    for (const [field, input] of Object.entries(fieldsByName)) {
      input.value = formattedIntegerFields.has(field)
        ? formatIntegerWithSeparators(row[field] ?? '')
        : row[field] ?? '';
    }

    assetSelect.addEventListener('change', (event) => {
      assetRuleRows[index].asset = event.target.value;
      renderAssetRuleRows();
    });

    enabledInput.addEventListener('change', (event) => {
      assetRuleRows[index].enabled = event.target.checked;
    });

    for (const [field, input] of Object.entries(fieldsByName)) {
      input.addEventListener('input', (event) => {
        if (formattedIntegerFields.has(field)) {
          const raw = event.target.value;
          const cursor = event.target.selectionStart ?? raw.length;
          const digitsBeforeCursor = raw.slice(0, cursor).replace(/[^\d-]/g, '').length;
          const stripped = stripIntegerSeparators(raw);
          assetRuleRows[index][field] = stripped;
          const formatted = formatIntegerWithSeparators(stripped);
          if (formatted !== raw) {
            event.target.value = formatted;
            let newCursor = 0;
            let digitsSeen = 0;
            for (let i = 0; i < formatted.length; i++) {
              if (digitsSeen >= digitsBeforeCursor) {
                newCursor = i;
                break;
              }
              if (/\d/.test(formatted[i])) {
                digitsSeen++;
              }
              newCursor = i + 1;
            }
            try {
              event.target.setSelectionRange(newCursor, newCursor);
            } catch {
              // ignore: number/text inputs do not support setSelectionRange in some contexts
            }
          }
          return;
        }
        assetRuleRows[index][field] = event.target.value;
      });

      if (formattedIntegerFields.has(field)) {
        input.addEventListener('change', (event) => {
          const stripped = stripIntegerSeparators(event.target.value);
          assetRuleRows[index][field] = stripped;
          event.target.value = formatIntegerWithSeparators(stripped);
        });
      }
    }

    cancelOrderBtn.addEventListener('click', async () => {
      const rowSnapshot = {
        asset: assetRuleRows[index]?.asset ?? '',
      };

      if (!rowSnapshot.asset) {
        appendLog(`[${new Date().toISOString()}] [WARN] Select an asset before cancelling an order.`);
        return;
      }

      const activeSides = [];
      if (String(assetRuleRows[index]?.maxBuyPrice ?? '').trim()) activeSides.push('buy');
      if (String(assetRuleRows[index]?.minSellPrice ?? '').trim()) activeSides.push('sell');
      const sidesToCancel = activeSides.length ? activeSides : ['buy', 'sell'];

      cancelOrderBtn.disabled = true;
      try {
        for (const side of sidesToCancel) {
          const result = await window.botApi.cancelOrder({ ...rowSnapshot, side });
          const status = result?.status ?? 'unknown';
          appendLog(`[${new Date().toISOString()}] [INFO] Cancel order ${status} for ${rowSnapshot.asset} [${side}]`);
        }
        await refreshBotStatus();
      } catch (err) {
        appendLog(`[${new Date().toISOString()}] [ERROR] ${err?.message || String(err)}`);
      } finally {
        cancelOrderBtn.disabled = false;
      }
    });

    tr.querySelector('.remove-row-btn').addEventListener('click', () => {
      assetRuleRows.splice(index, 1);
      renderAssetRuleRows();
    });

    assetRulesBody.appendChild(tr);
  });
}

function readFormConfig() {
  const data = {};
  for (const key of fields) {
    const element = form.elements.namedItem(key);
    if (!element) {
      data[key] = '';
    } else if (element.type === 'checkbox') {
      data[key] = element.checked ? 'true' : 'false';
    } else {
      data[key] = String(element.value ?? '').trim();
    }
  }
  return data;
}

function writeFormConfig(config, secureSettingsStatus = {}) {
  assetRegistryResourceList = String(config?.RESOURCE_LIST ?? '');
  for (const key of fields) {
    const element = form.elements.namedItem(key);
    if (element) {
      if (element.type === 'checkbox') {
        element.checked = parseBoolean(config[key]);
      } else if (secureFieldNames.has(key)) {
        element.value = '';
        element.placeholder = secureSettingsStatus[key]
          ? 'Stored securely — enter a new value to replace'
          : 'Enter a value to store securely';
      } else {
        element.value = config[key] ?? '';
      }
    }
  }
  updateRpcLimiterModeTone();
}

function parseBoolean(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function updateRpcLimiterModeTone() {
  const useRpcLimiter = parseBoolean(form.elements.namedItem('USE_RPC_LIMITER')?.checked ? 'true' : 'false');
  form.classList.toggle('rpc-limiter-enabled', useRpcLimiter);
  form.classList.toggle('rpc-limiter-disabled', !useRpcLimiter);
}

function renderRpcLimiterStatus(status) {
  if (!status) {
    rpcLimiterMainUrlEl.value = '';
    rpcLimiterFallbackUrlEl.value = '';
    rpcLimiterFallback2UrlEl.value = '';
    rpcLimiterStatePathEl.textContent = '—';
    rpcLimiterActiveEl.textContent = '';
    rpcLimiterUpdatedEl.textContent = '';
    return;
  }

  rpcLimiterMainUrlEl.value = status.providers?.main?.url || '';
  rpcLimiterFallbackUrlEl.value = status.providers?.fallback?.url || '';
  rpcLimiterFallback2UrlEl.value = status.providers?.fallback2?.url || '';
  rpcLimiterStatePathEl.textContent = status.path || '—';

  const activeParts = [status.lastSwitch
    ? 'Last confirmed: ' + (rpcRoles[status.activeProvider] || 'Unavailable')
    : 'Awaiting first successful RPC response'];
  for (const [role, label] of Object.entries(rpcRoles)) {
    if (status.providers?.[role]?.cooldown) activeParts.push(label + ' unavailable');
  }
  if (status.lastSwitch?.at) {
    activeParts.push(status.lastSwitch.reason + ' · ' + new Date(status.lastSwitch.at).toLocaleString());
  }
  rpcLimiterActiveEl.textContent = activeParts.join(' · ');

  const updatedParts = [];
  if (status.updatedBy) {
    updatedParts.push(`updated by ${status.updatedBy}`);
  }
  if (status.updatedAt) {
    updatedParts.push(`at ${status.updatedAt}`);
  }
  rpcLimiterUpdatedEl.textContent = updatedParts.length ? updatedParts.join(' ') : '';
}

function appendLog(line) {
  logsEl.textContent += `${line}\n`;
  logsEl.scrollTop = logsEl.scrollHeight;
}

function formatNumber(value, maximumFractionDigits = 6) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits,
  }).format(value);
}

function formatIntegerWithSeparators(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value).trim();
  if (!text) {
    return '';
  }
  const digitsOnly = text.replace(/[^\d-]/g, '');
  if (!digitsOnly || digitsOnly === '-') {
    return '';
  }
  const negative = digitsOnly.startsWith('-');
  const unsigned = negative ? digitsOnly.slice(1) : digitsOnly;
  if (!/^\d+$/.test(unsigned)) {
    return '';
  }
  const grouped = new Intl.NumberFormat(undefined, { useGrouping: true }).format(Number(unsigned));
  return negative ? `-${grouped}` : grouped;
}

function stripIntegerSeparators(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value).trim();
  if (!text) {
    return '';
  }
  return text.replace(/[^\d-]/g, '');
}

function formatTimestamp(value) {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return date.toLocaleString();
}

function formatRelativeDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }

  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }

  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (minutes <= 0) {
    return `${seconds}s`;
  }

  return `${minutes}m ${seconds}s`;
}

function formatRuntime(startedAt, running, version = APP_VERSION) {
  const versionSuffix = ` | v${version || APP_VERSION}`;

  if (!running || !startedAt) {
    return `Stopped${versionSuffix}`;
  }

  const start = new Date(startedAt);
  if (Number.isNaN(start.getTime())) {
    return `Running${versionSuffix}`;
  }

  const elapsed = Date.now() - start.getTime();
  return `Running for ${formatRelativeDuration(elapsed)}${versionSuffix}`;
}

function shortenWallet(value) {
  if (!value || typeof value !== 'string' || value === '—') {
    return '—';
  }
  if (value.length <= 14) {
    return value;
  }
  return `${value.slice(0, 6)}…${value.slice(-6)}`;
}

function setListCount(element, count) {
  element.textContent = String(count ?? 0);
}

function getAssetRuleOrderMap() {
  // Rank by tab first, then by the row order shown inside that tab.
  const orderMap = new Map();
  let counter = 0;

  for (const group of ASSET_RULE_GROUP_ORDER) {
    const rowsForGroup = assetRuleRows.filter((row) => getAssetRuleGroupForRow(row) === group);
    for (const row of rowsForGroup) {
      const asset = String(row?.asset || '').split(':')[0]?.trim();
      if (asset && !orderMap.has(asset)) {
        orderMap.set(asset, counter++);
      }
    }

    for (const option of getResourceOptions(group)) {
      const asset = option.label;
      if (asset && !orderMap.has(asset)) {
        orderMap.set(asset, counter++);
      }
    }
  }

  return orderMap;
}

function sortByAssetRuleOrder(items, assetGetter) {
  const orderMap = getAssetRuleOrderMap();
  return [...items].sort((a, b) => {
    const assetA = String(assetGetter(a) || '').trim();
    const assetB = String(assetGetter(b) || '').trim();
    const indexA = orderMap.has(assetA) ? orderMap.get(assetA) : Number.MAX_SAFE_INTEGER;
    const indexB = orderMap.has(assetB) ? orderMap.get(assetB) : Number.MAX_SAFE_INTEGER;

    if (indexA !== indexB) {
      return indexA - indexB;
    }

    return assetA.localeCompare(assetB);
  });
}

function appendMetric(parent, metricClass, labelClass, label, value) {
  const metric = createNode('span', metricClass);
  metric.append(createNode('span', labelClass, label), createNode('span', '', value));
  parent.appendChild(metric);
}

function renderOpenOrders(orders) {
  openOrdersListEl.replaceChildren();
  setListCount(openOrdersCountEl, orders.length);
  if (!orders.length) {
    appendEmptyState(openOrdersListEl, 'No open orders');
    return;
  }

  const sortedOrders = sortByAssetRuleOrder(orders, (order) => order?.asset);
  for (const order of sortedOrders) {
    const item = createNode('div', 'status-item order-item');
    const top = createNode('div', 'status-item-top');
    const left = createNode('div', 'order-left');
    left.appendChild(createNode('span', 'order-asset', order.asset || 'Unknown Asset'));
    left.appendChild(createNode('span', `badge ${order.side === 'buy' ? 'buy' : 'sell'}`, order.side));
    if (order.marketLeader === 'hb') left.appendChild(createNode('span', 'badge leader', 'BB'));
    if (order.marketLeader === 'ba') left.appendChild(createNode('span', 'badge leader', 'BA'));
    if (order.partiallyFilled) left.appendChild(createNode('span', 'badge partial', 'Partial'));

    const hasOriginalQuantity = typeof order.quantity === 'number' && Number.isFinite(order.quantity);
    const isPartiallyFilled = hasOriginalQuantity && typeof order.remaining === 'number'
      && Number.isFinite(order.remaining) && order.remaining < order.quantity;
    const qtyLabel = isPartiallyFilled ? 'Remaining / Size' : 'Qty';
    const qtyText = isPartiallyFilled
      ? `${formatNumber(order.remaining, 0)} / ${formatNumber(order.quantity, 0)}`
      : formatNumber(order.remaining, 0);
    const right = createNode('div', 'order-right');
    appendMetric(right, 'order-metric', 'order-metric-label', 'Price', `${formatNumber(order.price, 6)} ${order.currency || ''}`);
    appendMetric(right, 'order-metric', 'order-metric-label', qtyLabel, qtyText);
    top.append(left, right);
    item.appendChild(top);
    openOrdersListEl.appendChild(item);
  }
}

function renderInventory(items) {
  inventoryListEl.replaceChildren();
  const visibleItems = (Array.isArray(items) ? items : []).filter(
    (item) => typeof item?.balance === 'number' && Number.isFinite(item.balance) && item.balance > 0,
  );
  setListCount(inventoryCountEl, visibleItems.length);
  if (!visibleItems.length) {
    appendEmptyState(inventoryListEl, 'All tracked inventory is 0');
    return;
  }

  const sortedItems = sortByAssetRuleOrder(visibleItems, (item) => item?.asset);
  for (const itemData of sortedItems) {
    const item = createNode('div', 'status-item inventory-item');
    const top = createNode('div', 'status-item-top');
    const left = createNode('div', 'inventory-left');
    left.appendChild(createNode('span', 'inventory-asset', itemData.asset || itemData.mint || 'Unknown Asset'));
    const right = createNode('div', 'inventory-right');
    appendMetric(right, 'inventory-metric', 'inventory-metric-label', 'Balance', formatNumber(itemData.balance, 6));
    top.append(left, right);
    item.appendChild(top);
    inventoryListEl.appendChild(item);
  }
}

function getActivityTitle(entry) {
  if (entry.event === 'START') return 'Bot Start';
  if (entry.event === 'PARTIAL_FILL') return ['PARTIAL', entry.resource || entry.asset || ''].filter(Boolean).join(' · ');
  if (entry.event === 'FILLED') return ['FILLED', entry.resource || entry.asset || ''].filter(Boolean).join(' · ');
  return [entry.event, entry.resource || entry.asset || ''].filter(Boolean).join(' · ');
}

function getActivityTone(entry) {
  if (entry.event === 'PARTIAL_FILL') return 'partial';
  if (entry.event === 'FILLED') return 'filled';
  if (entry.event === 'START') return 'start';
  return 'default';
}

function appendActivityBadge(parent, entry) {
  if (entry.event === 'PARTIAL_FILL') parent.appendChild(createNode('span', 'badge activity-badge partial', 'PARTIAL'));
  if (entry.event === 'FILLED') parent.appendChild(createNode('span', 'badge activity-badge filled', 'FILLED'));
  if (entry.event === 'START') parent.appendChild(createNode('span', 'badge activity-badge start', 'START'));
}

function renderRecentActivity(items) {
  recentActivityItems = Array.isArray(items) ? items : [];
  const filledOnly = Boolean(recentActivityFilledOnlyEl?.checked);
  const visibleItems = filledOnly
    ? recentActivityItems.filter((entry) => entry?.event === 'PARTIAL_FILL' || entry?.event === 'FILLED')
    : recentActivityItems;
  recentActivityListEl.replaceChildren();
  setListCount(recentActivityCountEl, visibleItems.length);
  if (!visibleItems.length) {
    appendEmptyState(recentActivityListEl, filledOnly ? 'No partial or fully filled orders' : 'No recent activity');
    return;
  }

  for (const entry of visibleItems) {
    const tone = getActivityTone(entry);
    const item = createNode('div', `status-item activity-item activity-item-${tone}`);
    const top = createNode('div', 'status-item-top');
    const left = createNode('div', 'activity-left');
    left.appendChild(createNode('span', 'activity-title', getActivityTitle(entry) || 'Activity'));
    appendActivityBadge(left, entry);
    const right = createNode('div', 'activity-right');
    appendMetric(right, 'activity-metric', 'activity-metric-label', 'At', formatTimestamp(entry.timestamp));
    top.append(left, right);

    const details = [];
    if (entry.side) details.push(entry.side);
    if (typeof entry.price === 'number') details.push(`P ${formatNumber(entry.price, 6)}`);
    if (typeof entry.quantity === 'number') details.push(`Q ${formatNumber(entry.quantity, 0)}`);
    if (typeof entry.remaining === 'number') details.push(`R ${formatNumber(entry.remaining, 0)}`);
    if (entry.message) details.push(entry.message);
    const detailRow = createNode('div', 'status-item-row');
    detailRow.append(createNode('span', 'status-item-subtle', 'Details'), createNode('span', 'status-item-value', details.join(' · ') || '—'));
    item.append(top, detailRow);
    recentActivityListEl.appendChild(item);
  }
}

recentActivityFilledOnlyEl?.addEventListener('change', () => renderRecentActivity(recentActivityItems));

function collectAssetSignals(snapshot) {
  const signal = new Map();

  const inventory = Array.isArray(snapshot?.inventory) ? snapshot.inventory : [];
  for (const item of inventory) {
    const asset = String(item?.asset || '').trim();
    if (!asset) continue;
    const prev = signal.get(asset) || { inventoryBalance: null, openRemaining: 0, openCount: 0 };
    prev.inventoryBalance = typeof item?.balance === 'number' ? item.balance : null;
    signal.set(asset, prev);
  }

  const openOrders = Array.isArray(snapshot?.openOrders) ? snapshot.openOrders : [];
  for (const order of openOrders) {
    const asset = String(order?.asset || '').trim();
    if (!asset) continue;
    const prev = signal.get(asset) || { inventoryBalance: null, openRemaining: 0, openCount: 0 };
    prev.openCount += 1;
    if (typeof order?.remaining === 'number' && Number.isFinite(order.remaining)) {
      prev.openRemaining += order.remaining;
    }
    signal.set(asset, prev);
  }

  return signal;
}

async function maybeAutoRerunFromStatus(snapshot, running) {
  const nextSignals = collectAssetSignals(snapshot);

  if (!running || rerunInFlight) {
    previousAssetSignals = nextSignals;
    return;
  }

  const now = Date.now();
  const touched = new Set();
  const signals = [];

  for (const [asset, next] of nextSignals.entries()) {
    const prev = previousAssetSignals.get(asset);
    if (!prev) continue;

    const inventoryChanged =
      typeof prev.inventoryBalance === 'number' &&
      typeof next.inventoryBalance === 'number' &&
      Math.abs(prev.inventoryBalance - next.inventoryBalance) > 0.0000001;
    const openRemainingChanged = Math.abs((prev.openRemaining || 0) - (next.openRemaining || 0)) > 0;
    const openCountChanged = (prev.openCount || 0) !== (next.openCount || 0);

    if (inventoryChanged || openRemainingChanged || openCountChanged) {
      const lastAt = assetLastRerunAtMs.get(asset) || 0;
      if (now - lastAt >= AUTO_RERUN_COOLDOWN_MS) {
        touched.add(asset);
        signals.push([asset, Number(inventoryChanged) + 2 * Number(openRemainingChanged) + 4 * Number(openCountChanged)]);
      }
    }
  }

  previousAssetSignals = nextSignals;
  if (!touched.size) return;

  rerunInFlight = true;
  const assets = Array.from(touched);
  try {
    appendLog(`[${new Date().toISOString()}] [INFO] Detected live asset changes, rerunning: ${assets.join(', ')}`);
    const result = await window.botApi.rerunAssets(assets, signals);
    if (result?.ok) {
      const stamp = Date.now();
      assets.forEach((asset) => assetLastRerunAtMs.set(asset, stamp));
    }
  } catch (err) {
    appendLog(`[${new Date().toISOString()}] [WARN] Auto-rerun failed: ${err?.message || String(err)}`);
  } finally {
    rerunInFlight = false;
  }
}

function renderStatusSnapshot(snapshot) {
  const running = Boolean(snapshot?.running);
  setRunning(running);
  lastUiRefreshAtMs = Date.now();

  walletAddressEl.textContent = shortenWallet(snapshot?.wallet || '—');
  walletAddressEl.title = snapshot?.wallet || '—';

  solBalanceEl.textContent = formatNumber(snapshot?.solBalance, 6);
  atlasBalanceEl.textContent = formatNumber(snapshot?.atlasBalance, 2);
  usdcBalanceEl.textContent = formatNumber(snapshot?.usdcBalance, 2);
  botRuntimeEl.textContent = formatRuntime(
    snapshot?.startedAt,
    running,
    snapshot?.version
  );

  lastCycleAtEl.textContent = formatTimestamp(snapshot?.lastCycleCompletedAt || snapshot?.lastCycleStartedAt);

  if (nextCycleInEl) {
    const intervalMinutes = Number(
      form?.elements?.namedItem('CHECK_INTERVAL_MINUTES')?.value ?? snapshot?.checkIntervalMinutes ?? NaN
    );
    const baseAt = snapshot?.lastCycleStartedAt || snapshot?.lastCycleCompletedAt || snapshot?.startedAt;
    const baseMs = baseAt ? new Date(baseAt).getTime() : Number.NaN;

    if (Number.isFinite(intervalMinutes) && intervalMinutes > 0 && Number.isFinite(baseMs)) {
      const nextCycleAt = baseMs + intervalMinutes * 60 * 1000;
      const msRemaining = Math.max(0, nextCycleAt - Date.now());
      nextCycleInEl.textContent = formatRelativeDuration(msRemaining);
    } else {
      nextCycleInEl.textContent = '—';
    }
  }

  renderOpenOrders(Array.isArray(snapshot?.openOrders) ? snapshot.openOrders : []);
  renderInventory(Array.isArray(snapshot?.inventory) ? snapshot.inventory : []);
  renderRecentActivity(Array.isArray(snapshot?.recentActivity) ? snapshot.recentActivity : []);

  maybeCheckForUpdatesAfterCycle(snapshot);
  void maybeAutoRerunFromStatus(snapshot, running);
}

async function refreshBotStatus(scheduled = false) {
  try {
    const snapshot = await window.botApi.getBotStatus(scheduled);
    renderStatusSnapshot(snapshot || {});
  } catch (err) {
    appendLog(`[${new Date().toISOString()}] [ERROR] Failed to fetch bot status: ${err?.message || String(err)}`);
  }
}

function startStatusPolling() {
  stopStatusPolling();
  statusPollHandle = window.setInterval(() => {
    void refreshBotStatus(true);
  }, STATUS_POLL_MS);
}

function stopStatusPolling() {
  if (statusPollHandle) {
    window.clearInterval(statusPollHandle);
    statusPollHandle = null;
  }
}

function normalizeAssetRulesForDiff(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      group: String(row?.group ?? '').trim(),
      asset: String(row?.asset ?? '').trim(),
      enabled: row?.enabled === false || row?.enabled === 'false' ? '0' : '1',
      minQuantity: String(row?.minQuantity ?? '').replace(/[^\d-]/g, '').trim(),
      maxQuantity: String(row?.maxQuantity ?? '').replace(/[^\d-]/g, '').trim(),
      minBuyPrice: String(row?.minBuyPrice ?? '').trim(),
      maxBuyPrice: String(row?.maxBuyPrice ?? '').trim(),
      minSellPrice: String(row?.minSellPrice ?? '').trim(),
      maxSellPrice: String(row?.maxSellPrice ?? '').trim(),
    }))
    .filter((row) => row.asset)
    .sort((a, b) => `${a.group}|${a.asset}`.localeCompare(`${b.group}|${b.asset}`));
}

function getChangedAssets(previousRows, nextRows) {
  const prevMap = new Map(
    normalizeAssetRulesForDiff(previousRows).map((row) => [
      `${row.group}|${row.asset}`,
      `${row.enabled}|${row.minQuantity}|${row.maxQuantity}|${row.minBuyPrice}|${row.maxBuyPrice}|${row.minSellPrice}|${row.maxSellPrice}`,
    ])
  );
  const nextMap = new Map(
    normalizeAssetRulesForDiff(nextRows).map((row) => [
      `${row.group}|${row.asset}`,
      `${row.enabled}|${row.minQuantity}|${row.maxQuantity}|${row.minBuyPrice}|${row.maxBuyPrice}|${row.minSellPrice}|${row.maxSellPrice}`,
    ])
  );

  const touched = new Set();
  const keys = new Set([...prevMap.keys(), ...nextMap.keys()]);
  for (const key of keys) {
    if (prevMap.get(key) !== nextMap.get(key)) {
      touched.add(key.split('|')[1]);
    }
  }
  return Array.from(touched);
}

function getChangedConfigKeys(previousConfig, nextConfig) {
  const keys = new Set([
    ...Object.keys(previousConfig || {}),
    ...Object.keys(nextConfig || {}),
  ]);
  const changed = [];

  for (const key of keys) {
    if (String(previousConfig?.[key] ?? '') !== String(nextConfig?.[key] ?? '')) {
      changed.push(key);
    }
  }

  return changed;
}

function getConfiguredAssets(rows) {
  return Array.from(
    new Set(
      normalizeAssetRulesForDiff(rows)
        .map((row) => row.asset)
        .filter(Boolean)
    )
  );
}

async function saveAllSettings() {
  const payload = {
    config: readFormConfig(),
    assetRules: assetRuleRows,
  };
  const result = await window.botApi.saveSettings(payload);
  writeFormConfig(result.config || {}, result.secureSettingsStatus || {});
  renderRpcLimiterStatus(result.rpcLimiter);
  assetRuleRows = Array.isArray(result.assetRules) ? normalizeAssetRuleRows(result.assetRules) : assetRuleRows;
  return result;
}

async function boot() {
  const state = await window.botApi.getSettings();
  writeFormConfig(state.config, state.secureSettingsStatus || {});
  renderRpcLimiterStatus(state.rpcLimiter);
  assetRuleRows = Array.isArray(state.assetRules) && state.assetRules.length ? normalizeAssetRuleRows(state.assetRules) : buildDefaultAssetRuleRows();
  ensureAssetRuleRows();
  renderAssetRuleRows();
  lastSavedConfig = { ...(state.config || {}) };
  lastSavedAssetRules = normalizeAssetRulesForDiff(assetRuleRows);
  setRunning(Boolean(state.running));
  setSensitiveVisible(false);
  setActiveTab('asset-rules');

  const renderLogEntry = (entry) => {
    appendLog(`[${entry.timestamp}] [${entry.level}] ${entry.message}`);

    const message = String(entry?.message || '');
    const shouldRefreshNow =
      message.includes('Placing ') ||
      message.includes('Cancelling ') ||
      message.includes('Cancelled ') ||
      message.includes('FILLED') ||
      message.includes('PLACE') ||
      message.includes('CANCEL');

    if (shouldRefreshNow) {
      void refreshBotStatus();
    }
  };

  const existingLogs = typeof window.botApi.getLogs === 'function' ? await window.botApi.getLogs() : [];
  for (const entry of existingLogs || []) renderLogEntry(entry);
  window.botApi.onLog(renderLogEntry);

  window.botApi.onStatus((entry) => {
    setRunning(Boolean(entry.running));
    void refreshBotStatus();
  });

  await refreshBotStatus();
  startStatusPolling();
  void checkForUpdatesAndRenderButton().catch((err) => {
    appendLog(`[${new Date().toISOString()}] [WARN] Update check failed: ${err?.message || String(err)}`);
  });
}

saveBtn.addEventListener('click', async () => {
  const previousConfig = { ...(lastSavedConfig || {}) };
  const previousRules = [...lastSavedAssetRules];

  const result = await saveAllSettings();
  renderAssetRuleRows();
  appendLog(`[${new Date().toISOString()}] [INFO] Settings saved`);

  const currentConfig = { ...(result?.config || readFormConfig()) };
  const currentRules = normalizeAssetRulesForDiff(assetRuleRows);

  const changedConfigKeys = Array.from(new Set([
    ...getChangedConfigKeys(previousConfig, currentConfig),
    ...(Array.isArray(result?.changedSensitiveKeys) ? result.changedSensitiveKeys : []),
  ]));
  const needsRestart = changedConfigKeys.some((key) => FULL_RESTART_CONFIG_KEYS.has(key));
  const rerunAllAssets = changedConfigKeys.some((key) => RERUN_ALL_ASSETS_CONFIG_KEYS.has(key));
  const changedAssets = getChangedAssets(previousRules, currentRules);

  const wasRunning = startBtn.disabled;
  if (wasRunning) {
    if (needsRestart) {
      appendLog(`[${new Date().toISOString()}] [INFO] Restarting bot to apply settings immediately...`);
      await window.botApi.stopBot();
      await window.botApi.startBot();
    } else {
      const assetsToRerun = rerunAllAssets ? getConfiguredAssets(currentRules) : changedAssets;
      const changedConfigLabel = changedConfigKeys.length ? changedConfigKeys.join(', ') : 'none';

      if (assetsToRerun.length > 0) {
        appendLog(
          `[${new Date().toISOString()}] [INFO] Applying settings without full restart; rerunning assets: ${assetsToRerun.join(', ')}`
        );
      } else {
        appendLog(
          `[${new Date().toISOString()}] [INFO] Applying settings without full restart; changed config: ${changedConfigLabel}`
        );
      }

      const applied = await window.botApi.applyRunningSettings({ assets: assetsToRerun });
      if (!applied?.ok) {
        appendLog(`[${new Date().toISOString()}] [WARN] Running settings apply failed; falling back to restart.`);
        await window.botApi.stopBot();
        await window.botApi.startBot();
      }
    }
  }

  lastSavedConfig = currentConfig;
  lastSavedAssetRules = currentRules;
  await refreshBotStatus();
});

sendRpcLimiterBtn.addEventListener('click', async () => {
  sendRpcLimiterBtn.disabled = true;
  try {
    const config = readFormConfig();
    const providerRole = form.elements.namedItem('RPC_LIMITER_PROVIDER_ROLE').value;
    if (!config.RPC_URL && !window.confirm('Clear the shared ' + rpcRoles[providerRole] + ' URL for all apps?')) return;
    const status = await window.botApi.sendSettingsToRpcLimiter({
      rpcUrl: config.RPC_URL,
      rpcRequestsPerSecond: config.RPC_REQUESTS_PER_SECOND,
      txRequestsPerSecond: config.RPC_TX_SEND_RATE_LIMIT_PER_SECOND,
      providerRole,
    });
    renderRpcLimiterStatus(status);
    const roleLabel = rpcRoles[status.operation?.role];
    const actionLabel = status.operation?.action === 'cleared' ? 'cleared' : 'updated';
    appendLog(`[${new Date().toISOString()}] [INFO] RPC Limiter ${roleLabel} slot ${actionLabel}`);
  } catch (err) {
    appendLog(`[${new Date().toISOString()}] [ERROR] ${err?.message || String(err)}`);
  } finally {
    sendRpcLimiterBtn.disabled = false;
  }
});

form.elements.namedItem('USE_RPC_LIMITER')?.addEventListener('change', updateRpcLimiterModeTone);

startBtn.addEventListener('click', async () => {
  const result = await saveAllSettings();
  renderAssetRuleRows();
  lastSavedConfig = { ...(result?.config || readFormConfig()) };
  lastSavedAssetRules = normalizeAssetRulesForDiff(assetRuleRows);
  await window.botApi.startBot();
  await refreshBotStatus();
});

stopBtn.addEventListener('click', async () => {
  await window.botApi.stopBot();
  await refreshBotStatus();
});

updateBtn.addEventListener('click', () => {
  void openUpdateDialog();
});

updateCancelBtn.addEventListener('click', () => {
  setUpdateModalOpen(false);
});

updateModal.addEventListener('click', (event) => {
  if (event.target === updateModal) {
    setUpdateModalOpen(false);
  }
});

updateConfirmBtn.addEventListener('click', async () => {
  if (!availableUpdate?.updateAvailable) return;
  updateConfirmBtn.disabled = true;
  updateCancelBtn.disabled = true;
  const updateVerb = availableUpdate.restoreOfficial ? 'Restoring official' : 'Downloading official';
  updateMessageEl.textContent = `${updateVerb} GM Market Bot v${availableUpdate.latestVersion} and restarting...`;
  appendLog(
    `[${new Date().toISOString()}] [INFO] ${updateVerb} GM Market Bot v${availableUpdate.latestVersion} and restarting...`,
  );
  try {
    const result = await window.botApi.downloadUpdateAndRestart();
    if (result?.updated) {
      updateMessageEl.textContent = `GM Market Bot v${result.latestVersion} installed. Restarting now...`;
      appendLog(`[${new Date().toISOString()}] [INFO] GM Market Bot v${result.latestVersion} installed. Restarting now...`);
    }
  } catch (err) {
    updateCancelBtn.disabled = false;
    renderUpdateModalState(availableUpdate, err);
    appendLog(`[${new Date().toISOString()}] [ERROR] Update failed: ${err?.message || String(err)}`);
  }
});

window.botApi.onUpdateProgress?.((progress) => {
  if (!progress?.message) return;
  updateMessageEl.textContent = progress.message;
  appendLog(`[${new Date().toISOString()}] [INFO] Update: ${progress.message}`);
});

addRuleRowBtn.addEventListener('click', () => {
  if (!getResourceOptions(activeAssetRuleGroup).length) {
    appendLog(`[${new Date().toISOString()}] [WARN] Asset registry unavailable. Save a valid Aephia API Key first.`);
    return;
  }
  assetRuleRows.push({
    group: activeAssetRuleGroup,
    asset: '',
    enabled: true,
    minQuantity: '',
    maxQuantity: '',
    minBuyPrice: '',
    maxBuyPrice: '',
    minSellPrice: '',
    maxSellPrice: '',
  });
  renderAssetRuleRows();
});

toggleSensitiveBtn.addEventListener('click', () => {
  setSensitiveVisible(!sensitiveVisible);
});

for (const button of tabButtons) {
  button.addEventListener('click', () => {
    setActiveTab(button.dataset.tab);
  });
}

for (const button of assetRuleTabButtons) {
  button.addEventListener('click', () => {
    activeAssetRuleGroup = ASSET_RULE_GROUPS.has(button.dataset.assetRuleGroup)
      ? button.dataset.assetRuleGroup
      : 'raw';
    for (const tabButton of assetRuleTabButtons) {
      const active = tabButton.dataset.assetRuleGroup === activeAssetRuleGroup;
      tabButton.classList.toggle('active', active);
      tabButton.setAttribute('aria-selected', String(active));
    }
    renderAssetRuleRows();
  });
}

window.addEventListener('beforeunload', () => {
  stopStatusPolling();
});

boot().catch((err) => {
  appendLog(`[${new Date().toISOString()}] [ERROR] ${err?.message || String(err)}`);
});
